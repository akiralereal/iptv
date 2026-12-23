// 虎牙标准版订阅（extractors/huya-live/relay.js）：官网房间页解析、画质档位、签名、换线与重签。
// 用例搬自 v5.0.0 的 scripts/test-extractors.mjs（那时这套代码叫 api.js），不连虎牙。
import assert from 'node:assert/strict'
import huya from '../extractors/huya-live/index.js'
import {
  clearResolveCache,
  lastSegmentUrl,
  orderLines,
  parseRoomPage,
  resolveRoom,
  selectBitrate,
  signHlsUrl,
} from '../extractors/huya-live/relay.js'

const huyaAntiCode = new URLSearchParams({
  wsSecret: 'old',
  wsTime: '6553f100',
  fm: 'c2FsdF8kMF8kMV8kMl8kMw==',
  ctype: 'huya_live',
  fs: 'bgct',
}).toString()

const playerHtml = `
<script>var hyPlayerConfig = {
  stream: ${JSON.stringify({
    data: [{
      gameLiveInfo: {
        uid: 123456,
        profileRoom: 660101,
        introduction: '虎牙测试直播',
        nick: '测试主播',
        screenshot: 'http://img.example/room.jpg',
        totalCount: 12000,
      },
      gameStreamInfoList: [{
        sStreamName: 'abc',
        sHlsUrl: 'http://al.hls.huya.com/src',
        sHlsUrlSuffix: 'm3u8',
        sHlsAntiCode: huyaAntiCode,
      }],
    }],
    vMultiStreamInfo: [{ iBitRate: 0 }, { iBitRate: 4000 }, { iBitRate: 2000 }, { iBitRate: 500 }],
  })},
  other: { nested: true }
};</script>`

const threeLineHtml = `
<script>var hyPlayerConfig = {
  stream: ${JSON.stringify({
    data: [{
      gameLiveInfo: { uid: 123456, profileRoom: 660101, introduction: '虎牙三线直播', nick: '测试主播' },
      gameStreamInfoList: [
        { sCdnType: 'AL', sStreamName: 'abc', sHlsUrl: 'http://al.hls.huya.com/src', sHlsUrlSuffix: 'm3u8', sHlsAntiCode: huyaAntiCode },
        { sCdnType: 'TX', sStreamName: 'abc', sHlsUrl: 'http://tx.hls.huya.com/src', sHlsUrlSuffix: 'm3u8', sHlsAntiCode: huyaAntiCode },
        { sCdnType: 'HS', sStreamName: 'abc', sHlsUrl: 'http://hs.hls.huya.com/src', sHlsUrlSuffix: 'm3u8', sHlsAntiCode: huyaAntiCode },
      ],
    }],
    vMultiStreamInfo: [{ iBitRate: 0 }, { iBitRate: 2000 }],
  })}
};</script>`

const manifest = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-TARGETDURATION:4\n#EXTINF:3.0,\nabc_2000-1.ts?x=1\n#EXTINF:3.0,\nabc_2000-2.ts?x=1\n'
const config = { quality: 2000 }

// 按主机路由的假上游：房间页回 upstream.html（可中途换）；各线路清单/分片按 rules 回状态码
// （数组=按次序逐个回、最后一个一直回），并记录请求次数
function fakeHuya(html, rules = {}) {
  const hits = { page: 0, manifest: {}, segment: {}, pageHeaders: null }
  const statusOf = rule => (Array.isArray(rule) ? (rule.length > 1 ? rule.shift() : rule[0]) : rule) ?? 200
  const upstream = { html, rules, hits }
  upstream.fetchImpl = async (raw, options = {}) => {
    const url = new URL(String(raw))
    const respond = (status, text) => ({ ok: status === 200, status, url: url.href, text: async () => text, body: null })
    if (url.hostname === 'www.huya.com') {
      hits.page++
      hits.pageHeaders = options.headers
      return respond(200, upstream.html)
    }
    const line = url.hostname.split('.')[0].toUpperCase()
    if (url.pathname.endsWith('.m3u8')) {
      hits.manifest[line] = (hits.manifest[line] || 0) + 1
      const status = statusOf(upstream.rules[line]?.manifest)
      return respond(status, status === 200 ? manifest : '<html>403 Forbidden</html>')
    }
    hits.segment[line] = (hits.segment[line] || 0) + 1
    return respond(statusOf(upstream.rules[line]?.segment), '')
  }
  return upstream
}

