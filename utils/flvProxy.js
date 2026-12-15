import { once } from 'node:events'

const STALL_SECONDS = 20

// 自己抛的错误：措辞里没有签名或请求头，可以原样进日志
class FlvError extends Error {}
// 官方调度跳到校验不放行的地址：错误里带上主机和路径（不带签名参数），日志里一眼看出该放行哪个 CDN
class RedirectRejected extends FlvError {}

const NET_ERRORS = {
  ECONNRESET: '连接被重置', UND_ERR_SOCKET: '对方关闭了连接', EPIPE: '连接已断开',
  ECONNREFUSED: '拒绝连接', ENOTFOUND: '域名解析失败', EAI_AGAIN: '域名解析失败',
  ETIMEDOUT: '连接超时', UND_ERR_CONNECT_TIMEOUT: '连接超时', EHOSTUNREACH: '网络不通', ENETUNREACH: '网络不通',
}

// 传输层错误的原文可能带地址，只取错误码换成固定说法
function netReason(error) {
  for (let e = error, i = 0; e && i < 4; e = e.cause, i++) {
    if (typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(e.code)) return NET_ERRORS[e.code] || e.code
  }
  return ''
}

const hostOf = url => { try { return new URL(String(url)).host } catch { return '' } }
const sizeOf = bytes => bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`

// Forward HTTP-FLV with backpressure, no transcoding and no concatenation on reconnect.
// Only the resolver uses account credentials; this media transport never receives them.
// 失败原因只写断法、已播时长和流量、上游主机，不带路径和签名参数。
export async function pipeFlv(url, req, res, validateUrl, { fetchImpl = fetch, stallMs = STALL_SECONDS * 1000 } = {}) {
  const ctrl = new AbortController()
  const onClose = () => ctrl.abort()
  res.once('close', onClose)
  let reader, timer, current, startedAt = 0, stalled = false, bytes = 0
  const deadline = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { stalled = true; ctrl.abort(new FlvError('直播连接超时')) }, stallMs)
  }
  // 已开始转发后的失败：附上播了多久、多少流量、哪个上游主机
  const played = () => {
    const host = hostOf(current)
    return `（已播 ${Math.round((Date.now() - startedAt) / 1000)} 秒、${sizeOf(bytes)}${host ? `，${host}` : ''}）`
  }
  try {
    if (res.destroyed || req.aborted) ctrl.abort()
    if (typeof validateUrl !== 'function') throw new FlvError('直播模块缺少媒体地址校验')
    let response
    current = validateUrl(url)
    for (let hop = 0; hop < 6; hop++) {
      ctrl.signal.throwIfAborted(); deadline()
      response = await fetchImpl(current, { redirect: 'manual', signal: ctrl.signal, headers: { 'Accept-Encoding': 'identity' } })
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location || hop === 5) throw new FlvError('官方直播调度跳转失败')
      const next = new URL(location, current)
      try { current = validateUrl(next.href) }
      catch { throw new RedirectRejected(`官方调度跳到未放行的地址 ${next.host}${next.pathname}`) }
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new FlvError(`直播媒体 HTTP ${response.status}`) }
    reader = response.body.getReader()
    const read = async () => { deadline(); return reader.read() }
    let first = Buffer.alloc(0)
    while (first.length < 3) {
      const chunk = await read()
      if (chunk.done) throw new FlvError('上游未返回直播视频')
      first = Buffer.concat([first, chunk.value])
    }
    if (first.subarray(0, 3).toString() !== 'FLV') throw new FlvError('上游响应不是 FLV 直播')
    res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' })
    startedAt = Date.now()
    const write = async chunk => { bytes += chunk.length; if (!res.write(chunk)) await once(res, 'drain', { signal: ctrl.signal }) }
    await write(first)
    let ended = false
    while (!ctrl.signal.aborted) {
      const chunk = await read(); if (chunk.done) { ended = true; break }
      await write(chunk.value)
    }
    if (!res.destroyed) res.end()
    // 直播不会自己播完：上游关连接（凤凰的腾讯云 CDN 不分块、靠关连接收尾）就是播放停了，也要留一行
    if (ended) return { ok: false, bytes, disconnected: false, error: `上游结束了直播${played()}` }
    return { ok: true, bytes }
  } catch (error) {
    const disconnected = res.destroyed || req.aborted
    if (!disconnected && !res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain;charset=UTF-8' }); res.end('直播取流失败，请重新连接或检查模块配置') }
    else if (!res.destroyed) res.destroy()
    const reason = netReason(error)
    let message
    if (startedAt) {
      message = (stalled ? `上游 ${Math.round(stallMs / 1000)} 秒没有新数据` : `上游中途断开${reason ? `，${reason}` : ''}`) + played()
    } else {
      const host = hostOf(current)
      message = stalled ? `连接上游超时（${Math.round(stallMs / 1000)} 秒没有响应）`
        : error instanceof FlvError ? error.message
          : reason ? `连不上上游（${reason}）` : '直播连接结束或上游异常'
      if (host && !(error instanceof RedirectRejected)) message += `，上游 ${host}`
    }
    return { ok: false, bytes, disconnected, error: message }
  } finally {
    clearTimeout(timer); ctrl.abort(); await reader?.cancel().catch(() => {}); res.off('close', onClose)
  }
}
