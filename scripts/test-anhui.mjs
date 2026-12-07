#!/usr/bin/env node
import assert from 'node:assert/strict'

import anhui from '../extractors/anhui/index.js'
import {
  ANHUI_CONFIG_API,
  ANHUI_TV_CATALOG_API,
  ANHUI_API_CDN_BASE,
  APP_TOKEN_LIFETIME_MS,
  AUTH_KEY_TTL_MS,
  CHANNELS,
  LAST_KNOWN_MEDIA_REFERER,
  MEDIA_USER_AGENT,
  STREAM_URL_TTL_MS,
  buildChannels,
  claimsRef,
  createResolver,
  officialHlsUrl,
  officialMediaUrl,
  parseConfig,
  parseLiveConfig,
  mediaReferer,
  apiCdnUrl,
  configUrl,
  parseTvCatalog,
  channelConfigFromCatalog,
  tvCatalogUrl,
  TV_CATALOG_TTL_MS,
  requestManifest,
  requestAuthKey,
  signedStreamUrl,
  upstreamHeadersFor,
  validateHls,
} from '../extractors/anhui/api.js'
import { getModule, resolverFor } from '../extractors/registry.js'

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }

// 与实验台 anhui-live-lab/checks/ahtv.js 同一组样本：解码与签名必须逐字节一致
const AUTH_KEY = 'HH4yREESft3frRsYtDC8'
const TX_TIME = '6a9d3faf'
const SIGNING_NOW = Number.parseInt(TX_TIME, 16) * 1000 - APP_TOKEN_LIFETIME_MS
const SIGNED_STREAM = `https://live.ahsx.ahtv.cn/live//jjshtv.m3u8?txSecret=ebe12b842d9e34fdea05921ffedf2864&txTime=${TX_TIME}`
// 2026-12-07 配置接口下发的 App 媒体 Referer（测试配置里没有这个字段，走兜底值）
const REFERER = LAST_KNOWN_MEDIA_REFERER
const APP_HEADERS = { 'User-Agent': 'Lavf/58.12.100', Referer: REFERER }
const ENCRYPTED_KEY_CONFIG = 'tSc9pa4JudEll4aSE//RYIAGwN8IB6cYYi+H0iaXaX/1/V+O9xgZHn8i9FRGs8jjlVmJe6QYmVmyTnLVF3EuSw=='
const CONFIG_PAYLOAD = JSON.stringify({ state: true, data: { is_encrypt: 1, key: ENCRYPTED_KEY_CONFIG } })
const PLAIN_CONFIG_PAYLOAD = JSON.stringify({ state: true, data: { is_encrypt: 0, key: { tx_auth_key: AUTH_KEY } } })

// 官方真实形态：媒体清单直出，3 个 2 秒分片、相对地址带各自查询串
const mediaManifest = sequence => [
  '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-ALLOW-CACHE:NO', `#EXT-X-MEDIA-SEQUENCE:${sequence}`, '#EXT-X-TARGETDURATION:2',
  '#EXTINF:2,', `jjshtv-${sequence}.ts?txspiseq=1`, '#EXTINF:2,', `jjshtv-${sequence + 1}.ts?txspiseq=1`, '#EXTINF:2,', `jjshtv-${sequence + 2}.ts?txspiseq=1`, '',
].join('\n')

const response = (body, status = 200, headers = {}) => new Response(body, { status, headers })

const channelRecord = (channel, movie = {}, meta = {}) => ({
  id: channel.articleId, title: channel.rawName, status: 30, PayType: 0,
  AppCustomParams: { movie: { txFlag: '1', liveId: channel.liveId, liveDomain: 'https://live.ahsx.ahtv.cn/live/', ...movie } },
  ...meta,
})
const catalogPayload = records => JSON.stringify({ state: true, data: { components: [{ widget: 132, element: records }] } })
const channelPayload = (channel, movie = {}, meta = {}) => catalogPayload([channelRecord(channel, movie, meta)])
const readChannel = (text, channel) => channelConfigFromCatalog(parseTvCatalog(text), channel)

/** 记录每次请求的地址与请求头，按路径回放配置接口、电视栏目与清单。 */
function fakeUpstream({ manifestStatuses = [], configPayload = CONFIG_PAYLOAD, mediaReferer = LAST_KNOWN_MEDIA_REFERER, channelConfig = () => ({}), channelMeta = () => ({}), apiStatuses = {}, cdnStatuses = {} } = {}) {
  const calls = []
  let sequence = 100
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), headers: options.headers || {} })
    const cdn = String(url).startsWith(ANHUI_API_CDN_BASE)
    const api = String(url).startsWith(ANHUI_CONFIG_API) || String(url) === apiCdnUrl(configUrl()) ? 'key'
      : String(url).startsWith(ANHUI_TV_CATALOG_API) || String(url) === apiCdnUrl(tvCatalogUrl()) ? 'catalog' : ''
    if (api) {
      const status = (cdn ? cdnStatuses : apiStatuses)[api] ?? 200
      if (status !== 200) return response('configuration unavailable', status)
      return response(api === 'key' ? configPayload
        : catalogPayload(CHANNELS.map(channel => channelRecord(channel, channelConfig(channel), channelMeta(channel)))),
      200, { 'content-type': 'application/json' })
    }
    if (/\/live\/\/[a-z\d]+\.m3u8\?txSecret=/.test(String(url))) {
      // App 媒体域名使用内置 FFmpeg 的 Lavf，且 2026-12-07 起必须带配置下发的 Referer；
      // 旧源仍用 Chrome，带 Referer 反而 403。任何域名都不收 Origin。
      const host = new URL(url).hostname
      const headers = options.headers || {}
      const userAgent = headers['User-Agent'] || ''
      const hasReferer = Object.keys(headers).some(key => /^referer$/i.test(key))
      const accepted = ['seclive.ahsx.ahtv.cn', 'live.ahcartv.dev.geek-zoo.cn', 'dlbimve.ahsx.ahtv.cn', 'future-edge.ahsx.ahtv.cn'].includes(host)
        ? userAgent === 'Lavf/58.12.100' && headers.Referer === mediaReferer
        : /Chrome\//.test(userAgent) && !hasReferer
      if (!accepted || Object.keys(headers).some(key => /^origin$/i.test(key))) {
        return response('ua rejected', 403)
      }
      const status = manifestStatuses.shift() ?? 200
      if (status !== 200) return response('forbidden', status)
      return response(mediaManifest(sequence++), 200, { 'content-type': 'application/vnd.apple.mpegurl' })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  return { calls, fetchImpl, configCalls: () => calls.filter(call => call.url.startsWith(ANHUI_CONFIG_API)), catalogCalls: () => calls.filter(call => call.url.startsWith(ANHUI_TV_CATALOG_API)), cdnCalls: () => calls.filter(call => call.url.startsWith(ANHUI_API_CDN_BASE)), manifestCalls: () => calls.filter(call => call.url.includes('.m3u8')) }
}

