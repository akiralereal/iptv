// 直连源（只填了直播流地址）刷新时只在地址没探过时联网探一次：v5.0.0 起每轮都探，死链每个白等 4 秒，
// 几百个直连源时「更新全部」从几分钟拖到二十分钟（12-12 群反馈后实测 10 个不可达直连源 18 秒 → 58 秒）。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'iptv-direct-probe-'))
process.env.mdataDir = dir
process.env.mbuiltInSourcesUrl = ''

const hits = {}
const server = createServer((req, res) => {
  hits[req.url] = (hits[req.url] || 0) + 1
  if (req.url.startsWith('/live')) {
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=640000,RESOLUTION=640x360\nv.m3u8\n')
  } else if (req.url === '/fm') {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
    res.end(Buffer.alloc(256, 0xff))
  } else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port

let passed = 0
const ok = name => { passed++; console.log('  ✅ ' + name) }

try {
  const { default: external } = await import('../utils/externalSources.js')
  external.saveSources({ enabled: true, sources: [
    { enabled: true, mode: 'direct', group: '测试', name: '电视', m3u8Url: origin + '/live.m3u8' },
    { enabled: true, mode: 'direct', group: '测试', name: '死链', m3u8Url: origin + '/dead.m3u8' },
    // v5.0.0～v5.14.0 认成广播的旧配置：有 detectedRadioUrl、没有 inspectedUrl
    { enabled: true, mode: 'direct', group: '测试', name: '旧电台', m3u8Url: origin + '/fm', detectedRadioUrl: origin + '/fm' },
  ] })
  let saves = 0
  const save = external.saveSources.bind(external)
  external.saveSources = (...args) => { saves++; return save(...args) }

  let r = await external.updateSource(0)
  assert.equal(r.success, true)
  assert.equal(hits['/live.m3u8'], 1)
  assert.equal(external.sources.sources[0].inspectedUrl, origin + '/live.m3u8')
  assert.equal(saves, 1, '探完紧接着记刷新时间，只整份存一次')
  ok('没探过的地址刷新时探一次，只存一次盘')

  const firstStamp = external.sources.sources[0].lastUpdated
  await new Promise(resolve => setTimeout(resolve, 5))
  r = await external.updateSource(0)
  assert.equal(r.success, true)
  assert.equal(hits['/live.m3u8'], 1)
  assert.notEqual(external.sources.sources[0].lastUpdated, firstStamp)
  ok('地址没变再刷新不联网，照旧记刷新时间')

  await external.updateSource(1)
  await external.updateSource(1)
  assert.equal(hits['/dead.m3u8'], 1)
  assert.equal(external.sources.sources[1].inspectedUrl, origin + '/dead.m3u8')
  ok('死链只在第一次刷新时探，之后不再每轮白等')

  await external.updateSource(2)
  assert.equal(hits['/fm'] || 0, 0)
  assert.equal(external.sources.sources[2].detectedRadioUrl, origin + '/fm')
  ok('旧配置里已认成广播的地址升级后不再重探')

  external.setM3u8Url(0, origin + '/live2.m3u8')
  await external.updateSource(0)
  assert.equal(hits['/live2.m3u8'], 1)
  assert.equal(external.sources.sources[0].inspectedUrl, origin + '/live2.m3u8')
  ok('地址改了，下一次刷新重新探')

  saves = 0
  await external.detectDirectMedia(external.sources.sources[0])
  assert.equal(hits['/live2.m3u8'], 2)
  assert.equal(saves, 1)
  ok('保存直连源（后台 detectDirectIndex）时照旧总是探并存盘')

  // 「更新全部」：源与源之间的 2 秒只在这个源联了网之后等。三个地址都探过的直连源一轮不该等 4 秒
  let start = Date.now()
  let results = await external.updateAllSources()
  assert.equal(results.length, 3)
  assert.ok(results.every(result => result.success))
  assert.ok(Date.now() - start < 1500, `全是不联网的直连源，一轮用了 ${Date.now() - start} ms`)
  assert.equal(hits['/live2.m3u8'], 2)
  assert.equal(hits['/dead.m3u8'], 1)
  ok('「更新全部」里不联网的直连源之间不再等 2 秒')

  // 联了网的源之后照旧隔开：第一个源换了地址要重新探，之后等 2 秒再处理下一个
  external.setM3u8Url(0, origin + '/live3.m3u8')
  start = Date.now()
  results = await external.updateAllSources()
  assert.equal(results.length, 3)
  assert.equal(hits['/live3.m3u8'], 1)
  assert.ok(Date.now() - start >= 1900, `联网的源之后应等 2 秒，一轮只用了 ${Date.now() - start} ms`)
  ok('联了网的源之后照旧等 2 秒')

  console.log(`全部通过（${passed} 项）`)
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
}
