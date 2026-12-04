/** 四川广播电视台官网频道、账号鉴权与短效 HLS。 */
import { createHash } from 'node:crypto'
import { fetchUpstreamResponse } from '../../utils/hlsProxy.js'
import { proxyAwareFetch } from '../../utils/systemProxy.js'

export const SICHUAN_PAGE = 'https://www.sctv.com/channelLive'
export const SICHUAN_LIVE_PAGE = 'https://www.sctv.com/live/list'
export const SICHUAN_LIVE_API = 'https://gw.scgchc.com/app/v1/lives/list'
export const SICHUAN_LIVE_DETAIL_API = 'https://gw.scgchc.com/app/v1/lives'
// 官网播放器 2026-09 起换签的接口（旧的 /app/v1/anti/getLiveSecret 同期随播放域名一起换掉）：
// 参数是播放地址的路径与域名，回 auth_key 与有效期。
export const SICHUAN_AUTH_API = 'https://gw.scgchc.com/exp/v1/anti/user/getLiveSecret'
export const SICHUAN_MEDIA_HEADERS = Object.freeze({
  Origin: 'https://www.sctv.com',
  Referer: SICHUAN_PAGE,
})
export const SICHUAN_LIVE_MEDIA_HEADERS = Object.freeze({
  Origin: 'https://www.sctv.com',
  Referer: SICHUAN_LIVE_PAGE,
})

// 2026-09-16 起官网目录的电视播放地址换到 sub- 开头的域名；旧域名先留着，官网回退时不至于又断。
const MEDIA_HOSTS = new Set([
  'sub-tvshowf.scgczm.com',
  'sub-hmmslivef.scgczm.com',
  'tvshowf.scgczm.com',
  'hmmslivef.scgczm.com',
  'mmslivef.scgchc.com',
])
const CATALOG_TTL_MS = 4 * 60 * 60 * 1000
// 换签接口没给有效期时的保守值；给了就按官网播放器的节奏：到期前一分钟或用满九成时换新
const SIGNED_REFRESH_MS = 45 * 1000
const SIGNED_HARD_TTL_MS = 4 * 60 * 1000
const RETRY_MS = 10 * 1000
// 换签接口偶尔回 rs≠200「服务繁忙，请稍后重试」，隔一会儿再换通常就过了；不认 Token 和超时不重试
const SIGN_RETRY_DELAY_MS = 1000
// 全代理回源时子清单被拒就强制换签：同一频道隔这么久才换一次，免得 Token 失效时每次轮询都打换签接口
const RENEW_GAP_MS = 30 * 1000
const MEDIA_SIGN_TIMEOUT_MS = 8 * 1000
const DEFAULT_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
})

// 官网目录里省级频道只写「新闻频道」「文化旅游」这类通用名，播放列表里补上「四川」（issue #157），
// 与其他省模块的写法一致（河南新闻、贵州经济）；外部节目单也按带省名的台名对频道。
// 四川卫视、四川乡村、康巴卫视本来就能认出是哪台，不在表里的照官网原名。
const NAME_OVERRIDES = Object.freeze({
  新闻频道: '四川新闻',
  经济频道: '四川经济',
  文化旅游: '四川文化旅游',
  影视文艺: '四川影视文艺',
  妇女儿童: '四川妇女儿童',
})

let catalogCache = null
let catalogPending = null
const signedCache = new Map()
const signedPending = new Map()
const lastRenewAt = new Map()

/**
 * 换签接口不认这个 Token。官网对乱填的、过期的、被别处登录顶掉的 Token 一律回 rs 401「请登录后重试」，
 * 分不出是哪一种，所以提示不只说「过期」。官网代码还处理了网关直接回 HTTP 401 的情况，一并归到这里。
 */
export class TokenRejectedError extends Error {
  constructor(message = '四川官网不认当前 Token（已过期或已在别处失效），请在官网重新登录、确认能播放电视频道后重新获取') {
    super(message)
    this.name = 'TokenRejectedError'
  }
}