console.log('安徽广电模块测试')

check('模块注册为免账号的安徽全代理模块', () => {
  assert.equal(getModule('anhui'), anhui)
  assert.equal(anhui.name, '安徽')
  assert.equal(anhui.category, undefined)
  assert.equal(anhui.outputGroupName, '安徽')
  assert.equal(anhui.channelHlsMode, 'proxy', 'CDN 按播放器标识放行，播放器不能直连分片')
  assert.equal(anhui.relayProxyCompatible, undefined)
  assert.equal(anhui.capabilities.cache, 'disk')
  assert.equal(anhui.capabilities.resolve, true)
  assert.equal(anhui.capabilities.catchup, false)
  assert.equal(anhui.catalogVersion, 1)
  assert.equal(anhui.refreshConfigurable, false)
  assert.deepEqual(anhui.configSchema, [])
  assert.equal(resolverFor('anhui-ahwssx'), anhui)
  assert.equal(resolverFor('anhui-gjtv'), anhui)
  assert.equal(resolverFor('anhui-ahwssx/extra'), null)
  assert.equal(resolverFor('anhui-radio'), null)
})

await checkAsync('安徽视讯 App 七路电视固定输出为独立安徽分组', async () => {
  assert.deepEqual(CHANNELS.map(channel => [channel.liveId, channel.rawName]), [
    ['ahwssx', '安徽卫视'], ['jjshtv', '经济生活'], ['ystv', '影视频道'], ['ggtv', '公共频道'],
    ['nykjtv', '农业科教'], ['zytytv', '综艺体育'], ['gjtv', '国际频道'],
  ])
  assert.deepEqual(CHANNELS.map(channel => channel.name), [
    '安徽卫视', '安徽经济生活', '安徽影视', '安徽公共', '安徽农业科教', '安徽综艺体育', '安徽国际',
  ])
  assert.ok(CHANNELS.every(channel => channel.ref === `anhui-${channel.liveId}`), 'ref 直接由 App liveId 构成')
  assert.ok(CHANNELS.every(channel => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(channel.ref)), 'ref 必须是单个安全路径段')
  const channels = buildChannels()
  assert.deepEqual(channels.map(channel => channel.deferredRef), CHANNELS.map(channel => channel.ref))
  assert.ok(channels.every(channel => channel.catchup === 'none'))
  assert.ok(channels.every(channel => channel.logo.startsWith('https://image.ahsx.ahtv.cn/0/')))
  assert.ok(channels.every(channel => channel.opts.includes('network-caching=3000')))
  assert.ok(channels.every(channel => !('liveId' in channel) && !('rawName' in channel)), '内部字段不进播放列表缓存')
  assert.equal(claimsRef('anhui-ahwssx'), true)
  assert.equal(claimsRef('anhui-zhgb'), false, '广播不在电视列表里')
  assert.equal(claimsRef(''), false)
  const result = await anhui.fetch()
  assert.deepEqual(result.groups, [{ name: '安徽', dataList: channels }])
  assert.deepEqual(result.meta, { skipped: [], warnings: [] })
})

check('解码官方 App 加密配置，并兼容明文配置', () => {
  assert.equal(parseConfig(CONFIG_PAYLOAD), AUTH_KEY)
  assert.equal(parseConfig(PLAIN_CONFIG_PAYLOAD), AUTH_KEY)
  assert.throws(() => parseConfig('{bad json'), /无效 JSON/)
  assert.throws(() => parseConfig(JSON.stringify({ state: false, data: {} })), /没有返回配置/)
  assert.throws(() => parseConfig(JSON.stringify({ state: true, data: { is_encrypt: 1, key: 'bad' } })), /无法解码/)
  assert.throws(() => parseConfig(JSON.stringify({ state: true, data: { is_encrypt: 0, key: { tx_auth_key: 'short' } } })), /鉴权密钥/)
  assert.throws(() => parseConfig(JSON.stringify({ state: true, data: { is_encrypt: 0, key: '[]' } })), /密钥配置/)
})

check('配置里的媒体 Referer 原样取出；缺失或非法时用最后一次见到的值', () => {
  const plain = referer => JSON.stringify({ state: true, data: { is_encrypt: 0, key: { tx_auth_key: AUTH_KEY, referer } } })
  assert.deepEqual(parseLiveConfig(plain('https://aqlx.ahsx.IIIl.cn')), { authKey: AUTH_KEY, referer: 'https://aqlx.ahsx.IIIl.cn' }, '不改大小写、不补斜杠')
  assert.equal(parseLiveConfig(plain(' https://new.example.cn/path ')).referer, 'https://new.example.cn/path')
  assert.equal(parseLiveConfig(CONFIG_PAYLOAD).referer, LAST_KNOWN_MEDIA_REFERER, '官方 CDN 备用副本没有这个字段')
  for (const bad of ['', 'not a url', 'ftp://x.cn', 'https://u:p@x.cn', 'https://x.cn/#a', 'https://x.cn/"', 42, null]) {
    assert.equal(mediaReferer(bad), '')
    assert.equal(parseLiveConfig(plain(bad)).referer, LAST_KNOWN_MEDIA_REFERER)
  }
})

