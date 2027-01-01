#!/usr/bin/env node
/** 按 2026-12-12 看度 rmtapi 官方响应裁剪；签名均为离线假值。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import chengdu from '../extractors/chengdu/index.js'
import { getModule, resolverFor } from '../extractors/registry.js'
import { API_BASE, CHANNELS, claimsRef, createResolver, officialPlayUrl, playRoute } from '../extractors/chengdu/api.js'
import { fetchManifestDirect } from '../utils/appUtils.js'
import { packLogoUrl } from '../utils/logoPack.js'

const main = CHANNELS[0]
const county = CHANNELS.find(channel => channel.id === 'jy')
// 2026-12-12 官方响应里的主机与路径形态；模块本身只校验 cditv.cn 域与频道标识。
const sampleHost = channel => channel.main ? 'cdn1.cditv.cn' : channel.id === 'jn' ? 'jntv.pull.cditv.cn' : 'quxian.pull.cditv.cn'
const samplePaths = channel => {
  const [key, high] = channel.streamKeys
  const file = key === 'dangjiao' ? key : key.toUpperCase()
  return channel.main
    ? [`/${high}/${file}High.flv/playlist.m3u8`, `/${key}/${file}.flv/playlist.m3u8`]
    : [`/live/${key}.flv/playlist.m3u8`]
}
const urlFor = (channel, token = 'fake', path = samplePaths(channel)[0], protocol = 'https:', host = sampleHost(channel)) =>
  `${protocol}//${host}${path}?wsSecret=${token}&wsTime=ffffffff`
const payload = (data, extra = {}) => ({ state: true, result: 1, code: 0, data, ...extra })
const response = data => new Response(JSON.stringify(payload(data)))

test('成都独立注册，默认开启、归入四川，23 路只持久化频道引用', async () => {
  assert.equal(getModule('chengdu'), chengdu)
  assert.equal(chengdu.name, '成都')
  assert.notEqual(chengdu.defaultEnabled, false)
  assert.equal(chengdu.outputGroupName, '四川')
  assert.equal(chengdu.capabilities.catchup, false)
  assert.equal(chengdu.channelHlsMode, undefined, '播放时按频道决定转发模式')
  const result = await chengdu.fetch()
  assert.equal(result.groups[0].name, '四川')
  assert.equal(result.groups[0].dataList.length, 23)
  assert.equal(new Set(CHANNELS.map(channel => `${channel.cat}-${channel.code}`)).size, 23)
  assert.equal(CHANNELS.filter(channel => channel.main).length, 6)
  assert.ok(CHANNELS.every(channel => channel.cat === (channel.main ? 4845 : 4844)), '主频道在「电视直播」4845，区县在「区县直播」4844')
  assert.ok(!CHANNELS.some(channel => channel.code === 560))
  const sport = CHANNELS.find(channel => channel.ref === 'chengdu-cdtv5')
  assert.equal(sport.code, 559)
  assert.equal(sport.name, '成都文旅体育')
  for (const row of result.groups[0].dataList) {
    assert.equal(row.catchup, 'none')
    assert.equal(row.url, undefined)
    assert.equal(resolverFor(row.deferredRef), chengdu)
  }
  assert.ok(!JSON.stringify(result).includes('wsSecret'))
})

test('只认领确切频道引用，裸短名与其它模块不冲突', async () => {
  let calls = 0
  const resolver = createResolver({ fetchImpl: async () => { calls++; throw new Error('unexpected') } })
  for (const ref of ['cdtv1', 'jy', 'chengdu-cdtv4', 'chengdu-lq', 'chengdu-cz', 'chengdu-djy', 'chengdu-xj', 'chengdu-unknown', 'chengdu-cdtv1/extra', 'chengdu-cdtv1?x=1', '__proto__', null]) {
    assert.equal(claimsRef(ref), false)
    assert.equal((await resolver.resolve(ref)).url, '')
  }
  assert.equal(calls, 0)
  for (const ref of ['chengdu-cdtv4', 'chengdu-lq', 'chengdu-cz', 'chengdu-djy', 'chengdu-xj']) {
    assert.equal(resolverFor(ref), null, '官网已下架的频道不再触发上游解析')
  }
})

test('新版官网频道图进入目录，23 路均有本机内置台标兜底', async () => {
  assert.equal(chengdu.catalogVersion, 3, '移除影视文艺、公共更名后老部署要重建缓存')
  const rows = (await chengdu.fetch()).groups[0].dataList
  assert.equal(rows.filter(row => row.logo).length, 23)
  for (const row of rows) {
    if (row.logo) assert.equal(new URL(row.logo).hostname, 'cmsimg.cditv.cn')
    const packed = packLogoUrl({ ...row, sourceId: 'xt:chengdu' }, '四川')
    // 文旅体育沿用原图和原文件名，旧订阅的台标地址继续有效。
    const file = row.deferredRef === 'chengdu-cdtv5' ? '成都公共' : row.name
    assert.ok(packed.includes(`/logo-pack/${encodeURIComponent(file)}.png?v=`), row.name)
  }
})

test('主频道优先高清并升级 HTTPS；缺高清时用标清；每次播放重新获取签名', async () => {
  assert.equal(API_BASE, 'https://rmtapi.cditv.cn/show/')
  let token = 'first', hd = true, calls = 0
  const resolver = createResolver({ fetchImpl: async (url, options) => {
    calls++
    assert.equal(url, `${API_BASE}4845-563.html`)
    assert.equal(options.redirect, 'manual')
    assert.ok(options.signal instanceof AbortSignal)
    // 12-12 起官方把高清只放在 ios_HDlive_url，android_HDlive_url 为空串
    return response({
      ios_HDlive_url: hd ? urlFor(main, token, samplePaths(main)[0], 'http:') : '',
      android_HDlive_url: '',
      android_url: urlFor(main, token, samplePaths(main)[1], 'http:'),
      ios_url: urlFor(main, token, samplePaths(main)[1], 'http:'),
    })
  } })
  const first = await resolver.resolve(main.ref)
  assert.equal(first.url, urlFor(main, 'first'))
  assert.equal(first.manifestText, undefined)
  assert.equal(first.relayHls, undefined)
  token = 'second'
  assert.equal((await resolver.resolve(main.ref)).url, urlFor(main, 'second'))
  hd = false
  assert.equal((await resolver.resolve(main.ref)).url, urlFor(main, token, samplePaths(main)[1]))
  assert.equal(calls, 3, '只请求 JSON 接口，不预取调度清单或媒体')
  const legacy = createResolver({ fetchImpl: async () => response({
    android_HDlive_url: urlFor(main, 'legacy', samplePaths(main)[0], 'http:'), android_url: urlFor(main, 'legacy', samplePaths(main)[1]),
  }) })
  assert.equal((await legacy.resolve(main.ref)).url, urlFor(main, 'legacy'), '旧形态的安卓高清字段仍认')
})

test('区县使用 android_url 并保留官方协议；蓉城先锋与金牛使用各自路径', async () => {
  const resolver = createResolver({ fetchImpl: async () => response({
    android_HDlive_url: urlFor(main), android_url: urlFor(county, 'county', undefined, 'http:'),
  }) })
  assert.equal((await resolver.resolve(county.ref)).url, urlFor(county, 'county', undefined, 'http:'))
  for (const channel of CHANNELS) {
    for (const path of samplePaths(channel)) assert.equal(officialPlayUrl(urlFor(channel, 'x', path), channel), urlFor(channel, 'x', path))
  }
  assert.equal(samplePaths(CHANNELS.find(channel => channel.id === 'cdrcxf'))[0], '/dangjiaohigh/dangjiaoHigh.flv/playlist.m3u8')
})

test('官方只给 https 时不再 302 跳过去：主频道本机全代理走 IPv4，区县本机直出清单；http 照旧 302', async () => {
  // 播放器请求本机 http 地址，302 到 https 是跨协议跳转，ExoPlayer、安卓 HttpURLConnection 默认都不跟
  const resolveWith = (channel, data) => createResolver({ fetchImpl: async () => response(data) }).resolve(channel.ref)
  const mainResult = await resolveWith(main, { ios_HDlive_url: urlFor(main, 'm', samplePaths(main)[0], 'http:') })
  assert.equal(new URL(mainResult.url).protocol, 'https:', '主频道 http 回 403，仍升 https')
  assert.equal(mainResult.proxyHls, true, '主频道分片绑取清单的 IP，清单与分片都由本机转发')
  assert.equal(mainResult.upstreamFamily, 4, 'cdn1 有 IPv6、子清单主机只有 IPv4，两跳固定同一出口')
  assert.equal(mainResult.relayHls, undefined)
  const httpsCounty = await resolveWith(county, { android_url: urlFor(county, 'c') })
  assert.equal(httpsCounty.relayHls, true, '区县分片不绑 IP，本机直出清单、分片直连')
  assert.equal(httpsCounty.proxyHls, undefined)
  const httpCounty = await resolveWith(county, { android_url: urlFor(county, 'c', undefined, 'http:') })
  assert.equal(httpCounty.relayHls, undefined, '官方给 http 是 http 跳 http，照旧 302')
  assert.equal(httpCounty.proxyHls, undefined)
  // 兼容版（?relay=1）里不跟随 302 的播放器同样由本机取清单；全代理版区县也可整条转发
  assert.equal(chengdu.compatRelay, true)
  assert.equal(chengdu.relayProxyCompatible, true)
})

// 依次返回模拟的上游响应，记录主、子清单访问顺序。所有请求共用一个超时信号。
async function manifests(channel, replies) {
  const url = urlFor(channel)
  const { upstreamFamily, retryManifestOn } = playRoute(url, channel)
  const calls = [], diag = {}
  let signal
  const fetchMedia = async (target, options) => {
    signal ??= options.signal
    assert.equal(options.signal, signal)
    assert.equal(options.upstreamFamily, channel.main ? 4 : undefined)
    calls.push(target)
    const reply = replies.shift()
    assert.ok(reply, '意外重试')
    return typeof reply === 'number' ? new Response('', { status: reply }) : new Response(reply)
  }
  const text = await fetchManifestDirect(url, {}, diag, upstreamFamily, fetchMedia, retryManifestOn)
  assert.equal(replies.length, 0)
  assert.ok(!diag.reason || diag.reason.includes('HTTP'), diag.reason)
  return { calls, text, diag }
}

const master = session => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nhttps://node.100ycdn.com/${session}/index.m3u8`
const media = '#EXTM3U\n#EXTINF:3,\n001.ts'

test('成都主频道调度 404 或子清单 403，从总清单重新获取本轮分片地址', async () => {
  const url = urlFor(main)
  const recovered = await manifests(main, [404, media])
  assert.deepEqual(recovered.calls, [url, url])
  assert.match(recovered.text, /001\.ts/)
  assert.deepEqual(recovered.diag, {})
  const fresh = await manifests(main, [master('old'), 403, master('new'), media])
  assert.deepEqual(fresh.calls, [url, 'https://node.100ycdn.com/old/index.m3u8', url, 'https://node.100ycdn.com/new/index.m3u8'])
  assert.ok(fresh.text.includes('https://node.100ycdn.com/new/001.ts'))
  assert.deepEqual(fresh.diag, {})
})

test('两层清单合计只重试一次。持续失败时报告原因，不把失效地址交给播放器', async () => {
  for (const replies of [[404, 404], [404, master('old'), 403], [master('a'), 403, master('b'), 403], [403]]) {
    const count = replies.length
    const status = replies.at(-1)
    const failed = await manifests(main, replies)
    assert.equal(failed.calls.length, count)
    assert.equal(failed.text, null)
    assert.ok(failed.diag.reason.includes(`HTTP ${status}`))
    assert.ok(!failed.diag.reason.includes('wsSecret'))
  }
})

test('区县不重试，未指定的子清单错误仍退回 master', async () => {
  assert.equal((await manifests(county, [404])).text, null)
  assert.equal((await manifests(county, [master('a'), 403])).text, master('a'))
  assert.equal((await manifests(main, [master('b'), 500])).text, master('b'))
})

test('官方换 CDN 子域或路径形态仍可用，只要在 cditv.cn 域内且频道标识一致', () => {
  for (const host of ['cditv.cn', 'cdn2.cditv.cn', 'new.pull.cditv.cn', 'CDN1.CDITV.CN']) {
    const url = urlFor(main, 'x', undefined, 'https:', host)
    assert.equal(officialPlayUrl(url, main), new URL(url).href)
  }
  assert.ok(officialPlayUrl(urlFor(main, 'x', '/cdtv1high/index.m3u8'), main))
  assert.ok(officialPlayUrl(urlFor(county, 'x', '/live/jianyang.flv/playlist.m3u8', 'https:'), county))
})

test('高清地址不合规时退回标清，两者都不合规才报错', async () => {
  const resolve = data => createResolver({ fetchImpl: async () => response(data) }).resolve(main.ref)
  const sd = urlFor(main, 'sd', samplePaths(main)[1], 'http:')
  for (const badHd of ['https://evil.example/cdtv1high/CDTV1High.flv/playlist.m3u8?wsSecret=x&wsTime=1',
    urlFor(main, 'hd').split('?')[0], 'not a url']) {
    const result = await resolve({ ios_HDlive_url: badHd, android_url: sd })
    assert.equal(result.url, urlFor(main, 'sd', samplePaths(main)[1]))
  }
  const failed = await resolve({ ios_HDlive_url: 'https://evil.example/a.m3u8', android_url: 'https://evil.example/b.m3u8' })
  assert.equal(failed.url, '')
  assert.match(failed.desc, /不符合频道配置/)
})

test('拒绝非官方、跨频道、无签名与非 HTTP 地址', () => {
  const good = urlFor(main)
  for (const bad of [
    good.replace('cdn1.cditv.cn', 'evil.example'), good.replace('cdn1.cditv.cn', 'cdn1.cditv.cn.evil.example'),
    good.replace('cdn1.cditv.cn', 'evilcditv.cn'), good.replace('cdn1.cditv.cn', 'cditv.cn.evil.example'),
    good.replace('https:', 'file:'), good.replace('https:', 'ftp:'), good.replace('cdn1.cditv.cn', 'user:pass@cdn1.cditv.cn'),
    good.replace('cdn1.cditv.cn', 'cdn1.cditv.cn:8080'), good + '#fragment', good.split('?')[0],
    good.replace('wsTime=ffffffff', 'x=1'), good.replace('wsSecret=fake&', ''),
    good.replace('playlist.m3u8', 'playlist.mp4'), good.replace('cdtv1high', 'cdtv2high'),
    urlFor(main, 'x', '/live/playlist.m3u8'), urlFor(main, 'x', '/playlist.m3u8'),
    urlFor(county), urlFor(CHANNELS.find(channel => channel.id === 'cdtv2')), 'not a url',
  ]) assert.throws(() => officialPlayUrl(bad, main))
})

test('错误、空数据、坏 JSON、跳转、超大响应与超时均有明确失败结果', async () => {
  const cases = [
    [() => new Response('failure', { status: 503 }), /HTTP 503/],
    [() => new Response('', { status: 302, headers: { Location: 'https://evil.example/' } }), /HTTP 302/],
    [() => new Response('<html>error</html>'), /无效 JSON/],
    [() => new Response(JSON.stringify(payload({}, { state: false }))), /没有可用频道数据/],
    [() => new Response(JSON.stringify(payload({}, { result: 0 }))), /没有可用频道数据/],
    [() => new Response(JSON.stringify(payload({}, { code: 1 }))), /没有可用频道数据/],
    [() => response(null), /没有可用频道数据/],
    [() => response({}), /没有直播地址/],
    [() => new Response('x', { headers: { 'Content-Length': '524289' } }), /响应过大/],
    [() => new Response('x'.repeat(524289)), /响应过大/],
    [() => { throw new DOMException('timeout', 'TimeoutError') }, /请求超时/],
    [() => { throw new Error('network details should not leak') }, /网络请求失败/],
  ]
  for (const [fetchImpl, expected] of cases) {
    const result = await createResolver({ fetchImpl }).resolve(main.ref)
    assert.equal(result.url, '')
    assert.match(result.desc, expected)
  }
})

test('响应体读取期间的超时也可控，不吞掉异常导致请求挂起', async () => {
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) { controller.error(new DOMException('timeout', 'TimeoutError')) },
  }))
  assert.match((await createResolver({ fetchImpl }).resolve(main.ref)).desc, /请求超时/)
})
