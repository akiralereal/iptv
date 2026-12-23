import assert from 'node:assert/strict'

// 离线替代官网两个脚本，走与实际请求相同的 WASM 边界。
export function officialFetch(handler) {
  return async (url, options) => {
    assert.equal(options.redirect, 'manual')
    if (url === 'https://www.ntjoy.com/ntw/js/httpsojson.com.js') {
      return new Response(`window.interfaceSign = { signHelper: {
        signBaseUrlAndParams(url, fields) {
          if (typeof process !== 'undefined' || typeof fetch !== 'undefined') throw Error('host access')
          return { ...fields, service: 'ignored', butelAppkey: 'webntjoy', butelTst: Date.now(), butelSign: sample(url) }
        }
      }}`)
    }
    if (url === 'https://www.ntjoy.com/ntw/js/md5-min.js') return new Response('function sample(url) { return "test" }')
    assert.equal(options.method, 'POST')
    assert.equal(options.body.get('butelSign'), 'test')
    return handler(url, options)
  }
}

export function withSession(handler) {
  return officialFetch((url, options) => {
    if (options.body.get('service') === 'issueTicket') return Response.json({ state: 1000, data: { ticket: 'test-ticket' } })
    assert.equal(options.body.get('ticket'), 'test-ticket')
    return handler(url, options)
  })
}