await checkAsync('清单与分片都带配置下发的 Referer，配置换了 Referer 跟着换', async () => {
  const referer = 'https://changed.ahsx.example.cn'
  const configPayload = JSON.stringify({ state: true, data: { is_encrypt: 0, key: { tx_auth_key: AUTH_KEY, referer } } })
  const upstream = fakeUpstream({ configPayload, mediaReferer: referer,
    channelConfig: () => ({ liveDomain: 'https://seclive.ahsx.ahtv.cn/live/' }) })
  const result = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve('anhui-jjshtv')
  assert.ok(result.url, result.desc)
  assert.deepEqual(upstream.manifestCalls()[0].headers, { 'User-Agent': 'Lavf/58.12.100', Referer: referer })
  assert.deepEqual(result.upstreamHeaders(new URL('jjshtv-1.ts', result.url).href), { 'User-Agent': 'Lavf/58.12.100', Referer: referer })
  const stale = fakeUpstream({ mediaReferer: referer, channelConfig: () => ({ liveDomain: 'https://seclive.ahsx.ahtv.cn/live/' }) })
  const refused = await createResolver({ fetchImpl: stale.fetchImpl }).resolve('anhui-jjshtv')
  assert.equal(refused.url, '', 'Referer 不对时 CDN 拒绝，不能当成功')
  assert.match(refused.desc, /清单 HTTP 403/)
})

check('栏目条目 id 换了，台名与流 ID 都对得上才认回原频道', () => {
  const channel = CHANNELS.find(item => item.liveId === 'ggtv')
  assert.equal(channel.articleId, '327303', '2026-12-07 公共频道换成新条目 id')
  const movie = { liveDomain: 'https://seclive.ahsx.ahtv.cn/live/', liveId: 'ggtv' }
  const moved = channelRecord(channel, movie, { id: '999999' })
  const records = parseTvCatalog(catalogPayload([moved, { id: 1, title: '广播' }]))
  assert.equal(records.length, 1, '按台名留下换了 id 的条目')
  assert.deepEqual(channelConfigFromCatalog(records, channel), movie)
  const otherStream = channelRecord(channel, { ...movie, liveId: 'other' }, { id: '999999' })
  assert.throws(() => channelConfigFromCatalog([otherStream], channel), /缺少频道配置（公共频道）/, '流 ID 变了不能只凭台名认')
  assert.throws(() => channelConfigFromCatalog([moved, { ...moved, id: '888888' }], channel), /重复频道/)
})

check('官方 CDN 地址与实测配置一致，参数顺序与 App 临时签名不改变缓存文件名', () => {
  assert.equal(apiCdnUrl(configUrl()), ANHUI_API_CDN_BASE + 'api/config-other-encrypt/a480736a9da0921dd8f3dec438c65d29.json')
  assert.equal(apiCdnUrl(tvCatalogUrl()), ANHUI_API_CDN_BASE + 'api/content/list/15/234762e5cc4430e235d7c89cabb993b8.json')
  const reordered = new URL(configUrl())
  reordered.search = new URLSearchParams([...reordered.searchParams].reverse()).toString()
  for (const key of ['t', 'sign-timestamp', 'sign-guid', 'sign-re']) reordered.searchParams.set(key, 'temporary')
  assert.equal(apiCdnUrl(reordered.href), apiCdnUrl(configUrl()))
  for (const url of ['https://evil.example/api/appapi/api/config-other-encrypt',
    'https://console.ahsx.ahtv.cn/api/appapi/api/other', configUrl() + '#fragment',
    configUrl().replace('https://', 'https://user:pw@')]) assert.throws(() => apiCdnUrl(url), /备用接口引用无效/)
  assert.throws(() => officialMediaUrl(apiCdnUrl(configUrl())), /非官方/)
})

await checkAsync('主接口 403/503 时七路共享官方 CDN 备用配置，媒体仍按原链路解析', async () => {
  const upstream = fakeUpstream({ apiStatuses: { key: 403, catalog: 503 } })
  const resolver = createResolver({ fetchImpl: upstream.fetchImpl })
  const results = await Promise.all(CHANNELS.map(channel => resolver.resolve(channel.ref)))
  assert.ok(results.every(result => result.url), results.map(result => result.desc).join('\n'))
  assert.equal(upstream.configCalls().length, 1)
  assert.equal(upstream.catalogCalls().length, 1)
  assert.equal(upstream.cdnCalls().length, 2)
  assert.equal(upstream.manifestCalls().length, 7)
  assert.ok(upstream.cdnCalls().every(call => !new URL(call.url).search && call.headers.Accept === 'application/json'))
  for (const apiStatuses of [{ key: 403 }, { catalog: 403 }]) {
    const single = fakeUpstream({ apiStatuses })
    assert.ok((await createResolver({ fetchImpl: single.fetchImpl }).resolve(CHANNELS[0].ref)).url)
    assert.equal(single.cdnCalls().length, 1, '正常的另一接口不应额外请求 CDN')
  }
})

await checkAsync('主备都失败时保留两段错误，不循环重试或返回固定直播地址', async () => {
  const upstream = fakeUpstream({ apiStatuses: { key: 403 }, cdnStatuses: { key: 502 } })
  const result = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve(CHANNELS[0].ref)
  assert.equal(result.url, '')
  assert.match(result.desc, /配置接口 HTTP 403.*官方 CDN 备用接口 HTTP 502/)
  assert.equal(upstream.configCalls().length, 1)
  assert.equal(upstream.cdnCalls().length, 1)
  assert.equal(upstream.manifestCalls().length, 0)
})

await checkAsync('配置入口 TLS 错误、逻辑失败与主备外域跳转都明确失败', async () => {
  for (const initial of [() => { throw new Error('TLS certificate failure') }, () => response('{}'),
    () => response('', 302, { location: 'https://evil.example/config' })]) {
    const calls = []
    await assert.rejects(requestAuthKey({ fetchImpl: async url => { calls.push(url); return initial() } }))
    assert.equal(calls.length, 1, '非 4xx/5xx 不应启用 CDN 备用')
  }
  const calls = []
  await assert.rejects(requestAuthKey({ fetchImpl: async (url, options) => {
    calls.push(url)
    assert.equal(options.redirect, 'manual')
    return String(url).startsWith(ANHUI_API_CDN_BASE)
      ? response('', 302, { location: 'https://evil.example/config' }) : response('', 403)
  } }), /不安全的重定向/)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(url => new URL(url).hostname !== 'evil.example'))
})

