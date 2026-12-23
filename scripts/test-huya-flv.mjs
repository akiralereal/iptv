// 全部在本地运行，模拟官网播放器和 FLV 起播。无外网、无浏览器。
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { playerLines, validateFlvUrl } from '../extractors/huya-live/flv.js'
import { pipeFlv } from '../utils/flvProxy.js'

const address = name => `https://${name}.flv.huya.com/src/live.flv?line=${name}`
const txEdge = 'https://2408_8726_1001_180_8000_0_b00_85.bytefcdnrd.com/src/live.flv'
const alEdge = 'https://a7b9.mobgslb.tbcache.com/abcd/src/live.flv'
const header = Buffer.from('464c5601050000000900000000', 'hex')
const video = Buffer.from('090000060000000000000017010000000100000011', 'hex')
const valid = Buffer.concat([header, video])

test('官网先给 TX，候选按主机去重，HS 排第一且保留各自请求头', async () => {
  const page = new EventEmitter()
  const cdp = new EventEmitter()
  page.createCDPSession = async () => cdp
  cdp.send = async method => {
    if (method === 'Page.navigate') {
      for (const name of ['tx', 'tx', 'al', 'hs']) {
        cdp.emit('Fetch.requestPaused', { requestId: name, request: {
          method: 'GET', url: address(name), headers: { Referer: name, Cookie: 'private' },
        } })
      }
    }
    return {}
  }
  const lines = await playerLines(page, '919191', 500)
  assert.deepEqual(lines, ['hs', 'tx', 'al'].map(name => ({ url: address(name), upstreamHeaders: { Referer: name } })))
  assert.equal(cdp.listenerCount('Fetch.requestPaused'), 0)
})

test('调度只允许相应线路的 HTTPS 节点和原始流路径', () => {
  assert.equal(validateFlvUrl(txEdge, address('tx')), txEdge)
  assert.equal(validateFlvUrl(alEdge, address('al')), alEdge)
  for (const [u, prev] of [
    [txEdge], [alEdge], [txEdge, address('hs')], [alEdge, address('tx')],
    [txEdge.replace('live.flv', 'other.flv'), address('tx')],
    [alEdge.replace('tbcache.com', 'tbcache.com.invalid'), address('al')],
    [txEdge.replace('https:', 'http:'), address('tx')],
    [address('tx').replace('https://', 'https://user@')],
    [address('hs').replace('com/', 'com:1234/')], ['https://127.0.0.1/src/live.flv'],
  ]) assert.throws(() => validateFlvUrl(u, prev))
})

async function run(t, upstream, ms = 2000) {
  const calls = [], switches = []
  let requests = 0
  const server = createServer(async (req, res) => {
    requests++
    await pipeFlv(address('hs'), req, res, validateFlvUrl, {
      startupDeadline: Date.now() + ms,
      upstreamHeaders: { Referer: 'hs', Cookie: 'sensitive' },
      fallbacks: ['tx', 'al'].map(name => ({ url: address(name), upstreamHeaders: { Referer: name } })),
      onSwitch: (from, to) => switches.push([from, to]),
      fetchImpl: async (url, opts) => {
        calls.push([url, opts.headers.Referer, opts.headers.Cookie])
        return upstream(url, opts)
      },
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const reply = await fetch('http://127.0.0.1:' + server.address().port)
  const body = Buffer.from(await reply.arrayBuffer())
  assert.equal(requests, 1)
  return { status: reply.status, body, calls, switches }
}

test('HS 正常时不拉备用流，播放结束不拼接另一条线路', async t => {
  const result = await run(t, () => new Response(valid))
  assert.deepEqual(result.calls, [[address('hs'), 'hs', undefined]])
  assert.deepEqual(result.body, valid)
})

test('HS 起播超时后 TX 在同一次请求中跟随允许的跳转，分块交付第一帧', async t => {
  const result = await run(t, (url, { signal }) => {
    if (url === address('hs')) return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    if (url === address('tx')) return Response.redirect(txEdge, 302)
    return new Response(new ReadableStream({ start(controller) {
      for (const byte of valid) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    } }))
  }, 450)
  assert.deepEqual(result.calls, [[address('hs'), 'hs', undefined], [address('tx'), 'tx', undefined], [txEdge, 'tx', undefined]])
  assert.equal(result.switches.length, 1)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, valid)
})

test('HS 只有文件头、TX 越界跳转，播放器只收到 AL 的原始数据', async t => {
  const result = await run(t, url => {
    if (url === address('hs')) return new Response(header)
    if (url === address('tx')) return Response.redirect('https://invalid.example/src/live.flv')
    return new Response(valid)
  })
  assert.deepEqual(result.calls.map(([url]) => url), ['hs', 'tx', 'al'].map(address))
  assert.equal(result.switches.length, 2)
  assert.deepEqual(result.body, valid)
})

test('HTTP 拒绝、网络错误、假视频全部失败只返回一次 502', async t => {
  const result = await run(t, url => {
    if (url === address('hs')) return new Response(null, { status: 403 })
    if (url === address('tx')) throw new Error('network')
    return new Response('not video')
  })
  assert.equal(result.status, 502)
  assert.equal(result.calls.length, 3)
  assert.doesNotMatch(result.body.toString(), /line=|https?:/)
})