export function parseCredential(input) {
  let value = String(input ?? '').trim()
  if (!value) return ''
  value = value.replace(/^authorization\s*:\s*/i, '').replace(/^bearer\s+/i, '').trim()
  const assignment = value.match(/^scgc_useraccountinfo\s*=\s*(.+)$/is)
  if (assignment) value = assignment[1].trim()
  if (/^%7B/i.test(value)) {
    try { value = decodeURIComponent(value) } catch {}
  }
  if (value.startsWith('{')) {
    let parsed
    try { parsed = JSON.parse(value) } catch { throw new Error('四川账号 JSON 格式无效') }
    value = parsed?.access_token || parsed?.data?.access_token || parsed?.user?.access_token || ''
    if (!value) throw new Error('四川账号 JSON 中没有 access_token')
  }
  value = String(value).trim().replace(/^bearer\s+/i, '')
  if (!value || value.length > 12_000 || /[\s\x00-\x1f]/.test(value)) {
    throw new Error('四川 access_token 格式无效')
  }
  return value
}

/** 清单、子清单、AES 密钥和媒体分片统一限制在四川官方 CDN。 */
export function officialAssetUrl(raw) {
  const url = new URL(String(raw || '').trim())
  if (url.protocol !== 'https:' || url.username || url.password || !['', '443'].includes(url.port)
      || !MEDIA_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error('四川广电接口返回了非官方媒体地址')
  }
  return url.href
}

export function officialHlsUrl(raw) {
  const url = new URL(officialAssetUrl(raw))
  if (!url.pathname.toLowerCase().endsWith('.m3u8')) {
    throw new Error('四川广电接口返回的不是 HLS 地址')
  }
  return url.href
}

export function upstreamHeadersFor(raw) {
  const url = new URL(officialAssetUrl(raw))
  return url.hostname.toLowerCase() === 'mmslivef.scgchc.com'
    ? SICHUAN_LIVE_MEDIA_HEADERS
    : SICHUAN_MEDIA_HEADERS
}

export function applySichuanSecret(rawUrl, secret) {
  const url = new URL(officialHlsUrl(rawUrl))
  const authKey = String(secret || '').replace(/^auth_key=/, '')
  if (!authKey) throw new Error('四川播放鉴权接口没有返回 auth_key')
  url.searchParams.set('auth_key', authKey)
  return url.href
}

/**
 * 官网播放器给播放地址同一域名下的每一跳（子清单、分片、密钥）都挂上 auth_key，这里照做；
 * 别的官方域名只校验、不加签。
 */
export function signedAssetUrl(raw, host, authKey) {
  const url = new URL(officialAssetUrl(raw))
  if (authKey && url.hostname.toLowerCase() === host) url.searchParams.set('auth_key', authKey)
  return url.href
}

/**
 * 频道图标：官网直播页目录每个频道自带两张官方图，和播放地址同一次请求拿到。
 * squareImg 是 320×320 白底方图（同一个台标 + 各频道名，9 个频道都能区分；4K 是横版台标），
 * pcover 是直播页列表用的横版图，几个频道是透明底白字，浅色播放器里看不见，只在 squareImg 缺失时兜底。
 * 老频道给的是 /sctv/1/image/... 相对路径，按官网前端的 staticPrefixUrl（kscgc.scgchc.com）拼完整。
 */
export const SICHUAN_IMAGE_BASE = 'https://kscgc.scgchc.com/'

export function officialLogoUrl(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  try {
    const url = new URL(text, SICHUAN_IMAGE_BASE)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : ''
  } catch {
    return ''
  }
}

function fieldIn(segment, key) {
  return segment.match(new RegExp(`"${key}":"([^"]*)"`))?.[1] || ''
}