// 模块声明：标准版走 /relay/，兼容版、全代理版改写成 /proxy/；画质选项回来了，默认 2M
assert.equal(huya.channelHlsMode, 'relay')
assert.equal(huya.compatProxy, true)
assert.equal(huya.resolve, resolveRoom)
const quality = huya.configSchema.find(field => field.key === 'quality')
assert.equal(quality.default, 2000)
assert.deepEqual(quality.options.map(option => option.value), [0, 20000, 14000, 4000, 2000, 500])

// 房间页解析与画质回落
{
  const room = parseRoomPage(playerHtml, '660101')
  assert.equal(room.roomId, '660101')
  assert.equal(room.presenterUid, '123456')
  assert.equal(room.logo, 'https://img.example/room.jpg')
  assert.equal(selectBitrate(room.bitrates, 2000), 2000)
  assert.equal(selectBitrate(room.bitrates, 1000), 500, '缺 1M 时回落到不高于目标的最近档')
  assert.equal(selectBitrate(room.bitrates, 0), 0, '0 表示原画')
  // 10-19 实测 660000 / 660002 的 vMultiStreamInfo；HDR 档（14100 等）HLS 返回 404
  const esports = [
    { iBitRate: 20100, iCompatibleFlag: 24576 }, { iBitRate: 20000, iCompatibleFlag: 0 },
    { iBitRate: 14100, iCompatibleFlag: 24576 }, { iBitRate: 14000, iCompatibleFlag: 0 },
    { iBitRate: 4200, iCompatibleFlag: 24576 }, { iBitRate: 0 }, { iBitRate: 4000 }, { iBitRate: 2000 }, { iBitRate: 500 },
  ]
  const twoK = [{ iBitRate: 0 }, { iBitRate: 14100, iCompatibleFlag: 16384 }, { iBitRate: 14000 }, { iBitRate: 8000 }, { iBitRate: 4000 }]
  const plain = [{ iBitRate: 0 }, { iBitRate: 8000 }, { iBitRate: 4000 }, { iBitRate: 2000 }]
  assert.equal(selectBitrate(esports, 0), 20000, '最高画质取 4K')
  assert.equal(selectBitrate(esports, 14000), 14000)
  assert.equal(selectBitrate(esports, 4000), 4000, 'HDR 4200 不算')
  assert.equal(selectBitrate(twoK, 0), 14000)
  assert.equal(selectBitrate(twoK, 20000), 14000, '没有 4K 回落 2K')
  assert.equal(selectBitrate(plain, 0), 0, '没有 2K/4K 就是原画')
  assert.equal(selectBitrate(plain, 20000), 0, '要 4K 但没有：原画，不掉到 8M')
}

// 未开播与不存在的房间分开报
{
  const offlinePage = profile => `<script>var TT_PROFILE_INFO = ${JSON.stringify(profile)};</script>
<script>var hyPlayerConfig = { stream: ${JSON.stringify({ data: [], vMultiStreamInfo: [] })} };</script>`
  assert.throws(() => parseRoomPage(offlinePage({ nick: '离线主播', avatar: 'http://img.example/a.jpg', profileRoom: 520520 }), 'saonan'),
    error => error.name === 'HuyaOfflineError' && error.room.roomId === '520520')
  assert.throws(() => parseRoomPage(offlinePage({ nick: '', avatar: '', profileRoom: 0 }), '17091'),
    error => error.name === 'HuyaRoomMissingError' && /17091 不存在/.test(error.message))
}

// 官网 H5 签名算法固定样本
{
  const room = parseRoomPage(playerHtml, '660101')
  const signed = new URL(signHlsUrl(room.streams[0], room.presenterUid, 2000, 1700000000000))
  assert.equal(signed.protocol, 'https:')
  assert.equal(signed.pathname, '/src/abc.m3u8')
  assert.equal(signed.searchParams.get('wsSecret'), '40f4876dcefaa5d837caaf0e35f06997')
  assert.equal(signed.searchParams.get('seqid'), '1700000000000')
  assert.equal(signed.searchParams.get('ratio'), '2000')
  assert.equal(signed.searchParams.get('u'), '123456')
  assert.equal(signed.searchParams.get('t'), '100')
  assert.equal(signed.searchParams.get('fm'), null, 'fm 模板不能泄漏到最终播放地址')
  assert.throws(() => signHlsUrl({ ...room.streams[0], sHlsUrl: 'https://example.com/src' }, room.presenterUid, 2000, 1700000000000), /官方域名/)
}

