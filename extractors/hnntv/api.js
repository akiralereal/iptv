/** 海南网络广播电视台的频道列表、播放签名接口与短效地址缓存。 */
import fetch from 'node-fetch'
import { CHANNELS } from './channels.js'

// 频道表是 channels.js 里固定的七套，不再向官网要：原来的 www.hnntv.cn/api/channel 在 2026-12-19 官网改版后
// 404，新的频道接口（/mi4-web/tv/get_chanel_list）编号、名称没变，但给的是另一套带 tk 的地址。
// 播放签名接口（ps.hnntv.cn/ps/livePlayUrl，按频道代码取）没动，官网直播页也还留着，取流只靠它。
export const LIVE_PLAY_URL = 'https://ps.hnntv.cn/ps/livePlayUrl'

const STREAM_REFRESH_MS = 90 * 60 * 1000
const STREAM_RETRY_MS = 60 * 1000
const EXPIRY_SKEW_MS = 5 * 60 * 1000
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const CHANNEL_BY_ID = new Map(CHANNELS.map(channel => [channel.id, channel]))
const streamCache = new Map()
const streamPending = new Map()

function requestHeaders() {
  return {
    'User-Agent': UA,
    Origin: 'https://www.hnntv.cn',
    Referer: 'https://www.hnntv.cn/',
    Accept: 'application/json, text/plain, */*',
  }
}

function officialStreamUrl(raw) {
  try {
    const url = new URL(String(raw || '').trim())
    return url.protocol === 'https:'
      && (url.hostname === 'hnntv.cn' || url.hostname.endsWith('.hnntv.cn'))
      && /\.m3u8$/i.test(url.pathname)
      ? url.href
      : ''
  } catch {
    return ''
  }
}

export function buildChannels() {
  return CHANNELS.map(channel => ({
    name: channel.name,
    deferredRef: `hnntv-${channel.id}`,
    catchup: 'none',
    logo: channel.logo,
  }))
}

/** `_upt` 末十位是秒级到期时间；签名地址必须是官方域名下的 https HLS。 */
function signedStream(raw, now) {
  const href = officialStreamUrl(raw)
  if (!href) return null
  const token = new URL(href).searchParams.get('_upt') || ''
  const match = /^[0-9a-f]{8}(\d{10})$/i.exec(token)
  const expiresAt = Number(match?.[1] || 0) * 1000
  if (!match || expiresAt <= Number(now) + EXPIRY_SKEW_MS) return null
  return { url: href, expiresAt }
}

export async function fetchLiveStream(row, { timeoutMs = 10000, fetchImpl = fetch, now = Date.now() } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const url = new URL(LIVE_PLAY_URL)
  url.searchParams.set('channelCode', row.code)
  url.searchParams.set('appCode', '')
  url.searchParams.set('token', '')
  try {
    const response = await fetchImpl(url.href, {
      headers: requestHeaders(),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const payload = await response.json()
    const stream = Number(payload?.businessCode) === 200
      ? signedStream(payload?.resultSet?.[0]?.url, now)
      : null
    if (!stream) throw new Error(payload?.description || '返回中没有可用的短效 HLS')
    return stream
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : (error?.message || String(error))
    throw new Error(`${row.name}播放签名请求失败：${reason}`)
  } finally {
    clearTimeout(timer)
  }
}

async function cachedLiveStream(row, options = {}) {
  const now = Number(options.now ?? Date.now())
  const cached = streamCache.get(row.id)
  if (cached?.refreshAt > now && cached?.validUntil > now) return { ...cached, staleFallback: false }
  if (cached?.retryAt > now && cached?.validUntil > now) return { ...cached, staleFallback: true }

  let pending = streamPending.get(row.id)
  if (!pending) {
    pending = fetchLiveStream(row, options)
      .then(stream => {
        const validUntil = stream.expiresAt - EXPIRY_SKEW_MS
        const entry = {
          url: stream.url,
          refreshAt: Math.min(now + STREAM_REFRESH_MS, validUntil),
          validUntil,
          retryAt: 0,
        }
        streamCache.set(row.id, entry)
        return entry
      })
      .finally(() => {
        if (streamPending.get(row.id) === pending) streamPending.delete(row.id)
      })
    streamPending.set(row.id, pending)
  }
  try {
    return { ...await pending, staleFallback: false }
  } catch (error) {
    if (!cached || cached.validUntil <= now) throw error
    cached.retryAt = now + STREAM_RETRY_MS
    return { ...cached, staleFallback: true }
  }
}

/**
 * 交给播放器的地址改成 http。官方只给 https，可播放器请求的是本机的 http 地址，302 到 https 是跨协议跳转：
 * ExoPlayer 默认不跟、安卓系统 HttpURLConnection 也不跟，电视上这类播放器打不开。两个 CDN 域名
 *（live2、livessws）http 清单和分片都能取（2026-12-13 实测），换成 http 就是 http 跳 http，和咪咕一样。
 * 签名、缓存和地址校验仍按官方 https 原样做，只在交出去时换协议。
 */
export function playerUrl(raw) {
  const url = new URL(raw)
  url.protocol = 'http:'
  return url.href
}

export async function resolveChannel(ref, ctx = {}) {
  try {
    const match = /^hnntv-(\d{1,3})$/.exec(String(ref || ''))
    const definition = match && CHANNEL_BY_ID.get(match[1])
    if (!definition) return { url: '', desc: '海南网台频道引用格式错误' }
    const stream = await cachedLiveStream(definition, {
      timeoutMs: ctx.timeoutMs,
      fetchImpl: ctx.fetchImpl,
      now: ctx.now,
    })
    return {
      url: playerUrl(stream.url),
      desc: stream.staleFallback
        ? `${definition.name}播放签名暂时失败，沿用上一份可用地址`
        : `${definition.name}播放地址获取成功`,
    }
  } catch (error) {
    return { url: '', desc: `海南网台链接请求失败：${error?.message || String(error)}` }
  }
}

export function clearCache() {
  streamCache.clear()
  streamPending.clear()
}
