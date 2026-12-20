/**
 * 咪咕 >24h 历史回看适配（CHC影迷电影 952383261 等源站仅保留 24 小时的频道）。
 *
 * 实测表明，CHC影迷电影源站只留最近 24 小时切片，但热门节目的 >24h 回看仍缓存在
 * 部分边缘 CDN 节点上，命中需同时满足两个条件：
 *  1. `playbackbegin` / `playbackend` 与 EPG 节目单的起止时间精确一致（差 1 分钟或
 *     `?catchup=shift` 把结束时间填成当前时间都会穿透缓存回源 404）；
 *  2. 命中实际留有该节目缓存的边缘节点（部分节点 01.m3u8 或首个 .ts 返回 404）。
 *
 * 因此在保留 24 小时内回看与直播零开销的前提下：
 *  - `resolveCatchupEnd`：供 `?catchup=shift` 缺 `utcend` 时从本机 `epg-cache/migu-history`
 *    补全精确节目结束时间；
 *  - `resolveCatchupUrl`：仅对 >24h 的咪咕回看按 GSLB 探测边缘节点（校验主清单、子清单
 *    和首个分片），命中后短缓存 10 分钟并返回可播节点；全网无缓存时回退原地址、绝不抛错。
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import fetch from "node-fetch"
import { dataPath } from "../../utils/paths.js"
import { printDebug } from "../../utils/colorOut.js"

const BEIJING_OFFSET_MS = 8 * 3600 * 1000
const ORIGIN_RETENTION_MS = 24 * 3600 * 1000
const MATCH_TOLERANCE_MS = 60 * 1000
const HIT_CACHE_TTL_MS = 10 * 60 * 1000
const HIT_CACHE_MAX = 64

// CHC影迷电影：源站只留 24 小时，>24h 仅部分边缘节点有缓存；其余频道首次遇到 >24h 边缘 404 时也会自动加入
const DEFAULT_PARTIAL_CACHE_PIDS = ["952383261"]
const partialEdgeCachePids = new Set(DEFAULT_PARTIAL_CACHE_PIDS)
const edgeHitCache = new Map()

export function clearCatchupCache() {
  edgeHitCache.clear()
}

export function resetPartialEdgeCachePids() {
  partialEdgeCachePids.clear()
  for (const pid of DEFAULT_PARTIAL_CACHE_PIDS) partialEdgeCachePids.add(pid)
}

function shanghaiDayOf(ms) {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10).replace(/-/g, "")
}

/** 14 位北京时间（yyyyMMddHHmmss）转 UTC 毫秒；格式非法返回 null。 */
export function parseBeijingStampMs(stamp) {
  if (typeof stamp !== "string" || !/^\d{14}$/.test(stamp)) return null
  const y = Number(stamp.slice(0, 4))
  const m = Number(stamp.slice(4, 6))
  const d = Number(stamp.slice(6, 8))
  const hh = Number(stamp.slice(8, 10))
  const mm = Number(stamp.slice(10, 12))
  const ss = Number(stamp.slice(12, 14))
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return null
  const utc = Date.UTC(y, m - 1, d, hh, mm, ss) - BEIJING_OFFSET_MS
  return Number.isFinite(utc) ? utc : null
}

/**
 * 供 `?catchup=shift`（只有 utc、缺 utcend）从本地往日节目单补全精确节目结束时间（Unix 秒）。
 * 找不到或磁盘缓存不存在时返回 undefined，交由调用方回退到 lutc / 当前时间。
 */
export function resolveCatchupEnd(pid, startSeconds, opts = {}) {
  if (!pid || !Number.isFinite(startSeconds)) return undefined
  const startMs = startSeconds * 1000
  const historyDir = opts.historyDir || dataPath("epg-cache/migu-history")
  const file = path.join(historyDir, `${shanghaiDayOf(startMs)}.json`)
  let rows
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    rows = parsed?.[`migu:${pid}`]
  } catch {
    return undefined
  }
  if (!Array.isArray(rows)) return undefined

  let bestDiff = MATCH_TOLERANCE_MS + 1
  let bestStopMs
  for (const row of rows) {
    if (!Array.isArray(row)) continue
    const rowStart = Number(row[1])
    const rowStop = Number(row[2])
    if (!Number.isFinite(rowStart) || !Number.isFinite(rowStop) || rowStop <= rowStart) continue
    const diff = Math.abs(rowStart - startMs)
    if (diff < bestDiff) {
      bestDiff = diff
      bestStopMs = rowStop
    }
  }
  return bestStopMs !== undefined ? Math.floor(bestStopMs / 1000) : undefined
}

function hostOf(url) {
  try { return new URL(url).host } catch { return "" }
}

function firstMediaLine(m3u8Text) {
  if (typeof m3u8Text !== "string") return ""
  for (const raw of m3u8Text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line && !line.startsWith("#")) return line
  }
  return ""
}

