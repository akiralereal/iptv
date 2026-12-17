#!/usr/bin/env node
/**
 * 4K / 8K 频道单独显示的回归测试（issue #56 补充）
 *
 * 背景：normalizeKey 会把「4K / 8K / 超高清」当画质词剥掉，于是「CCTV16奥林匹克 4K」
 * 与「CCTV16奥林匹克」归一到同一个规范名；开启「统一显示名」后两者显示名相同，
 * 播放器按名字合并，4K 线路就并进了普通频道里。
 *
 * 修复：显示名补画质标记（CCTV16奥林匹克 4K），tvg-id / tvg-name 仍用规范名，
 * 4K 频道能独立显示，EPG 节目单照常匹配。
 *
 * 运行： node scripts/test-display-quality.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-display-4k-'))
process.env.mdataDir = DATA_DIR
// 最小 playback.xml：生产环境的规范名来自 EPG，测试里自带两个频道
writeFileSync(join(DATA_DIR, 'playback.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="CCTV16奥林匹克"><display-name>CCTV16奥林匹克</display-name></channel>
  <channel id="湖南卫视"><display-name>湖南卫视</display-name></channel>
</tv>
`, 'utf-8')

const { qualityTag, displayNameWithQuality } = await import('../utils/channelNormalize.js')
const { applyConfig } = await import('../utils/playlistConfig.js')

let failed = 0
function check(name, fn) {
  try { fn(); console.log('  ok   ' + name) } catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + e.message) }
}

check('qualityTag 认出「频道名 + 空格/连字符 + 4K」', () => {
  assert.equal(qualityTag('CCTV16奥林匹克 4K'), '4K')
  assert.equal(qualityTag('cctv16-4k'), '4K')
  assert.equal(qualityTag('湖南卫视 4K'), '4K')
  assert.equal(qualityTag('湖南卫视4K超高清'), '4K')
  assert.equal(qualityTag('CCTV16奥林匹克 8K'), '8K')
})

check('CCTV4K / CCTV8K 本身是独立频道，不算普通台的 4K 版本', () => {
  assert.equal(qualityTag('CCTV4K超高清'), '')
  assert.equal(qualityTag('CCTV-8K超高清'), '')
})

check('普通频道不带画质标记', () => {
  assert.equal(qualityTag('CCTV16奥林匹克'), '')
  assert.equal(qualityTag('湖南卫视'), '')
})

check('displayNameWithQuality 只在 4K/8K 时补标记', () => {
  assert.equal(displayNameWithQuality('CCTV16奥林匹克', 'CCTV16奥林匹克 4K'), 'CCTV16奥林匹克 4K')
  assert.equal(displayNameWithQuality('CCTV16奥林匹克', 'CCTV16奥林匹克'), 'CCTV16奥林匹克')
  assert.equal(displayNameWithQuality('CCTV4K超高清', 'CCTV4K超高清'), 'CCTV4K超高清')
})

check('tvg-name 已归一成普通名、只有显示名带 4K 时也能识别', () => {
  assert.equal(displayNameWithQuality('CCTV16奥林匹克', 'CCTV16奥林匹克 4K', 'CCTV16奥林匹克'), 'CCTV16奥林匹克 4K')
})

check('规范名本身是 4K 频道时不重复追加（四川卫视4K）', () => {
  assert.equal(displayNameWithQuality('四川卫视4K', '四川卫视4K超高清SDR'), '四川卫视4K')
})

check('applyConfig：4K 版与普通版显示名不同，tvg-id 仍归一（EPG 不受影响）', () => {
  const groups = [{
    name: '央视频道',
    channels: [
      { id: 'k4', name: 'CCTV16奥林匹克 4K', tvgId: 'CCTV16奥林匹克 4K', tvgName: 'CCTV16奥林匹克 4K', url: 'http://a/4k' },
      { id: 'hd', name: 'CCTV16奥林匹克', tvgId: 'CCTV16奥林匹克', tvgName: 'CCTV16奥林匹克', url: 'http://a/hd' },
      { id: 'hn4k', name: '湖南卫视 4K', tvgId: '湖南卫视 4K', tvgName: '湖南卫视 4K', url: 'http://a/hn4k' },
      { id: 'hn', name: '湖南卫视', tvgId: '湖南卫视', tvgName: '湖南卫视', url: 'http://a/hn' },
    ],
  }]
  const out = applyConfig(groups, { enableDisplayNameUnify: true, enableTvgNormalize: true })
  const chans = out.flatMap(g => g.channels)
  const byId = id => chans.find(c => c.id === id)
  assert.equal(byId('k4').name, 'CCTV16奥林匹克 4K')
  assert.equal(byId('hd').name, 'CCTV16奥林匹克')
  assert.notEqual(byId('k4').name, byId('hd').name)
  assert.equal(byId('k4').tvgId, 'CCTV16奥林匹克')      // 节目单仍按普通频道匹配
  assert.equal(byId('hn4k').name, '湖南卫视 4K')
  assert.equal(byId('hn').name, '湖南卫视')
  assert.notEqual(byId('hn4k').name, byId('hn').name)
})

check('applyConfig：手动改过名的频道不被画质标记覆盖', () => {
  const groups = [{
    name: '央视频道',
    channels: [{ id: 'r1', name: 'CCTV16奥林匹克 4K', tvgId: 'CCTV16奥林匹克 4K', tvgName: 'CCTV16奥林匹克 4K', url: 'http://a/r1' }],
  }]
  const config = {
    enableDisplayNameUnify: true,
    enableTvgNormalize: true,
    channelRenameMap: { '央视频道::r1': '我的CCTV16 4K' },
  }
  const out = applyConfig(groups, config)
  assert.equal(out.flatMap(g => g.channels)[0].name, '我的CCTV16 4K')
})

rmSync(DATA_DIR, { recursive: true, force: true })
if (failed) { console.log(`\n${failed} 项失败`); process.exit(1) }
console.log('\n全部通过')