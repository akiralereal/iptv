/**
 * 辽宁「北斗融媒」省台与沈阳台目录、直播鉴权（version=6）与阿里云 HLS 短签名。
 * 官方接口按网络放行：拒绝时整页回阿里云 WAF 405，见 beidou-research.md。
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import fetch from 'node-fetch'
import { createOauthSign, decodeOauth } from './auth.js'

const UA = 'okhttp/4.12.0'
const CATALOG_TTL_MS = 10 * 60 * 1000
const STATUS_INTERVAL_MS = 1000
const STATUS_REUSE_MS = 60 * 1000
const CATALOG_RETRY_MS = 60 * 1000
const RATE_LIMIT_MS = 5 * 60 * 1000
const RATE_LIMIT_MESSAGE = 'HTTP 429（官方请求限流，稍后重试）'
const MAX_LIVE_AGE_MS = 30 * 60 * 1000
const STREAM_TTL_SECONDS = 30 * 60
const AUTH_TTL_MS = 10 * 60 * 1000
const AUTH_RETRY_MS = 5000

// CDN Referer 会轮换，必须从 getOauth 动态取得，不能把某次解析结果固定在这里。
export const TENANTS = [
  {
    id: 'liaoning', label: '辽宁省台', group: '辽宁', host: 'bdrm.bdy.lnyun.com.cn', tabId: 3,
    streamHost: 'bdrmtvzb.lnyun.com.cn',
  },
  {
    id: 'shenyang', label: '沈阳台', group: '辽宁', host: 'sygbdst.bdy.lnyun.com.cn', tabId: 2,
    streamHost: 'sygbdsttvzb.lnyun.com.cn',
  },
]

const TENANT_BY_ID = new Map(TENANTS.map(tenant => [tenant.id, tenant]))

// 只收录官方「看电视」页当前声明的正式频道。白名单避免专题直播间混入常驻频道。
// 频道编号两家租户不重复，频道引用只带编号（liaoning-<编号>），租户从这里查。
const CHANNELS = new Map(Object.entries({
  c077b260424404846285cba1e1759280: ['liaoning', '辽宁卫视'],
  '10d3de0d03c62e85a1a281bbde8b6952': ['liaoning', '辽宁都市'],
  '918510749a0f319ec12ff695b1c95230': ['liaoning', '辽宁影视剧'],
  '854e7044de9fef5163ae36fabb72de56': ['liaoning', '辽宁教育青少'],
  '078ce87dcf5384d51e4655cb962fda18': ['liaoning', '辽宁生活'],
  e0bb9a7fd9afa954658bc50d0681cd49: ['liaoning', '辽宁体育休闲'],
  '8e95535378bd3e5f7494bc23ab1cb117': ['liaoning', '辽宁北方'],
  '7ff8ce0d226f2eb92e332be0cb13b406': ['liaoning', '新动漫'],
  fb3cf5af7cd3bcbde56c280cad2e64cb: ['liaoning', '辽宁移动电视'],
  '7e29bde4f41ca08642b7fc3ce4eb1ae4': ['liaoning', '家庭理财'],
  d447fcc472f14c7f14872d4e26b12d8f: ['shenyang', '沈阳新闻综合'],
  eaecc3f39a6e94f2ac6197c229b4cd6b: ['shenyang', '沈阳经济'],
  acb1a5713531ac7feb7836b1b4db442c: ['shenyang', '沈阳公共'],
}).map(([id, [tenantId, name]]) => [id, { tenantId, name }]))

let catalogCache = new Map()
let authCache = new Map()
let authPending = new Map()

function apiHeaders(tenant) {
  return { 'User-Agent': UA, backos: 'phone', Referer: `https://${tenant.host}`, Accept: 'application/json' }
}

function rateLimitError(response) {
  const retryAfter = response.headers?.get?.('retry-after')
  const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now()
  const error = new Error(RATE_LIMIT_MESSAGE)
  error.retryMs = Math.max(RATE_LIMIT_MS, delay || 0)
  return error
}

async function requestJson(url, tenant, { timeoutMs = 10000, fetchImpl = fetch, method = 'GET' } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { method, headers: apiHeaders(tenant), signal: controller.signal })
    if (response.status === 429) {
      response.body?.destroy?.()
      response.body?.cancel?.().catch(() => {})
      throw rateLimitError(response)
    }
    // 405 是阿里云 WAF 按网络拦截（整页 HTML，不是接口错误），用户看提醒就该知道是网络问题
    if (response.status === 405) throw new Error('HTTP 405（官方拒绝了这台服务器所在的网络）')
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const payload = await response.json()
    if (Number(payload?.code) === 429) throw rateLimitError(response)
    if (Number(payload?.code) !== 200) throw new Error(payload?.msg || `接口状态 ${payload?.code}`)
    return payload
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`超时 ${timeoutMs}ms`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function cachedTenantAuth(tenant, channelId, options) {
  const now = Number(options.now ?? Date.now())
  // 同一 CDN 的频道共享鉴权；局部引用避免清缓存时旧请求写回新缓存。
  const cache = authCache
  const pending = authPending
  const cached = cache.get(tenant.id)
  if (cached?.expiresAt > now) return cached.auth
  if (cached?.retryAt > now) throw new Error(cached.error)
  if (!pending.has(tenant.id)) {
    const params = new URLSearchParams({ domainId: channelId, version: '6', sign: createOauthSign(channelId, now) })
    const request = requestJson(`https://${tenant.host}/cloud/apis/live/api/domain/getOauth?${params}`, tenant, {
      ...options, method: 'POST',
    }).then(payload => {
      const auth = decodeOauth(payload, tenant.streamHost)
      // referTimeOut 为剩余秒数。提前 30 秒刷新，并至多缓存 10 分钟。
      const ttl = Math.max(0, Math.min(AUTH_TTL_MS, auth.remainingSeconds * 1000 - 30000))
      cache.set(tenant.id, { auth, expiresAt: now + ttl })
      return auth
    }).catch(error => {
      // 失败重试短暂退避，过期 Referer 不再回退使用。
      cache.set(tenant.id, { retryAt: nowOf(options) + (error.retryMs || AUTH_RETRY_MS), error: error.message })
      throw error
    }).finally(() => pending.delete(tenant.id))
    pending.set(tenant.id, request)
  }
  return pending.get(tenant.id)
}

function parsePageConfig(raw) {
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw }
  catch { return null }
}

/** 从一个 tab 响应中提取正式电视节目，供生产代码和单测共用。 */
export function normalizePrograms(payload, tenantId) {
  const tenant = TENANT_BY_ID.get(String(tenantId || ''))
  if (!tenant) return []
  const rows = []
  const seen = new Set()
  for (const page of Array.isArray(payload?.data) ? payload.data : []) {
    if (Number(page?.type) !== 22) continue
    const programs = parsePageConfig(page?.config)?.programs
    for (const program of Array.isArray(programs) ? programs : []) {
      const id = String(program?.id || '').trim()
      const channel = CHANNELS.get(id)
      if (channel?.tenantId !== tenant.id || seen.has(id)) continue
      seen.add(id)
      rows.push({
        id,
        tenantId: tenant.id,
        name: channel.name,
        logo: String(program?.cover || '').trim().replace(/^http:\/\//i, 'https://'),
      })
    }
  }
  return rows
}

/** 官方当前播放接口：只接受 playableType=live 及对应租户 CDN 上的 HTTPS HLS。 */
export function playableStreamOf(payload, tenantId) {
  const tenant = TENANT_BY_ID.get(String(tenantId || ''))
  const type = String(payload?.data?.playableType || '').trim()
  const programName = String(payload?.data?.programName || '').trim()
  if (!tenant || Number(payload?.code) !== 200 || type !== 'live') {
    return { url: '', type, programName }
  }
  const playable = parsePageConfig(payload?.data?.playableUrl)
  const raw = String(playable?.m3u8 || '').trim()
  try {
    const url = new URL(raw)
    return {
      url: url.protocol === 'https:' && url.hostname === tenant.streamHost && /\.m3u8$/i.test(url.pathname)
        ? url.href : '',
      type,
      programName,
    }
  } catch { return { url: '', type, programName } }
}

// 刷目录与点播共用同一个租户的请求队列。点播只查所选频道，不再把整页扫一遍。
function stateFor(tenant) {
  if (!catalogCache.has(tenant.id)) {
    catalogCache.set(tenant.id, {
      programs: [], expiresAt: 0, pagePending: null, failures: new Map(),
      streams: new Map(), pending: new Map(), queue: Promise.resolve(), nextAt: 0, retryAt: 0,
    })
  }
  return catalogCache.get(tenant.id)
}

function nowOf(options) {
  return Number(options.now ?? Date.now())
}

function checkCooldown(state, options) {
  if (state.retryAt > nowOf(options)) throw new Error(RATE_LIMIT_MESSAGE)
}

async function catalogRequest(path, tenant, state, options) {
  checkCooldown(state, options)
  const failure = state.failures.get(path)
  if (failure?.retryAt > nowOf(options)) throw failure.error
  state.failures.delete(path)
  try {
    return await requestJson(`https://${tenant.host}/cloud/apis/${path}`, tenant, options)
  } catch (error) {
    // 429 暂停整个租户的状态探测，其他错误只让这一条接口退避。
    if (error.retryMs) state.retryAt = nowOf(options) + error.retryMs
    else state.failures.set(path, { error, retryAt: nowOf(options) + CATALOG_RETRY_MS })
    throw error
  }
}

async function tenantPrograms(tenant, state, options, refresh) {
  if (!refresh && state.expiresAt > nowOf(options)) return state.programs
  if (!state.pagePending) {
    state.pagePending = catalogRequest(`facade/app/tab/page?tabId=${tenant.tabId}`, tenant, state, options)
      .then(page => {
        const programs = normalizePrograms(page, tenant.id)
        if (!programs.length) throw new Error(`${tenant.label}“看电视”页没有匹配到正式频道`)
        for (const id of state.streams.keys()) {
          if (!programs.some(program => program.id === id)) state.streams.delete(id)
        }
        state.programs = programs
        state.expiresAt = nowOf(options) + CATALOG_TTL_MS
        return programs
      }).finally(() => { state.pagePending = null })
  }
  return state.pagePending
}

async function programStatus(tenant, state, program, options, refresh = false) {
  const { id } = program
  const cached = state.streams.get(id)
  // 定时刷新重新核对状态，只合并刚查过的结果，避免十分钟的定时器与逐台查询时间错开后漏刷一轮。
  const ttl = refresh ? STATUS_REUSE_MS : CATALOG_TTL_MS
  if (cached && cached.checkedAt + ttl > nowOf(options)) return cached
  if (!state.pending.has(id)) {
    const task = state.queue.then(async () => {
      checkCooldown(state, options)
      const delay = state.nextAt - nowOf(options)
      if (delay > 0) await (options.sleep || sleep)(delay)
      const payload = await catalogRequest(`live/api/program/getPlayableUrl?domainId=${id}`, tenant, state, options)
      const stream = playableStreamOf(payload, tenant.id)
      if (!stream.url && !['none', 'replay'].includes(stream.type)) {
        state.streams.delete(id)
        throw new Error(`${program.name}未返回有效的直播状态或 HLS 地址`)
      }
      // 明确的 none/replay 也要覆盖旧直播状态，只有请求失败才允许短时沿用。
      const status = { ...stream, checkedAt: nowOf(options) }
      state.streams.set(id, status)
      return status
    }).finally(() => {
      state.nextAt = nowOf(options) + STATUS_INTERVAL_MS
      state.pending.delete(id)
    })
    state.pending.set(id, task)
    state.queue = task.catch(() => {})
  }
  return state.pending.get(id)
}

function recentLive(state, id, options, error) {
  if (/^HTTP (401|403|405)\b/.test(error.message)) return null
  const last = state.streams.get(id)
  return last?.url && last.checkedAt + MAX_LIVE_AGE_MS > nowOf(options) ? last : null
}

function liveRow(program, status) {
  return { ...program, url: status.url, type: status.type, programName: status.programName, error: '' }
}

export async function fetchTenantRows(tenantId, options = {}) {
  const tenant = TENANT_BY_ID.get(String(tenantId || ''))
  if (!tenant) throw new Error(`未知北斗融媒租户：${tenantId}`)
  const state = stateFor(tenant)
  const rows = []
  const skipped = []
  const warnings = new Set()
  let programs
  try {
    programs = await tenantPrograms(tenant, state, options, true)
  } catch (error) {
    // 目录本身失败时不再遍历请求播放接口，也不延长旧结果的有效期。
    for (const program of state.programs) {
      const status = recentLive(state, program.id, options, error)
      if (status) rows.push(liveRow(program, status))
    }
    if (!rows.length) throw error
    return { rows, skipped, warnings: [error.message] }
  }
  for (const program of programs) {
    let status
    try {
      status = await programStatus(tenant, state, program, options, true)
    } catch (error) {
      warnings.add(error.message)
      status = recentLive(state, program.id, options, error)
      if (!status) {
        skipped.push({ name: program.name, reason: error.message })
        continue
      }
    }
    if (status.url) {
      rows.push(liveRow(program, status))
    } else {
      const reason = status.type === 'replay'
        ? `官方当前仅提供回看${status.programName ? `（${status.programName}）` : ''}`
        : '官方当前未开播'
      skipped.push({ name: program.name, reason })
    }
  }
  return { rows, skipped, warnings: [...warnings] }
}

export async function fetchChannelRows(tenantIds, options = {}) {
  const ids = [...new Set(Array.isArray(tenantIds) ? tenantIds : [])].filter(id => TENANT_BY_ID.has(id))
  const settled = await Promise.allSettled(ids.map(id => fetchTenantRows(id, options)))
  const rows = []
  const skipped = []
  const warnings = []
  settled.forEach((result, index) => {
    const tenant = TENANT_BY_ID.get(ids[index])
    if (result.status === 'fulfilled') {
      rows.push(...result.value.rows)
      skipped.push(...result.value.skipped)
      for (const reason of result.value.warnings) warnings.push(`${tenant.label}：${reason}`)
    } else {
      warnings.push(`${tenant.label}获取失败：${result.reason?.message || String(result.reason)}`)
    }
  })
  if (!rows.length && warnings.length) throw new Error(warnings.join('；'))
  return { rows, skipped, warnings }
}

async function playbackRow(tenant, channelId, options) {
  const state = stateFor(tenant)
  try {
    const programs = await tenantPrograms(tenant, state, options, false)
    const program = programs.find(item => item.id === channelId)
    if (!program) return null
    const status = await programStatus(tenant, state, program, options)
    if (!status.url) throw new Error(`${program.name}${status.type === 'replay' ? '当前仅提供回看' : '当前未开播'}`)
    return liveRow(program, status)
  } catch (error) {
    const status = recentLive(state, channelId, options, error)
    const program = state.programs.find(item => item.id === channelId)
    if (!status || !program) throw error
    return liveRow(program, status)
  }
}

export function buildChannelGroups(rows) {
  const groups = new Map()
  for (const tenant of TENANTS) {
    const dataList = (Array.isArray(rows) ? rows : [])
      .filter(row => row.tenantId === tenant.id)
      .map(row => ({
        name: row.name,
        deferredRef: `liaoning-${row.id}`,
        proxyHls: true,
        catchup: 'none',
        logo: row.logo || '',
        opts: ['network-caching=3000'],
      }))
    if (!dataList.length) continue
    if (!groups.has(tenant.group)) groups.set(tenant.group, { name: tenant.group, dataList: [] })
    groups.get(tenant.group).dataList.push(...dataList)
  }
  return [...groups.values()]
}

/** auth_key = expiry-0-0-md5(path-expiry-0-0-pullKey)。 */
export function signStreamUrl(rawUrl, tenantId, pullKey, now = Date.now()) {
  const tenant = TENANT_BY_ID.get(String(tenantId || ''))
  if (!tenant) throw new Error('未知北斗融媒租户')
  const url = new URL(rawUrl)
  if (url.protocol !== 'https:' || url.hostname !== tenant.streamHost || !/\.m3u8$/i.test(url.pathname)) {
    throw new Error('播放地址不是该北斗融媒租户的 HTTPS HLS')
  }
  if (typeof pullKey !== 'string' || !pullKey) throw new Error('北斗融媒拉流密钥为空')
  const expires = Math.floor(Number(now) / 1000) + STREAM_TTL_SECONDS
  if (!Number.isSafeInteger(expires) || expires < 1) throw new Error('签名时间无效')
  const digest = createHash('md5')
    .update(`${url.pathname}-${expires}-0-0-${pullKey}`)
    .digest('hex')
  url.searchParams.set('auth_key', `${expires}-0-0-${digest}`)
  return url.href
}

/** 只认白名单里的频道；旧 `beidou-*` 引用属于已退役模块，不在这里接。 */
export function claimsRef(ref) {
  const match = /^liaoning-([a-f0-9]{32})$/.exec(String(ref || ''))
  return !!match && CHANNELS.has(match[1])
}

export async function resolveChannel(ref, ctx = {}) {
  try {
    if (!claimsRef(ref)) return { url: '', desc: '辽宁频道引用无效' }
    const channelId = String(ref).slice('liaoning-'.length)
    const { tenantId } = CHANNELS.get(channelId)
    const tenant = TENANT_BY_ID.get(tenantId)
    const row = await playbackRow(tenant, channelId, ctx)
    if (!row) return { url: '', desc: `${tenant.label}频道当前不在官方电视列表中` }
    const auth = await cachedTenantAuth(tenant, channelId, ctx)
    return {
      url: signStreamUrl(row.url, tenantId, auth.pullKey, ctx.now ?? Date.now()),
      desc: `${row.name}短效播放地址生成成功`,
      upstreamHeaders: { Referer: auth.referer },
    }
  } catch (error) {
    return { url: '', desc: `辽宁北斗融媒链接请求失败：${error?.message || String(error)}` }
  }
}

export function clearCache() {
  catalogCache = new Map()
  authCache = new Map()
  authPending = new Map()
}