export function parseChannelList(html) {
  const decoded = String(html || '').replaceAll('\\"', '"').replaceAll('\\/', '/')
  const pattern = /\{"id":"([^"]+)","name":"([^"]+)","playAddress":"(https:[^"]+\.m3u8[^"]*)"/g
  const matches = [...decoded.matchAll(pattern)]
  const found = new Map()
  for (const [index, match] of matches.entries()) {
    const id = String(match[1])
    const name = String(match[2]).replace(/\s+/g, ' ').trim()
    if (!/^\d{1,20}$/.test(id) || !name || name.includes('购物') || found.has(id)) continue
    // 图标字段在同一个频道对象里、播放地址之后；截到下一个频道对象为止，缺字段时不会借用下一台的图。
    const end = Math.min(matches[index + 1]?.index ?? decoded.length, match.index + 4000)
    const segment = decoded.slice(match.index + match[0].length, end)
    try {
      found.set(id, {
        id,
        name,
        rawUrl: officialHlsUrl(match[3]),
        logo: officialLogoUrl(fieldIn(segment, 'squareImg')) || officialLogoUrl(fieldIn(segment, 'pcover')),
      })
    } catch {}
  }
  return [...found.values()]
}

async function request(raw, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
  try {
    const fetchImpl = options.fetchImpl || proxyAwareFetch
    return await fetchImpl(String(raw), {
      redirect: 'follow',
      headers: { ...DEFAULT_HEADERS, ...options.headers },
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
}

async function requestText(raw, options = {}) {
  const response = await request(raw, options)
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim())
  return { response, text }
}

async function requestChannelList(options = {}) {
  try {
    const { text } = await requestText(SICHUAN_PAGE, options)
    const rows = parseChannelList(text)
    if (rows.length < 8) throw new Error(`官网只解析到 ${rows.length} 个电视频道，页面结构可能已变化`)
    return rows
  } catch (error) {
    const reason = error?.name === 'AbortError'
      ? `超时 ${options.timeoutMs || 15000}ms`
      : (error?.message || String(error))
    throw new Error(`四川频道接口请求失败：${reason}`)
  }
}

function primeCatalogCache(rows, now = Date.now()) {
  if (!Array.isArray(rows) || !rows.length) return
  catalogCache = { rows, expiresAt: Number(now) + CATALOG_TTL_MS }
}

export async function fetchChannelList(options = {}) {
  const rows = await requestChannelList(options)
  primeCatalogCache(rows, options.now ?? Date.now())
  return rows
}

async function cachedChannelList(options = {}) {
  const now = Number(options.now ?? Date.now())
  if (catalogCache?.expiresAt > now) return catalogCache.rows
  if (!catalogPending) {
    catalogPending = requestChannelList(options)
      .then(rows => {
        primeCatalogCache(rows, now)
        return catalogCache.rows
      })
      .finally(() => { catalogPending = null })
  }
  return catalogPending
}

export function buildChannels(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => ({
    name: NAME_OVERRIDES[row.name] || row.name,
    deferredRef: `sichuan-${row.id}`,
    logo: row.logo || '',
    opts: ['network-caching=3000'],
    catchup: 'none',
  }))
}

export function buildLiveChannels(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => ({
    name: row.name,
    deferredRef: `sichuan-live-${row.id}`,
    logo: row.cover || '',
    opts: ['network-caching=3000'],
    catchup: 'none',
  }))
}

export function parseLiveList(payload) {
  if (Number(payload?.rs) !== 200 || !Array.isArray(payload?.data)) {
    throw new Error(payload?.error || payload?.message || '四川活动直播接口返回异常')
  }
  const seen = new Set()
  return payload.data.flatMap(item => {
    const id = String(item?.id || '')
    const name = String(item?.title || '').replace(/\s+/g, ' ').trim()
    if (!/^\d{1,20}$/.test(id) || !name || seen.has(id)) return []
    seen.add(id)
    return [{ id, name, cover: String(item?.cover || '') }]
  })
}

function extractLiveDetail(payload, expectedId = '') {
  const item = payload?.data
  if (Number(payload?.rs) !== 200 || !item || String(item.id || '') !== String(expectedId)) {
    throw new Error(payload?.error || payload?.message || '四川活动直播详情返回异常')
  }
  if (Number(item.status) !== 1) throw new Error('四川活动直播已经结束')
  const stream = (Array.isArray(item.stream) ? item.stream : [])
    .map(row => row?.address)
    .find(Boolean)
  if (!stream) throw new Error('四川活动直播当前没有播放地址')
  return {
    id: String(item.id),
    name: String(item.title || '').replace(/\s+/g, ' ').trim(),
    cover: String(item.cover || ''),
    url: officialHlsUrl(stream),
  }
}

async function requestLiveDetail(id, options = {}) {
  const { text } = await requestText(`${SICHUAN_LIVE_DETAIL_API}/${id}`, {
    ...options,
    headers: SICHUAN_LIVE_MEDIA_HEADERS,
  })
  let payload
  try { payload = JSON.parse(text) } catch { throw new Error('四川活动直播详情不是有效 JSON') }
  return extractLiveDetail(payload, id)
}

async function liveEventAvailable(item, options = {}) {
  const detail = await requestLiveDetail(item.id, options)
  const response = await request(detail.url, {
    ...options,
    headers: SICHUAN_LIVE_MEDIA_HEADERS,
  })
  if (!response.ok) return null
  const text = await response.text()
  return text.trimStart().startsWith('#EXTM3U') ? { ...item, ...detail } : null
}

export async function fetchLiveEvents(options = {}) {
  const { text } = await requestText(SICHUAN_LIVE_API, {
    ...options,
    headers: SICHUAN_LIVE_MEDIA_HEADERS,
  })
  let payload
  try { payload = JSON.parse(text) } catch { throw new Error('四川活动直播目录不是有效 JSON') }
  const candidates = parseLiveList(payload)
  const checked = await Promise.all(candidates.map(async item => {
    try { return await liveEventAvailable(item, options) } catch { return null }
  }))
  return checked.filter(Boolean)
}

async function requestSigned(row, accessToken, options = {}) {
  try {
    return await requestSignedOnce(row, accessToken, options)
  } catch (error) {
    if (error instanceof TokenRejectedError || error?.name === 'AbortError') throw error
    await new Promise(resolve => setTimeout(resolve, options.retryDelayMs ?? SIGN_RETRY_DELAY_MS))
    return requestSignedOnce(row, accessToken, options)
  }
}

async function requestSignedOnce(row, accessToken, options = {}) {
  const raw = new URL(row.rawUrl)
  const endpoint = new URL(SICHUAN_AUTH_API)
  endpoint.searchParams.set('streamName', raw.pathname)
  endpoint.searchParams.set('host', raw.hostname)
  const response = await request(endpoint, {
    ...options,
    headers: {
      authorization: `bearer ${accessToken}`,
      ...SICHUAN_MEDIA_HEADERS,
    },
  })
  const text = await response.text()
  if (response.status === 401) throw new TokenRejectedError()
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim())
  let payload
  try { payload = JSON.parse(text) } catch { throw new Error('四川播放鉴权接口没有返回有效 JSON') }
  if (Number(payload?.rs) === 401) throw new TokenRejectedError()
  const data = payload?.data || {}
  const authKey = String(data.auth_key || data.secret || '').replace(/^auth_key=/, '')
  if (Number(payload?.rs) !== 200 || !authKey) {
    throw new Error(payload?.error || payload?.message || '四川播放鉴权接口返回异常')
  }
  const now = Number(options.now ?? Date.now())
  const seconds = Number(data.expiresIn) > 0
    ? Number(data.expiresIn)
    : (Number(data.expiresAt) > 0 ? Number(data.expiresAt) - Math.floor(now / 1000) : 0)
  return {
    url: applySichuanSecret(row.rawUrl, authKey),
    host: raw.hostname.toLowerCase(),
    authKey,
    refreshAt: now + (seconds > 0 ? Math.max((seconds - 60) * 1000, seconds * 900) : SIGNED_REFRESH_MS),
    hardExpiresAt: now + (seconds > 0 ? seconds * 1000 : SIGNED_HARD_TTL_MS),
  }
}

