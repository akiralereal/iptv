#!/usr/bin/env node
/**
 * 央视频登录态失效提醒（extractors/yangshipin/runtime.js 的失效记录）。
 *
 * 关联标记在官网判成未登录的那一刻就被删掉，原先「曾经登录过、现在掉了」这件事无从得知，
 * 会员频道就这么静默播不了。这里钉住：关联过的账号掉登录 / 掉 VIP 才提醒，从没关联过、
 * 一直不是 VIP 的不提醒；重新登录、VIP 回来就消；记录落盘、不含凭据。
 * 单次读空不算数：隔开 20 秒以上的两次都不认才落失效记录，中途读到正常就作罢（10-21 误报）。
 *
 * 运行： node scripts/test-yangshipin-login-alert.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-ysp-login-alert-'))
process.env.mdataDir = DATA_DIR
const {
  runtime, browserLoginFlow, runLoginKeepalive, shutdown, credentialRejected, LOGIN_LOST_NOTICE, VIP_LOST_NOTICE,
} = await import('../extractors/yangshipin/runtime.js')
const { getModule } = await import('../extractors/registry.js')

// 假时钟：每次调用往后走 1 分钟，默认就是「隔开够久的又一次读」
let clock = 1_000_000_000
const remember = (status, gap = 60_000) => runtime.loginLink.remember(status, clock += gap)
// 失效要连读两次才坐实
const lose = status => { remember(status); remember(status) }
const vip = { authenticated: true, account: { nickname: '测试账号', vip: true } }
const plain = { authenticated: true, account: { nickname: '测试账号', vip: false } }
const out = { authenticated: false, account: null }

let passed = 0
function test(name, fn) {
  fn()
  passed++
  console.log(`  ✓ ${name}`)
}

test('从没关联过的部署读到未登录不提醒', () => {
  remember(out)
  assert.equal(credentialRejected(), '')
  assert.equal(existsSync(runtime.loginLost.markerPath), false)
})

test('关联过的账号掉登录即提醒，记录落盘且不含凭据；重新登录即消', () => {
  remember(vip)
  assert.equal(credentialRejected(), '')
  lose(out)
  assert.equal(credentialRejected(), LOGIN_LOST_NOTICE)
  assert.match(LOGIN_LOST_NOTICE, /10 个会员频道/)
  const marker = runtime.loginLost.markerPath
  assert.ok(marker.startsWith(DATA_DIR), '记录必须落在数据目录')
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(marker, 'utf8'))).sort(), ['lostAt', 'nickname', 'reason', 'wasVip'])
  // 关联标记已删，再读到未登录也不会把失效记录清掉
  remember(out)
  assert.equal(credentialRejected(), LOGIN_LOST_NOTICE)
  remember(vip)
  assert.equal(credentialRejected(), '')
  assert.equal(existsSync(marker), false)
})

// 每个场景从干净状态起：没有关联标记、没有失效记录
const reset = () => { for (const path of [runtime.loginLink.markerPath, runtime.loginLost.markerPath]) rmSync(path, { force: true }) }

test('一直不是 VIP 的账号不提醒', () => {
  reset()
  remember(plain)
  remember(plain)
  assert.equal(credentialRejected(), '')
})

test('VIP 从有到无才提醒，要一直提醒到 VIP 回来', () => {
  reset()
  remember(vip)
  lose(plain)
  assert.equal(credentialRejected(), VIP_LOST_NOTICE)
  remember(plain)
  assert.equal(credentialRejected(), VIP_LOST_NOTICE)
  remember(vip)
  assert.equal(credentialRejected(), '')
})

test('原是 VIP 的账号掉登录后重新登录、却已不是 VIP，同样算 VIP 失效', () => {
  reset()
  remember(vip)
  lose(out)
  assert.equal(credentialRejected(), LOGIN_LOST_NOTICE)
  lose(plain)
  assert.equal(credentialRejected(), VIP_LOST_NOTICE)
  remember(vip)
  assert.equal(credentialRejected(), '')
})

test('单次读空不提醒，复查读到正常就作罢，关联标记也不动', () => {
  reset()
  remember(vip)
  remember(out)
  assert.equal(credentialRejected(), '')
  assert.equal(runtime.loginLink.read()?.vip, true, '疑点期间关联标记必须留着')
  remember(vip)
  remember(out)
  assert.equal(credentialRejected(), '', '作罢后再读空是新的疑点，不是第二次')
  remember(vip)
  remember(plain)
  assert.equal(credentialRejected(), '', 'VIP 字段一次没带回来同样先不报')
  assert.equal(runtime.loginLink.read()?.vip, true)
})

test('同一阵抖动里紧挨着的两次读空只算一次', () => {
  reset()
  remember(vip)
  remember(out)
  remember(out, 1_000)
  assert.equal(credentialRejected(), '')
  remember(out, 30_000)
  assert.equal(credentialRejected(), LOGIN_LOST_NOTICE)
})

test('疑点放太久就作废，几小时后的单次读空不算第二次', () => {
  reset()
  remember(vip)
  remember(out)
  remember(out, 6 * 60 * 60_000)
  assert.equal(credentialRejected(), '')
  remember(out)
  assert.equal(credentialRejected(), LOGIN_LOST_NOTICE)
})

test('模块把失效记录交给后台提醒中心', () => {
  const ysp = getModule('yangshipin')
  assert.equal(typeof ysp.credentialRejected, 'function')
  reset()
  remember(vip)
  lose(out)
  assert.equal(ysp.credentialRejected({}), LOGIN_LOST_NOTICE)
  remember(vip)
  assert.equal(ysp.credentialRejected({}), '')
})

// 保留真实的生命周期队列、账号回调和空闲判断，只替换浏览器及官网页面。
const { browserSession: session, vipBridge: bridge } = runtime
let closes = 0
let readInfo = () => vip.account
session.ensureBrowserNow = async () => {
  if (!session.running) {
    session.browser = { connected: true }
    session.page = {
      isClosed: () => false,
      cookies: async () => [{ name: 'vusession', value: 'test' }],
      evaluate: async () => readInfo(),
    }
  }
  return session.page
}
session.closeImpl = async () => { closes++ }

try {
  reset()
  remember(vip)
  const linkedAt = runtime.loginLink.read().linkedAt
  const [first, second] = await Promise.all([runLoginKeepalive(), runLoginKeepalive()])
  test('并发保活合并，返回前已关闭空闲浏览器，账号缓存和关联标记保留', () => {
    assert.equal(first.authenticated, true)
    assert.equal(first.running, false)
    assert.deepEqual(first, second)
    assert.equal(closes, 1)
    assert.equal(session.running, false)
    assert.equal(browserLoginFlow.status().authenticated, true)
    assert.equal(runtime.loginLink.read().linkedAt, linkedAt)
  })

  readInfo = () => {
    bridge.starts.set('test', Promise.resolve())
    return vip.account
  }
  await runLoginKeepalive()
  const browser = session.browser
  test('保活期间有频道开始起播，保留浏览器', () => {
    assert.equal(session.running, true)
    assert.equal(closes, 1)
  })
  readInfo = () => vip.account
  bridge.starts.clear()
  bridge.streams.set('test', { touched: Date.now() })
  const playing = await runLoginKeepalive()
  test('播放中继续保活，不关闭或替换频道使用的浏览器', () => {
    assert.equal(playing.authenticated, true)
    assert.equal(session.browser, browser)
    assert.equal(closes, 1)
  })
  bridge.streams.clear()

  await bridge.suspend()
  assert.deepEqual(await runLoginKeepalive(), { skipped: 'busy' })
  assert.equal(session.browser, browser)
  await bridge.resume()
  readInfo = () => null
  await runLoginKeepalive()
  test('登录导入期间跳过，单次读空仍释放浏览器并保留复查机会', () => {
    assert.equal(closes, 2)
    assert.equal(runtime.loginLink.read().linkedAt, linkedAt)
    assert.equal(credentialRejected(), '')
  })
  readInfo = () => vip.account
  const recovered = await runLoginKeepalive()
  test('下一轮能重新启动并确认账号，完成后再次释放', () => {
    assert.equal(recovered.authenticated, true)
    assert.equal(runtime.loginLink.read().linkedAt, linkedAt)
    assert.equal(closes, 3)
  })

  // 关闭已开始才收到播放请求：新会话必须排到旧会话退出之后，避免争用同一份登录目录。
  let warming
  let oldBrowser
  session.closeImpl = async browser => {
    oldBrowser = browser
    warming = bridge.warm()
  }
  await runLoginKeepalive()
  session.closeImpl = async () => {}
  const reopened = await warming
  test('关闭过程中到达的起播请求可以重新打开后台会话', () => {
    assert.equal(session.running, true)
    assert.notEqual(reopened, oldBrowser)
    assert.equal(reopened, session.browser)
  })
} finally {
  await shutdown()
  rmSync(DATA_DIR, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} ✓`)