// 播放时才签名、取回清单，清单随结果交回给本机清单直出；?quality= 按频道覆盖画质
{
  clearResolveCache()
  const upstream = fakeHuya(playerHtml)
  const resolved = await resolveRoom('huya-660101', { now: 1700000000000, config, fetchImpl: upstream.fetchImpl })
  assert.match(resolved.url, /^https:\/\/al\.hls\.huya\.com\/src\/abc\.m3u8\?/)
  assert.equal(resolved.relayHls, true)
  assert.equal(resolved.proxyHls, undefined, '标准版只转清单，分片由播放器直连')
  assert.equal(resolved.manifestText, manifest, '清单随结果交回，不必再取一次')
  assert.equal(resolved.manifestUrl, resolved.url)
  assert.match(upstream.hits.pageHeaders['User-Agent'], /Chrome/, '房间页用浏览器标识取')
  assert.equal(upstream.hits.pageHeaders.Referer, 'https://www.huya.com/')
  assert.equal(upstream.hits.segment.AL, 1, '新选中的线路先探一片分片')
  const again = await resolveRoom('huya-660101', { now: 1700000005000, config, fetchImpl: upstream.fetchImpl })
  assert.equal(again.url, resolved.url, '60 秒内复用同一签名地址')
  assert.equal(upstream.hits.page, 1, '房间页 60 秒内只取一次')
  assert.equal(upstream.hits.manifest.AL, 2, '每次播放请求都重新取清单')
  const best = await resolveRoom('huya-660101', { now: 1700000006000, config, query: { quality: '0' }, fetchImpl: upstream.fetchImpl })
  assert.equal(new URL(best.url).searchParams.get('ratio'), null, '?quality=0 取原画（这个房间没有 2K、4K）')
  assert.match(best.desc, /原画地址获取成功/)
}

