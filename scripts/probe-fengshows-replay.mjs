#!/usr/bin/env node
// 手动复测凤凰秀游客回看。例：node scripts/probe-fengshows-replay.mjs 47 hongkong
// 只取两分钟的清单和首尾分片，不读取账号，不输出签名地址，不写入项目缓存。
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { CHANNELS } from '../extractors/fengshows/channels.js'

// 分别核对官网直播页与项目的取址入口。每次只测一个，失败时不自动切换。
const [hours = '2', key = 'all', source = 'web', ...extra] = process.argv.slice(2)
const channels = CHANNELS.filter(c => key === 'all' || c.key === key)
if (extra.length || !channels.length || !['web', 'project'].includes(source)
  || !Number.isFinite(+hours) || +hours < 0.1 || +hours > 240) {
  console.error('用法：node scripts/probe-fengshows-replay.mjs [距今小时数 0.1–240] [all|info|chinese|hongkong] [web|project]')
  process.exit(2)
}
const origin = source === 'web' ? 'https://m.fengshows.com/api/v3/' : 'https://api.fengshows.cn/'
const start = Math.floor((Date.now() - Number(hours) * 3600000) / 1000) * 1000
const end = start + 120000
const headers = { Accept: 'application/json', 'fengshows-client': 'app(fs-web,1000000);' }
class ProbeError extends Error {}

async function read(url, stage, maxBytes, requestHeaders = {}) {
  const response = await fetch(url, { headers: requestHeaders, redirect: 'error', signal: AbortSignal.timeout(12000) })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ProbeError(`${stage} HTTP ${response.status}`)
  }
  let size = 0
  const chunks = []
  for await (const chunk of response.body) {
    if ((size += chunk.length) > maxBytes) throw new ProbeError(`${stage}响应过大`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function mediaUrl(raw, base) {
  const url = new URL(raw, base)
  if (!['https:', 'http:'].includes(url.protocol) || url.hostname !== 'timelive.fengshows.cn'
    || url.port || url.username || url.password) throw new ProbeError('非预期的回看媒体地址')
  return url
}

async function checkSegment(line, base, stage) {
  const bytes = await read(mediaUrl(line, base), stage, 4 * 1024 * 1024)
  if (![0, 188, 376].every(offset => bytes[offset] === 0x47)) throw new ProbeError(`${stage}不是 MPEG-TS`)
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', 'pipe:0'],
    { input: bytes, timeout: 6000, encoding: 'utf8' })
  if (probe.error?.code === 'ENOENT') return '仅校验 TS 包头，未安装 ffprobe'
  if (probe.status !== 0) throw new ProbeError(`${stage}无法解析`)
  const { streams } = JSON.parse(probe.stdout)
  const video = streams.find(s => s.codec_type === 'video')
  const audio = streams.find(s => s.codec_type === 'audio')
  if (!video?.width || !video.height || !audio) throw new ProbeError(`${stage}缺少音视频轨`)
  return `${video.codec_name} ${video.width}×${video.height} + ${audio.codec_name}`
}

async function probe(channel) {
  const api = new URL('hub/live/auth-url', origin)
  api.search = new URLSearchParams({
    live_id: channel.id, live_qa: 'hd', play_type: 'replay',
    ps_time: start.toString(16), pe_time: end.toString(16),
  })
  const ticket = JSON.parse((await read(api, '回看取址', 65536, headers)).toString())
  if (String(ticket.status) !== '0' || !ticket.data?.live_url) throw new ProbeError('未取得回看地址')
  const url = mediaUrl(ticket.data.live_url)
  if (!url.pathname.endsWith('/timeshift.m3u8')) throw new ProbeError('未取得时移清单地址')
  const text = (await read(url, '回看清单', 512 * 1024)).toString()
  if (!text.startsWith('#EXTM3U') || !text.includes('#EXT-X-ENDLIST') || text.includes('#EXT-X-KEY:')) {
    throw new ProbeError('未取得可直接验证的完整回看清单')
  }
  const first = Date.parse(text.match(/^#EXT-X-PROGRAM-DATE-TIME:(.+)$/m)?.[1])
  const durations = [...text.matchAll(/^#EXTINF:([\d.]+)/gm)].map(m => Number(m[1]))
  const seconds = durations.reduce((a, b) => a + b, 0)
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  if (lines.length < 2 || lines.length !== durations.length || !Number.isFinite(first + seconds)
    || Math.abs(first - start) > 15000 || Math.abs(first + seconds * 1000 - end) > 15000) {
    throw new ProbeError('分片数量或时间范围不符')
  }
  const head = await checkSegment(lines[0], url, '首片')
  const tail = await checkSegment(lines.at(-1), url, '尾片')
  console.log(`${channel.name}：${lines.length} 片，共 ${seconds.toFixed(1)} 秒，首片偏差 ${(first - start) / 1000} 秒，首片 ${head}，尾片 ${tail}`)
}

console.log(`${new URL(origin).hostname} 请求区间 ${new Date(start).toISOString()} — ${new Date(end).toISOString()}`)
for (const [i, channel] of channels.entries()) {
  if (i) await delay(3000)
  try {
    await probe(channel)
  } catch (error) {
    const message = error instanceof ProbeError ? error.message : '请求失败或响应无法解析'
    console.error(`${channel.name}：${message}`)
    process.exitCode = 1
    if (/HTTP (418|429)$/.test(message)) break
  }
}