await checkAsync('主备共享同一超时预算，CDN 结果仍受密钥配置大小和结构校验约束', async () => {
  const signals = []
  await assert.rejects(requestAuthKey({ timeoutMs: 20, fetchImpl: async (url, options) => {
    signals.push(options.signal)
    if (!String(url).startsWith(ANHUI_API_CDN_BASE)) return response('', 403)
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }))
  } }), error => error.name === 'AbortError')
  assert.equal(signals.length, 2)
  assert.equal(signals[0], signals[1])
  for (const [body, headers, pattern] of [['{}', {}, /没有返回配置/],
    ['too large', { 'content-length': String(512 * 1024 + 1) }, /响应过大/]]) {
    await assert.rejects(requestAuthKey({ fetchImpl: async url => String(url).startsWith(ANHUI_API_CDN_BASE)
      ? response(body, 200, headers) : response('', 403) }), pattern)
  }
})

check('逐频道生成与 App 运行时完全一致的腾讯云签名', () => {
  assert.equal(signedStreamUrl('jjshtv', AUTH_KEY, SIGNING_NOW), SIGNED_STREAM)
  assert.notEqual(signedStreamUrl('ahwssx', AUTH_KEY, SIGNING_NOW), SIGNED_STREAM, '签名随 liveId 变化')
  assert.throws(() => signedStreamUrl('../wrong', AUTH_KEY, SIGNING_NOW), /liveId/)
  assert.throws(() => signedStreamUrl('jjshtv', '', SIGNING_NOW), /鉴权密钥/)
})

check('取址使用 App 看电视首屏栏目请求，仅提取电视组件中的已收录频道', () => {
  const url = new URL(tvCatalogUrl())
  assert.equal(url.origin + url.pathname, ANHUI_TV_CATALOG_API)
  assert.equal(url.searchParams.get('no_content'), '1')
  assert.equal(url.searchParams.get('page'), '1')
  assert.equal(url.searchParams.get('perPage'), '50')
  assert.equal(url.searchParams.get('client'), 'android')
  const channel = CHANNELS[0]
  const current = channelRecord(channel, { liveId: 'lailai', liveDomain: 'https://seclive.ahsx.ahtv.cn/live/' })
  const payload = JSON.stringify({ state: true, data: { components: [
    { widget: 127, element: [channelRecord(channel)] }, // 纪录片等组件中同名内容不能当作直播。
    { widget: '132', element: [{ id: 9710, title: '广播' }, current] },
  ] } })
  const records = parseTvCatalog(payload)
  assert.equal(records.length, 1)
  assert.equal(channelConfigFromCatalog(records, channel).liveId, 'lailai')
  assert.throws(() => channelConfigFromCatalog([...records, current], channel), /重复频道（安徽卫视）/)
  assert.throws(() => channelConfigFromCatalog(records, CHANNELS[1]), /缺少频道配置（经济生活）/)
  for (const invalid of ['<html>WAF</html>', JSON.stringify({ state: false, data: { components: [] } }),
    JSON.stringify({ state: true, data: { components: [{ widget: 132, element: null }] } }),
    JSON.stringify({ state: true, data: { components: [{ widget: 127, element: [current] }] } })]) {
    assert.throws(() => parseTvCatalog(invalid), /栏目|电视组件/)
  }
})

check('电视栏目夹有空组件时仍解析完整的频道列表，仅有空组件时明确失败', () => {
  const records = CHANNELS.map(channel => channelRecord(channel))
  const empty = [{ widget: 132 }, { widget: 132, element: null }]
  const catalog = components => JSON.stringify({ state: true, data: { components } })
  assert.deepEqual(parseTvCatalog(catalog([...empty, { widget: 132, element: records }, ...empty])), records)
  assert.throws(() => parseTvCatalog(catalog(empty)), /没有返回已收录的电视频道/)
  assert.throws(() => parseTvCatalog(catalog([{ widget: 132, element: {} }])), /没有返回频道列表/)
})

check('官方栏目决定当前域名与流 ID，校验频道身份、发布状态与免费权限', () => {
  const channel = CHANNELS[0]
  const movie = { liveDomain: 'https://seclive.ahsx.ahtv.cn/live/', liveId: 'lailai' }
  assert.deepEqual(readChannel(channelPayload(channel, movie), channel), movie)
  const changedPath = { ...movie, liveDomain: 'https://seclive.ahsx.ahtv.cn/new/edge' }
  assert.deepEqual(readChannel(channelPayload(channel, changedPath), channel), changedPath)
  assert.match(signedStreamUrl(changedPath.liveId, AUTH_KEY, SIGNING_NOW, changedPath.liveDomain), /\/new\/edge\/lailai\.m3u8\?/)
  const stringPayload = JSON.parse(channelPayload(channel, movie))
  stringPayload.data.components[0].element[0].AppCustomParams = JSON.stringify(stringPayload.data.components[0].element[0].AppCustomParams)
  assert.deepEqual(readChannel(JSON.stringify(stringPayload), channel), movie)
  for (const meta of [{ id: '7363' }, { title: '其他台' }, { status: 10 }, { PayType: 1 }]) {
    assert.throws(() => readChannel(channelPayload(channel, movie, meta), channel), /不符|缺少|未发布|免费/)
  }
  for (const config of [{ liveDomain: 'https://evil.example/live/' }, { liveDomain: 'https://seclive.ahsx.ahtv.cn/forbid/' },
    { liveDomain: 'https://seclive.ahsx.ahtv.cn/live/?redirect=evil' }, { liveId: '../other' }, { txFlag: '0' }]) {
    assert.throws(() => readChannel(channelPayload(channel, config), channel))
  }
})

