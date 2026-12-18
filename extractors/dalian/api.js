/** 大连云当前公开客户端的电视目录、匿名媒体票据与腾讯云 HLS 地址。 */
import fetch from 'node-fetch'
import { API_ORIGIN, UA, createMediaSession } from './auth.js'

const STREAM_HOST = 'livepull.dlrm.cn'
const RESOURCE_HOST = 'nginx-dlrm.dlrm.cn'
const CATALOG_TTL_MS = 5 * 60 * 1000
const STALE_TTL_MS = 30 * 60 * 1000
const RETRY_TTL_MS = 60 * 1000

// IDs and names are fixed to the formal TV services exposed by the current official app.
// A whitelist keeps test/dev rooms, temporary events, radio and any future shopping service out.
const FORMAL_TV = new Map([
  [7, { name: '大连新闻综合', upstreamName: '新闻综合频道' }],
  [8, { name: '大连生活', upstreamName: '生活频道' }],
  [9, { name: '大连文体', upstreamName: '文体频道' }],
])
const FORMAL_TV_ORDER = new Map([...FORMAL_TV.keys()].map((id, index) => [id, index]))

const session = createMediaSession()
let catalogCache = null
let catalogPending = null

function exactHttpsUrl(raw, hostname) {
  try {
    const url = new URL(String(raw || ''))
    return url.protocol === 'https:' && url.hostname === hostname && !url.username && !url.password ? url : null
  } catch { return null }
}

export function officialStreamUrl(raw, now = Date.now()) {
  const url = exactHttpsUrl(raw, STREAM_HOST)
  if (!url || !/^\/dlrm\/[0-9a-f-]{36}\.m3u8$/i.test(url.pathname)) return ''
  const secret = url.searchParams.get('txSecret')
  const expiresHex = url.searchParams.get('txTime')
  if (!/^[0-9a-f]{64}$/i.test(secret || '') || !/^[0-9a-f]{8}$/i.test(expiresHex || '')) return ''
  if ([...url.searchParams.keys()].some(key => key !== 'txSecret' && key !== 'txTime')) return ''
  const expiresAt = Number.parseInt(expiresHex, 16) * 1000
  return Number.isSafeInteger(expiresAt) && expiresAt > Number(now) + 60_000 ? url.href : ''
}

function officialLogo(raw) {
  const url = exactHttpsUrl(raw, RESOURCE_HOST)
  return url && /^\/dlrm\/site1\/resource\/tv\/dlrm\//.test(url.pathname) ? url.href : ''
}

/** Normalize only formal television services; never infer a channel from its display name. */
export function normalizeChannels(payload, now = Date.now()) {
  if (Number(payload?.status) !== 0) return []
  const channels = Array.isArray(payload?.data?.channels) ? payload.data.channels : []
  const output = []
  const seen = new Set()
  for (const channel of channels) {
    const id = Number(channel?.id)
    const formal = FORMAL_TV.get(id)
    if (!formal || seen.has(id) || Number(channel?.siteID) !== 1 || Number(channel?.type) !== 1) continue
    if (String(channel?.name || '').trim() !== formal.upstreamName || /购物|测试|研发/.test(channel.name)) continue
    const url = officialStreamUrl(channel.liveUrl, now)
    if (!url) continue
    seen.add(id)
    output.push({ id, name: formal.name, upstreamName: formal.upstreamName, url, logo: officialLogo(channel.iconTop || channel.icon) })
  }
  return output.sort((left, right) => FORMAL_TV_ORDER.get(left.id) - FORMAL_TV_ORDER.get(right.id))
}

async function timedFetch(url, options = {}, timeoutMs = 10000, fetchImpl = fetch) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal })
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : (error?.message || String(error))
    throw new Error(reason)
  } finally { clearTimeout(timer) }
}

function assertResponseUrl(response, hostname) {
  const url = exactHttpsUrl(response?.url, hostname)
  if (!url) throw new Error('上游响应被重定向到非官方地址')
  return url
}

async function requestCatalog(options = {}) {
  const payload = await session.get('channels', { type: '1' }, options)
  if (Number(payload?.status) !== 0) throw new Error(payload?.message || `频道目录状态 ${payload?.status}`)
  return normalizeChannels(payload, options.now ?? Date.now())
}

