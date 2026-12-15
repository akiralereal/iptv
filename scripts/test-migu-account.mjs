#!/usr/bin/env node
/**
 * 咪咕账号 Token 失效的发现（extractors/migu/account.js）。
 *
 * 咪咕对失效的 Token 不报错，照样给流、只是按游客给（auth.logined=false，最高 540P，2026-10-06
 * 用乱填账号实测）。这里钉住：配了账号却回未登录 = 失效并进后台提醒；地址里带的别人账号不报；
 * 网络失败只说检查没做完、不冤枉 Token；重新登录成功就清掉。
 *
 * 运行： node scripts/test-migu-account.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// account.js → androidURL.js 间接 import config.js，后者会读数据目录；指到临时目录避免碰真实数据
process.env.mdataDir = mkdtempSync(join(tmpdir(), 'iptv-migu-account-test-'))
const { checkAccount, credentialRejected, noteAuth, resetAccountState, TOKEN_BAD_CHARS_NOTICE, TOKEN_REJECTED_NOTICE } = await import('../extractors/migu/account.js')
const { cleanAccount, getAndroidURL, getAndroidURL720p, sendsAccount } = await import('../extractors/migu/androidURL.js')
const { validateConfig } = await import('../utils/extractorManager.js')
const { resolve, clearCache } = await import('../extractors/migu/resolve.js')
// 模块经注册表取：直接 import migu/index.js 会撞上注册表的循环依赖
const { getModule } = await import('../extractors/registry.js')
const migu = getModule('migu')

const PID = '641886683'
const config = { userId: '1234567890', token: 'private-test-token' }
const reply = logined => ({ code: 200, message: 'SUCCESS', body: { urlInfo: { url: 'http://x/y.m3u8', rateType: '2' }, auth: { logined } } })
// 记录取流请求头
function playurl(body) {
  const calls = []
  const fetchUrl = async (url, opts) => { calls.push(opts.headers); return body }
  return { calls, fetchUrl }
}

let passed = 0
async function test(name, fn) {
  resetAccountState()
  await fn()
  passed++
  console.log(`  ✓ ${name}`)
}

await test('普通频道游客和登录取流默认不带 appCode，成功只请求一次', async () => {
  // 用 CCTV1 验证。旧版只有 CCTV5 和 CCTV5+ 不带这个请求头。
  for (const account of [undefined, config]) {
    clearCache()
    const { calls, fetchUrl } = playurl(reply(!!account))
    const result = await resolve('608807420', {
      account, config: { rateType: 3, enableClientDispatch: true }, fetchUrl,
    })
    assert.ok(result.url)
    assert.equal(calls.length, 1)
    assert.ok(!Object.keys(calls[0]).some(key => key.toLowerCase() === 'appcode'))
    assert.equal(calls[0].UserId, account?.userId)
    assert.equal(calls[0].UserToken, account?.token)
  }
  clearCache()
})

const blocked = { rid: 'BLACK_APP_OR_TERMINAL', code: 401, message: '请更新至最新版本' }
const legacy = 'miguvideo_default_android'

async function probe(pid, rate, ...responses) {
  const calls = []
  const fetchUrl = async (url, { headers }) => {
    calls.push({ url, headers })
    assert.ok(responses.length, '取流请求次数超出预期')
    return responses.shift()
  }
  const result = rate === 'guest'
    ? await getAndroidURL720p(pid, { fetchUrl })
    : await getAndroidURL(config.userId, config.token, pid, rate, { fetchUrl })
  return { result, calls, modes: calls.map(c => c.headers.appCode) }
}

await test('终端被拒才切换，保留签名和请求头，成功后记住，旧方式被拒能切回', async () => {
  const pid = '608807423'
  for (const rate of ['guest', 3, 2]) {
    const ok = reply(rate === 3)
    const first = await probe(pid, rate, blocked, ok)
    assert.ok(first.result.url)
    assert.deepEqual(first.modes, [undefined, legacy])
    const [a, b] = first.calls
    assert.equal(a.url, b.url)
    assert.deepEqual(b.headers, { ...a.headers, appCode: legacy })
    assert.equal(b.headers.UserToken, rate === 3 ? config.token : undefined)
    assert.deepEqual((await probe(pid, rate, ok)).modes, [legacy])
    assert.deepEqual((await probe('651632648', rate, ok)).modes, [undefined])
  }
  for (const rate of ['guest', 3, 2]) {
    const ok = reply(rate === 3)
    assert.deepEqual((await probe(pid, rate, blocked, ok)).modes, [legacy, undefined])
    assert.deepEqual((await probe(pid, rate, ok)).modes, [undefined])
  }
})

await test('旧方式偏好 6 小时过期，命中不续期', async () => {
  const pid = '651632657'
  const now = Date.now
  const start = now()
  try {
    Date.now = () => start
    await probe(pid, 'guest', blocked, reply(false))
    Date.now = () => start + 4 * 3600000
    assert.deepEqual((await probe(pid, 'guest', reply(false))).modes, [legacy])
    Date.now = () => start + 6 * 3600000
    assert.deepEqual((await probe(pid, 'guest', reply(false))).modes, [undefined])
  } finally {
    Date.now = now
  }
})

await test('双重拒绝不循环，不记失败方式，登录、版权、网络错误不触发切换', async () => {
  for (const rate of ['guest', 3]) {
    const failed = await probe(PID, rate, blocked, blocked)
    assert.deepEqual(failed.modes, [undefined, legacy])
    assert.equal(failed.result.url, '')
    assert.equal(failed.result.content.message, blocked.message)
    for (const error of [undefined, { code: 401 }, { rid: 'TIPS_NEED_LOGIN' }, { rid: 'COPYRIGHT_SHIELD_INVALID' }]) {
      assert.deepEqual((await probe(PID, rate, error)).modes, [undefined])
    }
  }
})

await test('会员降档保留切换结果，整条链只允许一次请求头重试', async () => {
  const member = { rid: 'TIPS_NEED_MEMBER', body: { urlInfo: { rateType: 4 } } }
  const { modes, calls, result } = await probe(PID, 9, blocked, member, blocked)
  assert.deepEqual(modes, [undefined, legacy, legacy])
  assert.deepEqual(calls.map(c => new URL(c.url).searchParams.get('rateType')), ['9', '9', '4'])
  assert.equal(result.url, '')
  assert.deepEqual((await probe(PID, 9, member, reply(true))).modes, [undefined, undefined])
})

await test('刷新检查：带账号要 720p，回未登录即判失效，回已登录即通过', async () => {
  const rejected = playurl(reply(false))
  assert.deepEqual(await checkAccount(config, PID, { fetchUrl: rejected.fetchUrl }), { rejected: TOKEN_REJECTED_NOTICE })
  assert.equal(rejected.calls[0].UserId, config.userId)
  assert.equal(rejected.calls[0].UserToken, config.token)
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)
  assert.match(TOKEN_REJECTED_NOTICE, /540p/)

  assert.deepEqual(await checkAccount(config, PID, { fetchUrl: playurl(reply(true)).fetchUrl }), {})
  assert.equal(credentialRejected(config), '')
})

await test('没配账号不检查；网络失败、回应没有登录状态只说检查没做完', async () => {
  assert.deepEqual(await checkAccount({}, PID, { fetchUrl: () => assert.fail('没配账号不该请求') }), {})
  assert.deepEqual(await checkAccount({ userId: 'x' }, PID, { fetchUrl: () => assert.fail('缺 Token 不该请求') }), {})
  const down = await checkAccount(config, PID, { fetchUrl: async () => undefined })
  assert.match(down.warning, /咪咕账号检查没有完成/)
  const odd = await checkAccount(config, PID, { fetchUrl: async () => ({ code: 200, body: {} }) })
  assert.match(odd.warning, /没有返回登录状态/)
  assert.equal(credentialRejected(config), '')
})

await test('播放时：只有后台配置的账号回未登录才报，地址里带的别人账号不报', async () => {
  noteAuth('999', 'someone-else', config, reply(false))
  assert.equal(credentialRejected(config), '')
  noteAuth(config.userId, config.token, config, reply(false))
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)
  // 换了 Token 不再算被拒；同一账号重新登录成功就清掉
  assert.equal(credentialRejected({ ...config, token: 'fresh-token' }), '')
  noteAuth(config.userId, config.token, config, reply(true))
  assert.equal(credentialRejected(config), '')
  // 回应里没有 logined（取流失败）不动结论
  noteAuth(config.userId, config.token, config, reply(false))
  noteAuth(config.userId, config.token, config, { message: '网络超时' })
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)
})

await test('标清按游客要：不带账号请求头，播放时的未登录不拿来判 Token 失效', async () => {
  // resolve.js 只在 sendsAccount 为真时把回应交给 noteAuth；这里钉住它与真实请求头一致
  for (const rateType of [2, '2', 3, 4, 9]) {
    const headers = []
    await getAndroidURL(config.userId, config.token, PID, rateType, {
      enableHDR: false, enableH265: false,
      fetchUrl: async (url, opts) => { headers.push(opts.headers); return undefined },
    })
    assert.equal(headers.length > 0, true)
    assert.equal(sendsAccount(config.userId, config.token, rateType), headers[0].UserId === config.userId, `rateType ${rateType}`)
  }
  assert.equal(sendsAccount(config.userId, config.token, 2), false, '标清不带账号')
  assert.equal(sendsAccount(config.userId, config.token, 3), true)
  assert.equal(sendsAccount('', '', 3), false)

  // 走真实的播放解析：咪咕对不带账号的请求回未登录
  const playback = async rateType => {
    clearCache()
    const sent = []
    const fetchUrl = async (url, opts) => { sent.push(opts.headers.UserId); return reply(!!opts.headers.UserId) }
    await resolve(PID, { account: config, config: { ...config, rateType, enableClientDispatch: true }, fetchUrl })
    return sent
  }
  assert.deepEqual(await playback(2), [undefined])
  assert.equal(credentialRejected(config), '', '标清播放不冤枉 Token')
  // 对照：带账号去要、咪咕回未登录，才算失效
  const reject = async () => { clearCache(); await resolve(PID, { account: config, config: { ...config, rateType: 3, enableClientDispatch: true }, fetchUrl: async () => reply(false) }) }
  await reject()
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)
  clearCache()
})

await test('模块把播放时的结论交给后台（credentialRejected 钩子）', async () => {
  assert.equal(typeof migu.credentialRejected, 'function')
  noteAuth(config.userId, config.token, config, reply(false))
  assert.equal(migu.credentialRejected(config), TOKEN_REJECTED_NOTICE)
})

const BAD_TOKENS = ['abc\ndef', 'abc汉字def', 'abc def', 'tok\u0000en']

await test('非法字符的 Token 不发给咪咕，按未登录要流并提醒，不会全部频道秒失败', async () => {
  for (const token of BAD_TOKENS) {
    const bad = { userId: config.userId, token }
    assert.deepEqual(cleanAccount(bad.userId, bad.token), { userId: '', token: '' }, JSON.stringify(token))
    const { calls, fetchUrl } = playurl(reply(false))
    const result = await getAndroidURL(bad.userId, bad.token, PID, 3, { fetchUrl })
    assert.ok(result.url, '照样拿到地址')
    assert.equal(calls[0].UserToken, undefined)
    assert.equal(calls[0].UserId, undefined)
    assert.equal(credentialRejected(bad), TOKEN_BAD_CHARS_NOTICE)
    assert.equal(migu.credentialRejected(bad), TOKEN_BAD_CHARS_NOTICE)
    resetAccountState()
  }
})

await test('账号 ID 含非法字符同样提醒；没配账号不提醒', async () => {
  assert.equal(credentialRejected({ userId: '账号', token: 'ok-token' }), TOKEN_BAD_CHARS_NOTICE)
  assert.equal(credentialRejected({ userId: '', token: '' }), '')
  assert.equal(credentialRejected({}), '')
})

await test('刷新检查遇到非法字符直接下结论，不打咪咕，也不当成没查完', async () => {
  const { calls, fetchUrl } = playurl(reply(true))
  assert.deepEqual(await checkAccount({ userId: config.userId, token: 'abc\ndef' }, PID, { fetchUrl }), { rejected: TOKEN_BAD_CHARS_NOTICE })
  assert.equal(calls.length, 0)
})

await test('首尾空白不算非法：环境变量带换行时去掉照常登录，失效提醒也对得上', async () => {
  assert.deepEqual(cleanAccount(' 1234567890\n', 'abc123\n'), { userId: '1234567890', token: 'abc123' })
  const padded = { userId: config.userId, token: `${config.token}\n` }
  assert.equal(credentialRejected(padded), '')
  const { calls, fetchUrl } = playurl(reply(false))
  assert.deepEqual(await checkAccount(padded, PID, { fetchUrl }), { rejected: TOKEN_REJECTED_NOTICE })
  assert.equal(calls[0].UserToken, config.token)
  assert.equal(credentialRejected(padded), TOKEN_REJECTED_NOTICE)
  resetAccountState()
  noteAuth(config.userId, config.token, padded, reply(false))
  assert.equal(credentialRejected(padded), TOKEN_REJECTED_NOTICE)
})

await test('后台保存：去掉首尾空白，非法字符拦下并保留原值', async () => {
  const saved = validateConfig(migu, { userId: ' 1234567890 ', token: 'abc123\n' }, {})
  assert.equal(saved.ok, true)
  assert.equal(saved.config.userId, '1234567890')
  assert.equal(saved.config.token, 'abc123')
  for (const token of BAD_TOKENS) {
    const bad = validateConfig(migu, { token }, { token: 'old-token' })
    assert.equal(bad.ok, false, JSON.stringify(token))
    assert.match(bad.errors[0].message, /咪咕 Token：含空格、换行或中文等非法字符/)
    assert.equal(bad.config.token, 'old-token')
  }
  assert.equal(validateConfig(migu, { userId: '账号' }, {}).ok, false)
  assert.equal(validateConfig(migu, { token: null }, { token: 'old-token' }).config.token, undefined, '显式清空照常')
  assert.equal(validateConfig(migu, { token: '' }, { token: 'old-token' }).config.token, 'old-token', '留空保留原值')
})

console.log(`\n全部通过：${passed} ✓`)
