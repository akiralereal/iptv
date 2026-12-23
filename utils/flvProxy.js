import { once } from 'node:events'

const STALL_SECONDS = 20
// 计时器迟到超过这么久，说明事件循环刚被别的同步任务占住（整点更新等），这期间到的数据还在缓冲区里没读：
// 不能就此判上游没数据，先再等 GRACE_MS 让积压的数据和「播放器已读走」的事件处理完
const LATE_MS = 1000
const GRACE_MS = 1000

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

// 有备选线路时只收到 FLV 头或解码配置还不能算起播。按标签边界读到第一帧，
// 成功后原样转发已读字节。其他模块保留原先的三字节格式检查。
async function readStart(read, waitForVideo) {
  let buffer = Buffer.alloc(0), length = 0, offset = 0
  while (true) {
    const chunk = await read()
    if (chunk.done) throw new FlvError('上游未返回直播视频')
    const need = length + chunk.value.length
    if (need > 4 * 1024 * 1024) throw new FlvError('上游未返回有效视频帧')
    if (need > buffer.length) {
      const grown = Buffer.allocUnsafe(Math.max(need, buffer.length * 2))
      buffer.copy(grown, 0, 0, length)
      buffer = grown
    }
    buffer.set(chunk.value, length)
    length = need
    if (length < 3) continue
    if (buffer.toString('latin1', 0, 3) !== 'FLV') throw new FlvError('上游响应不是 FLV 直播')
    if (!waitForVideo) return buffer.subarray(0, length)
    if (length < 9) continue
    if (!offset) {
      offset = buffer.readUInt32BE(5)
      if (buffer[3] !== 1 || offset < 9 || offset > 65536) throw new FlvError('FLV 头无效')
    }
    while (offset + 15 <= length) {
      const start = offset + 4 // PreviousTagSize
      const size = buffer.readUIntBE(start + 1, 3)
      const end = start + 11 + size
      if (end > length) break
      if (buffer[start] === 9 && size > 2 && buffer[start + 12] === 1) return buffer.subarray(0, length)
      offset = end
    }
  }
}

// Forward HTTP-FLV with backpressure, no transcoding and no concatenation on reconnect.
// Only the resolver uses account credentials; this media transport never receives them.
// 失败原因只写断法、已播时长和流量、上游主机，不带路径和签名参数。
export async function pipeFlv(url, req, res, validateUrl, options = {}) {
  const { fallbacks = [], onSwitch, startupDeadline } = options
  const lines = [{ url, upstreamHeaders: options.upstreamHeaders }, ...fallbacks]
  let result
  for (const [index, line] of lines.entries()) {
    if (index > 0) {
      if (req.aborted || res.destroyed) return { ok: false, disconnected: true, bytes: 0 }
      onSwitch?.(hostOf(lines[index - 1].url), hostOf(line.url))
    }
    // 每条线路的起播超时只覆盖收到首个视频包之前。总预算还要留给后续线路。
    const remaining = startupDeadline == null ? null : startupDeadline - Date.now()
    if (remaining != null && remaining <= 0) {
      if (!res.destroyed && !req.aborted) { res.writeHead(502); res.end('直播起播超时') }
      return { ok: false, bytes: 0, disconnected: res.destroyed || req.aborted, error: '直播起播超时' }
    }
    const startupMs = remaining == null ? null
      : Math.max(1, Math.min(3500, Math.floor(remaining / (lines.length - index))))
    result = await pipeOne(line.url, req, res, validateUrl, {
      ...options, upstreamHeaders: line.upstreamHeaders, startupMs,
      canRetry: index + 1 < lines.length,
    })
    // 发送响应头以后绝不拼接第二条 FLV。播放器断开也无需继续尝试。
    if (!result.retry) return result
  }
  return result
}