function officialSegmentUrl(raw, manifestUrl) {
  try {
    const url = new URL(raw, manifestUrl)
    return url.protocol === 'https:' && url.hostname === STREAM_HOST
      && /^\/dlrm\/[0-9a-f-]{36}-\d+\.ts$/i.test(url.pathname) ? url.href : ''
  } catch { return '' }
}

export async function probeLive(row, options = {}) {
  const response = await timedFetch(row.url, {
    headers: { Accept: 'application/vnd.apple.mpegurl, application/x-mpegURL', 'User-Agent': UA },
  }, Math.min(Number(options.timeoutMs) || 10000, 8000), options.fetchImpl || fetch)
  assertResponseUrl(response, STREAM_HOST)
  if (!response.ok) throw new Error(`HLS HTTP ${response.status}`)
  const text = await response.text()
  const lines = text.trim().split(/\r?\n/)
  const segments = lines.filter(line => line && !line.startsWith('#'))
  if (lines[0] !== '#EXTM3U' || !lines.some(line => line.startsWith('#EXTINF:')) || !segments.length
      || !officialSegmentUrl(segments.at(-1), response.url || row.url)) {
    throw new Error('官方地址没有返回正在产出的 HLS 清单')
  }
  return true
}

async function freshRows(options = {}) {
  const catalog = await requestCatalog(options)
  const checked = await Promise.all(catalog.map(async row => {
    try { await probeLive(row, options); return { row, error: '' } }
    catch (error) { return { row: null, name: row.name, error: error?.message || String(error) } }
  }))
  return {
    rows: checked.flatMap(item => item.row ? [item.row] : []),
    skipped: checked.flatMap(item => item.row ? [] : [{ name: item.name, reason: item.error }]),
  }
}

async function cachedCatalog(options = {}) {
  const now = Number(options.now ?? Date.now())
  if (catalogCache?.expiresAt > now || catalogCache?.retryAt > now) {
    return { rows: catalogCache.rows, skipped: [], warnings: catalogCache.retryAt > now ? ['本轮使用最近一次成功目录'] : [] }
  }
  if (!catalogPending) {
    catalogPending = freshRows(options).then(result => {
      catalogCache = { rows: result.rows, expiresAt: now + CATALOG_TTL_MS, staleUntil: now + STALE_TTL_MS, retryAt: 0 }
      return { ...result, warnings: [] }
    }).finally(() => { catalogPending = null })
  }
  try { return await catalogPending }
  catch (error) {
    if (!catalogCache || catalogCache.staleUntil <= now) throw error
    catalogCache.retryAt = now + RETRY_TTL_MS
    return { rows: catalogCache.rows, skipped: [], warnings: [`官方接口暂时失败，使用最近一次成功目录：${error?.message || String(error)}`] }
  }
}

export async function fetchChannelRows(options = {}) {
  return cachedCatalog(options)
}

export function buildChannelGroups(rows) {
  const dataList = (Array.isArray(rows) ? rows : []).map(row => ({
    name: row.name,
    deferredRef: `dalian-${row.id}`,
    proxyHls: true,
    catchup: 'none',
    logo: row.logo || '',
    opts: ['network-caching=3000'],
  }))
  return dataList.length ? [{ name: '辽宁', dataList }] : []
}

export async function resolveChannel(ref, ctx = {}) {
  try {
    const match = /^dalian-(7|8|9)$/.exec(String(ref || ''))
    if (!match) return { url: '', desc: '大连云频道引用格式错误' }
    const result = await cachedCatalog({ timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, now: ctx.now })
    const row = result.rows.find(item => item.id === Number(match[1]))
    if (!row) return { url: '', desc: '该大连频道当前没有真实在线直播' }
    const url = officialStreamUrl(row.url, ctx.now ?? Date.now())
    if (!url) return { url: '', desc: '大连云返回的播放地址已过期或域名异常' }
    return {
      url,
      desc: `${row.name}官方直播地址获取成功`,
      upstreamHeaders: { Referer: `${API_ORIGIN}/`, 'User-Agent': UA },
    }
  } catch (error) {
    return { url: '', desc: `大连云链接请求失败：${error?.message || String(error)}` }
  }
}

export function clearCache() {
  session.clear()
  catalogCache = null
  catalogPending = null
}
