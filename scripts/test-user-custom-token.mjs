#!/usr/bin/env node
/**
 * 用户令牌「手动指定」：重装后 users.json 丢了，站长把旧链接里 /u/ 后面那段填回去，家人电视上的旧链接接着用。
 *
 *   1) 新增用户时可填令牌（首尾空白去掉）；留空照旧自动生成 24 位；
 *   2) 过短（< 16）、超长、非法字符、与他人重复都被拒，返回中文说明；
 *   3) setToken 改令牌：旧令牌立即失效、新令牌可用、访问来源清空；改成自己当前的令牌算无变化；
 *   4) 落盘后重新加载仍是新令牌。
 *
 * 用独立临时数据目录跑，不碰真实数据。运行： node scripts/test-user-custom-token.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DIR = mkdtempSync(join(tmpdir(), 'iptv-users-token-test-'))
process.env.mdataDir = DIR

const { UserManager } = await import('../utils/userManager.js')

try {
  const mgr = new UserManager()

  // 1) 留空自动生成
  const auto = mgr.addUser({ name: '自动', token: '  ' })
  assert.equal(auto.success, true)
  assert.match(auto.user.token, /^[A-Za-z0-9_-]{24}$/, '留空仍自动生成 24 位')
  const auto2 = mgr.addUser({ name: '自动2' })
  assert.match(auto2.user.token, /^[A-Za-z0-9_-]{24}$/, '不传 token 也自动生成')

  // 合法令牌新增（旧版自动生成的 24 位能原样填回去，首尾空白去掉）
  const OLD = 'Ab3_-xYz9QrStUvWxYz01234'
  const added = mgr.addUser({ name: '客厅电视', token: `  ${OLD}\n` })
  assert.equal(added.success, true, added.message)
  assert.equal(added.user.token, OLD)
  assert.equal(mgr.findByToken(OLD)?.id, added.user.id)
  assert.equal(mgr.addUser({ name: '刚好16位', token: 'a'.repeat(16) }).success, true, '16 位可以')

  // 2) 被拒的
  const short = mgr.addUser({ name: 'x', token: '12345678' })
  assert.equal(short.success, false)
  assert.match(short.message, /至少 16 位/)
  assert.equal(mgr.addUser({ name: 'x', token: 'a'.repeat(15) }).success, false, '15 位不行')
  assert.match(mgr.addUser({ name: 'x', token: 'a'.repeat(65) }).message, /最多 64 位/)
  const bad = mgr.addUser({ name: 'x', token: 'abcdefgh/ijklmnopq' })
  assert.equal(bad.success, false)
  assert.match(bad.message, /字母、数字/)
  assert.equal(mgr.addUser({ name: 'x', token: 'abcdefgh ijklmnopq' }).success, false, '中间有空格不行')
  assert.equal(mgr.addUser({ name: 'x', token: '中文令牌中文令牌中文令牌中文令牌' }).success, false, '中文不行')
  const dup = mgr.addUser({ name: 'x', token: OLD })
  assert.equal(dup.success, false)
  assert.match(dup.message, /已被用户「客厅电视」使用/)
  assert.equal(mgr.getConfig().users.length, 4, '被拒的都没加进去')

  // 3) 修改令牌
  const u = mgr.findByToken(OLD)
  mgr.recordUsage(u, { ip: '203.0.113.5', ua: 'TiviMate/5' })
  assert.equal(u.recentClients.length, 1)

  assert.match(mgr.setToken(u.id, auto.user.token).message, /已被用户「自动」使用/, '改成别人的令牌被拒')
  assert.match(mgr.setToken(u.id, 'short').message, /至少 16 位/)
  assert.equal(mgr.setToken('u_nope', 'b'.repeat(20)).message, '用户不存在')
  assert.equal(mgr.findByToken(OLD)?.id, u.id, '被拒后旧令牌照常可用')

  const same = mgr.setToken(u.id, ` ${OLD} `)
  assert.equal(same.success, true, '改成自己当前令牌算无变化')
  assert.equal(same.unchanged, true)
  assert.equal(u.recentClients.length, 1, '无变化不清访问来源')

  const NEW = 'NewToken_2026-12-07xyz'
  const changed = mgr.setToken(u.id, NEW)
  assert.equal(changed.success, true, changed.message)
  assert.equal(changed.token, NEW)
  assert.equal(mgr.findByToken(OLD), null, '旧令牌立即失效')
  assert.equal(mgr.findByToken(NEW)?.id, u.id, '新令牌可用')
  assert.deepEqual(mgr.findByToken(NEW).recentClients, [], '访问来源清空')

  // 旧令牌腾出来后别的用户可以用
  assert.equal(mgr.addUser({ name: '另一台', token: OLD }).success, true)

  // 4) 落盘后重新加载
  const reloaded = new UserManager()
  assert.equal(reloaded.findByToken(NEW)?.name, '客厅电视')
  assert.equal(reloaded.findByToken(OLD)?.name, '另一台')

  console.log('✓ 用户令牌手动指定')
} finally {
  rmSync(DIR, { recursive: true, force: true })
}