function credentialKey(accessToken) {
  return createHash('sha256').update(accessToken).digest('base64url').slice(0, 16)
}

/**
 * renew：不管缓存是否还新鲜都去换一把新签名，换失败时直接抛出、缓存里的旧签名原样留着，
 * 由调用方决定要不要退回旧签名。
 */
async function cachedSigned(row, accessToken, options = {}, { renew = false } = {}) {
  const now = Number(options.now ?? Date.now())
  const key = `${credentialKey(accessToken)}:${row.id}`
  const cached = signedCache.get(key)
  if (!renew && (cached?.refreshAt > now || (cached?.retryAt > now && cached?.hardExpiresAt > now))) return cached

  let pending = signedPending.get(key)
  if (!pending) {
    pending = requestSigned(row, accessToken, options)
      .then(signed => {
        const entry = { ...signed, retryAt: 0 }
        signedCache.set(key, entry)
        return entry
      })
      .finally(() => {
        if (signedPending.get(key) === pending) signedPending.delete(key)
      })
    signedPending.set(key, pending)
  }
  try {
    return await pending
  } catch (error) {
    if (renew || !cached || cached.hardExpiresAt <= now) throw error
    cached.retryAt = now + RETRY_MS
    return cached
  }
}

function firstVariantUrl(text, base) {
  const lines = String(text).split('\n')
  const index = lines.findIndex(line => line.trim().startsWith('#EXT-X-STREAM-INF'))
  if (index === -1) return ''
  const next = lines.slice(index + 1).find(line => line.trim() && !line.trim().startsWith('#'))
  return next ? new URL(next.trim(), base).href : ''
}

