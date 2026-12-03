/** 山东网络台（齐鲁网）的官方频道页、AES 鉴权与播放地址缓存。 */
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto'
import fetch from 'node-fetch'

import { CHANNELS } from './channels.js'

export const AUTH_HOST = 'feiying.litenews.cn'
// 2026-12-01 起频道页不再写死密钥（mxpx / aly 为空串），网页播放器加载时同步请求这个接口取密钥
const KEY_URL = `https://${AUTH_HOST}/api/v1/auth/pulse`
const KEY_RETRY_MS = 60 * 1000
const CHANNEL_TTL_MS = 4 * 60 * 60 * 1000
const CHANNEL_RETRY_MS = 60 * 1000
const STREAM_REFRESH_MS = 30 * 60 * 1000
const STREAM_HARD_TTL_MS = 110 * 60 * 1000
const STREAM_RETRY_MS = 60 * 1000
const SHORT_STREAM_TTL_MS = 15 * 1000
const ZERO_IV = Buffer.alloc(16, 0x30)
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const CHANNEL_BY_SLUG = new Map(CHANNELS.map(channel => [channel.slug, channel]))
let channelCache = null
let channelPending = null
const streamCache = new Map()
const streamPending = new Map()
let keyRetryAt = 0

// feiying.litenews.cn 前面是腾讯 EdgeOne，567 是它的「已被站点的安全策略拦截」页。
// 12-03 实测：大陆出口取密钥正常，香港、日本、美国、德国出口一律 567，换地址接口也一样。
function httpFailure(status) {
  return status === 567
    ? '被官网防火墙拦截（HTTP 567），通常是服务器不在中国大陆网络（在境外、香港，或出网走了境外代理）'
    : `HTTP ${status}`
}

function pageUrl(slug) {
  return `https://v.iqilu.com/live/${slug}/`
}

function capture(html, name) {
  const pattern = new RegExp(`\\bvar\\s+${name}\\s*=\\s*["']([^"']+)["']`)
  return pattern.exec(String(html || ''))?.[1]?.trim() || ''
}

function validEndpoint(raw) {
  try {
    const endpoint = new URL(String(raw || ''))
    return endpoint.protocol === 'https:'
      && endpoint.hostname === AUTH_HOST
      && endpoint.pathname === '/api/v1/auth/exchange'
  } catch {
    return false
  }
}

function validKeys(auth) {
  return Buffer.byteLength(String(auth?.signSecret || ''), 'utf8') === 16
    && Buffer.byteLength(String(auth?.aesKey || ''), 'utf8') === 16
}

function validAuth(auth) {
  return validEndpoint(auth?.endpoint) && validKeys(auth)
}

function withKeys(row, keys) {
  return { ...row, auth: { endpoint: row.auth.endpoint, signSecret: keys.signSecret, aesKey: keys.aesKey } }
}

/**
 * 从官方频道页读取页面 ID 与 exchange 接口地址。页面仍写着合法密钥就一并带上；
 * 没写（现行页面是空串）时密钥留空，由 fetchChannelList 向 pulse 接口补齐。
 */
export function parseChannelPage(html, definition) {
  const channel = definition || {}
  const id = capture(html, '_pdCid')
  const pageName = capture(html, '_pdName')
  const apiBase = capture(html, 'dF')
  const apiPath = capture(html, 'aF')
  const auth = {
    endpoint: `${apiBase}${apiPath}`,
    signSecret: capture(html, 'mxpx'),
    aesKey: capture(html, 'aly'),
  }
  if (!/^\d{1,8}$/.test(id)) throw new Error(`${channel.slug || '未知'} 页面没有有效频道 ID`)
  if (pageName !== channel.pageName) throw new Error(`${channel.slug || id} 页面频道名不符合预期`)
  if (!validEndpoint(auth.endpoint)) throw new Error(`${channel.slug || id} 页面鉴权接口不符合预期`)
  return { ...channel, id, auth: validKeys(auth) ? auth : { endpoint: auth.endpoint, signSecret: '', aesKey: '' } }
}