await checkAsync('公开栏目省略 status 时免费频道仍可解析，明确下架或权限不明仍拒绝', async () => {
  const channel = CHANNELS[0]
  const movie = { liveDomain: 'https://seclive.ahsx.ahtv.cn/live/', liveId: 'lailai' }
  for (const PayType of [0, '0']) {
    assert.deepEqual(readChannel(channelPayload(channel, movie, { status: undefined, PayType }), channel), movie)
  }
  for (const meta of [
    { status: 10, PayType: 0 }, { status: null, PayType: 0 },
    { status: undefined, PayType: 1 }, { status: undefined, PayType: undefined },
    { status: undefined, PayType: null }, { status: undefined, PayType: false },
  ]) {
    assert.throws(() => readChannel(channelPayload(channel, movie, meta), channel), /未发布|免费/)
  }
  const upstream = fakeUpstream({ channelConfig: () => movie, channelMeta: () => ({ status: undefined }) })
  const result = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve(channel.ref)
  assert.match(result.url, /^https:\/\/seclive\.ahsx\.ahtv\.cn\/live\/\/lailai\.m3u8/)
  assert.match(result.manifestText, /^#EXTM3U/)
  assert.equal(upstream.manifestCalls().length, 1, '合法的公开栏目必须能继续走到媒体清单')
})

check('只放行官方媒体域名，拒绝下线占位与外域', () => {
  assert.equal(officialMediaUrl(SIGNED_STREAM), SIGNED_STREAM)
  assert.equal(officialHlsUrl(SIGNED_STREAM), SIGNED_STREAM)
  assert.doesNotThrow(() => officialMediaUrl('https://live.ahsx.ahtv.cn/live//ahwssx-1784385067.ts?txspiseq=1'))
  assert.doesNotThrow(() => officialMediaUrl('https://lives.ahsx.ahtv.cn/live/x.ts'))
  assert.doesNotThrow(() => officialMediaUrl('https://nrtapush.ahsx.ahtv.cn/live/x.ts'))
  assert.doesNotThrow(() => officialMediaUrl('http://seclive.ahsx.ahtv.cn/live/x.ts'))
  assert.doesNotThrow(() => officialMediaUrl('https://live.ahcartv.dev.geek-zoo.cn/live/1104-1.ts'))
  assert.throws(() => officialMediaUrl('http://live.ahcartv.dev.geek-zoo.cn/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('https://live.ahcartv.dev.geek-zoo.cn.evil.example/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('https://other.ahcartv.dev.geek-zoo.cn/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('http://lives.ahsx.ahtv.cn/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('http://seclive.ahsx.ahtv.cn:8080/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('http://live.ahsx.ahtv.cn/live//jjshtv.m3u8'), /非官方/)
  assert.throws(() => officialMediaUrl('https://live.ahsx.ahtv.cn:8443/live//jjshtv.m3u8'), /非官方/)
  assert.throws(() => officialMediaUrl('https://user:pw@live.ahsx.ahtv.cn/live//jjshtv.m3u8'), /非官方/)
  assert.throws(() => officialMediaUrl('https://live.ahsx.ahtv.cn.evil.example/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('https://image.ahsx.ahtv.cn/live/x.ts'), /非官方/)
  assert.throws(() => officialMediaUrl('https://satellitepull.cnr.cn/live/wxahxxgb/playlist.m3u8'), /非官方/, '广播备用域名不在电视模块边界内')
  assert.throws(() => officialMediaUrl('https://live.ahsx.ahtv.cn/forbid/index.m3u8'), /下线占位/)
  assert.throws(() => officialMediaUrl('https://live.ahsx.ahtv.cn/live/..%2fforbid/x.ts'), /非官方/)
  assert.throws(() => officialHlsUrl('https://live.ahsx.ahtv.cn/live//jjshtv.ts'), /HLS 入口/)
  assert.throws(() => officialMediaUrl('not a url'), /无效媒体地址/)
})

check('上游请求头按 CDN 选客户端标识：App 域名带配置的 Referer，旧域名不带 Referer，都不带 Origin', () => {
  assert.deepEqual(upstreamHeadersFor(SIGNED_STREAM), { 'User-Agent': MEDIA_USER_AGENT })
  assert.deepEqual(upstreamHeadersFor(SIGNED_STREAM, undefined, REFERER), { 'User-Agent': MEDIA_USER_AGENT }, '旧官网域名带 Referer 会 403')
  assert.deepEqual(upstreamHeadersFor('https://seclive.ahsx.ahtv.cn/live/x.ts', undefined, REFERER), APP_HEADERS)
  assert.deepEqual(upstreamHeadersFor('https://dlbimve.ahsx.ahtv.cn/live/x.ts', undefined, REFERER), APP_HEADERS)
  assert.deepEqual(upstreamHeadersFor('https://future-edge.ahsx.ahtv.cn/live/x.ts', 'future-edge.ahsx.ahtv.cn', REFERER), APP_HEADERS)
  assert.match(MEDIA_USER_AGENT, /^Mozilla\/5\.0 .*Chrome\//)
  assert.deepEqual(upstreamHeadersFor('https://seclive.ahsx.ahtv.cn/live/x.ts'), { 'User-Agent': 'Lavf/58.12.100' })
  assert.deepEqual(upstreamHeadersFor('http://seclive.ahsx.ahtv.cn/live/x.ts'), { 'User-Agent': 'Lavf/58.12.100' })
  assert.deepEqual(upstreamHeadersFor('https://live.ahcartv.dev.geek-zoo.cn/live/x.ts'), { 'User-Agent': 'Lavf/58.12.100' })
  assert.throws(() => upstreamHeadersFor('https://evil.example/segment.ts'), /非官方/)
  const manifest = mediaManifest(1)
  assert.equal(validateHls(manifest, SIGNED_STREAM), manifest)
  assert.throws(() => validateHls('#EXTM3U\n#EXTINF:2,\nhttps://evil.example/seg.ts\n', SIGNED_STREAM), /非官方/)
  assert.throws(() => validateHls('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.example/key"\n', SIGNED_STREAM), /非官方/)
  assert.throws(() => validateHls('<html>', SIGNED_STREAM), /不是 HLS 清单/)
})

await checkAsync('全链路：拉配置、签名、以浏览器标识取清单；密钥与签名短期复用，清单每次重新拉取', async () => {
  const upstream = fakeUpstream()
  const resolver = createResolver({ fetchImpl: upstream.fetchImpl })
  const first = await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW })
  assert.equal(first.url, SIGNED_STREAM, '播放地址就是 App 同款签名地址')
  assert.equal(first.manifestUrl, SIGNED_STREAM)
  assert.match(first.manifestText, /^#EXTM3U/)
  assert.equal(first.relayHls, true)
  assert.equal(typeof first.upstreamHeaders, 'function', '函数形态请求头，代理层据此保留兼容 UA')
  assert.deepEqual(first.upstreamHeaders(SIGNED_STREAM), { 'User-Agent': MEDIA_USER_AGENT })
  assert.equal(first.upstreamUrlTransform, officialMediaUrl)
  assert.throws(() => first.upstreamUrlTransform('https://evil.example/segment.ts'))
  assert.equal(upstream.configCalls().length, 1)
  assert.equal(upstream.catalogCalls().length, 1)
  assert.equal(upstream.configCalls()[0].headers.Accept, 'application/json')
  assert.equal(upstream.manifestCalls().length, 1)
  assert.deepEqual(upstream.manifestCalls()[0].headers, { 'User-Agent': MEDIA_USER_AGENT }, '清单请求只带兼容浏览器标识')

  const second = await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW + AUTH_KEY_TTL_MS - 1 })
  assert.equal(second.url, SIGNED_STREAM, '复用期内沿用同一份签名')
  assert.notEqual(second.manifestText, first.manifestText, '滚动清单每次轮询都重新拉取')
  assert.equal(upstream.configCalls().length, 1, '密钥在有效期内不重复拉取')
  assert.equal(upstream.manifestCalls().length, 2)
  assert.equal(upstream.catalogCalls().length, 1, '签名复用期内不重复拉频道配置')

  const third = await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW + STREAM_URL_TTL_MS - 1 })
  assert.equal(third.url, SIGNED_STREAM, '签名仍在复用期内，密钥到期也不必重拉配置')
  assert.equal(upstream.configCalls().length, 1)

  const fourth = await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW + STREAM_URL_TTL_MS })
  assert.notEqual(fourth.url, SIGNED_STREAM, '签名复用期过后按新时间重签')
  assert.equal(upstream.configCalls().length, 2, '重签时密钥已过期，重新拉配置')
  assert.equal(upstream.catalogCalls().length, 2, '重签时重新读取官方域名与流 ID')

  const other = await resolver.resolve('anhui-ahwssx', { now: SIGNING_NOW })
  assert.match(other.url, /\/live\/\/ahwssx\.m3u8\?txSecret=/)
  assert.equal(other.desc, '安徽卫视 官方直播地址获取成功')
  assert.equal(upstream.configCalls().length, 2, '其它频道共用缓存里的密钥')

  resolver.clear()
  await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW })
  assert.equal(upstream.configCalls().length, 3, '清缓存后重新拉配置')
})

