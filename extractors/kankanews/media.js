/**
 * 看看新闻全代理回源：主清单、子清单、分片、HEAD 都经这里（registry 的 fetchProxyMedia）。
 *
 * 官网三家 CDN（火山 / 网宿 / 腾讯）对同一张播放 token 限频：约 1 秒内超过 10 次请求，
 * 这张 token 永久作废，之后谁拿都 403，只能重新验签取一张（2026-12-03 实测）。服务器替所有
 * 播放器回源，几台设备同看一台、播放器连环重试，一下就能超；以前还要等缓存到期，整台 502 两分多钟。
 * 三道防线：
 *   1. 同一清单地址合并回源：在途的直接等它，取到后 MANIFEST_SHARE_MS 内的请求共用这一份；
 *   2. 带 token 的请求按 token 排队，相邻两次至少隔 TOKEN_GAP_MS（网宿分片地址也带 token，同样计数）；
 *   3. 上游回 403 就作废这张 token（api.js dropRejectedToken），下一次播放请求重新取一张。
 */
import { printYellow } from '../../utils/colorOut.js'
import { fetchUpstreamResponse } from '../../utils/hlsProxy.js'
import { dropRejectedToken, streamToken } from './api.js'

// 直播清单 3～8 秒一更新，1 秒内的请求共用同一份不会让播放器落后
export const MANIFEST_SHARE_MS = 1000
// 实测每 100ms 一次连取 20 次不触发、每 50ms 一次第 11 次起 403；150ms 一次即每秒至多 7 次，留余量
export const TOKEN_GAP_MS = 150
// 排队超过这么久说明请求远超官网限额（几十个播放器同看一台），直接回 503 让播放器稍后再取
const MAX_QUEUE_MS = 5000
const MANIFEST_TIMEOUT_MS = 10 * 1000

const QUEUE_FULL = { status: 503, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: '看看新闻回源排队过长，请稍后重试' }

const sharedManifests = new Map()
const tokenNextSlot = new Map()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function isManifest(raw, method) {
  if (method && method !== 'GET') return false
  try {
    return new URL(raw).pathname.toLowerCase().endsWith('.m3u8')
  } catch {
    return false
  }
}

// 不发返回 false（排队太长）；调用方回 503
async function waitTokenSlot(token, signal) {
  if (!token) return true
  const now = Date.now()
  if (tokenNextSlot.size > 64) {
    for (const [key, at] of tokenNextSlot) if (at < now - 60 * 1000) tokenNextSlot.delete(key)
  }
  const at = Math.max(now, tokenNextSlot.get(token) || 0)
  if (at - now > MAX_QUEUE_MS) return false
  tokenNextSlot.set(token, at + TOKEN_GAP_MS)
  if (at > now) await sleep(at - now)
  if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
  return true
}

function noteRejected(ref, token, status) {
  if (status !== 403 || !dropRejectedToken(ref, token)) return
  printYellow(`看看新闻 ${ref} 播放地址被官网 CDN 拒绝（HTTP 403，同一地址请求过密会被作废），已丢弃，下次播放请求重新取址`)
}

function replay(snapshot) {
  // 正文传 Buffer 不传字符串：字符串正文会被自动补上 text/plain;charset=UTF-8，腾讯、火山 CDN 的
  // 403 本来是空正文、不带类型，日志里就成了「403（text/plain）」，看着像中间有别的设备在拦（12-05 误判过）
  const response = new Response(Buffer.from(snapshot.body), { status: snapshot.status, headers: snapshot.headers })
  // fetchHls / fetchNested 用 resp.url 作相对地址基准；合成的 Response 没有 url，补上上游最终地址
  Object.defineProperty(response, 'url', { value: snapshot.url })
  return response
}

async function fetchManifestOnce(ref, raw, options) {
  const token = streamToken(raw)
  if (!await waitTokenSlot(token)) return { ...QUEUE_FULL, url: raw }
  // 不用第一个调用方的 signal：它中止会连累同时在等这一份的其他播放器
  const response = await fetchUpstreamResponse(raw, { ...options, signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) })
  noteRejected(ref, token, response.status)
  const headers = {}
  const type = response.headers.get('content-type')
  if (type) headers['Content-Type'] = type
  return { status: response.status, headers, body: await response.text(), url: response.url || raw }
}

async function sharedManifest(ref, raw, options) {
  const hit = sharedManifests.get(raw)
  if (hit && (!hit.doneAt || Date.now() - hit.doneAt < MANIFEST_SHARE_MS)) return replay(await hit.promise)
  const entry = { doneAt: 0 }
  entry.promise = fetchManifestOnce(ref, raw, options)
  sharedManifests.set(raw, entry)
  entry.promise.then(
    snapshot => {
      // 失败结果只给同时在等的请求，不留给后来者：下一次请求照常回源（或由 app.js 熔断挡下）
      if (snapshot.status !== 200) sharedManifests.delete(raw)
      else entry.doneAt = Date.now()
    },
    () => sharedManifests.delete(raw),
  )
  // 清掉过期条目；每台一份清单地址，map 很小
  for (const [key, value] of sharedManifests) {
    if (value.doneAt && Date.now() - value.doneAt >= MANIFEST_SHARE_MS) sharedManifests.delete(key)
  }
  return replay(await entry.promise)
}

export async function fetchProxyMedia(ref, _config, raw, options = {}) {
  if (isManifest(raw, options.method)) return sharedManifest(ref, raw, options)
  const token = streamToken(raw)
  if (!await waitTokenSlot(token, options.signal)) return replay({ ...QUEUE_FULL, url: raw })
  const response = await fetchUpstreamResponse(raw, options)
  if (token) noteRejected(ref, token, response.status)
  return response
}

export function clearMediaState() {
  sharedManifests.clear()
  tokenNextSlot.clear()
}
