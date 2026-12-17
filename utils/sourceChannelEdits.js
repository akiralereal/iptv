// 源级频道覆盖配置独立保存；parsedChannels 继续只保存上游解析结果。
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { writeJsonFileSync } from './fileUtil.js'
import { buildChannelId } from './playlistConfig.js'
import { stripVolatileParams } from './urlIdentity.js'
import { hasReplaceToken } from './replaceToken.js'

const FIELDS = new Set(['name', 'group', 'url', 'logo', 'hidden'])
const plain = x => !!x && typeof x === 'object' && !Array.isArray(x)
function text(value, label, max, required = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f"]/.test(value) || hasReplaceToken(value)) throw new Error(`${label}格式无效`)
  const result = value.trim()
  if (required && !result) throw new Error(`请填写${label}`)
  return result
}
function address(value, label, protocols) {
  const result = text(value, label, 8192)
  if (!result) return ''
  let url
  try { url = new URL(result) } catch { throw new Error(`${label}格式无效`) }
  if (!protocols.includes(url.protocol)) throw new Error(`${label}协议不支持`)
  return result
}
function fieldPatch(patch, original = {}) {
  if (!plain(patch) || !Object.keys(patch).length) throw new Error('未提供频道修改')
  const result = {}
  for (const [key, value] of Object.entries(patch)) {
    if (!FIELDS.has(key)) throw new Error('包含不支持的频道字段')
    if (key === 'hidden') {
      if (typeof value !== 'boolean') throw new Error('隐藏状态无效')
      result[key] = value
    } else if (key === 'name') result[key] = text(value, '频道名称', 200, true)
    else if (key === 'group') result[key] = text(value, '分组', 100) || '未分组'
    // 未改地址时保留旧订阅支持的地址形态；新地址必须是播放器支持的协议。
    else if (value === original[key]) result[key] = value
    else result[key] = address(value, key === 'logo' ? '台标地址' : '播放地址', key === 'logo' ? ['http:', 'https:'] : ['http:', 'https:', 'rtsp:', 'rtsps:', 'rtmp:', 'rtmps:', 'udp:', 'rtp:'])
    if (key === 'url' && !result[key]) throw new Error('请填写播放地址')
  }
  return result
}
const safeSource = id => typeof id === 'string' && /^[\w.-]{1,128}$/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id)
const keyOf = c => createHash('sha256').update(JSON.stringify([c.name || '', c.group || '', stripVolatileParams(c.url || '')])).digest('hex').slice(0, 24)
const nameKey = c => JSON.stringify([c.name || '', c.group || ''])
function identity(c) { return { name: c.name, group: c.group || '', url: stripVolatileParams(c.url) } }

export function validateSourceChannelEdits(state) {
  if (!plain(state) || state.version !== 1 || !plain(state.sources)) throw new Error('源内频道配置格式无效')
  for (const [id, entries] of Object.entries(state.sources)) {
    if (!safeSource(id) || !plain(entries)) throw new Error('源内频道标识无效')
    for (const [key, entry] of Object.entries(entries)) {
      if (!/^[a-f0-9]{24}-\d{1,6}$/.test(key) || !plain(entry) || !plain(entry.identity) || typeof entry.identity.name !== 'string' || typeof entry.identity.group !== 'string' || typeof entry.identity.url !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(entry.playlistId || '')) throw new Error('源内频道记录无效')
      fieldPatch(entry.fields, entry.identity)
    }
  }
  return state
}

export class SourceChannelEdits {
  constructor(path) { this.path = path }
  read() {
    if (!existsSync(this.path)) return { version: 1, sources: {} }
    // 坏文件报错并保留，不降级为空后覆盖用户设置。
    return validateSourceChannelEdits(JSON.parse(readFileSync(this.path, 'utf8')))
  }
  rows(source, { state = this.read(), resolveGroup = c => c.group || source.group || '未分组' } = {}) {
    const raw = Array.isArray(source.parsedChannels) ? source.parsedChannels : []
    const entries = Object.hasOwn(state.sources, source.id) ? state.sources[source.id] : {}
    const names = new Map(), savedNames = new Map(), duplicates = new Map()
    for (const c of raw) names.set(nameKey(c), (names.get(nameKey(c)) || 0) + 1)
    for (const [key, entry] of Object.entries(entries)) {
      const name = nameKey(entry.identity)
      savedNames.set(name, savedNames.has(name) ? null : key)
    }
    return raw.map(original => {
      const hash = keyOf(original), occurrence = duplicates.get(hash) || 0
      duplicates.set(hash, occurrence + 1)
      const currentKey = `${hash}-${occurrence}`, name = nameKey(original)
      // 地址整体换了时只匹配名称+分组唯一的频道；同名多线路不冒险套到错误线路。
      const fallback = names.get(name) === 1 ? savedNames.get(name) : null
      const key = Object.hasOwn(entries, currentKey) ? currentKey : fallback || currentKey
      const entry = entries[key], fields = entry?.fields || {}, channel = { ...original, ...fields }
      const originalGroup = resolveGroup(original)
      channel.group = Object.hasOwn(fields, 'group') ? fields.group : originalGroup
      if (Object.hasOwn(fields, 'url') && fields.url !== original.url) {
        for (const field of ['opts', 'topFirst', 'catchup', 'catchupSource', 'catchupDays', 'catchup-source', 'catchup-days']) delete channel[field]
      }
      return { key, raw: original, original: { ...original, group: originalGroup }, identity: identity(original), channel, fields, edited: !!entry, hidden: fields.hidden === true,
        alternateId: `ext-${createHash('sha1').update(source.id + ':' + key).digest('hex').slice(0, 16)}`,
        playlistId: entry?.playlistId || buildChannelId({ groupName: originalGroup, channelName: original.name, tvgName: original.name, url: original.url }) }
    })
  }
  mutate(source, operation, resolveGroup) {
    if (!safeSource(source.id)) throw new Error('请先保存订阅源')
    const state = this.read(), rows = this.rows(source, { state, resolveGroup })
    const entries = { ...(Object.hasOwn(state.sources, source.id) ? state.sources[source.id] : {}) }
    const keys = [...new Set(operation.keys || [])]
    if (!Array.isArray(operation.keys) || !keys.length || keys.length > 2000 || keys.some(key => typeof key !== 'string')) throw new Error('请选择有效频道')
    if (!['update', 'reset'].includes(operation.action)) throw new Error('不支持的源内频道操作')
    const byKey = new Map(rows.map(row => [row.key, row]))
    // 全部目标验证成功后才一次落盘；旧页面的已消失频道不能误改其它行。
    for (const key of keys) {
      const row = byKey.get(key)
      if (!row && !(operation.action === 'reset' && Object.hasOwn(entries, key))) throw new Error('频道已变化，请刷新列表后重试')
      if (operation.action === 'reset') { delete entries[key]; continue }
      const patch = fieldPatch(operation.patch, row.original), fields = { ...(entries[key]?.fields || {}), ...patch }
      for (const field of Object.keys(fields)) {
        const upstream = field === 'hidden' ? false : row.original[field] || ''
        if (fields[field] === upstream) delete fields[field]
      }
      if (!Object.keys(fields).length) delete entries[key]
      else entries[key] = { identity: entries[key]?.identity || row.identity, playlistId: row.playlistId, fields }
    }
    const next = { version: 1, sources: { ...state.sources, [source.id]: entries } }
    if (!Object.keys(entries).length) delete next.sources[source.id]
    validateSourceChannelEdits(next)
    writeJsonFileSync(this.path, next)
    return { changed: keys.length }
  }
}
