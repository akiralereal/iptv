#!/usr/bin/env node
/**
 * 自定义源「经网络代理转发」（订阅 / 直连卡片上的 useProxy，utils/customSourceProxy.js）。
 *
 * 本机起源站和 HTTP CONNECT 代理，频道地址用不存在的域名（cdn.example）——请求能到源站就说明确实走了代理。
 *
 * 不变量：
 *  - 用户添加的订阅、直连和网页抓取源支持这个开关；内置「精选频道」订阅除外；
 *  - 只改写公网 http(s) 频道；局域网地址、rtp/udp、FLV 照旧原样输出；
 *  - 引用按「源 + 台名 + 剥掉签名参数的地址」算：订阅换签名引用不变，播放时取最新地址；
 *  - 改写后的频道身份仍按原地址算（identity-url），用户的隐藏 / 改名 / 排序不丢；
 *  - 播放：有代理 → 经代理取清单、交全代理链路，请求头（UA / Referer）由服务器带上，回看参数接回原地址；
 *    没有代理 → 302 回原地址；不是 HLS → 302 回原地址，且不把整条直播流读进内存；经代理失败 → 502，不悄悄直连；
 *  - 拉订阅列表也经代理；失效检测按播放时的路子经代理探。
 *  - 后台网页播放（web 模式）：用户自己加的源里的公网 http(s) 频道，按原地址查得到引用；清单和分片一律由服务器转发，
 *    没勾开关的源服务器直连、勾了且代理生效的经代理；不是 HLS / 取不到 / 不在名单都回出错状态，不 302；
 *    播放器的请求不受这份名单影响；内置精选频道、局域网、非 HTTP、FLV 不在名单里。
 *  - 全代理版订阅（?relay=2，issue #271）：同一份名单里的频道写成 /proxy/cs-<hex>.m3u8，清单和分片都由服务器转发
 *    （勾了开关且代理生效的经代理，其余服务器直连，没代理也不 302）；不是 HLS 照旧 302；改名等按原地址生效；
 *    普通版、兼容版的地址不变，普通版里 cp- 入口的行为不变。
 *
 * 运行： node scripts/test-custom-source-proxy.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetch as directFetch } from 'undici'

const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-custom-proxy-'))
process.env.mdataDir = DATA_DIR
process.env.menableMigu = 'false'
process.env.menableBuiltInSources = 'false'
process.env.menableLogoCache = 'false'
process.env.mexternalLogoBase = ''
process.env.mexternalLogoIndex = ''
delete process.env.HTTPS_PROXY
delete process.env.https_proxy

const { reloadConfig } = await import('../config.js')
const cp = await import('../utils/customSourceProxy.js')
const { describeProxyFailure } = await import('../utils/outboundProxy.js')
const { default: externalSourceManager, ExternalSourceManager, BUILT_IN_SUBSCRIPTIONS, fetchAndParseM3u, parsePlaylistContent } = await import('../utils/externalSources.js')
const { startProbe, getProbeStatus } = await import('../utils/sourceProbe.js')
const { registerRefResolver, resolverFor, listModules } = await import('../extractors/registry.js')
const { channel, inlineResolvedManifest, firstVariantUrl } = await import('../utils/appUtils.js')
const { buildChannelId, parseInterfaceTxt } = await import('../utils/playlistConfig.js')

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }

// ---- 源站：按路径回清单 / 分片 / 裸流 / 403，记下每次请求带的头 ----
const seen = []
let topSession = 0
const rawStreams = new Set()
const PLAYLIST = [
  '#EXTM3U',
  '#EXTINF:-1 group-title="海外",代理台',
  '#EXTVLCOPT:http-referrer=http://ref.example/',
  '#EXTVLCOPT:http-user-agent=Own/1.0',
  'http://cdn.example/live/master.m3u8?id=1&token=T1',
  '#EXTINF:-1 group-title="海外",回看台',
  'http://cdn.example/live/media.m3u8',
  '#EXTINF:-1 group-title="海外",裸流台',
  'http://cdn.example/live/raw',
  '#EXTINF:-1 group-title="海外",拒绝台',
  'http://cdn.example/denied',
  '#EXTINF:-1 group-title="海外",FLV台',
  'http://cdn.example/live/a.flv',
  '#EXTINF:-1 group-title="本地",局域网台',
  'http://192.168.1.2:4022/udp/239.0.0.1:5000',
  '#EXTINF:-1 group-title="本地",组播台',
  'rtp://239.0.0.1:5000',
].join('\n')
const origin = http.createServer((req, res) => {
  seen.push({ host: req.headers.host, url: req.url, ua: req.headers['user-agent'], referer: req.headers.referer })
  const path = req.url.split('?')[0]
  if (path === '/sub.m3u') { res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' }); res.end(PLAYLIST); return }
  if (path === '/top/start.m3u8') { res.writeHead(302, { Location: '/top/master.m3u8' }); res.end(); return }
  if (path === '/top/master.m3u8') {
    topSession++
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
    res.end(`#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="audio.m3u8"\n` +
      [360, 540, 720, 1080].map(height => `#EXT-X-STREAM-INF:BANDWIDTH=${height * 5000},RESOLUTION=${height * 16 / 9}x${height},AUDIO="audio"\nsession-${topSession}/${height}.m3u8\n`).join(''))
    return
  }
  if (path === '/live/master.m3u8') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\nmedia.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n')
    return
  }
  if (path === '/live/media.m3u8') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
    res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:6,\nseg1.ts\n')
    return
  }
  if (path === '/live/seg1.ts') { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.end(Buffer.alloc(188, 0x47)); return }
  if (path === '/live/raw') {
    // 一条不停的 TS 裸流：解析时读到开头就该停，不能等它读完
    res.writeHead(200, { 'Content-Type': 'video/mp2t' })
    const timer = setInterval(() => res.write(Buffer.alloc(188 * 50, 0x47)), 5)
    rawStreams.add(timer)
    res.on('close', () => { clearInterval(timer); rawStreams.delete(timer) })
    return
  }
  if (path === '/denied') { res.writeHead(403); res.end('forbidden'); return }
  res.writeHead(404); res.end()
})
origin.listen(0, '127.0.0.1'); await once(origin, 'listening')

const connects = []
const proxy = http.createServer((req, res) => { res.writeHead(405).end() })
proxy.on('connect', (req, socket, head) => {
  connects.push(req.url)
  // Clash / mihomo 的做法：先答应隧道、再去连对方，连不上就直接断开（用户截图里的 UND_ERR_SOCKET）
  if (req.url.startsWith('unreachable.example:')) {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    setTimeout(() => socket.destroy(), 20)
    return
  }
  // 规矩的代理：连不上对方回 502（undici 把它包在三层 cause 里）
  if (req.url.startsWith('gateway.example:')) { socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); return }
  const upstream = net.connect(origin.address().port, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.write(head)
    upstream.pipe(socket).pipe(upstream)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
})
proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening')
writeFileSync(join(DATA_DIR, 'system-config.json'), JSON.stringify({ proxy: `http://127.0.0.1:${proxy.address().port}` }))
reloadConfig()

console.log('自定义源「经网络代理转发」测试')

try {
  await check('哪些地址改由服务器转发：公网 http(s)；局域网、非 HTTP、FLV 不改', () => {
    for (const url of ['http://cdn.example/a.m3u8', 'https://a.b.example/live?id=1', 'http://198.18.0.5/a.m3u8', 'http://[2001:db8::1]/a.m3u8']) {
      assert.equal(cp.proxiableUrl(url), true, url)
    }
    for (const url of ['http://192.168.1.2:4022/udp/x', 'http://10.0.0.1/a.m3u8', 'http://127.0.0.1/a.m3u8', 'http://[fd00::1]/a.m3u8',
      'http://nas.lan/a.m3u8', 'http://box.local/a.m3u8', 'http://router/a.m3u8', 'http://localhost:8080/a.m3u8',
      'rtp://239.0.0.1:5000', 'udp://@239.0.0.1:5000', 'rtmp://cdn.example/live/a', 'http://cdn.example/live/a.flv', 'not a url', '']) {
      assert.equal(cp.proxiableUrl(url), false, url)
    }
  })

  await check('引用：换签名不变，换源 / 换台 / 换路径就变；格式能被认领', () => {
    const a = cp.proxyRefFor('src1', '代理台', 'http://cdn.example/live/master.m3u8?id=1&token=T1')
    assert.match(a, /^cp-[0-9a-f]{16}$/)
    assert.equal(cp.claimsRef(a), true)
    assert.equal(cp.proxyRefFor('src1', '代理台', 'http://cdn.example/live/master.m3u8?id=1&token=T2'), a)
    assert.notEqual(cp.proxyRefFor('src2', '代理台', 'http://cdn.example/live/master.m3u8?id=1&token=T1'), a)
    assert.notEqual(cp.proxyRefFor('src1', '别的台', 'http://cdn.example/live/master.m3u8?id=1&token=T1'), a)
    assert.notEqual(cp.proxyRefFor('src1', '代理台', 'http://cdn.example/live/master.m3u8?id=2&token=T1'), a)
    for (const bad of ['cp-xyz', 'cp-0123456789abcdef0', '12345', 'overseas-dw', '']) assert.equal(cp.claimsRef(bad), false, bad)
  })

  await check('请求头：#EXTVLCOPT 换成回源请求头，函数形态（User-Agent 才会原样发出）', () => {
    const headers = cp.upstreamHeadersOf(['http-user-agent=Own/1.0', 'http-referrer=http://ref.example/', 'network-caching=1000'])
    assert.equal(typeof headers, 'function')
    assert.deepEqual(headers('http://x/'), { 'User-Agent': 'Own/1.0', Referer: 'http://ref.example/' })
    assert.equal(cp.upstreamHeadersOf(['network-caching=1000']), undefined)
    assert.equal(cp.upstreamHeadersOf(undefined), undefined)
  })

  // ---- 管理器：订阅经代理拉、频道带引用 ----
  const LISTS = 'http://lists.example/sub.m3u'
  const builtIn = BUILT_IN_SUBSCRIPTIONS[0]
  writeFileSync(join(DATA_DIR, 'external-sources.json'), JSON.stringify({
    enabled: true, includeInPlaylists: true, updateOnStartup: true,
    seededBuiltInUrls: BUILT_IN_SUBSCRIPTIONS.map(s => s.subscriptionUrl),
    seededDefaultSubscriptions: ['https://raw.githubusercontent.com/akiralereal/iptv/main/from-the-web/from-the-web.m3u'],
    retiredBuiltInsV1: true,
    sources: [
      { id: 'sub00001', name: '海外订阅', mode: 'subscription', enabled: true, useProxy: true, subscriptionUrl: LISTS },
      { id: 'sub00002', name: '没勾的订阅', mode: 'subscription', enabled: true, subscriptionUrl: LISTS,
        parsedChannels: [{ name: '直连台', group: '海外', logo: '', url: 'http://cdn.example/live/media.m3u8' }] },
      { id: 'dir00001', name: '直连台A', group: '海外', mode: 'direct', enabled: true, useProxy: true, m3u8Url: 'http://cdn.example/live/media.m3u8?sign=a' },
      { id: 'fet00001', name: '抓取台', group: '海外', mode: 'fetch', enabled: true, useProxy: true, webUrl: 'http://page.example/', m3u8Url: 'http://cdn.example/live/fetch.m3u8' },
      { ...builtIn, id: 'bi000001', useProxy: true, parsedChannels: [{ name: '精选台', group: '海外', logo: '', url: 'http://cdn.example/live/featured.m3u8' }] },
    ],
  }))
  const mgr = new ExternalSourceManager()
  const channelsByName = () => Object.fromEntries(mgr.getValidChannels().flatMap(g => g.dataList).map(c => [c.name, c]))

  await check('拉订阅：勾了开关就经网络代理拉列表', async () => {
    const r = await mgr.updateSubscriptionSource(0)
    assert.equal(r.success, true, r.message)
    assert.ok(connects.includes('lists.example:80'), `代理没收到拉列表的 CONNECT：${connects}`)
    assert.equal(mgr.sources.sources[0].parsedChannels.length, 7)
  })

  await check('频道引用：公网 http(s) 才带；网页抓取带稳定入口，未勾选和内置精选频道不带', () => {
    const ch = channelsByName()
    for (const name of ['代理台', '回看台', '裸流台', '拒绝台', '直连台A', '抓取台']) assert.ok(cp.claimsRef(ch[name].proxyRef), name)
    for (const name of ['FLV台', '局域网台', '组播台', '直连台']) assert.equal(ch[name].proxyRef, undefined, name)
    const web = ch['抓取台']
    assert.equal(web.requireProxy, true)
    assert.equal(web.proxyRef, cp.proxyRefFor('fet00001', web.name, 'http://page.example/'))
    assert.equal(mgr.radioSource('cr-' + web.proxyRef.slice(3)).url, web.url)
    // 内置精选频道：开关不生效（它没有卡片，内置的出站不让用户改）
    if (ch['精选台']) assert.equal(ch['精选台'].proxyRef, undefined)
    // 原地址照旧留在 url 上：去重、身份、失效检测都还按它
    assert.equal(ch['代理台'].url, 'http://cdn.example/live/master.m3u8?id=1&token=T1')
    assert.deepEqual(mgr.proxiedChannels().map(c => c.name).sort(), ['代理台', '回看台', '拒绝台', '直连台A', '抓取台', '裸流台'].sort())
    assert.equal(mgr.proxiedChannels().find(c => c.name === '代理台').sourceName, '海外订阅')
  })

  await check('频道身份：本机入口带 identity-url 时，与改写前的原地址算出同一个频道 ID', () => {
    const c = channelsByName()['代理台']
    writeFileSync(join(DATA_DIR, 'interface.txt'), [
      '#EXTM3U',
      `#EXTINF:-1 tvg-id="代理台" tvg-name="代理台" tvg-logo="" identity-url="${encodeURIComponent(c.url)}" group-title="海外",代理台`,
      `\${replace}/proxy/${c.proxyRef}.m3u8`,
      '',
    ].join('\n'))
    const parsed = parseInterfaceTxt().flatMap(g => g.channels)
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].id, buildChannelId({ groupName: '海外', channelName: '代理台', tvgName: '代理台', url: c.url }))
    assert.equal(parsed[0].url, `\${replace}/proxy/${c.proxyRef}.m3u8`)
  })

  // ---- 播放解析 ----
  let proxyOn = true
  let directCalls = 0
  const localBase = `http://127.0.0.1:${origin.address().port}`
  const logs = []
  const resolver = cp.createCustomProxyResolver({
    getChannels: () => mgr.proxiedChannels(),
    getWebChannels: () => mgr.webPlaybackChannels(),
    getVersion: () => mgr.revision,
    proxyEnabled: () => proxyOn,
    directFetchImpl: (url, options) => {
      directCalls++
      return directFetch(url.replace('http://cdn.example', localBase), options)
    },
    log: line => logs.push(line),
  })
  const refOf = name => channelsByName()[name].proxyRef

  await check('有代理：经代理取主清单，交全代理链路；UA / Referer 由服务器带上', async () => {
    connects.length = 0
    seen.length = 0
    const r = await resolver.resolve(refOf('代理台'), { query: {} })
    assert.equal(r.proxyHls, true, r.desc)
    assert.match(r.manifestText, /#EXT-X-STREAM-INF:BANDWIDTH=4000000/)
    assert.equal(r.manifestUrl, 'http://cdn.example/live/master.m3u8?id=1&token=T1')
    assert.ok(seen.some(hit => hit.host === 'cdn.example'), '源站没收到经代理的请求')
    const hit = seen.find(s => s.url.startsWith('/live/master.m3u8'))
    assert.equal(hit.ua, 'Own/1.0')
    assert.equal(hit.referer, 'http://ref.example/')
    // 子清单、分片同样经代理、带同一套请求头
    const media = await resolver.fetchProxyMedia(refOf('代理台'), {}, 'http://cdn.example/live/media.m3u8', { upstreamHeaders: r.upstreamHeaders })
    assert.equal(media.status, 200)
    assert.match(await media.text(), /seg1\.ts/)
    assert.equal(seen.at(-1).ua, 'Own/1.0')
  })

  await check('回看参数接回原地址（原地址不带 ? 时用 ?，带了用 &）', async () => {
    seen.length = 0
    const r = await resolver.resolve(refOf('回看台'), { query: { playseek: '20261108120000-20261108130000' } })
    assert.equal(r.proxyHls, true, r.desc)
    assert.equal(seen.at(-1).url, '/live/media.m3u8?playseek=20261108120000-20261108130000')
    await resolver.resolve(refOf('代理台'), { query: { playseek: 'a-b' } })
    assert.equal(seen.at(-1).url, '/live/master.m3u8?id=1&token=T1&playseek=a-b')
  })

  await check('不是 HLS：302 回原地址交给播放器，读到开头就停', async () => {
    const started = Date.now()
    const r = await resolver.resolve(refOf('裸流台'), { query: {} })
    assert.equal(r.url, 'http://cdn.example/live/raw')
    assert.equal(r.proxyHls, undefined)
    // app.js 据此直接 302，不再由服务器去取一遍（那样会把裸流读满 10 秒才回）
    assert.equal(r.directRedirect, 'not-hls')
    assert.ok(Date.now() - started < 3000, '没在开头停下')
    assert.ok(logs.some(line => /不是 HLS/.test(line)))
  })

  await check('经代理失败：502，不悄悄直连；同一原因不刷屏', async () => {
    logs.length = 0
    const r = await resolver.resolve(refOf('拒绝台'), { query: {} })
    assert.equal(r.url, '')
    assert.equal(r.status, 502)
    assert.equal(r.silent, true)
    assert.match(r.desc, /HTTP 403/)
    await resolver.resolve(refOf('拒绝台'), { query: {} })
    assert.equal(logs.length, 1, logs.join('\n'))
  })

  await check('经代理失败的原因翻成中文：代理接通后被断开、代理回 502；拉订阅失败同样翻', async () => {
    const entries = [
      { ref: 'cp-00000000000000a1', name: 'CCTV1', url: 'http://unreachable.example/live.m3u8', sourceName: '联通', useProxy: true },
      { ref: 'cp-00000000000000a2', name: 'CCTV2', url: 'http://gateway.example/live.m3u8', sourceName: '联通', useProxy: true },
    ]
    const lines = []
    const r2 = cp.createCustomProxyResolver({ getChannels: () => entries, getVersion: () => 1, proxyEnabled: () => true, log: l => lines.push(l) })
    const cut = await r2.resolve('cp-00000000000000a1', { query: {} })
    assert.equal(cut.status, 502)
    assert.match(cut.desc, /^联通「CCTV1」 经网络代理取播放地址失败：代理已接通，往对方站点的连接被断开（UND_ERR_SOCKET）。从代理出去连不上这个地址：/)
    assert.match(cut.desc, /不用勾「经网络代理转发」/)
    const gw = await r2.resolve('cp-00000000000000a2', { query: {} })
    assert.equal(gw.status, 502)
    assert.match(gw.desc, /经网络代理取播放地址失败：代理已接通，但它连不上对方站点（代理回 HTTP 502）。从代理出去/)
    assert.doesNotMatch(gw.desc, /fetch failed|Request was cancelled/)
    assert.ok(lines.some(l => /unreachable\.example/.test(l) && /代理已接通/.test(l)), lines.join('\n'))
    // 拉订阅经代理失败：卡片和日志上也是这句话，不是错误码
    await assert.rejects(
      () => fetchAndParseM3u('http://unreachable.example/sub.m3u', { fetchImpl: cp.customSourceFetch }),
      error => /代理已接通，往对方站点的连接被断开/.test(error.message),
    )
    // 认不出是哪一段的（没走代理、或别的错）照旧给原始原因
    assert.deepEqual(describeProxyFailure(new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }), ''),
      { stage: '', message: 'UND_ERR_SOCKET other side closed' })
  })

  await check('没有生效代理：302 回原地址（和没勾时一样），不发请求', async () => {
    proxyOn = false
    seen.length = 0
    const r = await resolver.resolve(refOf('代理台'), { query: {} })
    assert.equal(r.url, 'http://cdn.example/live/master.m3u8?id=1&token=T1')
    assert.equal(r.proxyHls, undefined)
    // app.js 据此直接 302：入口在 /proxy/ 下也不能改由服务器直连取清单、转发分片
    assert.equal(r.directRedirect, 'no-proxy')
    assert.equal(seen.length, 0)
    proxyOn = true
  })

  await check('订阅换了签名：引用不变，播放取最新地址', async () => {
    const ref = refOf('代理台')
    const src = mgr.sources.sources[0]
    src.parsedChannels = src.parsedChannels.map(c => c.name === '代理台' ? { ...c, url: c.url.replace('token=T1', 'token=T2') } : c)
    mgr.saveSources()
    assert.equal(refOf('代理台'), ref)
    seen.length = 0
    await resolver.resolve(ref, { query: {} })
    assert.equal(seen.at(-1).url, '/live/master.m3u8?id=1&token=T2')
  })

  await check('关掉开关：旧引用 404，提示刷新订阅', async () => {
    const ref = refOf('直连台A')
    mgr.sources.sources[2].useProxy = false
    mgr.saveSources()
    const r = await resolver.resolve(ref, { query: {} })
    assert.equal(r.status, 404)
    assert.match(r.desc, /刷新订阅/)
    assert.equal(channelsByName()['直连台A'].proxyRef, undefined)
  })

  await check('挂到 resolverFor：模块都不认的 cp- 引用归它，走 channel() 外壳得到全代理结果', async () => {
    registerRefResolver(resolver)
    const ref = refOf('代理台')
    assert.equal(resolverFor(ref), resolver)
    assert.notEqual(resolverFor('12345'), resolver, '咪咕的纯数字仍归咪咕')
    const result = await channel(`/${ref}`, '', '', { key: 't', tag: 't' }, {})
    assert.equal(result.code, 302, result.desc)
    assert.equal(result.proxyHls, true)
    assert.match(result.manifestText, /#EXTM3U/)
    assert.equal(typeof result.upstreamHeaders, 'function')
    assert.equal(result.directRedirect, '')
    // 没有代理：外壳把 directRedirect 带给 app.js，回看参数也接回原地址
    proxyOn = false
    const direct = await channel(`/${ref}?playseek=a-b`, '', '', { key: 't', tag: 't' }, {})
    proxyOn = true
    assert.equal(direct.code, 302, direct.desc)
    assert.equal(direct.directRedirect, 'no-proxy')
    assert.equal(direct.proxyHls, false)
    assert.equal(direct.playURL, 'http://cdn.example/live/master.m3u8?id=1&token=T2&playseek=a-b')
  })

  // ---- 后台网页播放（web 模式）：此时 直连台A 已关掉开关，没勾的订阅本来就没有引用 ----
  const webByName = () => Object.fromEntries(mgr.webPlaybackChannels().map(c => [`${c.sourceName}/${c.name}`, c]))
  const DIRECT_A = 'http://cdn.example/live/media.m3u8?sign=a'

  await check('网页播放名单：用户自己加的源里的公网 http(s) 频道都在，引用与开关无关；局域网 / 非 HTTP / FLV 不在，精选频道保留可编辑', () => {
    const web = webByName()
    for (const name of ['海外订阅/代理台', '海外订阅/回看台', '海外订阅/裸流台', '海外订阅/拒绝台', '没勾的订阅/直连台', '直连台A/直连台A', '抓取台/抓取台']) {
      assert.ok(web[name] && cp.claimsRef(web[name].ref), name)
    }
    const names = mgr.webPlaybackChannels().map(c => c.name)
    for (const name of ['FLV台', '局域网台', '组播台']) assert.ok(!names.includes(name), name)
    // 上游 v5.6.0 把内置精选从「不可编辑」改成普通订阅；本地保留可编辑行为，
    // 因此精选频道仍出现在网页播放/编辑名单里（上游原版断言在 v5.6.0 自身也已失效）。
    assert.ok(names.includes('精选台'), '精选频道仍可在网页端编辑')
    // 改写过入口的沿用原引用；没改写的按同一算法现算（以后勾上开关，引用不变）
    assert.equal(web['海外订阅/代理台'].ref, refOf('代理台'))
    assert.equal(web['海外订阅/代理台'].useProxy, true)
    assert.equal(web['直连台A/直连台A'].ref, cp.proxyRefFor('dir00001', '直连台A', DIRECT_A))
    assert.equal(web['直连台A/直连台A'].useProxy, false)
    assert.equal(web['抓取台/抓取台'].ref, cp.proxyRefFor('fet00001', '抓取台', 'http://page.example/'))
    // 名单不改订阅里写的地址：没勾的频道照旧没有 proxyRef
    assert.equal(channelsByName()['直连台A'].proxyRef, undefined)
    assert.ok(!mgr.proxiedChannels().some(c => c.name === '直连台A'))
  })

  await check('网页播放：按原地址查引用，只认名单里的地址', () => {
    const ref = webByName()['直连台A/直连台A'].ref
    assert.equal(resolver.webRefFor(DIRECT_A), ref)
    assert.equal(resolver.webRefFor('HTTP://CDN.EXAMPLE/live/media.m3u8?sign=a'), ref, '主机名大小写不同也对得上')
    assert.equal(resolver.webRefFor(` ${DIRECT_A} `), ref)
    // 两个源列了同一个地址：取先出现的
    assert.equal(resolver.webRefFor('http://cdn.example/live/media.m3u8'), webByName()['海外订阅/回看台'].ref)
    for (const url of ['http://evil.example/any.m3u8', 'http://192.168.1.1/admin', 'http://192.168.1.2:4022/udp/239.0.0.1:5000',
      'http://cdn.example/live/a.flv', 'rtp://239.0.0.1:5000', 'file:///etc/passwd', 'not a url', '', null]) {
      assert.equal(resolver.webRefFor(url), '', String(url))
    }
  })

  await check('网页播放：没勾开关的源由服务器直连取清单，交全代理链路；播放器的请求不受影响', async () => {
    const ref = webByName()['直连台A/直连台A'].ref
    connects.length = 0
    seen.length = 0
    const before = directCalls
    const r = await resolver.resolve(ref, { query: {}, web: true })
    assert.equal(r.proxyHls, true, r.desc)
    assert.equal(r.relayHls, undefined)
    assert.equal(r.directRedirect, undefined)
    assert.match(r.manifestText, /seg1\.ts/)
    // 测试里的直连替身把 cdn.example 换成了本机源站，清单地址跟着是本机的
    assert.equal(r.manifestUrl, `${localBase}/live/media.m3u8?sign=a`)
    assert.equal(directCalls, before + 1)
    assert.equal(connects.length, 0, '没勾开关的源不能擅自走已配置的网络代理')
    // 分片也由服务器直连去取（引用只在网页名单里）
    const seg = await resolver.fetchProxyMedia(ref, {}, 'http://cdn.example/live/seg1.ts', {})
    assert.equal(seg.status, 200)
    await seg.body.cancel()
    assert.equal(directCalls, before + 2)
    assert.equal(connects.length, 0)
    // 播放器拿这个引用来问（旧订阅里的入口）：照旧 404 提示刷新订阅，不被网页名单接住
    const player = await resolver.resolve(ref, { query: {} })
    assert.equal(player.status, 404)
    assert.match(player.desc, /刷新订阅/)
    // channel() 外壳把 web 带给解析者
    const shell = await channel(`/${ref}`, '', '', { key: 'w', tag: 'w' }, { web: true })
    assert.equal(shell.code, 302, shell.desc)
    assert.equal(shell.proxyHls, true)
    assert.ok(inlineResolvedManifest(shell).includes(`${localBase}/live/seg1.ts`), '相对分片按清单地址展开')
    assert.equal((await channel(`/${ref}`, '', '', { key: 'w', tag: 'w' }, {})).code, 404)
  })

  await check('网页播放：勾了开关且代理生效的经代理；代理没生效也由服务器转发，不 302', async () => {
    const ref = refOf('代理台')
    seen.length = 0
    const before = directCalls
    const r = await resolver.resolve(ref, { query: {}, web: true })
    assert.equal(r.proxyHls, true, r.desc)
    assert.ok(seen.some(hit => hit.host === 'cdn.example'), '勾了开关的源网页播放也要经代理')
    assert.equal(directCalls, before)
    assert.equal(seen.find(s => s.url.startsWith('/live/master.m3u8')).ua, 'Own/1.0', '请求头照样由服务器带上')
    proxyOn = false
    const direct = await resolver.resolve(ref, { query: {}, web: true })
    proxyOn = true
    assert.equal(direct.proxyHls, true, direct.desc)
    assert.equal(direct.directRedirect, undefined)
    assert.equal(directCalls, before + 1)
  })

  await check('网页播放：不是 HLS / 服务器取不到 / 不在名单，都回出错状态让页面退回浏览器直连', async () => {
    const web = webByName()
    const started = Date.now()
    logs.length = 0
    const raw = await resolver.resolve(web['海外订阅/裸流台'].ref, { query: {}, web: true })
    assert.equal(raw.url, '')
    assert.equal(raw.status, 404)
    assert.equal(raw.directRedirect, undefined, '跨域 302 浏览器读不到，不能跳回原地址')
    assert.match(raw.desc, /不是 HLS/)
    assert.ok(Date.now() - started < 3000, '没在开头停下')
    assert.equal(logs.length, 0, 'MP4、裸流本来就该浏览器直接播，不打日志')
    const missing = await resolver.resolve(web['抓取台/抓取台'].ref, { query: {}, web: true })
    assert.equal(missing.status, 502)
    assert.equal(missing.silent, true)
    assert.match(missing.desc, /^自定义源「抓取台」 经网络代理取播放地址失败：对方回 HTTP 404$/)
    const denied = await resolver.resolve(web['海外订阅/拒绝台'].ref, { query: {}, web: true })
    assert.equal(denied.status, 502)
    assert.match(denied.desc, /经网络代理取播放地址失败.*HTTP 403/)
    const unknown = await resolver.resolve('cp-00000000000000ff', { query: {}, web: true })
    assert.equal(unknown.status, 404)
    assert.match(unknown.desc, /不在已启用的自定义源里/)
  })

  // ---- 全代理版订阅（?relay=2，issue #271）的 cs- 入口 ----
  await check('全代理版 cs-：没勾开关的源由服务器直连取清单、转发分片，不擅自走网络代理', async () => {
    const ref = webByName()['没勾的订阅/直连台'].ref
    const relayRef = cp.serverRelayRef(ref)
    assert.match(relayRef, /^cs-[0-9a-f]{16}$/)
    assert.equal(relayRef.slice(3), ref.slice(3))
    assert.equal(cp.claimsRef(relayRef), true)
    assert.equal(resolverFor(relayRef), resolver)
    connects.length = 0
    const before = directCalls
    const r = await resolver.resolve(relayRef, { query: {} })
    assert.equal(r.proxyHls, true, r.desc)
    assert.equal(r.relayHls, undefined)
    assert.equal(r.directRedirect, undefined)
    assert.match(r.desc, /全代理版由服务器转发/)
    assert.match(r.manifestText, /seg1\.ts/)
    assert.equal(directCalls, before + 1)
    // 分片经 app.js 按入口引用（cs-）回来取，同样服务器直连
    const seg = await resolver.fetchProxyMedia(relayRef, {}, 'http://cdn.example/live/seg1.ts', {})
    assert.equal(seg.status, 200)
    await seg.body.cancel()
    assert.equal(directCalls, before + 2)
    assert.equal(connects.length, 0, '没勾开关的源不能擅自走已配置的网络代理')
    // 普通订阅从没写过这个频道的 cp- 入口：拿 cp- 来问照旧 404，不被全代理名单接住
    assert.equal((await resolver.resolve(ref, { query: {} })).status, 404)
    // channel() 外壳：app.js 剥掉 /proxy/ 和 .m3u8 后交来 /cs-…
    const shell = await channel(`/${relayRef}`, '', '', { key: 'r', tag: 'r' }, {})
    assert.equal(shell.code, 302, shell.desc)
    assert.equal(shell.proxyHls, true)
    assert.equal(shell.directRedirect, '')
  })

  await check('全代理版 cs-：勾了开关且代理生效的经代理；代理没生效时服务器直连转发，不像普通版那样 302', async () => {
    const ref = refOf('代理台')
    const relayRef = cp.serverRelayRef(ref)
    seen.length = 0
    const before = directCalls
    const viaProxy = await resolver.resolve(relayRef, { query: {} })
    assert.equal(viaProxy.proxyHls, true, viaProxy.desc)
    assert.match(viaProxy.desc, /经网络代理转发/)
    assert.ok(seen.some(hit => hit.host === 'cdn.example'), '代理生效时 cs- 也要经代理')
    assert.equal(seen.find(s => s.url.startsWith('/live/master.m3u8')).ua, 'Own/1.0', '请求头由服务器带上')
    assert.equal(directCalls, before)
    proxyOn = false
    try {
      const direct = await resolver.resolve(relayRef, { query: {} })
      assert.equal(direct.proxyHls, true, direct.desc)
      assert.equal(direct.directRedirect, undefined)
      assert.equal(directCalls, before + 1)
      // 普通版订阅里的 cp- 入口：没代理照旧 302 回原地址
      assert.equal((await resolver.resolve(ref, { query: {} })).directRedirect, 'no-proxy')
    } finally {
      proxyOn = true
    }
  })

  await check('全代理版 cs-：回看参数接回原地址；不是 HLS 302 回原地址；取不到 502；不在名单 404', async () => {
    const web = webByName()
    const catchup = await resolver.resolve(cp.serverRelayRef(web['海外订阅/回看台'].ref), { query: { playseek: '1-2' } })
    assert.equal(catchup.proxyHls, true, catchup.desc)
    assert.equal(catchup.manifestUrl, 'http://cdn.example/live/media.m3u8?playseek=1-2')
    const raw = await resolver.resolve(cp.serverRelayRef(web['海外订阅/裸流台'].ref), { query: {} })
    assert.equal(raw.directRedirect, 'not-hls')
    assert.equal(raw.url, 'http://cdn.example/live/raw')
    proxyOn = false
    try {
      const denied = await resolver.resolve(cp.serverRelayRef(web['海外订阅/拒绝台'].ref), { query: {} })
      assert.equal(denied.status, 502)
      assert.equal(denied.url, '')
      assert.match(denied.desc, /由服务器取播放地址失败.*HTTP 403/)
    } finally {
      proxyOn = true
    }
    const unknown = await resolver.resolve('cs-00000000000000ff', { query: {} })
    assert.equal(unknown.status, 404)
    assert.match(unknown.desc, /刷新订阅/)
    for (const bad of ['cs-xyz', 'cs-0123456789abcdef0', 'cx-0123456789abcdef']) assert.equal(cp.claimsRef(bad), false, bad)
  })

  await check('全代理版改写名单：只认用户自己的源；内置精选频道、咪咕即使地址相同也不碰', () => {
    const SAME = 'http://cdn.example/live/media.m3u8'
    assert.equal(mgr.serverRelayChannelRef(['ext:sub00002'], '直连台', SAME), webByName()['没勾的订阅/直连台'].ref)
    // 台名对不上（写盘后被改过）时按地址找回同一路流
    assert.ok(cp.claimsRef(mgr.serverRelayChannelRef(['ext:sub00002'], '别的名字', SAME)))
    assert.equal(mgr.serverRelayChannelRef(['ext:bi000001'], '精选台', SAME), '', '内置精选频道不经服务器转发')
    assert.equal(mgr.serverRelayChannelRef(['migu'], '直连台', SAME), '')
    assert.equal(mgr.serverRelayChannelRef([], '直连台', SAME), '')
    assert.equal(mgr.serverRelayChannelRef(['ext:sub00001'], '局域网台', 'http://192.168.1.2:4022/udp/239.0.0.1:5000'), '')
    assert.equal(mgr.serverRelayChannelRef(['ext:sub00001'], 'FLV台', 'http://cdn.example/live/a.flv'), '')
  })

  await check('网页播放入口：app.js 排在 relay / 分片 / proxy 路由之前，只给站长密码', () => {
    const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8')
    const entry = app.indexOf('const webEntry = routeUrl.match(')
    assert.ok(entry > 0, 'app.js 必须有 /proxy/web.m3u8 入口')
    for (const later of ['const relayMatch = routeUrl.match(', 'const proxySegMatch = routeUrl.match(', 'const proxyMatch = routeUrl.match(']) {
      assert.ok(app.indexOf(later) > entry, `${later} 必须排在网页播放入口之后`)
    }
    assert.match(app.slice(entry, entry + 400), /passAuthed && !userAuthed/)
    assert.match(app, /getWebChannels: \(\) => externalSourceManager\.webPlaybackChannels\(\)/)
    assert.match(app, /web: webPlayback,/)
  })

  await check('回看模板：本机入口不带 ?，& 开头的改成 ? 开头，其余原样', () => {
    const ch = { name: 'x', catchup: 'append', catchupSource: '&playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}' }
    assert.equal(cp.catchupForProxyEntry(ch).catchupSource, '?playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}')
    assert.equal(ch.catchupSource.startsWith('&'), true, '不改原对象')
    const plain = { name: 'y', catchupSource: '?playseek=1' }
    assert.equal(cp.catchupForProxyEntry(plain), plain)
    const absolute = { name: 'z', catchup: 'default', catchupSource: 'http://cdn.example/tv?start=${start}' }
    assert.equal(cp.catchupForProxyEntry(absolute), absolute)
    assert.equal(cp.catchupForProxyEntry({ name: 'w' }).catchupSource, undefined)
  })

  await check('拉订阅：undici 的网络错误（TypeError: fetch failed）也按设的次数重试', async () => {
    let calls = 0
    const fetchImpl = async () => {
      calls++
      if (calls === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) })
      return new Response('#EXTM3U\n#EXTINF:-1,台\nhttp://cdn.example/a.m3u8\n')
    }
    const channels = await fetchAndParseM3u('http://lists.example/retry.m3u', { retries: 1, retryDelayMs: 1, fetchImpl })
    assert.equal(calls, 2)
    assert.equal(channels.length, 1)
    // 地址本身不合法的 TypeError 照旧不重试
    calls = 0
    const bad = async () => { calls++; throw new TypeError('Invalid URL') }
    await assert.rejects(() => fetchAndParseM3u('http://lists.example/bad.m3u', { retries: 2, retryDelayMs: 1, fetchImpl: bad }))
    assert.equal(calls, 1)
  })

  await check('失效检测：会由服务器转发的频道经代理探', async () => {
    // 隧道可能复用上一项建好的连接，不一定有新的 CONNECT；cdn.example 只有经这个代理才到得了源站
    seen.length = 0
    const r = startProbe(0, '海外订阅', [
      { name: '代理台', url: 'http://cdn.example/live/media.m3u8', fetchImpl: cp.customSourceFetch },
    ])
    assert.equal(r.success, true)
    for (let i = 0; i < 100 && getProbeStatus().data.state === 'running'; i++) await new Promise(res => setTimeout(res, 50))
    const status = getProbeStatus().data
    assert.equal(status.summary.alive, 1, JSON.stringify(status))
    assert.ok(seen.some(hit => hit.host === 'cdn.example' && hit.url === '/live/media.m3u8'))
  })

  // ---- x-top-first：真实列表 → 管理器 → 订阅写盘 → 播放解析 ----
  const webChannels = parsePlaylistContent(readFileSync(new URL('../from-the-web/from-the-web.m3u', import.meta.url), 'utf8'))
  const wpt = webChannels.find(ch => ch.name === 'World Poker Tour')
  await check('WPT 只在来源于网络订阅，保留稳定主清单地址并启用最高画质', async () => {
    assert.equal(webChannels.filter(ch => ch.name === 'World Poker Tour').length, 1)
    assert.equal(wpt.topFirst, true)
    assert.match(wpt.url, /\/playlist\/[^/]+\/playlist\.m3u8$/)
    const featured = parsePlaylistContent(readFileSync(new URL('../IPTV.m3u', import.meta.url), 'utf8'))
    const { SOURCES } = await import('../extractors/asian-live/channels.js')
    assert.ok(!featured.some(ch => ch.name === wpt.name))
    assert.ok(!SOURCES.some(ch => /poker|wpt/i.test(JSON.stringify(ch))))
  })

  const topSource = { id: 'top00001', name: '最高画质订阅', mode: 'subscription', enabled: true,
    parsedChannels: parsePlaylistContent('#EXTM3U\n#EXTINF:-1 group-title="体育" x-top-first="1",最高画质台\n' +
      '#EXTVLCOPT:http-user-agent=Quality/1.0\n#EXTVLCOPT:http-referrer=http://ref.example/\nhttp://cdn.example/top/start.m3u8\n') }
  mgr.sources.sources.push(topSource)
  mgr.saveSources()
  const topResolver = resolver
  const topRef = refOf('最高画质台')
  const heights = text => [...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map(m => Number(m[1]))

  await check('直连最高画质：1080p 在首位，保留降档 / 音轨；按重定向后的地址展开相对路径', async () => {
    const entry = mgr.proxiedChannels().find(ch => ch.ref === topRef)
    assert.equal(entry.topFirst, true)
    assert.equal(entry.useProxy, false)
    connects.length = 0
    const r = await topResolver.resolve(topRef)
    assert.equal(r.relayHls, true, r.desc)
    assert.equal(r.proxyHls, undefined)
    assert.equal(r.directRedirect, undefined)
    assert.deepEqual(heights(r.manifestText), [1080, 720, 540, 360])
    assert.match(r.manifestText, /#EXT-X-MEDIA:TYPE=AUDIO/)
    const rendered = inlineResolvedManifest(r)
    assert.match(firstVariantUrl(rendered, r.manifestUrl), /\/top\/session-\d+\/1080\.m3u8$/)
    assert.ok(rendered.includes(`URI="${localBase}/top/audio.m3u8"`))
    assert.equal(seen.at(-1).ua, 'Quality/1.0')
    assert.equal(seen.at(-1).referer, 'http://ref.example/')
    assert.equal(connects.length, 0, '最高画质标记不能擅自启用已配置的网络代理')
  })

  await check('每次播放重新取主清单，分档会话地址更新；channel 外壳保留排序结果', async () => {
    // app.js 将 /relay/<ref>.m3u8 归一成 /<ref> 后交给 channel。
    const a = await channel(`/${topRef}`, '', '', { key: 'top', tag: 'top' }, {})
    const b = await channel(`/${topRef}`, '', '', { key: 'top', tag: 'top' }, {})
    assert.equal(a.relayHls, true)
    assert.equal(a.proxyHls, false)
    assert.deepEqual(heights(b.manifestText), [1080, 720, 540, 360])
    assert.notEqual(firstVariantUrl(a.manifestText, a.manifestUrl), firstVariantUrl(b.manifestText, b.manifestUrl))
    const media = await topResolver.fetchProxyMedia(topRef, {}, 'http://cdn.example/live/media.m3u8', {})
    assert.equal(media.status, 200)
    await media.body.cancel()
  })

  await check('启用网络代理时同样最高档优先，子清单经代理；关闭后稳定入口仍可直连处理', async () => {
    topSource.useProxy = true
    mgr.saveSources()
    const before = directCalls
    const r = await topResolver.resolve(topRef)
    assert.equal(r.proxyHls, true, r.desc)
    assert.equal(r.relayHls, undefined)
    assert.deepEqual(heights(r.manifestText), [1080, 720, 540, 360])
    assert.equal(directCalls, before)
    const media = await topResolver.fetchProxyMedia(topRef, {}, 'http://cdn.example/live/media.m3u8', { upstreamHeaders: r.upstreamHeaders })
    await media.body.cancel()
    assert.equal(seen.at(-1).host, 'cdn.example')
    assert.equal(seen.at(-1).ua, 'Quality/1.0')
    assert.equal(directCalls, before)
    proxyOn = false
    assert.equal((await topResolver.resolve(topRef)).relayHls, true)
    proxyOn = true
    topSource.useProxy = false
    mgr.saveSources()
    assert.equal(refOf('最高画质台'), topRef)
    assert.equal((await topResolver.resolve(topRef)).relayHls, true)
  })

  await check('单档媒体清单正常转发；非 HLS 交回播放器；取播放地址失败返回 502', async () => {
    const ref = 'cp-00000000000000b1'
    const entry = { ref, name: '单档', topFirst: true, url: `${localBase}/live/media.m3u8` }
    const r = cp.createCustomProxyResolver({ getChannels: () => [entry], proxyEnabled: () => true, log: () => {} })
    const single = await r.resolve(ref)
    assert.equal(single.relayHls, true, single.desc)
    assert.match(single.manifestText, /#EXT-X-MEDIA-SEQUENCE:1/)
    entry.url = `${localBase}/live/raw`
    assert.equal((await r.resolve(ref)).directRedirect, 'not-hls')
    entry.url = `${localBase}/denied`
    const failed = await r.resolve(ref)
    assert.equal(failed.status, 502)
    assert.match(failed.desc, /取最高画质播放地址失败.*HTTP 403/)
    assert.equal(failed.url, '')
  })

  await check('生成订阅与复制分组：WPT 用本机最高画质入口，身份 / 复制设置保留，普通频道仍直连', async () => {
    // 关闭全部模块，真实跑写盘与复制 API，测试不拉外部频道或 EPG。
    writeFileSync(join(DATA_DIR, 'extractors.json'), JSON.stringify({ modules: Object.fromEntries(listModules().map(m => [m.id, { enabled: false }])) }))
    externalSourceManager.saveSources({ ...mgr.sources, sources: [
      { id: 'web00001', name: '来源于网络', mode: 'subscription', enabled: true, parsedChannels: [wpt, webChannels.find(ch => ch.name === 'Pet Club TV')] },
      { id: 'prx00001', name: '代理兼容', group: '测试', enabled: true, mode: 'direct', useProxy: true, m3u8Url: 'http://cdn.example/live/media.m3u8' },
    ] })
    const update = (await import('../utils/updateData.js')).default
    await update(0, { regenerateOnly: true })
    const parsed = parseInterfaceTxt().flatMap(g => g.channels)
    const item = parsed.find(ch => ch.name === wpt.name)
    assert.match(item.url, /^\$\{replace\}\/relay\/cp-[a-f0-9]{16}\.m3u8$/)
    assert.equal(item.id, buildChannelId({ groupName: '体育', channelName: wpt.name, tvgName: wpt.name, url: wpt.url }))
    // 后台「失效检测 → 一键隐藏」按原地址认频道：改写过的带 identityUrl，没改写的不带
    assert.equal(item.identityUrl, wpt.url)
    assert.equal(parsed.find(ch => ch.name === 'Pet Club TV').url, webChannels.find(ch => ch.name === 'Pet Club TV').url)
    assert.equal(parsed.find(ch => ch.name === 'Pet Club TV').identityUrl, undefined)
    const proxyItem = parsed.find(ch => ch.name === '代理兼容')
    assert.match(proxyItem.url, /^\$\{replace\}\/proxy\/cp-/)
    const { copyChannelToGroupsAPI } = await import('../utils/adminAPI.js')
    for (const original of [item, proxyItem]) {
      const copied = await copyChannelToGroupsAPI({ name: original.name, url: original.url, groups: ['收藏'] })
      assert.equal(copied.success, true, copied.message)
    }
    const copy = externalSourceManager.sources.sources.find(s => s.name === wpt.name && s.group === '收藏')
    assert.equal(copy.m3u8Url, wpt.url)
    assert.equal(copy.topFirst, true)
    assert.notEqual(copy.useProxy, true)
    assert.equal(externalSourceManager.proxiedChannels().find(ch => ch.sourceId === `ext:${copy.id}`).topFirst, true)
    const proxyCopy = externalSourceManager.sources.sources.find(s => s.name === '代理兼容' && s.group === '收藏')
    assert.equal(proxyCopy.useProxy, true)
    assert.notEqual(proxyCopy.topFirst, true)
    assert.ok(readFileSync(join(DATA_DIR, 'interfaceTXT.txt'), 'utf8').includes(`World Poker Tour,${item.url}`))
  })

  await check('全代理版订阅（?relay=2，issue #271）：自定义源频道换成 /proxy/cs- 入口，改名按原地址生效；普通版、兼容版不变', async () => {
    const CATCHUP = '&playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}'
    externalSourceManager.saveSources({ ...externalSourceManager.sources, sources: [
      ...externalSourceManager.sources.sources,
      { id: 'cat00001', name: '回看直连', group: '测试', enabled: true, mode: 'direct', m3u8Url: 'http://cdn.example/live/media.m3u8?c=1',
        catchup: 'append', catchupSource: CATCHUP, catchupUrl: 'http://cdn.example/live/media.m3u8?c=1' },
      { id: 'lan00001', name: '家里组播', group: '测试', enabled: true, mode: 'direct', m3u8Url: 'http://192.168.1.2:4022/udp/239.0.0.1:5000' },
    ] })
    const update = (await import('../utils/updateData.js')).default
    await update(0, { regenerateOnly: true })
    const { interfaceStr } = await import('../utils/appUtils.js')
    const { saveConfig } = await import('../utils/playlistConfig.js')
    const headers = { host: '127.0.0.1:1905' }
    const base = 'http://127.0.0.1:1905'
    const parsed = parseInterfaceTxt().flatMap(g => g.channels)
    const pet = webChannels.find(ch => ch.name === 'Pet Club TV')
    const petItem = parsed.find(ch => ch.name === pet.name)
    // 「我的频道」改名按原地址算的频道 ID：全代理版里地址换了，改名照样生效
    assert.ok(saveConfig('relay271', { channelRenameMap: { [`${petItem.originalGroup}::${petItem.id}`]: '宠物台' } }).success)
    const entries = list => {
      const lines = list.split('\n')
      const out = []
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXTINF:')) continue
        const url = lines.slice(i + 1).find(line => line && !line.startsWith('#'))
        out.push({ head: lines[i], name: lines[i].slice(lines[i].lastIndexOf(',') + 1), url })
      }
      return out
    }
    const byName = list => Object.fromEntries(entries(list).map(e => [e.name, e]))
    const relayUrl = ref => `${base}/proxy/${cp.serverRelayRef(ref)}.m3u8`
    assert.ok(byName(interfaceStr('/interface.m3u', headers, '', '', 'relay271', '', '').content)['宠物台'], '普通版里改名要先生效')

    for (const profile of ['default', 'relay271']) {
      const list = interfaceStr('/interface.m3u', headers, '', '', profile, '', '2').content
      const ch = byName(list)
      const petName = profile === 'default' ? pet.name : '宠物台'
      assert.ok(ch[petName], `${profile}：${Object.keys(ch)}`)
      // 没勾任何开关的普通频道
      assert.equal(ch[petName].url, relayUrl(cp.proxyRefFor('web00001', pet.name, pet.url)))
      // 最高画质起播（原 /relay/cp-）、经网络代理转发（原 /proxy/cp-）：同一个 hex 换成 cs-。
      // WPT 和代理兼容各有一份复制到「收藏」的副本，按集合比
      for (const name of [wpt.name, '代理兼容']) {
        const before = parsed.filter(c => c.name === name).map(c => c.url.match(/^\$\{replace\}\/(?:relay|proxy)\/cp-([0-9a-f]{16})\.m3u8$/)?.[1])
        const after = entries(list).filter(e => e.name === name).map(e => e.url.match(/^http:\/\/127\.0\.0\.1:1905\/proxy\/cs-([0-9a-f]{16})\.m3u8$/)?.[1])
        assert.equal(before.length, 2, name)
        assert.ok(before.every(Boolean) && after.every(Boolean), `${name}：${after}`)
        assert.deepEqual(after.sort(), before.sort(), name)
      }
      // & 开头的回看模板改成 ? 开头（入口不带 ?），参数到了解析器再接回原地址
      assert.equal(ch['回看直连'].url, relayUrl(cp.proxyRefFor('cat00001', '回看直连', 'http://cdn.example/live/media.m3u8?c=1')))
      assert.ok(ch['回看直连'].head.includes('catchup-source="?playseek='), ch['回看直连'].head)
      // 局域网地址服务器不转发，照旧原样
      assert.equal(ch['家里组播'].url, 'http://192.168.1.2:4022/udp/239.0.0.1:5000')
      assert.doesNotMatch(list, /identity-url=|source-ids=|\$\{replace\}/)
    }

    // TXT 订阅同样改写：以前 /txt 读 interfaceTXT.txt，里面没有源归属，认不出自己加的源，relay=2 等于没加
    const txtUrls = (txt, name) => txt.split('\n')
      .filter(line => line && !line.endsWith(',#genre#') && line.slice(0, line.indexOf(',')) === name)
      .map(line => line.slice(line.indexOf(',') + 1))
    for (const profile of ['default', 'relay271']) {
      const txt = interfaceStr('/txt', headers, '', '', profile, '', '2').content
      const petName = profile === 'default' ? pet.name : '宠物台'
      assert.deepEqual(txtUrls(txt, petName), [relayUrl(cp.proxyRefFor('web00001', pet.name, pet.url))], `${profile} TXT`)
      for (const name of [wpt.name, '代理兼容']) {
        const urls = txtUrls(txt, name)
        assert.ok(urls.length === 2 && urls.every(u => /^http:\/\/127\.0\.0\.1:1905\/proxy\/cs-[0-9a-f]{16}\.m3u8$/.test(u)), `${profile} TXT ${name}：${urls}`)
      }
      assert.deepEqual(txtUrls(txt, '家里组播'), ['http://192.168.1.2:4022/udp/239.0.0.1:5000'])
      assert.doesNotMatch(txt, /#EXT|identity-url=|source-ids=|\$\{replace\}/)
    }
    for (const mode of ['', '1']) {
      const txt = interfaceStr('/txt', headers, '', '', 'default', '', mode).content
      assert.deepEqual(txtUrls(txt, pet.name), [pet.url], `TXT relay=${mode}`)
      assert.match(txtUrls(txt, '代理兼容')[0], /\/proxy\/cp-[0-9a-f]{16}\.m3u8$/)
    }

    // 普通版、兼容版：普通频道照旧原地址，回看模板不动；本机入口照旧 cp-
    for (const mode of ['', '1']) {
      const ch = byName(interfaceStr('/interface.m3u', headers, '', '', 'default', '', mode).content)
      assert.equal(ch[pet.name].url, pet.url, `relay=${mode}`)
      assert.equal(ch['回看直连'].url, 'http://cdn.example/live/media.m3u8?c=1')
      assert.ok(ch['回看直连'].head.includes(`catchup-source="${CATCHUP}"`))
      assert.match(ch['代理兼容'].url, /\/proxy\/cp-[0-9a-f]{16}\.m3u8$/)
      assert.match(ch[wpt.name].url, /\/relay\/cp-[0-9a-f]{16}\.m3u8$/)
    }

    // 写进全代理版的 cs- 入口，解析者按同一份名单找得到：没有生效代理也由服务器直连转发
    const own = cp.createCustomProxyResolver({
      getChannels: () => externalSourceManager.proxiedChannels(),
      getWebChannels: () => externalSourceManager.webPlaybackChannels(),
      getVersion: () => externalSourceManager.revision,
      proxyEnabled: () => false,
      directFetchImpl: (url, options) => directFetch(url.replace('http://cdn.example', localBase), options),
      log: () => {},
    })
    const full = byName(interfaceStr('/interface.m3u', headers, '', '', 'default', '', '2').content)
    for (const name of ['代理兼容', '回看直连']) {
      const ref = full[name].url.match(/cs-[0-9a-f]{16}/)[0]
      const r = await own.resolve(ref, { query: name === '回看直连' ? { playseek: 'a-b' } : {} })
      assert.equal(r.proxyHls, true, `${name}：${r.desc}`)
      assert.match(r.manifestText, /seg1\.ts/)
      if (name === '回看直连') assert.equal(r.manifestUrl, `${localBase}/live/media.m3u8?c=1&playseek=a-b`)
    }
  })

  console.log(`\n全部通过（${passed} 项）`)
} finally {
  for (const timer of rawStreams) clearInterval(timer)
  origin.closeAllConnections?.()
  proxy.closeAllConnections?.()
  origin.close()
  proxy.close()
  rmSync(DATA_DIR, { recursive: true, force: true })
}
process.exit(0)
