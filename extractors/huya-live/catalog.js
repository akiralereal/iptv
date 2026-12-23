import { directFetch as fetch } from '../../utils/systemProxy.js'
import { isWatchTogetherFilm } from '../watchTogether.js'

const UA = 'IPTV/1.0'
const REFERER = 'https://www.huya.com/'
export const HUYA_GROUP = '虎牙'
export const DEFAULT_MIN_HEAT = 3000
export const AREA_PAGES = Object.freeze({
  赛事: 'https://www.huya.com/m',
  网游: 'https://www.huya.com/g/100023',
  手游: 'https://www.huya.com/g/100004',
  单机: 'https://www.huya.com/g/100002',
  娱乐: 'https://www.huya.com/g/100022',
  一起看: 'https://www.huya.com/g/2135',
})
export class HuyaError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HuyaError'
  }
}

/**
 * 房间号不存在或已注销（多半是填错了）。和「未开播」一样只记提示、跳过不列，
 * 不算这一轮真出错：否则填错一个、其余主播又都没开播时整轮判失败，正确房间的「未开播」也出不来。
 */
export class HuyaRoomMissingError extends HuyaError {
  constructor(message) {
    super(message)
    this.name = 'HuyaRoomMissingError'
  }
}

export class HuyaOfflineError extends HuyaError {
  /** room：未开播房间的主播名和头像，手动房间靠它照样列出频道。 */
  constructor(message, room = null) {
    super(message)
    this.name = 'HuyaOfflineError'
    this.room = room
  }
}

