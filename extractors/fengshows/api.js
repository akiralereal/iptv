import { HEADER_CATCHUP } from '../../utils/channelCatchup.js'
import { hasReplayQuery, ReplayError, requestReplay } from './replay.js'
import { CHANNELS, channelRef, replayRef, REPLAY_DAYS, REPLAY_API } from './channels.js'
import { printYellow } from '../../utils/colorOut.js'

export { CHANNELS }

const API = 'https://api.fengshows.cn/'
const CLIENT = 'app(fs-web,1000000);'
const EXPIRED = '凤凰秀登录凭证无效或已过期，请更新 Token；无需购买付费会员'

/** 官网回 10005「賬號已過期，請重新登錄」：Token 过期、退出登录或乱填都是这一种回应。 */
export class TokenRejectedError extends Error {
  constructor() {
    super(EXPIRED)
    this.name = 'TokenRejectedError'
  }
}

export const TOKEN_REJECTED_NOTICE = '凤凰秀官网不认当前 Token（账号已过期或已退出登录），三台已自动改用游客 480p；请在官网重新登录后重新获取 Token'

// 官网已经拒过的 Token。播放时直接走游客，不再每次先撞一次 10005；
// 换了 Token 自然不再相等，刷新检查重新通过时清掉。只在内存里，重启后由下一次播放或刷新重新确认。
let rejectedToken = ''

function markRejected(token) {
  if (rejectedToken === token) return
  rejectedToken = token
  printYellow(TOKEN_REJECTED_NOTICE)
}

/** 后台状态接口用：当前生效的 Token 是否已被官网拒绝（见 registry.js 的 credentialRejected）。 */
export function credentialRejected(config) {
  let token = ''
  try { token = parseToken(config?.token || '') } catch { return '' }
  return token && token === rejectedToken ? TOKEN_REJECTED_NOTICE : ''
}

/** 测试用：清掉内存里记下的被拒 Token。 */
export function resetTokenState() {
  rejectedToken = ''
}

export function parseToken(input = '') {
  if (typeof input !== 'string' || input.length > 12000) throw new Error('凤凰秀 Token 格式无效')
  let value = input.trim()
  if (!value) return ''
  const cookie = /(?:^|;\s*)App\.user\.token=([^;]*)/.exec(value.replace(/^Cookie:\s*/i, ''))
  if (cookie) value = cookie[1]
  try { value = decodeURIComponent(value) } catch { throw new Error('凤凰秀 Cookie 编码无效') }
  if (value.startsWith('"')) {
    try { value = JSON.parse(value) } catch { throw new Error('凤凰秀 Token 格式无效') }
  }
  if (typeof value !== 'string' || !value || value.length > 8192 || /[^\x21-\x7e]|[";,]/.test(value)) {
    throw new Error('请粘贴凤凰秀 App.user.token 的值或包含它的 Cookie')
  }
  return value
}

export function officialMediaUrl(raw) {
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !/(^|\.)fengshows\.(cn|com)$/.test(url.hostname) ||
      (url.port && !['80', '443', '8484'].includes(url.port)) || !/\.flv$/i.test(url.pathname)) {
    throw new Error('凤凰秀返回了不支持的直播地址')
  }
  return url
}

export function buildGroups() {
  return [{ name: '香港', dataList: CHANNELS.map(channel => ({
    name: channel.name, deferredRef: channelRef(channel),
    logo: channel.logo, groupTitle: '香港', ...HEADER_CATCHUP, catchupDays: REPLAY_DAYS,
  })) }]
}

export function claimsRef(ref) {
  return CHANNELS.some(channel => ref === channelRef(channel) || ref === replayRef(channel))
}

// 官网的拒绝页与账号失效（业务码 10005）分开处理。只记录请求阶段和状态码，
// 不把错误页、请求地址或账号头带入日志。
class ApiResponseError extends Error {
  constructor(path, status, replay) {
    const step = path === 'hub/live/auth-url' ? (replay ? '回看取址' : '直播取址') : '频道详情'
    const reason = status === 418 ? ' HTTP 418，凤凰秀拒绝了本次请求，请稍后重试'
      : Number.isInteger(status) ? ` HTTP ${status}` : '收到网页，未取得接口数据'
    super(`凤凰秀${step}接口${reason}`)
  }
}

