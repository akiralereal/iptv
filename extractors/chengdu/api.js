import { proxyAwareFetch } from '../../utils/systemProxy.js'
import { CHANNELS, CHANNEL_BY_REF } from './channels.js'

export { CHANNELS }
// 看度官网移动版用的内容接口；旧的 mob.api.cditv.cn 2026-12-12 起域名解析不到。
export const API_BASE = 'https://rmtapi.cditv.cn/show/'
const MAX_TEXT_BYTES = 512 * 1024

const OFFICIAL_HOST = /(^|\.)cditv\.cn$/

/** 路径里带频道标识的段（去掉扩展名，忽略 live 与末尾的清单文件名）必须都属于本频道。 */
function matchesChannel(pathname, channel) {
  const keys = pathname.split('/').slice(1, -1).map(part => part.split('.')[0].toLowerCase())
    .filter(part => part && part !== 'live')
  return keys.length > 0 && keys.every(key => channel.streamKeys.includes(key))
}

export function officialPlayUrl(raw, channel) {
  let url
  try { url = new URL(raw) } catch { throw new Error('官方播放地址无效') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || url.port || url.hash || !OFFICIAL_HOST.test(url.hostname) || !url.pathname.endsWith('.m3u8')
      || !matchesChannel(url.pathname, channel)
      || !url.searchParams.get('wsSecret') || !url.searchParams.get('wsTime')) {
    throw new Error('官方播放地址不符合频道配置')
  }
  // 成都主频道的 HTTP 地址升级为 HTTPS；区县保留官方协议。
  if (channel.main) url.protocol = 'https:'
  return url.href
}

export function playUrlFromPayload(payload, channel) {
  if (payload?.state !== true || payload?.result !== 1 || payload?.code !== 0 || !payload?.data) {
    throw new Error('官方接口当前没有可用频道数据')
  }
  const data = payload.data
  // 12-12 起高清只放在 iOS 字段（android_HDlive_url 为空），安卓字段留作旧形态兜底。
  const candidates = [...new Set([
    channel.main && data.ios_HDlive_url, channel.main && data.android_HDlive_url, data.android_url, data.ios_url,
  ].filter(Boolean))]
  if (!candidates.length) throw new Error('官方接口当前没有直播地址')
  // 高清地址不合规时退回标清，两者都不合规才报错。
  let lastError
  for (const raw of candidates) {
    try { return officialPlayUrl(raw, channel) } catch (error) { lastError = error }
  }
  throw lastError
}

export async function requestPlayUrl(channel, { fetchImpl = proxyAwareFetch, timeoutMs = 8000 } = {}) {
  let response
  try {
    response = await fetchImpl(`${API_BASE}${channel.cat}-${channel.code}.html`, {
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    })
  } catch (error) {
    throw new Error(['AbortError', 'TimeoutError'].includes(error?.name) ? '官方接口请求超时' : '官方接口网络请求失败')
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error(`官方接口 HTTP ${response.status}`)
  }
  if (Number(response.headers.get('content-length')) > MAX_TEXT_BYTES) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error('官方接口响应过大')
  }
  const chunks = []
  let size = 0
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > MAX_TEXT_BYTES) throw new Error('官方接口响应过大')
      chunks.push(Buffer.from(chunk))
    }
  } catch (error) {
    if (error?.message === '官方接口响应过大') throw error
    throw new Error(['AbortError', 'TimeoutError'].includes(error?.name) ? '官方接口请求超时' : '官方接口响应读取失败')
  }
  let payload
  try { payload = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) }
  catch { throw new Error('官方接口返回无效 JSON') }
  return playUrlFromPayload(payload, channel)
}

export function buildChannels() {
  return CHANNELS.map(channel => ({
    name: channel.name, deferredRef: channel.ref, catchup: 'none', logo: channel.logo,
    opts: ['network-caching=3000'],
  }))
}

export function claimsRef(ref) {
  return typeof ref === 'string' && CHANNEL_BY_REF.has(ref)
}

/**
 * 播放器请求的是本机的 http 地址，302 到 https 是跨协议跳转：ExoPlayer 默认不跟、安卓系统
 * HttpURLConnection 也不跟，电视上这类播放器打不开。主频道（cdn1.cditv.cn）和区县（quxian.pull.cditv.cn）
 * 的 http 都回 403，换不回 http，只能不让播放器跳（2026-12-13 实测）：
 * - 区县：分片不绑取清单的 IP（大陆四个不同运营商的探针取本机拿到的分片都是 200），本机直出清单、分片直连；
 * - 主频道：网宿签名按 IP 绑（wsBindIP=2，同一分片大陆其他 IP 都 403），本机取清单、播放器取分片会对不上，
 *   清单与分片都由本机转发。cdn1 有 IPv6、子清单主机只有 IPv4，固定走 IPv4，免得两跳出口不同。
 * 官方给 http 的照旧 302（http 跳 http）。
 */
export function playRoute(url, channel) {
  if (new URL(url).protocol !== 'https:') return {}
  // 主频道调度偶发 404，子清单的 IP 绑定会话失效时回 403。后者需从调度清单重新获取子地址。
  return channel.main
    ? { proxyHls: true, upstreamFamily: 4, retryManifestOn: { master: 404, variant: 403 } }
    : { relayHls: true }
}

export function createResolver({ fetchImpl = proxyAwareFetch } = {}) {
  return {
    async resolve(ref, ctx = {}) {
      const channel = CHANNEL_BY_REF.get(ref)
      if (!channel) return { url: '', desc: '成都频道引用格式错误' }
      try {
        const url = await requestPlayUrl(channel, { fetchImpl: ctx.fetchImpl || fetchImpl, timeoutMs: ctx.timeoutMs ?? 8000 })
        return { url, desc: `${channel.name} 官方直播地址获取成功`, ...playRoute(url, channel) }
      } catch (error) {
        return { url: '', desc: `${channel.name} 取流失败：${error.message}` }
      }
    },
  }
}

export const resolveChannel = createResolver().resolve