export function decodeHtml(text) {
  return String(text || '')
    .replace(/<!--.*?-->/gs, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeImage(raw) {
  const value = decodeHtml(raw).trim()
  if (value.startsWith('//')) return `https:${value}`
  return value.replace(/^http:\/\//i, 'https://')
}

function attributeOf(tag, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i').exec(tag)
  return match ? decodeHtml(match[2]) : ''
}

function openingTagWithClass(html, tagName, className) {
  const re = new RegExp(`<${tagName}\\b[^>]*>`, 'gi')
  for (const match of html.matchAll(re)) {
    const classes = attributeOf(match[0], 'class').split(/\s+/)
    if (classes.includes(className)) return match[0]
  }
  return ''
}

/** 从 JS 赋值中取出完整 JSON；字符串里的括号不会提前结束扫描。 */
export function extractAssignedJson(source, marker, fromIndex = 0) {
  const markerIndex = source.indexOf(marker, fromIndex)
  if (markerIndex < 0) throw new HuyaError(`页面缺少 ${marker}`)
  const start = source.slice(markerIndex + marker.length).search(/[\[{]/)
  if (start < 0) throw new HuyaError(`${marker} 后没有 JSON`)
  const absoluteStart = markerIndex + marker.length + start
  const stack = []
  let quote = ''
  let escaped = false
  for (let i = absoluteStart; i < source.length; i++) {
    const ch = source[i]
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '[' || ch === '{') stack.push(ch)
    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{'
      if (stack.pop() !== expected) throw new HuyaError(`${marker} JSON 括号不匹配`)
    }
    if (stack.length === 0) {
      try {
        return JSON.parse(source.slice(absoluteStart, i + 1))
      } catch (error) {
        throw new HuyaError(`${marker} JSON 解析失败：${error.message}`)
      }
    }
  }
  throw new HuyaError(`${marker} JSON 不完整`)
}

export function normalizeRoom(raw) {
  let value = String(raw || '').normalize('NFKC').trim()
  if (!value) throw new HuyaError('虎牙房间号为空')
  if (/^https?:\/\//i.test(value)) {
    let url
    try { url = new URL(value) } catch { throw new HuyaError(`不是有效的虎牙直播间地址：${value}`) }
    const host = url.hostname.toLowerCase()
    if (host !== 'huya.com' && !host.endsWith('.huya.com')) {
      throw new HuyaError(`不是虎牙直播间地址：${value}`)
    }
    value = url.pathname.split('/').filter(Boolean)[0] || ''
  }
  if (!/^[a-z0-9_-]{1,64}$/i.test(value) || /^(?:g|m)$/i.test(value)) {
    throw new HuyaError(`虎牙房间号格式不正确：${value || raw}`)
  }
  return value
}

export function parseRoomList(text) {
  const seen = new Set()
  const rooms = []
  for (const line of String(text || '').split('\n')) {
    const value = line.trim()
    if (!value || value.startsWith('#')) continue
    const room = normalizeRoom(value)
    if (!seen.has(room)) {
      seen.add(room)
      rooms.push(room)
    }
  }
  return rooms
}

export function parseHeat(raw) {
  const text = decodeHtml(raw).replace(/,/g, '')
  const match = /([\d.]+)\s*(亿|万)?/.exec(text)
  if (!match) return 0
  const multiplier = match[2] === '亿' ? 100000000 : match[2] === '万' ? 10000 : 1
  return Math.round(Number(match[1]) * multiplier) || 0
}

/** 赛事页没有 ALL_LIST_DATA，直播卡片是服务端渲染的，直接从卡片读取。 */
export function parseEventRooms(html) {
  const rooms = []
  const seen = new Set()
  const re = /<li\b[^>]*class=(["'])[^"']*\bmatch-live-item\b[^"']*\1[^>]*>([\s\S]*?)<\/li>/gi
  for (const match of html.matchAll(re)) {
    const body = match[2]
    const videoTag = openingTagWithClass(body, 'a', 'video-info')
    const titleTag = openingTagWithClass(body, 'a', 'title')
    const imageTag = openingTagWithClass(body, 'img', 'pic')
    const roomMatch = /^https?:\/\/(?:www\.)?huya\.com\/([a-z0-9_-]{1,64})(?:[/?#]|$)/i.exec(attributeOf(videoTag, 'href'))
    if (!roomMatch || seen.has(roomMatch[1])) continue
    const heatMatch = /<i\b[^>]*class=(["'])[^"']*\bjs-num\b[^"']*\1[^>]*>([\s\S]*?)<\/i>/i.exec(body)
    const nickTag = openingTagWithClass(body, 'i', 'nick')
    seen.add(roomMatch[1])
    rooms.push({
      roomId: roomMatch[1],
      name: attributeOf(titleTag, 'title') || attributeOf(imageTag, 'alt') || `虎牙 ${roomMatch[1]}`,
      nick: attributeOf(nickTag, 'title'),
      logo: normalizeImage(attributeOf(imageTag, 'data-original') || attributeOf(imageTag, 'src')),
      heat: parseHeat(heatMatch?.[2]),
    })
  }
  return rooms
}

/** 网游/手游/单机/娱乐页把当前直播间放在 ALL_LIST_DATA。 */
export function parseCategoryRooms(html) {
  const rows = extractAssignedJson(html, 'var ALL_LIST_DATA')
  if (!Array.isArray(rows)) throw new HuyaError('虎牙分类页直播列表结构异常')
  const seen = new Set()
  const rooms = []
  for (const row of rows) {
    const rawRoom = row?.lProfileRoom || row?.sPrivateHost || row?.lUid
    let roomId
    try { roomId = normalizeRoom(rawRoom) } catch { continue }
    if (seen.has(roomId)) continue
    seen.add(roomId)
    rooms.push({
      roomId,
      name: decodeHtml(row?.sIntroduction || row?.sRoomName || row?.sNick) || `虎牙 ${roomId}`,
      nick: decodeHtml(row?.sNick),
      logo: normalizeImage(row?.sScreenshot || row?.sAvatar180),
      heat: Number(row?.lTotalCount || row?.lUserCount || row?.lActivityCount || 0) || 0,
      game: decodeHtml(row?.sGameFullName),
    })
  }
  return rooms
}

function selectTopRooms(rooms, limit, minHeat) {
  return [...rooms]
    .filter(room => Number(room.heat || 0) >= Number(minHeat || 0))
    .sort((a, b) => Number(b.heat || 0) - Number(a.heat || 0))
    .slice(0, Math.max(0, Number(limit) || 0))
}

export async function fetchText(url, { timeoutMs = 10000, fetchImpl = fetch, headers } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      headers: headers || { 'User-Agent': UA, Referer: REFERER, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: controller.signal,
    })
    if (!response.ok) throw new HuyaError(`HTTP ${response.status}`)
    return await response.text()
  } catch (error) {
    if (error instanceof HuyaError) throw error
    const reason = error?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : (error?.message || String(error))
    throw new HuyaError(reason)
  } finally {
    clearTimeout(timer)
  }
}

export async function topRoomsOfArea(areaName, limit, options = {}) {
  const url = AREA_PAGES[areaName]
  if (!url) throw new HuyaError(`未知分类「${areaName}」`)
  const html = await fetchText(url, options)
  const rooms = areaName === '赛事' ? parseEventRooms(html) : parseCategoryRooms(html)
  const candidates = areaName === '一起看' ? rooms.filter(room => isWatchTogetherFilm('huya', room, room.game)) : rooms
  return selectTopRooms(candidates, limit, options.minHeat)
}

/**
 * 英文房间短名（如 lpl）换成数字房间号：房间信息接口只认数字，短名要从官网房间页的主播资料里查。
 * 资料是空的（profileRoom 为 0）说明没有这个房间。
 */
export async function resolveRoomNumber(room, options = {}) {
  if (/^\d+$/.test(room)) return room
  const html = await fetchText(`https://www.huya.com/${encodeURIComponent(room)}`, options)
  let profile
  try { profile = extractAssignedJson(html, 'var TT_PROFILE_INFO') } catch {
    throw new HuyaError(`虎牙房间 ${room}：官网房间页里没找到房间号`)
  }
  const number = String(profile?.profileRoom || '')
  if (!/^[1-9]\d*$/.test(number)) throw new HuyaRoomMissingError(`找不到虎牙房间 ${room}`)
  return number
}

export async function fetchRoom(roomRef, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const room = await resolveRoomNumber(roomRef, { timeoutMs, fetchImpl })
  const url = new URL('https://mp.huya.com/cache.php')
  url.search = new URLSearchParams({ m: 'Live', do: 'profileRoom', roomid: room })
  const reply = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } })
  if (!reply.ok) throw new HuyaError(`虎牙房间信息 HTTP ${reply.status}`)
  const { data } = await reply.json()
  const info = data?.profileInfo
  if (!info?.profileRoom || String(info.profileRoom) === '0') throw new HuyaRoomMissingError(`找不到虎牙房间 ${room}`)
  const channel = { roomId: normalizeRoom(info.profileRoom), nick: info.nick,
    name: data.liveData?.introduction || info.nick, logo: normalizeImage(info.avatar180 || info.avatar) }
  if (data.realLiveStatus !== 'ON') throw new HuyaOfflineError(`虎牙房间 ${room} 未开播`, { ...channel, offline: true })
  return channel
}
