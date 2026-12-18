/** 用临时密钥扮演大连云 H5 接口。每轮更换参数，检查请求不能沿用旧的票据或固定时差。 */
import assert from 'node:assert/strict'
import { generateSm2KeyPair, sm2Decrypt, sm2Encrypt } from '../../extractors/dalian/sm2.js'

export const json = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { 'content-type': 'application/json;charset=UTF-8' },
})

export function fakeDalian({ now, timeout = now + 300_000, expire = 12609, programsFn, channelsFn }) {
  const calls = []
  let server, client, secret
  let issued = 0
  const decrypt = cipher => {
    assert.match(cipher, /^04[0-9a-f]+$/)
    return sm2Decrypt(server.privateKey, cipher).toString('utf8')
  }
  const encrypt = data => json({ status: 0, data: '04' + sm2Encrypt(client, JSON.stringify(data)) })
  const fetchImpl = async (rawUrl, init = {}) => {
    const url = new URL(rawUrl)
    const call = { url, init }
    calls.push(call)
    assert.equal(url.origin, 'https://wan-dlrm.dlrm.cn')
    assert.equal(init.redirect, 'manual')
    switch (url.pathname) {
      case '/app/time':
        return json({ status: 0, data: now })
      case '/app/security/keySecret':
        assert.equal(init.method, 'POST')
        assert.equal(init.headers['Content-Type'], 'application/json')
        client = JSON.parse(init.body).publicKey
        assert.match(client, /^04[0-9a-f]{128}$/)
        server = generateSm2KeyPair()
        secret = 'dynamic-' + (issued + 1)
        return encrypt({ key: server.publicKey, secret, expire })
      case '/app/security/token': {
        assert.equal(init.headers.ticketV2, 'no')
        const args = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, decrypt(value)]))
        assert.deepEqual(args, { type: 'app', key: 'mediax-dev-app', publicKey: client, secret })
        return encrypt({ type: 'app', token: 'app.test.' + (++issued), timeout, deltime: timeout + 300_000 })
      }
      case '/app/tv/channels':
      case '/app/tv/programs':
        assert.equal(init.headers.ticket, undefined)
        call.ticket = JSON.parse(decrypt(init.headers.ticketV2))
        assert.equal(call.ticket.secret, secret)
        assert.equal(call.ticket.timestamp, Number(url.searchParams.get('timestamp')))
        return url.pathname.endsWith('/channels') ? channelsFn(call) : programsFn(call)
      default:
        throw new Error('意外请求 ' + url.pathname)
    }
  }
  return {
    fetchImpl,
    calls,
    tokenCalls: () => calls.filter(call => call.url.pathname === '/app/security/token'),
    programCalls: () => calls.filter(call => call.url.pathname === '/app/tv/programs'),
  }
}