await checkAsync('源被拒后重新读取官方配置，卫视换域名与流 ID 不改变 ref', async () => {
  let migrated = false
  const upstream = fakeUpstream({ channelConfig: () => migrated
    ? { liveDomain: 'https://seclive.ahsx.ahtv.cn/live/', liveId: 'lailai' } : {} })
  const fetchImpl = async (url, options) => {
    if (migrated && new URL(url).hostname === 'live.ahsx.ahtv.cn') return response('', 403)
    return upstream.fetchImpl(url, options)
  }
  const resolver = createResolver({ fetchImpl })
  assert.match((await resolver.resolve('anhui-ahwssx')).url, /live\.ahsx.*ahwssx\.m3u8/)
  migrated = true
  const current = await resolver.resolve('anhui-ahwssx')
  assert.match(current.url, /^https:\/\/seclive\.ahsx\.ahtv\.cn\/live\/\/lailai\.m3u8/)
  assert.deepEqual(current.upstreamHeaders(current.url), APP_HEADERS)
  assert.equal(upstream.catalogCalls().length, 2)
})

for (const host of ['live.ahcartv.dev.geek-zoo.cn', 'dlbimve.ahsx.ahtv.cn']) {
  await checkAsync(`卫视迁到 ${host} 后沿用原频道引用，清单与分片走 HTTPS`, async () => {
    const domain = `https://${host}/live/`
    const upstream = fakeUpstream({ channelConfig: channel => channel === CHANNELS[0]
      ? { liveDomain: domain, liveId: '1104' } : {} })
    const result = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve('anhui-ahwssx')
    assert.ok(result.url, result.desc)
    assert.equal(new URL(result.url).hostname, host)
    assert.equal(new URL(result.url).pathname, '/live//1104.m3u8')
    const segment = new URL('1104-1.ts', result.url).href
    assert.equal(result.upstreamUrlTransform(segment), segment)
    assert.deepEqual(result.upstreamHeaders(segment), APP_HEADERS)
    assert.equal(upstream.catalogCalls().length, 1)
    assert.throws(() => officialMediaUrl(`http://${host}/live/x.ts`))
    assert.throws(() => officialMediaUrl(`https://${host}.example.org/live/x.ts`))
  })
}

for (const channel of CHANNELS) {
  await checkAsync(`${channel.rawName}失效后跟随官方目录迁到新主机，其他频道仍按各自目录播放`, async () => {
    const ref = channel.ref
    const host = 'future-edge.ahsx.ahtv.cn'
    const newDomain = `https://${host}/live/`
    let migrated = false
    const upstream = fakeUpstream({
      channelConfig: entry => migrated && entry.ref === ref ? { liveDomain: newDomain, liveId: 'new1104' } : {},
      manifestStatuses: [200, 410, 200],
    })
    const resolver = createResolver({ fetchImpl: upstream.fetchImpl })
    assert.ok((await resolver.resolve(ref)).url)
    migrated = true
    const current = await resolver.resolve(ref)
    assert.ok(current.url, current.desc)
    assert.equal(new URL(current.url).hostname, host)
    assert.equal(new URL(current.url).pathname, '/live//new1104.m3u8')
    assert.equal(upstream.catalogCalls().length, 2)
    const segment = new URL('new1104-1.ts', current.url).href
    assert.equal(current.upstreamUrlTransform(segment), segment)
    assert.throws(() => officialMediaUrl(segment), /非官方/)
    assert.ok((await resolver.resolve(ref)).url, '缓存命中时保留栏目指定的主机')
    const unaffected = await resolver.resolve(CHANNELS.find(entry => entry.ref !== ref).ref)
    assert.ok(unaffected.url, unaffected.desc)
    assert.throws(() => unaffected.upstreamUrlTransform(segment), /非官方/)
    const other = 'https://other-edge.ahsx.ahtv.cn/live/x.m3u8'
    for (const url of [other, segment.replace('https:', 'http:')]) {
      assert.throws(() => current.upstreamUrlTransform(url), /非官方/)
      assert.throws(() => current.upstreamHeaders(url), /非官方/)
    }
    assert.throws(() => validateHls(`#EXTM3U\n${other}`, current.url, host), /非官方/)
    let calls = 0
    await assert.rejects(requestManifest(current.url, { catalogHost: host, fetchImpl: () => {
      calls++
      return response('', 302, { location: other })
    } }), /非官方/)
    assert.equal(calls, 1)
  })
}