async function requestManifest(url, options = {}) {
  const response = await request(url, { ...options, headers: upstreamHeadersFor(url) })
  const text = await response.text()
  if (!response.ok) throw new Error(`官方清单 HTTP ${response.status}`)
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('官方清单不是 HLS')
  return { text, url: response.url || url }
}

/** 主清单里有单独的音轨 / 字幕清单（EXT-X-MEDIA 带 URI）：码率子清单里只有画面 */
function hasRenditionPlaylists(text) {
  return /^#EXT-X-MEDIA:[^\n]*\bURI="/m.test(String(text))
}

/**
 * 取电视频道的媒体清单。多码率主清单在这里拍平：子清单同样要挂 auth_key，
 * 平台通用的拍平那一跳不会加签，交给它会拿到 403。
 *
 * 画面、声音分开的主清单不能拍平，拍平就只剩画面（四川卫视4K 是 4ksctv1-video 与
 * 4ksctv1-audio 两条，2026-12-04 群里报没声音）。这种原样交回，由全代理把两条子清单都登记成
 * 本机地址；之后播放器只轮询子清单，签名到期由 fetchProxyMedia 逐跳换新。
 */
async function requestTvManifest(signed, options = {}) {
  const master = await requestManifest(signed.url, options)
  if (hasRenditionPlaylists(master.text)) return master
  const variant = firstVariantUrl(master.text, master.url)
  if (!variant) return master
  return requestManifest(signedAssetUrl(variant, signed.host, signed.authKey), options)
}

/**
 * 刷新时拿第一个电视频道换一次签，确认官网还认这个 Token，免得后台显示正常、一播才报错。
 * 签名照常进缓存，播放时直接复用。官网不认时返回 { rejected }，检查没做完返回 { warning }，
 * 没问题时返回空对象。
 */
export async function checkToken(rows, accessToken, options = {}) {
  const row = Array.isArray(rows) ? rows[0] : null
  if (!row) return {}
  try {
    await cachedSigned(row, accessToken, options)
    return {}
  } catch (error) {
    if (error instanceof TokenRejectedError) return { rejected: error.message }
    const reason = error?.name === 'AbortError' ? '请求超时' : (error?.message || String(error))
    return { warning: `四川 Token 检查没有完成：${reason}` }
  }
}

export function claimsRef(ref) {
  return /^sichuan-\d{1,20}$/.test(String(ref || ''))
    || /^sichuan-live-\d{1,20}$/.test(String(ref || ''))
}