/** 官网播放器同款密钥接口：data.a 是 AES 密钥（页面变量 aly），data.b 是签名密钥（mxpx）。 */
export async function fetchAuthKeys({ timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(KEY_URL, {
      headers: {
        'User-Agent': UA,
        Origin: 'https://v.iqilu.com',
        Referer: 'https://v.iqilu.com/',
        Accept: '*/*',
      },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(httpFailure(response.status))
    const payload = JSON.parse(await response.text())
    const keys = { signSecret: String(payload?.data?.b || ''), aesKey: String(payload?.data?.a || '') }
    if (Number(payload?.code) !== 1 || !validKeys(keys)) throw new Error('返回中没有有效密钥')
    return keys
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : (error?.message || String(error))
    throw new Error(`山东齐鲁网播放密钥获取失败：${reason}`)
  } finally {
    clearTimeout(timer)
  }
}

async function requestPage(definition, { timeoutMs = 10000, fetchImpl = fetch } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(pageUrl(definition.slug), {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(httpFailure(response.status))
    return parseChannelPage(await response.text(), definition)
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : (error?.message || String(error))
    throw new Error(`山东齐鲁网 ${definition.name} 频道页请求失败：${reason}`)
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchChannelList(options = {}) {
  const rows = await Promise.all(CHANNELS.map(channel => requestPage(channel, options)))
  const ids = new Set()
  for (const row of rows) {
    if (ids.has(row.id)) throw new Error(`山东齐鲁网频道 ID 重复：${row.name}（${row.id}）`)
    ids.add(row.id)
  }
  if (rows.every(row => validKeys(row.auth))) return rows
  const keys = await fetchAuthKeys(options)
  return rows.map(row => validKeys(row.auth) ? row : withKeys(row, keys))
}

export function buildChannels(rows) {
  const bySlug = new Map((Array.isArray(rows) ? rows : []).map(row => [row?.slug, row]))
  return CHANNELS.flatMap(definition => {
    const row = bySlug.get(definition.slug)
    if (!row || !/^\d{1,8}$/.test(String(row.id || '')) || !validAuth(row.auth || {})) return []
    return [{
      name: definition.name,
      deferredRef: `iqilu-${definition.slug}`,
      catchup: 'none',
      logo: definition.logo,
    }]
  })
}

export function primeChannelCache(rows, now = Date.now()) {
  const normalized = (Array.isArray(rows) ? rows : []).filter(row =>
    CHANNEL_BY_SLUG.has(row?.slug)
    && /^\d{1,8}$/.test(String(row?.id || ''))
    && validAuth(row?.auth || {}))
  if (normalized.length === CHANNELS.length) {
    channelCache = { rows: normalized, expiresAt: Number(now) + CHANNEL_TTL_MS, retryAt: 0 }
  }
}

async function cachedChannelList(options = {}) {
  const now = Number(options.now ?? Date.now())
  if (channelCache?.expiresAt > now) return channelCache.rows
  if (channelCache?.retryAt > now) return channelCache.rows
  if (!channelPending) {
    channelPending = fetchChannelList(options)
      .then(rows => {
        primeChannelCache(rows, now)
        return rows
      })
      .finally(() => { channelPending = null })
  }
  try {
    return await channelPending
  } catch (error) {
    if (!channelCache) throw error
    channelCache.retryAt = now + CHANNEL_RETRY_MS
    return channelCache.rows
  }
}

function aesEncrypt(text, key) {
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(key, 'utf8'), ZERO_IV)
  return Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]).toString('base64')
}

/** 构造官网 exchange 请求；时间戳必须是毫秒。 */
export function buildExchangeRequest(row, now = Date.now()) {
  const id = String(row?.id || '')
  const auth = row?.auth || {}
  if (!/^\d{1,8}$/.test(id) || !validAuth(auth)) throw new Error('频道鉴权参数无效')
  const timestamp = String(Math.trunc(Number(now)))
  if (!/^\d{13}$/.test(timestamp)) throw new Error('鉴权时间无效')
  const sign = createHash('md5').update(`${id}${timestamp}${auth.signSecret}`).digest('hex')
  const url = new URL(auth.endpoint)
  url.searchParams.set('t', timestamp)
  url.searchParams.set('s', sign)
  return {
    url: url.href,
    body: aesEncrypt(JSON.stringify({ channelMark: id }), auth.aesKey),
  }
}

export function decryptExchangeResponse(ciphertext, aesKey) {
  const decipher = createDecipheriv('aes-128-cbc', Buffer.from(aesKey, 'utf8'), ZERO_IV)
  const plain = Buffer.concat([
    decipher.update(String(ciphertext || '').trim(), 'base64'),
    decipher.final(),
  ]).toString('utf8')
  return JSON.parse(plain)
}

function validStreamUrl(raw) {
  try {
    const url = new URL(String(raw || '').trim())
    return url.protocol === 'https:'
      && (url.hostname === 'iqilu.com' || url.hostname.endsWith('.iqilu.com'))
      && /\.m3u8$/i.test(url.pathname)
  } catch {
    return false
  }
}

export async function fetchLiveStream(row, { timeoutMs = 10000, fetchImpl = fetch, now = Date.now() } = {}) {
  const request = buildExchangeRequest(row, now)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(request.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
        'User-Agent': UA,
        Origin: 'https://v.iqilu.com',
        Referer: pageUrl(row.slug),
        Accept: '*/*',
      },
      body: request.body,
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(httpFailure(response.status))
    const payload = decryptExchangeResponse(await response.text(), row.auth.aesKey)
    if (Number(payload?.code) !== 1 || !validStreamUrl(payload?.data)) {
      throw new Error(payload?.msg || payload?.message || '返回中没有可用 HLS')
    }
    return payload.data
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `超时 ${timeoutMs}ms` : (error?.message || String(error))
    throw new Error(`播放鉴权失败：${reason}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 换地址失败后重取一次密钥，防官网轮换：密钥没变就不重试（失败另有原因），
 * 变了就更新整份频道缓存并返回带新密钥的这一行。全模块 60 秒内最多查一次。
 */
async function refreshKeysAfterFailure(row, options = {}) {
  const now = Number(options.now ?? Date.now())
  if (keyRetryAt > now) return null
  keyRetryAt = now + KEY_RETRY_MS
  let keys
  try {
    keys = await fetchAuthKeys(options)
  } catch {
    return null
  }
  if (keys.signSecret === row.auth?.signSecret && keys.aesKey === row.auth?.aesKey) return null
  if (channelCache) channelCache.rows = channelCache.rows.map(item => withKeys(item, keys))
  return withKeys(row, keys)
}

async function cachedLiveStream(row, options = {}) {
  const now = Number(options.now ?? Date.now())
  const key = row.slug
  const cached = streamCache.get(key)
  if (cached?.refreshAt > now) return { ...cached, staleFallback: false }
  if (cached?.retryAt > now && cached?.hardExpiresAt > now) return { ...cached, staleFallback: true }

  let pending = streamPending.get(key)
  if (!pending) {
    pending = fetchLiveStream(row, options)
      .catch(async error => {
        const refreshed = await refreshKeysAfterFailure(row, options)
        if (!refreshed) throw error
        return fetchLiveStream(refreshed, options)
      })
      .then(url => {
        const { hostname } = new URL(url)
        // streamlive302 的新闻台入口签名很短，过期后旧地址会回 403。
        const shortLived = hostname === 'streamlive302.iqilu.com'
        const entry = {
          url,
          // tstreamlive302 的清单和分片经主项目转发可播，部分播放器直连会收到 403。
          proxyHls: hostname === 'tstreamlive302.iqilu.com',
          refreshAt: now + (shortLived ? SHORT_STREAM_TTL_MS : STREAM_REFRESH_MS),
          hardExpiresAt: now + (shortLived ? SHORT_STREAM_TTL_MS : STREAM_HARD_TTL_MS),
          retryAt: 0,
        }
        streamCache.set(key, entry)
        return entry
      })
      .finally(() => {
        if (streamPending.get(key) === pending) streamPending.delete(key)
      })
    streamPending.set(key, pending)
  }
  try {
    return { ...await pending, staleFallback: false }
  } catch (error) {
    if (!cached || cached.hardExpiresAt <= now) throw error
    cached.retryAt = now + STREAM_RETRY_MS
    return { ...cached, staleFallback: true }
  }
}

export async function resolveChannel(ref, ctx = {}) {
  try {
    const match = /^iqilu-([a-z0-9]{2,12})$/.exec(String(ref || ''))
    const definition = match && CHANNEL_BY_SLUG.get(match[1])
    if (!definition) return { url: '', desc: '山东齐鲁网频道引用格式错误' }
    const rows = await cachedChannelList({ timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, now: ctx.now })
    const row = rows.find(item => item.slug === definition.slug)
    if (!row) return { url: '', desc: `${definition.name}当前不在官网频道页中` }
    const stream = await cachedLiveStream(row, {
      timeoutMs: ctx.timeoutMs,
      fetchImpl: ctx.fetchImpl,
      now: ctx.now,
    })
    return {
      url: stream.url,
      proxyHls: stream.proxyHls,
      desc: stream.staleFallback
        ? `${definition.name}播放鉴权暂时失败，沿用上一份可用地址`
        : `${definition.name}播放地址获取成功`,
    }
  } catch (error) {
    return { url: '', desc: `山东齐鲁网链接请求失败：${error?.message || String(error)}` }
  }
}

export function clearCache() {
  channelCache = null
  channelPending = null
  streamCache.clear()
  streamPending.clear()
  keyRetryAt = 0
}
