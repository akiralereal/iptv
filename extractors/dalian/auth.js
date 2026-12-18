/** 大连云官网 H5 的匿名媒体会话。电视、广播和节目单各自管理缓存，共用请求流程。 */
import { generateSm2KeyPair, sm2Decrypt, sm2Encrypt } from './sm2.js'

export const API_ORIGIN = 'https://wan-dlrm.dlrm.cn'
export const API_BASE = `${API_ORIGIN}/app/`
export const APP_VERSION = '5.7.0'
export const UA = `DalianCloud/${APP_VERSION} (Android; MediaX)`

const APP_KEY = 'mediax-dev-app'
const MAX_BYTES = 256 * 1024

// 2026-12-13 Globalping 实测：wan-dlrm.dlrm.cn 对大陆出口连不存在的路径都回 HTTP 200 JSON；
// 美国、日本、新加坡、德国和香港 Prinode 出口一律回 nginx 的 404 拦截页（text/html，约 22KB），
// 香港 LeaseWeb 放行。约从 11-09 开始拦。所以接口回 404 基本就是出口不在大陆。
export function httpFailureText(status) {
  return Number(status) === 404
    ? '被官网拦截（HTTP 404），通常是服务器不在中国大陆网络（在境外、香港，或出网走了境外代理）'
    : `HTTP ${status || 0}`
}

/** 读响应体，超过上限就中止，不把整份读进内存再判断。 */
async function readCapped(response) {
  if (Number(response.headers?.get?.('content-length')) > MAX_BYTES) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error('大连云响应过大')
  }
  if (!response.body?.getReader) {
    const buf = Buffer.from(await response.arrayBuffer())
    if (buf.length > MAX_BYTES) throw new Error('大连云响应过大')
    return buf.toString('utf8')
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => {})
      throw new Error('大连云响应过大')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function requestJson(url, { fetchImpl = fetch, timeoutMs = 10000 }, { headers, ...init } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url.href, {
      ...init,
      headers: { Accept: 'application/json', 'User-Agent': UA, 'Content-Type': 'application/json', ...headers },
      redirect: 'manual',
      signal: controller.signal,
    })
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`大连云 ${url.pathname}：${httpFailureText(response.status)}`)
    }
    if (response.url && response.url !== url.href) throw new Error('大连云接口发生重定向')
    return JSON.parse(await readCapped(response))
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('大连云响应不是 JSON')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function decodeResponse(payload, privateKey, label) {
  if (Number(payload?.status) !== 0 || typeof payload.data !== 'string') {
    throw new Error(payload?.message || `${label}状态 ${payload?.status}`)
  }
  try { return JSON.parse(sm2Decrypt(privateKey, payload.data).toString('utf8')) }
  catch { throw new Error(`${label}解密失败`) }
}

// H5 的 ticketV2 和换令牌参数都带未压缩点前缀。
const encrypt = (key, value) => `04${sm2Encrypt(key, value)}`

/** 每次换令牌重新取动态参数，不落盘。仅保留签发票据需要的字段，过期时间换算到本机时钟。 */
async function requestMediaToken(options = {}) {
  const { publicKey, privateKey } = generateSm2KeyPair()
  const now = () => Number(options.now ?? Date.now())
  const [offsetMs, encrypted] = await Promise.all([
    requestJson(new URL('time', API_BASE), options).then(payload => {
      if (Number(payload?.status) !== 0 || !Number.isSafeInteger(payload.data) || payload.data <= 0) {
        throw new Error(payload?.message || '大连云服务器时间无效')
      }
      return payload.data - now()
    }),
    requestJson(new URL('security/keySecret', API_BASE), options, {
      method: 'POST', body: JSON.stringify({ publicKey }),
    }),
  ])
  const meta = decodeResponse(encrypted, privateKey, '大连云动态参数')
  const receivedAt = now()
  const { key, secret } = meta || {}
  if (!/^04[0-9a-f]{128}$/i.test(key || '') || typeof secret !== 'string' || !secret) {
    throw new Error('大连云动态参数无效')
  }
  const url = new URL('security/token', API_BASE)
  url.search = new URLSearchParams({
    type: encrypt(key, 'app'), publicKey: encrypt(key, publicKey),
    key: encrypt(key, APP_KEY), secret: encrypt(key, secret),
  })
  const payload = await requestJson(url, options, {
    headers: { ticketV2: 'no', 'Content-Type': 'application/x-www-form-urlencoded' },
  })
  const data = decodeResponse(payload, privateKey, '媒体令牌')
  const token = String(data?.token || '')
  // keySecret.expire 通常是剩余秒数。临近轮换时，不能把旧参数一直复用到令牌到期。
  const expires = Number(meta.expire)
  const keyTimeout = expires > 0 ? (expires > 1e12 ? expires - offsetMs : receivedAt + expires * 1000) : Infinity
  const timeout = Math.min(Number(data?.timeout) - offsetMs, keyTimeout)
  if (!/^app\.[A-Za-z0-9.]+$/.test(token) || !Number.isSafeInteger(timeout) || timeout <= now()) {
    throw new Error('媒体令牌内容无效或已过期')
  }
  return { token, timeout, key, secret, offsetMs }
}

/** 目录和节目单的查询时间必须与加密票据使用同一服务器时间。 */
function requestTv(resource, params, auth, options = {}) {
  if (resource !== 'channels' && resource !== 'programs') throw new Error('大连云接口类型无效')
  const { key, secret, token, offsetMs } = auth
  const timestamp = Number(options.now ?? Date.now()) + offsetMs
  const url = new URL(`tv/${resource}`, API_BASE)
  url.search = new URLSearchParams({ ...params, siteId: '1', siteID: '1', siteid: '1', appID: '1', timestamp })
  const ticketV2 = encrypt(key, JSON.stringify({ token, secret, timestamp }))
  return requestJson(url, options, { headers: { ticketV2, source: 'APP' } })
}

/** 电视和节目单各持有自己的会话。并发请求共用一次换票，401 时最多重新获取一次。 */
export function createMediaSession() {
  let cached = null
  let pending = null

  async function mediaAuth(options) {
    if (cached?.timeout > Number(options.now ?? Date.now()) + 30_000) return cached
    if (!pending) {
      const exchange = requestMediaToken(options)
      pending = exchange
      try {
        const auth = await exchange
        if (pending === exchange) cached = auth
        return auth
      } finally {
        if (pending === exchange) pending = null
      }
    }
    return pending
  }

  return {
    clear() { cached = null; pending = null },
    async get(resource, params, options = {}) {
      const auth = await mediaAuth(options)
      const payload = await requestTv(resource, params, auth, options)
      if (Number(payload?.status) !== 401) return payload
      if (cached === auth) cached = null
      return requestTv(resource, params, await mediaAuth(options), options)
    },
  }
}