async function api(path, params, { token, fetchImpl = fetch, timeoutMs = 10000, replay = false }) {
  const url = new URL(path, replay ? REPLAY_API : API)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  const response = await fetchImpl(url, {
    redirect: 'error', // Account headers must not follow a redirect.
    headers: { Accept: 'application/json', 'fengshows-client': CLIENT, ...(token ? { token } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {})
    throw new ApiResponseError(path, response.status, replay)
  }
  let body
  try { body = await response.json() }
  catch (error) {
    if (error instanceof SyntaxError && /^text\/html\b/i.test(response.headers?.get('content-type'))) {
      throw new ApiResponseError(path, undefined, replay)
    }
    throw error
  }
  // 回看带 Token 要 720p 时，官网对失效 Token 同样回 10005；游客回看的 10005 不是 Token 问题。
  if ((!replay || token) && String(body?.status) === '10005') throw new TokenRejectedError()
  if (body?.status !== undefined && String(body.status) !== '0') throw new Error('凤凰秀接口拒绝请求')
  return body?.status === undefined ? body : body.data
}

// 已知不含请求头等敏感内容的错误措辞；传输层异常可能带上请求头，只能换成通用说法。
const SAFE_ERROR = /^(凤凰秀接口拒绝请求|凤凰秀登录凭证无效或已过期，请更新 Token；无需购买付费会员|凤凰秀 Token 格式无效|凤凰秀 Cookie 编码无效|请粘贴凤凰秀 App\.user\.token 的值或包含它的 Cookie|凤凰秀返回了不支持的直播地址)$/

function safeMessage(error, fallback) {
  return error instanceof ApiResponseError || SAFE_ERROR.test(error?.message) ? error.message : fallback
}

async function requestLive(channel, token, base) {
  const options = { ...base, token }
  const detail = await api(`hub/resource/live/${channel.id}`, { platform: 'web' }, options)
  if (!detail || detail.available === 0 || detail.region_unauthorized || detail.live_type !== 'tv') {
    return { url: '', desc: '该凤凰卫视频道当前不可访问' }
  }
  const quality = token ? 'fhd' : 'hd'
  const ticket = await api('hub/live/auth-url', { live_qa: quality, live_id: channel.id }, options)
  officialMediaUrl(ticket?.live_url)
  // Each connection obtains a fresh signature; do not cache signed URLs.
  return { url: ticket.live_url, desc: '', quality, validateMediaUrl: officialMediaUrl }
}

export async function resolveChannel(ref, ctx = {}) {
  const channel = CHANNELS.find(item => ref === channelRef(item) || ref === replayRef(item))
  if (!channel) return { url: '', desc: '未知的凤凰卫视直播频道' }
  const options = { fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs || 10000 }
  if (ref === replayRef(channel) || hasReplayQuery(ctx.query)) {
    // 配了 Token 回看也要 720p（2026-12-14 实测普通账号 fhd 为 1280×720）；Token 被拒同直播一样记下，改走游客 480p。
    let token = ''
    try { token = parseToken(ctx.config?.token || '') } catch { /* 格式不对按游客 */ }
    if (token && token === rejectedToken) token = ''
    try {
      try {
        return await requestReplay(channel, ctx.query, { ...options, replay: true, token }, api, ctx.now)
      } catch (error) {
        if (!token || !(error instanceof TokenRejectedError)) throw error
        markRejected(token)
        return await requestReplay(channel, ctx.query, { ...options, replay: true }, api, ctx.now)
      }
    } catch (error) {
      return {
        url: '', status: error instanceof ReplayError ? error.status : 502,
        desc: error instanceof ReplayError ? error.message : safeMessage(error, '凤凰秀回看取流失败，请稍后重试'),
      }
    }
  }
  try {
    let token = parseToken(ctx.config?.token || '')
    if (token && token === rejectedToken) token = ''
    try {
      return await requestLive(channel, token, options)
    } catch (error) {
      if (!token || !(error instanceof TokenRejectedError)) throw error
      // Token 过期不该让三台一起断：记下来让后台提醒，这一次和之后都改走游客 480p
      markRejected(token)
      return await requestLive(channel, '', options)
    }
  } catch (error) {
    // Transport errors can embed request headers; expose only known safe messages.
    return { url: '', desc: safeMessage(error, '凤凰卫视取流失败，请检查网络或稍后重试') }
  }
}

/**
 * 刷新时用 Token 要一次 720p 签名，确认官网还认它，免得后台显示「已配置」、一播才发现过期。
 * 返回 { rejected } 或 { warning }；没配 Token 或检查通过时返回空对象。
 */
export async function checkToken(config, ctx = {}) {
  const token = parseToken(config?.token || '')
  if (!token) return {}
  try {
    await api('hub/live/auth-url', { live_qa: 'fhd', live_id: CHANNELS[0].id },
      { token, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs || 10000 })
    if (rejectedToken === token) rejectedToken = ''
    return {}
  } catch (error) {
    if (error instanceof TokenRejectedError) {
      markRejected(token)
      return { rejected: TOKEN_REJECTED_NOTICE }
    }
    return { warning: `凤凰秀 Token 检查没有完成：${safeMessage(error, '网络异常或接口超时')}` }
  }
}