check('卫视目录给出外域、非媒体服务或不安全入口时拒绝使用', () => {
  const channel = CHANNELS[0]
  for (const origin of ['https://edge.ahsx.ahtv.cn.example.org', 'https://127.0.0.1',
    'http://future-edge.ahsx.ahtv.cn', 'https://future-edge.ahsx.ahtv.cn:8443',
    'https://console.ahsx.ahtv.cn', 'https://web.ahsx.ahtv.cn', 'https://image.ahsx.ahtv.cn']) {
    assert.throws(() => readChannel(channelPayload(channel, { liveDomain: origin + '/live/' }), channel), /非官方/)
  }
})

await checkAsync('卫视迁回 seclive 后丢弃被拒的旧缓存，清单与分片统一使用 App 的 Lavf 标识', async () => {
  let migrated = false
  const upstream = fakeUpstream({ channelConfig: () => ({ liveId: '1104', liveDomain: migrated
    ? 'https://seclive.ahsx.ahtv.cn/live/' : 'https://live.ahcartv.dev.geek-zoo.cn/live/' }) })
  const resolver = createResolver({ fetchImpl: async (url, options) => {
    if (migrated && new URL(url).hostname === 'live.ahcartv.dev.geek-zoo.cn') return response('', 403)
    return upstream.fetchImpl(url, options)
  } })
  assert.equal(new URL((await resolver.resolve('anhui-ahwssx')).url).hostname, 'live.ahcartv.dev.geek-zoo.cn')
  migrated = true
  const current = await resolver.resolve('anhui-ahwssx')
  assert.ok(current.url, current.desc)
  assert.equal(new URL(current.url).hostname, 'seclive.ahsx.ahtv.cn')
  assert.equal(new URL(current.url).pathname, '/live//1104.m3u8')
  for (const url of [current.url, new URL('1104-1.ts', current.url).href]) {
    assert.deepEqual(current.upstreamHeaders(url), APP_HEADERS)
  }
  assert.equal(upstream.catalogCalls().length, 2)
})

await checkAsync('新卫视源返回 403 时如实失败，不回退到旧流或同域 HTTP', async () => {
  const upstream = fakeUpstream({
    channelConfig: () => ({ liveDomain: 'https://live.ahcartv.dev.geek-zoo.cn/live/', liveId: '1104' }),
    manifestStatuses: [403, 403],
  })
  const result = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve('anhui-ahwssx')
  assert.equal(result.url, '')
  assert.match(result.desc, /直播清单 HTTP 403/)
  assert.equal(upstream.manifestCalls().length, 2)
  assert.ok(upstream.manifestCalls().every(call => new URL(call.url).origin === 'https://live.ahcartv.dev.geek-zoo.cn'))
})

await checkAsync('seclive 证书主机名不匹配时仅回退到同域 HTTP，成功入口被缓存', async () => {
  const upstream = fakeUpstream({ channelConfig: () => ({ liveDomain: 'https://seclive.ahsx.ahtv.cn/live/' }) })
  let tlsCalls = 0
  const fetchImpl = async (url, options) => {
    if (String(url).startsWith('https://seclive.')) {
      tlsCalls++
      throw new TypeError('fetch failed', { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } })
    }
    return upstream.fetchImpl(url, options)
  }
  const resolver = createResolver({ fetchImpl })
  const first = await resolver.resolve('anhui-jjshtv')
  assert.match(first.url, /^http:\/\/seclive\.ahsx\.ahtv\.cn\/live\/\/jjshtv\.m3u8/)
  const second = await resolver.resolve('anhui-jjshtv')
  assert.equal(second.url, first.url)
  assert.equal(tlsCalls, 1, '后续清单轮询复用成功入口')
  assert.equal(upstream.catalogCalls().length, 1)
  assert.notEqual(first.manifestText, second.manifestText, '仍实时拉取清单')
})