async function fetchWithTimeout(fetchFn, url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchFn(url, { ...init, signal: controller.signal })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function resolveEdgeOnce(gslbUrl, fetchFn, timeoutMs) {
  const resp = await fetchWithTimeout(fetchFn, gslbUrl, { method: "GET", redirect: "manual" }, timeoutMs)
  const location = resp?.headers?.get("Location") || resp?.headers?.get("location")
  if (!location || location.startsWith("http://bofang")) return ""
  return location
}

async function probeEdgePlayable(edgeUrl, fetchFn, timeoutMs) {
  const master = await fetchWithTimeout(fetchFn, edgeUrl, { method: "GET" }, timeoutMs)
  if (!master || master.status !== 200) return false
  const sub = firstMediaLine(await master.text().catch(() => ""))
  if (!sub) return false

  let subUrl
  try { subUrl = new URL(sub, master.url || edgeUrl).href } catch { return false }
  const playlist = await fetchWithTimeout(fetchFn, subUrl, { method: "GET" }, timeoutMs)
  if (!playlist || playlist.status !== 200) return false
  const seg = firstMediaLine(await playlist.text().catch(() => ""))
  if (!seg) return false

  let segUrl
  try { segUrl = new URL(seg, playlist.url || subUrl).href } catch { return false }
  const segResp = await fetchWithTimeout(
    fetchFn,
    segUrl,
    { method: "GET", headers: { Range: "bytes=0-15" } },
    timeoutMs,
  )
  segResp?.body?.cancel?.().catch(() => {})
  return Boolean(segResp && (segResp.status === 200 || segResp.status === 206))
}

function rememberHit(key, url, nowMs) {
  edgeHitCache.set(key, { url, expiresAt: nowMs + HIT_CACHE_TTL_MS })
  if (edgeHitCache.size > HIT_CACHE_MAX) edgeHitCache.delete(edgeHitCache.keys().next().value)
}

/**
 * 对 >24h 的咪咕回看请求探测实际留有缓存的边缘 CDN 节点。
 * 直播与 <=24h 回看直接原样返回，零额外请求；任何异常均回退原 playURL。
 */
export async function resolveCatchupUrl(pid, playURL, entries, resolved, opts = {}) {
  try {
    if (!playURL || !Array.isArray(entries) || !resolved?.gslbUrl) return playURL
    const begin = entries.find(([k]) => k === "playbackbegin")?.[1]
    const beginMs = parseBeijingStampMs(begin)
    const nowMs = opts.nowMs ?? Date.now()
    if (beginMs === null || nowMs - beginMs <= ORIGIN_RETENTION_MS) return playURL

    const end = entries.find(([k]) => k === "playbackend")?.[1] || ""
    const cacheKey = `${pid}|${begin}|${end}|${resolved.gslbUrl}`
    const hit = edgeHitCache.get(cacheKey)
    if (hit && hit.expiresAt > nowMs) return hit.url

    const fetchFn = opts.fetch ?? fetch
    const timeoutMs = opts.timeoutMs ?? 2500
    const maxAttempts = opts.maxAttempts ?? 6
    const maxDeadHosts = opts.maxDeadHosts ?? 4
    const deadline = Date.now() + (opts.maxProbeMs ?? 6000)

    const suffix = entries.map(([k, v]) => `&${k}=${v}`).join("")
    const gslbWithCatchup = `${resolved.gslbUrl}${suffix}`
    const isClientDispatch = playURL.startsWith(resolved.gslbUrl)
    const triedHosts = new Set()
    const pidStr = String(pid)

    // 先验当前候选节点：非就近模式直接测已缓存边缘节点，就近模式先抽一次 GSLB
    const firstEdge = isClientDispatch
      ? await resolveEdgeOnce(gslbWithCatchup, fetchFn, timeoutMs)
      : playURL
    if (firstEdge) {
      if (await probeEdgePlayable(firstEdge, fetchFn, timeoutMs)) {
        // 就近取流且该频道不在已知部分缓存名单内：保留 GSLB 地址，不破坏客户端运营商就近调度
        if (isClientDispatch && !partialEdgeCachePids.has(pidStr)) return playURL
        rememberHit(cacheKey, firstEdge, nowMs)
        return firstEdge
      }
      const deadHost = hostOf(firstEdge)
      if (deadHost) triedHosts.add(deadHost)
      partialEdgeCachePids.add(pidStr)
    }

    for (let attempt = 1; attempt < maxAttempts && triedHosts.size < maxDeadHosts && Date.now() < deadline; attempt++) {
      const edgeUrl = await resolveEdgeOnce(gslbWithCatchup, fetchFn, timeoutMs)
      if (!edgeUrl) continue
      const host = hostOf(edgeUrl)
      if (host && triedHosts.has(host)) continue
      if (await probeEdgePlayable(edgeUrl, fetchFn, timeoutMs)) {
        printDebug(`咪咕 ${pidStr} >24h 回看命中边缘缓存节点 ${host}`)
        rememberHit(cacheKey, edgeUrl, nowMs)
        return edgeUrl
      }
      if (host) triedHosts.add(host)
    }
    return playURL
  } catch {
    return playURL
  }
}
