import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { checkModuleBurst } from '../../utils/clientScanGuard.js'
import { printYellow } from '../../utils/colorOut.js'

const entry = /^(?:\/[^/]+\/[^/]+)?\/huya-([a-z0-9_-]{1,64})(?:\.m3u8)?$/i
const playlist = /^\/huya-media\/([a-z0-9_-]{1,64})\.m3u8$/i
const segment = /^\/huya-media\/([a-z0-9_-]{1,64})\/([a-f0-9-]{36})\/(seg\d{9,}\.ts)$/i
const mime = 'application/vnd.apple.mpegurl'
const worker = fileURLToPath(new URL('./remux.py', import.meta.url))
const rooms = new Map()
const idleMs = 120_000

export const claimsLocalPath = path => entry.test(path) || playlist.test(path) || segment.test(path)

function response(status, body = '', type = 'text/plain;charset=utf-8') {
  return { status, body, headers: { 'Content-Type': type, 'Cache-Control': 'no-store' } }
}

// 媒体进程写的当前状况（空 = 正常），见 remux.py 的 Status
async function problemOf(session) {
  try {
    return (await readFile(join(session.dir, 'status.txt'), 'utf8')).trim()
  } catch (error) {
    if (error.code === 'ENOENT') return ''
    throw error
  }
}

function start(room) {
  const dir = mkdtempSync(join(tmpdir(), 'iptv-huya-'))
  // HUYA_REMUX_PYTHON：测试里换成假的媒体进程，不连虎牙
  const child = spawn(process.env.HUYA_REMUX_PYTHON || 'python3', ['-u', worker, room], { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] })
  const session = { dir, child, key: randomUUID(), seen: Date.now(), closed: null, ended: false }
  rooms.set(room, session)
  const timer = setInterval(() => {
    if (Date.now() - session.seen >= idleMs) child.kill()
  }, 5000).unref()
  child.stderr.setEncoding('utf8').on('data', message => printYellow(`虎牙 ${room}：${message.trim()}`))
  child.once('error', error => printYellow(`虎牙无法启动媒体进程：${error.message}`))
  session.closed = new Promise(resolve => child.once('close', async () => {
    clearInterval(timer)
    session.ended = true
    if (rooms.get(room) === session) rooms.delete(room)
    try {
      await rm(dir, { recursive: true, force: true })
    } catch (error) {
      printYellow(`虎牙媒体缓存清理失败：${error.message}`)
    } finally {
      resolve()
    }
  }))
  return session
}

export async function handleLocalRequest({ path, method, accessPrefix = '', client, relay = false }) {
  const media = segment.exec(path)
  // 标准版订阅的 /relay/huya-<房间>.m3u8 不在这里转封装：交回 app.js，由 index.js 的 resolve（relay.js）取官网清单
  if (relay && entry.test(path)) return null
  const link = playlist.exec(path) || entry.exec(path)
  if (!media && !link) return null
  if (method === 'OPTIONS') return response(204)
  if (method !== 'HEAD' && method !== 'GET') return response(405)
  const room = (media || link)[1].toLowerCase()
  let session = rooms.get(room)
  if (media) {
    if (session?.key !== media[2]) return response(404)
    const file = join(session.dir, media[3])
    try {
      if (method === 'HEAD') {
        const { size } = await stat(file)
        return { status: 200, headers: { 'Content-Type': 'video/mp2t', 'Content-Length': size } }
      }
      const bytes = await readFile(file)
      session.seen = Date.now()
      return { status: 200, headers: { 'Content-Type': 'video/mp2t', 'Content-Length': bytes.length }, body: bytes }
    } catch (error) { if (error.code === 'ENOENT') return response(404); throw error }
  }
  if (method === 'HEAD') return response(200, '', mime)
  const mediaBase = accessPrefix + '/huya-media/' + room
  if (entry.test(path)) {
    return response(200, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=8000000\n${mediaBase}.m3u8\n`, mime)
  }
  if (!session) {
    const verdict = checkModuleBurst({ moduleId: 'huya-live', moduleName: '虎牙', client, channelKey: room })
    if (!verdict.allowed) return response(429, verdict.desc)
    if (rooms.size >= 6) return response(503, '虎牙同时播放的房间已满')
    session = start(room)
  }
  session.seen = Date.now()
  const deadline = Date.now() + 45_000
  while (!session.ended && Date.now() < deadline) {
    try {
      const body = await readFile(join(session.dir, 'live.m3u8'), 'utf8')
      return response(200, body.replace(/^seg\d+\.ts$/gm, name => `${mediaBase}/${session.key}/${name}`), mime)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    // 还没有画面、媒体进程又已经知道取不到（房间不给流、未开播）：马上回原因，播放器能显示出来，
    // 不挂着等到播放器自己超时（后台网页播放器约 30 秒放弃，只报 levelLoadTimeOut，issue #269）
    const problem = await problemOf(session)
    if (problem) return response(503, `虎牙 ${room}：${problem}`)
    await sleep(150)
  }
  return response(503, '虎牙 HS 暂无可用直播分片')
}

export async function shutdown() {
  const sessions = [...rooms.values()]
  for (const session of sessions) session.child.kill()
  await Promise.all(sessions.map(session => session.closed))
}
