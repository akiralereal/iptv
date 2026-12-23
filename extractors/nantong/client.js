import { randomBytes } from 'node:crypto'

export const PAGE = 'https://www.ntjoy.com/ntw/broadcastTvs.html?menuCode=ntw005'
export const API = 'https://web.ntjoy.com/website/external/externalService'
export const APP_API = 'https://web.ntjoy.com/nmg/external/externalService'
const origin = new URL(PAGE).origin
const sessions = new WeakMap()

async function read(response, limit) {
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`南通官网 HTTP ${response.status}`)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > limit) throw new Error('南通官网响应过大')
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

// 仅在使用南通时加载。官网脚本在独立的 QuickJS/WASM 上下文中运行，
// 不注入宿主函数、网络或文件系统，只接收公开请求参数并返回三个表单字段。
let engine
async function loadEngine() {
  const [{ default: variant }, { newQuickJSWASMModuleFromVariant }] = await Promise.all([
    import('@jitl/quickjs-wasmfile-release-sync'), import('quickjs-emscripten-core'),
  ])
  return newQuickJSWASMModuleFromVariant(variant)
}

async function loadSigner(fetchImpl, signal) {
  const [vm, ...scripts] = await Promise.all([
    engine ??= loadEngine().catch(error => { engine = null; throw error }),
    ...['httpsojson.com.js', 'md5-min.js'].map(async file => {
      const response = await fetchImpl(new URL('js/' + file, PAGE).href, { redirect: 'manual', signal })
      return read(response, 128 * 1024)
    }),
  ])
  const source = scripts.join('\n;')
  return (url, values) => {
    // 两个接口均为固定 URL。官网用临时 a 元素读取它的 pathname。
    const code = `var window = globalThis, console = { log(){}, error(){} },
      document = { createElement(){ return { pathname: ${JSON.stringify(new URL(url).pathname)} } } };
      ${source}
      ;JSON.stringify(window.interfaceSign.signHelper.signBaseUrlAndParams(${JSON.stringify(url)}, ${JSON.stringify(values)}))`
    try {
      const end = Date.now() + 300
      const result = vm.evalCode(code, { memoryLimitBytes: 8 * 1024 * 1024, shouldInterrupt: () => Date.now() > end })
      if (typeof result !== 'string' || result.length > 16384) throw new Error()
      const { butelAppkey, butelTst, butelSign } = JSON.parse(result)
      if (!butelAppkey || !butelSign || !/^\d{13}$/.test(butelTst)) throw new Error()
      return new URLSearchParams({ ...values, butelAppkey, butelTst, butelSign })
    } catch {
      throw new Error('南通官网请求脚本不可用')
    }
  }
}

function createSession(fetchImpl) {
  let sid = randomBytes(16).toString('hex')
  let signer, loadedAt = 0, lease, pending
  async function post(url, service, params, fields, signal) {
    signal.throwIfAborted()
    let body
    try {
      body = signer(url, { service, params: JSON.stringify(params), apiVersion: '1.0', terminalType: 'website', ...fields })
    } catch (error) {
      // 偶发的 HTML 错误页或残缺脚本不进入下一次请求。
      signer = null
      lease = null
      throw error
    }
    const response = await fetchImpl(url, { method: 'POST', redirect: 'manual', signal, body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Referer: origin + '/', Origin: origin },
    })
    const text = await read(response, 512 * 1024)
    try { return JSON.parse(text) } catch { throw new Error('南通官网接口响应格式错误') }
  }

  async function renew(signal) {
    if (!signer || Date.now() - loadedAt > 3600000) {
      signer = await loadSigner(fetchImpl, signal)
      loadedAt = Date.now()
    }
    const { state, data } = await post(API, 'issueTicket', {}, { ticketSid: sid }, signal)
    // 与官网 apiHelper.js 一致，未签发票据时仍使用会话 ID 和每次独立的 nonce。
    // 暂停申领一分钟，避免每个直播分片都触发一次申领。
    if (state === -1031) return { ticketSid: sid, until: Date.now() + 60000 }
    if (state !== 1000 || !data?.ticket) throw new Error('南通官网会话申请失败')
    if (data.sid) sid = data.sid
    const ttl = (Number(data.expiresIn) || 900) * 1000
    return { ticketSid: sid, ticket: data.ticket, until: Date.now() + Math.max(0, ttl - 30000) }
  }

  return async (url, service, params, signal) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      let current = lease
      if (!current || current.until <= Date.now()) {
        pending ??= renew(signal).then(value => (lease = value)).finally(() => { pending = null })
        current = await pending
      }
      const fields = { ticketSid: current.ticketSid, nonce: Date.now().toString(36) + randomBytes(4).toString('hex') }
      if (current.ticket) fields.ticket = current.ticket
      const result = await post(url, service, params, fields, signal)
      if (result.state === 1000) return result
      if (result.state !== 1006) break
      // 同一批并发请求中迟到的错误不能清掉已经换好的票。
      if (lease === current) { lease = null; loadedAt = 0 }
    }
    throw new Error('南通官网接口没有返回成功结果')
  }
}

export function request(service, params, { fetchImpl = fetch, app = false, timeoutMs = 15000 } = {}) {
  if (!sessions.has(fetchImpl)) sessions.set(fetchImpl, createSession(fetchImpl))
  return sessions.get(fetchImpl)(app ? APP_API : API, service, params, AbortSignal.timeout(timeoutMs))
}