export async function resolveChannel(ref, ctx = {}) {
  try {
    const value = String(ref || '')
    const liveMatch = /^sichuan-live-(\d{1,20})$/.exec(value)
    if (liveMatch) {
      const event = await requestLiveDetail(liveMatch[1], {
        timeoutMs: ctx.timeoutMs,
        fetchImpl: ctx.fetchImpl,
      })
      return {
        url: event.url,
        desc: `${event.name}活动直播地址获取成功`,
        upstreamHeaders: upstreamHeadersFor,
        upstreamUrlTransform: officialAssetUrl,
      }
    }
    const match = /^sichuan-(\d{1,20})$/.exec(value)
    if (!match) return { url: '', desc: '四川频道引用格式错误' }
    const accessToken = parseCredential(ctx.config?.accessToken)
    if (!accessToken) return { url: '', desc: '四川频道需要先在后台关联官网登录 Token' }
    const rows = await cachedChannelList({
      timeoutMs: ctx.timeoutMs,
      fetchImpl: ctx.fetchImpl,
      now: ctx.now,
    })
    const row = rows.find(item => item.id === match[1])
    if (!row) return { url: '', desc: `四川频道 ${match[1]} 当前不在官网公开列表中` }
    const options = { timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, now: ctx.now, retryDelayMs: ctx.retryDelayMs }
    let signed = await cachedSigned(row, accessToken, options)
    let manifest
    try {
      manifest = await requestTvManifest(signed, options)
    } catch (error) {
      // 签名可能被提前作废：换一把新的再取一次清单。换签没成（官网偶尔回「服务繁忙」）就拿原签名再试，
      // 不先把还在有效期内的签名丢掉；两头都不行时报换签的错（服务繁忙、不认 Token），比清单 403 更能说明问题
      if (error?.name === 'AbortError') throw error
      let renewError = null
      try {
        signed = await cachedSigned(row, accessToken, options, { renew: true })
      } catch (failed) {
        if (failed?.name === 'AbortError') throw failed
        renewError = failed
      }
      try {
        manifest = await requestTvManifest(signed, options)
      } catch (retryError) {
        throw renewError || retryError
      }
    }
    return {
      url: signed.url,
      desc: `${row.name}短效播放地址获取成功`,
      manifestText: manifest.text,
      manifestUrl: manifest.url,
      upstreamHeaders: upstreamHeadersFor,
      upstreamUrlTransform: raw => signedAssetUrl(raw, signed.host, signed.authKey),
    }
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? '四川官方接口请求超时'
      : (error?.message || String(error))
    return { url: '', desc: `四川广电链接请求失败：${message}` }
  }
}

function isPlaylistRequest(url, method) {
  return (!method || method === 'GET') && new URL(url).pathname.toLowerCase().endsWith('.m3u8')
}

/**
 * 全代理回源（registry 的 fetchProxyMedia）：子清单、密钥、分片都换上这个频道当前的签名再取。
 *
 * 画面、声音分开的主清单（四川卫视4K）交给全代理后，播放器只轮询两条子清单、不再回到频道地址，
 * 登记时挂的 auth_key 一过期就会一直 403。这里按频道取缓存签名（快到期时 cachedSigned 自己换新）；
 * 子清单仍被官方 CDN 拒绝（签名被提前作废）就强制换一把再取一次，同一频道 RENEW_GAP_MS 内最多换一次。
 * 活动直播、没配 Token、换不到签名时按登记地址原样取，签名没过期照样能播。
 */
export async function fetchProxyMedia(ref, config, raw, options = {}) {
  const url = officialAssetUrl(raw)
  const match = /^sichuan-(\d{1,20})$/.exec(String(ref || ''))
  const accessToken = match ? parseCredential(config?.accessToken) : ''
  if (!accessToken) return fetchUpstreamResponse(url, options)
  const signOptions = { timeoutMs: MEDIA_SIGN_TIMEOUT_MS, fetchImpl: options.fetchImpl, now: options.now }
  let row = null
  let signed = null
  try {
    row = (await cachedChannelList(signOptions)).find(item => item.id === match[1]) || null
    if (row) signed = await cachedSigned(row, accessToken, signOptions)
  } catch {
    // 官网繁忙、Token 被拒：退回登记时的签名
  }
  if (!signed) return fetchUpstreamResponse(url, options)
  const response = await fetchUpstreamResponse(signedAssetUrl(url, signed.host, signed.authKey), options)
  if (response.status !== 403 || !isPlaylistRequest(url, options.method)) return response
  const key = `${credentialKey(accessToken)}:${row.id}`
  const now = Number(options.now ?? Date.now())
  if (now - (lastRenewAt.get(key) ?? -Infinity) < RENEW_GAP_MS) return response
  lastRenewAt.set(key, now)
  let renewed
  try {
    renewed = await cachedSigned(row, accessToken, signOptions, { renew: true })
  } catch {
    return response
  }
  if (renewed.authKey === signed.authKey) return response
  try { await response.body?.cancel() } catch {}
  return fetchUpstreamResponse(signedAssetUrl(url, renewed.host, renewed.authKey), options)
}

export function clearCache() {
  catalogCache = null
  catalogPending = null
  signedCache.clear()
  signedPending.clear()
  lastRenewAt.clear()
}