// 默认优先 HS，即使官网页面把它排在最后。
{
  clearResolveCache()
  const upstream = fakeHuya(threeLineHtml)
  const result = await resolveRoom('huya-660101', { now: 1700000000000, config, fetchImpl: upstream.fetchImpl })
  assert.match(result.url, /^https:\/\/hs\.hls\.huya\.com\//)
  assert.deepEqual(upstream.hits.manifest, { HS: 1 })
  assert.deepEqual(upstream.hits.segment, { HS: 1 })
}

// 首选线路清单被拒换下一条，分片被拒的线路同样跳过，被拒线路 5 分钟内不再碰
{
  clearResolveCache()
  const upstream = fakeHuya(threeLineHtml, { HS: { manifest: 403 }, AL: { segment: 403 } })
  const first = await resolveRoom('huya-660101', { now: 1700000000000, config, fetchImpl: upstream.fetchImpl })
  assert.match(first.url, /^https:\/\/tx\.hls\.huya\.com\/src\/abc\.m3u8\?/, 'HS 清单 403、AL 分片 403，落到 TX')
  assert.match(first.desc, /TX 线路/)
  assert.deepEqual(upstream.hits.manifest, { HS: 1, AL: 1, TX: 1 })
  assert.deepEqual(upstream.hits.segment, { AL: 1, TX: 1 })
  const second = await resolveRoom('huya-660101', { now: 1700000004000, config, fetchImpl: upstream.fetchImpl })
  assert.equal(second.url, first.url)
  assert.deepEqual(upstream.hits.manifest, { HS: 1, AL: 1, TX: 2 }, '冷却中的线路不再重试，直接用上次能播的')
}

// 全部线路被拒：回失败，10 秒内不替播放器重试上游，连败后间隔翻倍
{
  clearResolveCache()
  const upstream = fakeHuya(threeLineHtml, { AL: { manifest: 403 }, TX: { manifest: 403 }, HS: { manifest: 403 } })
  const failed = await resolveRoom('huya-660101', { now: 1700000000000, config, fetchImpl: upstream.fetchImpl })
  assert.equal(failed.url, '')
  assert.match(failed.desc, /所有线路都不可用.*AL 线路清单 HTTP 403/)
  await resolveRoom('huya-660101', { now: 1700000003000, config, fetchImpl: upstream.fetchImpl })
  assert.deepEqual(upstream.hits.manifest, { AL: 1, TX: 1, HS: 1 }, '10 秒内连环重试不打上游')
  await resolveRoom('huya-660101', { now: 1700000012000, config, fetchImpl: upstream.fetchImpl })
  assert.deepEqual(upstream.hits.manifest, { AL: 2, TX: 2, HS: 2 }, '10 秒后全部线路再试一轮')
  await resolveRoom('huya-660101', { now: 1700000012000 + 15 * 1000, config, fetchImpl: upstream.fetchImpl })
  assert.deepEqual(upstream.hits.manifest, { AL: 2, TX: 2, HS: 2 }, '连续第二次全线失败后间隔翻倍到 20 秒')
}

// 签名地址一直复用；到期的签名被拒先重签一次，没到期的被拒直接换线，主播重开才签新的
{
  clearResolveCache()
  // 测试房间页的 wsTime 是 0x6553f100 = t0：签名在 t0 到期
  const withWsTime = hex => threeLineHtml.replaceAll('6553f100', hex)
  const t0 = 1700000000000 - 10 * 60 * 1000
  const upstream = fakeHuya(withWsTime('6553f100'))
  const seqidOf = url => new URL(url).searchParams.get('seqid')
  const first = await resolveRoom('huya-660101', { now: t0, config, fetchImpl: upstream.fetchImpl })
  assert.match(first.url, /^https:\/\/hs\.hls\.huya\.com\//)
  for (const minute of [1, 2, 3, 4]) {
    const again = await resolveRoom('huya-660101', { now: t0 + minute * 61 * 1000, config, fetchImpl: upstream.fetchImpl })
    assert.equal(again.url, first.url, `第 ${minute} 次刷新房间页后签名地址不变`)
  }
  upstream.html = withWsTime((0x6553f100 + 600).toString(16))
  upstream.rules.HS = { manifest: [403, 200] }
  const resigned = await resolveRoom('huya-660101', { now: t0 + 10 * 60 * 1000 + 5000, config, fetchImpl: upstream.fetchImpl })
  assert.match(resigned.url, /^https:\/\/hs\.hls\.huya\.com\//, '重签后仍是 HS 线路')
  assert.notEqual(seqidOf(resigned.url), seqidOf(first.url), '重签换了 seqid')
  assert.equal(upstream.hits.manifest.AL, undefined, '没有去碰别的线路')
  upstream.rules.HS = { manifest: 403 }
  const switched = await resolveRoom('huya-660101', { now: t0 + 12 * 60 * 1000, config, fetchImpl: upstream.fetchImpl })
  assert.match(switched.url, /^https:\/\/al\.hls\.huya\.com\//, 'HS 没到期的签名被拒，换到 AL')
  upstream.html = upstream.html.replaceAll('"sStreamName":"abc"', '"sStreamName":"abd"')
  const restarted = await resolveRoom('huya-660101', { now: t0 + 13 * 60 * 1000, config, fetchImpl: upstream.fetchImpl })
  assert.match(restarted.url, /^https:\/\/al\.hls\.huya\.com\/src\/abd\.m3u8\?/, '新流名签新地址')
}

// 线路排序与分片地址
{
  const lines = [{ cdn: 'AL' }, { cdn: 'TX' }, { cdn: 'HS' }]
  assert.deepEqual(orderLines(lines, 'HS', new Map(), 0).map(line => line.cdn), ['HS', 'AL', 'TX'])
  assert.deepEqual(orderLines(lines, '', new Map([['AL', 10]]), 5).map(line => line.cdn), ['TX', 'HS'])
  assert.deepEqual(orderLines(lines, '', new Map([['AL', 10], ['TX', 10], ['HS', 10]]), 5).map(line => line.cdn), ['AL', 'TX', 'HS'], '全在冷却时退回全部')
  assert.equal(lastSegmentUrl(manifest, 'https://al.hls.huya.com/src/abc.m3u8?a=1'), 'https://al.hls.huya.com/src/abc_2000-2.ts?x=1')
  assert.equal(lastSegmentUrl('#EXTM3U\n', 'https://al.hls.huya.com/src/abc.m3u8'), '')
}

// 引用格式不对、房间页取不到：不抛，回中文原因
{
  clearResolveCache()
  assert.equal((await resolveRoom('huya-', { config })).desc, '虎牙房间引用格式错误')
  const down = await resolveRoom('huya-660101', { now: 1700000000000, config, fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }) })
  assert.equal(down.url, '')
  assert.equal(down.desc, 'HTTP 503')
}

console.log('虎牙标准版订阅：房间页解析、画质档位、签名、换线与重签检查通过')