async function pipeOne(url, req, res, validateUrl, {
  startupMs, canRetry,
  fetchImpl = fetch, upstreamHeaders, stallMs = STALL_SECONDS * 1000, lateMs = LATE_MS, graceMs = GRACE_MS,
} = {}) {
  const ctrl = new AbortController()
  const onClose = () => ctrl.abort()
  let startupExpired = false
  const startupTimer = startupMs == null ? null : setTimeout(() => {
    startupExpired = true
    ctrl.abort(new FlvError('直播起播超时'))
  }, startupMs)
  res.once('close', onClose)
  // stalled：超时时在等哪一方——'upstream' 等上游给数据，'player' 等播放器读走已发的数据。
  // 以前只有一个计时器、只在向上游要数据时重置，播放器不读也记成「上游没数据」
  let reader, timer, current, startedAt = 0, stalled = '', bytes = 0, blockedMs = 0
  const arm = (side, ms = stallMs) => {
    clearTimeout(timer)
    const due = Date.now() + ms
    timer = setTimeout(() => {
      const late = Date.now() - due
      if (late > lateMs) { blockedMs = Math.max(blockedMs, late); arm(side, graceMs); return }
      stalled = side
      ctrl.abort(new FlvError('直播连接超时'))
    }, ms)
  }
  // 已开始转发后的失败：附上播了多久、多少流量、哪个上游主机；服务器卡过也写上，方便和上游问题分开
  const played = () => {
    const host = hostOf(current)
    const blocked = blockedMs >= 1000 ? `；服务器曾卡住 ${Math.round(blockedMs / 1000)} 秒` : ''
    return `（已播 ${Math.round((Date.now() - startedAt) / 1000)} 秒、${sizeOf(bytes)}${host ? `，${host}` : ''}${blocked}）`
  }
  try {
    if (res.destroyed || req.aborted) ctrl.abort()
    if (typeof validateUrl !== 'function') throw new FlvError('直播模块缺少媒体地址校验')
    let response
    current = validateUrl(url)
    // 仅保留公开播放需要的请求头，避免转发 Cookie、Authorization 或客户端身份。
    const headers = { 'Accept-Encoding': 'identity' }
    for (const [key, value] of Object.entries(upstreamHeaders || {})) {
      if (/^(user-agent|referer|origin|accept)$/i.test(key)) headers[key] = value
    }
    for (let hop = 0; hop < 6; hop++) {
      ctrl.signal.throwIfAborted(); arm('upstream')
      response = await fetchImpl(current, { redirect: 'manual', signal: ctrl.signal, headers })
      if (![301, 302, 303, 307, 308].includes(response.status)) break
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location || hop === 5) throw new FlvError('官方直播调度跳转失败')
      const next = new URL(location, current)
      try { current = validateUrl(next.href, current) }
      catch { throw new RedirectRejected(`官方调度跳到未放行的地址 ${next.host}${next.pathname}`) }
    }
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new FlvError(`直播媒体 HTTP ${response.status}`) }
    reader = response.body.getReader()
    const read = async () => { arm('upstream'); return reader.read() }
    const first = await readStart(read, startupMs != null)
    clearTimeout(startupTimer)
    ctrl.signal.throwIfAborted()
    res.writeHead(200, { 'Content-Type': 'video/x-flv', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff' })
    startedAt = Date.now()
    // 播放器没读走前不向上游要数据，这段时间按播放器计时
    const write = async chunk => {
      bytes += chunk.length
      if (!res.write(chunk)) { arm('player'); await once(res, 'drain', { signal: ctrl.signal }) }
    }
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
    if (!disconnected && !res.headersSent && !startedAt && canRetry) return { retry: true }
    if (!disconnected && !res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain;charset=UTF-8' }); res.end('直播取流失败，请重新连接或检查模块配置') }
    else if (!res.destroyed) res.destroy()
    const reason = netReason(error)
    let message
    const seconds = Math.round(stallMs / 1000)
    if (startedAt) {
      message = (stalled === 'player' ? `播放器 ${seconds} 秒没有读取，停止转发`
        : stalled ? `上游 ${seconds} 秒没有新数据`
          : `上游中途断开${reason ? `，${reason}` : ''}`) + played()
    } else {
      const host = hostOf(current)
      message = startupExpired ? '直播起播超时' : stalled ? `连接上游超时（${seconds} 秒没有响应）`
        : error instanceof FlvError ? error.message
          : reason ? `连不上上游（${reason}）` : '直播连接结束或上游异常'
      if (host && !(error instanceof RedirectRejected)) message += `，上游 ${host}`
    }
    return { ok: false, bytes, disconnected, error: message }
  } finally {
    clearTimeout(startupTimer); clearTimeout(timer); ctrl.abort(); await reader?.cancel().catch(() => {}); res.off('close', onClose)
  }
}