await checkAsync('正常 HTTPS、HTTP 403 与其他 TLS 错误不会触发 HTTP 回退', async () => {
  const secure = fakeUpstream({ channelConfig: () => ({ liveDomain: 'https://seclive.ahsx.ahtv.cn/live/' }) })
  const normal = await createResolver({ fetchImpl: secure.fetchImpl }).resolve('anhui-jjshtv')
  assert.ok(normal.url.startsWith('https://seclive.'))
  for (const [host, code] of [
    ['seclive.ahsx.ahtv.cn', 'CERT_HAS_EXPIRED'],
    ['live.ahsx.ahtv.cn', 'ERR_TLS_CERT_ALTNAME_INVALID'],
    ['live.ahcartv.dev.geek-zoo.cn', 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ]) {
    const calls = []
    await assert.rejects(requestManifest(`https://${host}/live/x.m3u8`, { fetchImpl: async url => {
      calls.push(url)
      throw new TypeError('fetch failed', { cause: { code } })
    } }))
    assert.equal(calls.length, 1)
    assert.ok(calls[0].startsWith('https:'))
  }
  const calls = []
  await assert.rejects(requestManifest('https://seclive.ahsx.ahtv.cn/live/x.m3u8', { fetchImpl: async url => {
    calls.push(url); return response('', 403)
  } }), /HTTP 403/)
  assert.equal(calls.length, 1)
})

await checkAsync('官方主备栏目均失败时不回退到旧域名或固定流 ID', async () => {
  const upstream = fakeUpstream({ apiStatuses: { catalog: 503 }, cdnStatuses: { catalog: 503 } })
  const result = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve('anhui-ahwssx')
  assert.equal(result.url, '')
  assert.match(result.desc, /电视栏目 HTTP 503/)
  assert.equal(upstream.manifestCalls().length, 0)
})

await checkAsync('缺失的单个频道明确失败，其余频道继续从同一电视组件播放', async () => {
  const upstream = fakeUpstream()
  const fetchImpl = async (url, options) => String(url).startsWith(ANHUI_TV_CATALOG_API)
    ? response(catalogPayload(CHANNELS.slice(1).map(c => channelRecord(c)))) : upstream.fetchImpl(url, options)
  const resolver = createResolver({ fetchImpl })
  const missing = await resolver.resolve('anhui-ahwssx')
  assert.equal(missing.url, '')
  assert.match(missing.desc, /缺少频道配置/)
  const economy = await resolver.resolve('anhui-jjshtv')
  assert.ok(economy.url)
  assert.equal(upstream.manifestCalls().length, 1)
})

await checkAsync('栏目配置短期共享，过期后新频道读取当前配置，活跃清单不重复拉栏目', async () => {
  const upstream = fakeUpstream()
  const resolver = createResolver({ fetchImpl: upstream.fetchImpl })
  await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW })
  await resolver.resolve('anhui-ahwssx', { now: SIGNING_NOW + TV_CATALOG_TTL_MS - 1 })
  assert.equal(upstream.catalogCalls().length, 1)
  await resolver.resolve('anhui-ystv', { now: SIGNING_NOW + TV_CATALOG_TTL_MS })
  assert.equal(upstream.catalogCalls().length, 2)
  await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW + TV_CATALOG_TTL_MS * 2 })
  assert.equal(upstream.catalogCalls().length, 2, '有效签名的滚动清单仍直接取媒体')
  assert.equal(upstream.configCalls().length, 1)
  resolver.clear()
  await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW + TV_CATALOG_TTL_MS * 2 })
  assert.equal(upstream.catalogCalls().length, 3, '清缓存也会重新读取栏目')
})

await checkAsync('七路并发解析共享一次密钥和一次栏目请求，不再访问详情接口', async () => {
  const upstream = fakeUpstream()
  const resolver = createResolver({ fetchImpl: upstream.fetchImpl })
  const results = await Promise.all(CHANNELS.map(channel => resolver.resolve(channel.ref, { now: SIGNING_NOW })))
  assert.ok(results.every(result => result.url))
  assert.equal(upstream.configCalls().length, 1)
  assert.equal(upstream.catalogCalls().length, 1)
  assert.equal(upstream.manifestCalls().length, CHANNELS.length)
  assert.ok(upstream.calls.every(call => !call.url.includes('/content/show/')))
})

await checkAsync('签名被拒时丢弃密钥重签一次，连续失败给出可读原因', async () => {
  const upstream = fakeUpstream({ manifestStatuses: [403] })
  const resolver = createResolver({ fetchImpl: upstream.fetchImpl })
  const result = await resolver.resolve('anhui-jjshtv', { now: SIGNING_NOW })
  assert.equal(result.url, SIGNED_STREAM)
  assert.equal(upstream.configCalls().length, 2, '被拒后重新拉一次配置')
  assert.equal(upstream.manifestCalls().length, 2)

  const failing = fakeUpstream({ manifestStatuses: [403, 403] })
  const failed = await createResolver({ fetchImpl: failing.fetchImpl }).resolve('anhui-jjshtv', { now: SIGNING_NOW })
  assert.equal(failed.url, '')
  assert.match(failed.desc, /安徽广电链接请求失败：安徽直播清单 HTTP 403/)
  assert.equal(failing.manifestCalls().length, 2, '只重试一次')
})

await checkAsync('配置接口异常与非法引用都返回可读失败，绝不抛出', async () => {
  const upstream = fakeUpstream({ apiStatuses: { key: 500 }, cdnStatuses: { key: 500 } })
  const broken = await createResolver({ fetchImpl: upstream.fetchImpl }).resolve('anhui-jjshtv')
  assert.equal(broken.url, '')
  assert.match(broken.desc, /配置接口 HTTP 500/)

  const redirected = await createResolver({
    fetchImpl: async () => response('', 302, { location: 'https://evil.example/config' }),
  }).resolve('anhui-jjshtv')
  assert.match(redirected.desc, /不安全的重定向/)

  const badRef = await createResolver({ fetchImpl: async () => { throw new Error('不该请求') } }).resolve('anhui-nope')
  assert.deepEqual(badRef, { url: '', desc: '安徽频道引用格式错误' })
})

await checkAsync('清单不是 HLS 或分片跳到外域时拒绝播放', async () => {
  const html = fakeUpstream()
  const htmlFetch = async (url, options) => /\.m3u8/.test(String(url)) ? response('<html>', 200) : html.fetchImpl(url, options)
  const notHls = await createResolver({ fetchImpl: htmlFetch }).resolve('anhui-jjshtv', { now: SIGNING_NOW })
  assert.equal(notHls.url, '')
  assert.match(notHls.desc, /不是 HLS 清单/)

  const foreign = fakeUpstream()
  const foreignFetch = async (url, options) => /\.m3u8/.test(String(url))
    ? response('#EXTM3U\n#EXTINF:2,\nhttps://evil.example/seg.ts\n', 200)
    : foreign.fetchImpl(url, options)
  const rejected = await createResolver({ fetchImpl: foreignFetch }).resolve('anhui-jjshtv', { now: SIGNING_NOW })
  assert.equal(rejected.url, '')
  assert.match(rejected.desc, /非官方媒体地址/)

  await assert.rejects(
    requestManifest(SIGNED_STREAM, { fetchImpl: async () => response('', 302, { location: 'https://evil.example/live.m3u8' }) }),
    /非官方媒体地址/,
  )
})

await checkAsync('上游挂起时按超时结束并说明原因', async () => {
  const hanging = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  })
  const result = await createResolver({ fetchImpl: hanging }).resolve('anhui-jjshtv', { timeoutMs: 20 })
  assert.equal(result.url, '')
  assert.match(result.desc, /超时 20ms/)
})

console.log(`\n全部通过：${passed} 项`)
