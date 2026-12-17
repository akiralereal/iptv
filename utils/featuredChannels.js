// 本地精选频道：独立于远程订阅缓存，首次接管后只接受逐条编辑。
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { writeJsonFileSync } from './fileUtil.js'
import { hasReplaceToken } from './replaceToken.js'

function text(value, label, max, required = false) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f"]/.test(value) || value.length > max || hasReplaceToken(value)) {
    throw new Error(`${label}格式无效`)
  }
  const result = value.trim()
  if (required && !result) throw new Error(`请填写${label}`)
  return result
}

function address(value, label, required = false) {
  const result = text(value, label, 8192, required)
  if (!result && !required) return ''
  let url
  try { url = new URL(result) } catch { throw new Error(`${label}必须是完整的 HTTP/HTTPS 地址`) }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`${label}仅支持 HTTP/HTTPS`)
  return result
}

function normalizeChannel(input, existing = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('频道内容无效')
  const result = {
    ...existing,
    name: text(input.name ?? existing.name ?? '', '频道名称', 200, true),
    group: text(input.group ?? existing.group ?? '未分组', '分组', 100) || '未分组',
    url: address(input.url ?? existing.url ?? '', '播放地址', true),
    logo: address(input.logo ?? existing.logo ?? '', '台标地址'),
  }
  // 原地址专用的请求头、回看模板和清单调整不能泄漏到新地址。
  if (existing.url && result.url !== existing.url) {
    for (const key of ['opts', 'topFirst', 'catchup', 'catchupSource', 'catchupDays', 'catchup-source', 'catchup-days']) delete result[key]
  }
  return result
}

export function validateFeaturedConfig(config) {
  if (!config || config.version !== 1 || !Array.isArray(config.channels)) throw new Error('精选频道配置格式无效')
  const ids = new Set()
  for (const channel of config.channels) {
    if (typeof channel?.id !== 'string' || !channel.id || ids.has(channel.id)) throw new Error('精选频道标识无效或重复')
    ids.add(channel.id)
    normalizeChannel(channel)
  }
  return config
}

export class FeaturedChannelStore {
  constructor(path, seed) {
    this.path = path
    this.seed = seed
  }

  read() {
    if (!existsSync(this.path)) {
      const channels = this.seed().map(ch => ({ ...normalizeChannel(ch, ch), id: randomUUID() }))
      writeJsonFileSync(this.path, { version: 1, channels })
      return channels
    }
    try {
      return validateFeaturedConfig(JSON.parse(readFileSync(this.path, 'utf8'))).channels
    } catch (error) {
      throw new Error(`精选频道配置读取失败，原文件已保留：${error.message}`)
    }
  }

  mutate({ action, id, channel } = {}) {
    const channels = this.read()
    if (action === 'add') {
      channels.push({ ...normalizeChannel(channel), id: randomUUID() })
    } else if (action === 'update' || action === 'remove') {
      const index = channels.findIndex(ch => ch.id === id)
      if (index === -1) throw new Error('频道已不存在，请刷新列表')
      if (action === 'remove') channels.splice(index, 1)
      else channels[index] = normalizeChannel(channel, channels[index])
    } else {
      throw new Error('不支持的精选频道操作')
    }
    writeJsonFileSync(this.path, { version: 1, channels })
    return channels
  }
}
