#!/usr/bin/env node
/**
 * 首次更新进度（utils/startupProgress.js）回归测试。
 *
 * 钉住：
 *  1. 只有首次更新期间的第一轮才记，之后的各轮、首轮结束后的记录都不改数；
 *  2. 显示的文字：没开跑、跑到一半、跑完；平时（不是首次更新）什么都不显示；
 *  3. 网络提示只看「连不上」的失败（DNS、拒绝、超时），要够多个、且占失败的大头；
 *     对方回了 HTTP 状态码的失败不算；不按占全部模块的比例判（很多模块断网也算成功）；
 *  4. 首轮跑完仍连不上时，结束后保留提示（页面还是空的）。
 *
 * 运行： node scripts/test-startup-progress.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { StartupProgress, describeStartupProgress, isUnreachableError, NETWORK_HINT_MIN_UNREACHABLE } from '../utils/startupProgress.js'

let passed = 0
function test(name, fn) {
  fn()
  passed++
  console.log(`  ✓ ${name}`)
}

test('平时不显示任何内容，也不记数', () => {
  const p = new StartupProgress()
  assert.equal(p.beginRound(10), false)
  p.record(false)
  const s = p.snapshot()
  assert.equal(s.initializing, false)
  assert.equal(s.text, '')
  assert.equal(s.hint, '')
  assert.equal(s.done, 0)
})

test('首次更新：还没开跑时只说进行中', () => {
  const p = new StartupProgress()
  p.start()
  const s = p.snapshot()
  assert.equal(s.initializing, true)
  assert.equal(s.text, '首次更新进行中，请稍候…')
  assert.equal(s.hint, '')
})

test('首次更新：显示完成数和频道数', () => {
  const p = new StartupProgress()
  p.start()
  assert.equal(p.beginRound(96), true)
  p.record(true, 200)
  p.record(true, 30)
  p.record(false)
  const s = p.snapshot()
  assert.equal(s.text, '首次更新进行中：已完成 3/96 个模块，已获取 230 个频道')
  assert.equal(s.failed, 1)
  assert.equal(s.networkSuspect, false)
})

test('模块抓完后说明还在生成列表，不像卡住', () => {
  const s = describeStartupProgress({ active: true, round: { total: 73, done: 73, failed: 2, channels: 721 } })
  assert.equal(s.text, '首次更新进行中：73 个模块已抓完，已获取 721 个频道，正在生成频道列表和节目单…')
})

test('只记第一轮：后面的轮不重置计数', () => {
  const p = new StartupProgress()
  p.start()
  p.beginRound(5)
  p.record(true, 10)
  assert.equal(p.beginRound(2), false)
  assert.equal(p.snapshot().total, 5)
})

const REFUSED = 'request to https://p.cztv.com/api failed, reason: connect ECONNREFUSED 1.2.3.4:443'

test('分辨连不上和对方拒绝', () => {
  for (const m of [REFUSED, 'fetch failed', 'getaddrinfo EAI_AGAIN api.cntv.cn', '咪咕分类接口无响应',
    '浙江 超过 90s 未返回', 'network timeout at: https://x', 'connect ETIMEDOUT 1.2.3.4:443', 'socket hang up']) {
    assert.equal(isUnreachableError(m), true, m)
  }
  for (const m of ['南通官网 HTTP 405', '官方接口 HTTP 403', '频道表为空', '', null]) {
    assert.equal(isUnreachableError(m), false, String(m))
  }
})

test('两三个官网碰巧连不上不提示网络', () => {
  const p = new StartupProgress()
  p.start()
  p.beginRound(96)
  for (let i = 0; i < NETWORK_HINT_MIN_UNREACHABLE - 1; i++) p.record(false, 0, REFUSED)
  assert.equal(p.snapshot().networkSuspect, false)
  assert.equal(p.snapshot().hint, '')
})

test('断网：很多模块不联网也算成功，仍要提示检查容器网络', () => {
  const p = new StartupProgress()
  p.start()
  p.beginRound(73)
  for (let i = 0; i < 48; i++) p.record(true, 8)          // 频道表写在代码里的模块
  for (let i = 0; i < 24; i++) p.record(false, 0, REFUSED)
  p.record(false, 0, '南通官网 HTTP 405')
  const s = p.snapshot()
  assert.equal(s.failed, 25)
  assert.equal(s.unreachable, 24)
  assert.equal(s.networkSuspect, true)
  assert.match(s.hint, /有 24 个模块连不上官方服务，可能是容器无法访问外网/)
})

test('失败多是对方拒绝（HTTP 403 这类）不提示网络', () => {
  const p = new StartupProgress()
  p.start()
  p.beginRound(73)
  for (let i = 0; i < 20; i++) p.record(false, 0, '官方接口 HTTP 403')
  for (let i = 0; i < 6; i++) p.record(false, 0, REFUSED)
  assert.equal(p.snapshot().networkSuspect, false)
})

test('首轮结束后计数定格；仍连不上时保留提示', () => {
  const p = new StartupProgress()
  p.start()
  p.beginRound(12)
  for (let i = 0; i < 12; i++) p.record(false, 0, 'fetch failed')
  p.finish()
  p.record(true, 99)                      // 之后的刷新不再改数
  assert.equal(p.beginRound(12), false)
  const s = p.snapshot()
  assert.equal(s.initializing, false)
  assert.equal(s.done, 12)
  assert.equal(s.channels, 0)
  assert.equal(s.text, '首次更新已结束：12 个模块里有 12 个失败')
  assert.match(s.hint, /检查容器网络/)
})

test('首轮正常结束后什么都不显示', () => {
  const p = new StartupProgress()
  p.start()
  p.beginRound(12)
  for (let i = 0; i < 12; i++) p.record(true, 10)
  p.finish()
  const s = p.snapshot()
  assert.equal(s.text, '')
  assert.equal(s.hint, '')
})

test('脏数据不出负数、不超总数', () => {
  const s = describeStartupProgress({ active: true, round: { total: 3, done: 9, failed: 9, unreachable: 50, channels: -4 } })
  assert.equal(s.done, 3)
  assert.equal(s.failed, 3)
  assert.equal(s.unreachable, 3)
  assert.equal(s.channels, 0)
})

console.log(`\n首次更新进度：${passed} 项通过`)
