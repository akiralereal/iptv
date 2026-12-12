#!/usr/bin/env node
// 在临时数据目录里跑真实的快速刷新、后台解析和订阅生成。
// 检查文件调用次数和批次间可读性，不依赖机器速度。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = fs.mkdtempSync(join(tmpdir(), 'iptv-batch-'))
Object.assign(process.env, {
  mdataDir: dir, mblank: 'true', mbuiltInSourcesUrl: '', mexternalLogoIndex: '',
  menableLogoCache: 'true', menableTvgNormalize: 'true',
})
const path = name => join(dir, name)
const read = name => fs.readFileSync(path(name), 'utf8')
const put = (name, value) => fs.writeFileSync(path(name), value)
const { existsSync, statSync, appendFileSync, readFileSync } = fs
const { writeFile } = fs.promises
let checks = 0, syncAppends = 0, batches = 0, playbackReads = 0
let fail = false
try {
  const { default: update } = await import('../utils/updateData.js')
  const { externalSourceManager } = await import('../utils/channelMerger.js')
  const { parseInterfaceTxt, applyConfig } = await import('../utils/playlistConfig.js')
  const { interfaceStr } = await import('../utils/appUtils.js')
  const channels = Array.from({ length: 1025 }, (_, i) => ({
    name: '普通频道' + i + '高清', url: 'https://example.org/' + i, group: '未分组',
    logo: 'https://example.org/logo.png',
  }))
  const source = { id: 'batch', mode: 'subscription', enabled: true, ignoreGroups: true, group: '测试组', parsedChannels: channels }
  externalSourceManager.sources = { enabled: true, sources: [source] }
  put('external-sources.json', JSON.stringify(externalSourceManager.sources))
  put('playback.xml', '<tv><channel id="普通频道1"/></tv>')
  put('group-keyword-rules.json', JSON.stringify([{ group: '单独', keywords: ['频道256高清'] }]))
  fs.mkdirSync(path('logos'))
  put('logos/普通频道1.jpg', 'local')
  fs.mkdirSync(path('logo-cache'))
  const file = '00000000000000000000.png'
  put('logo-cache/' + file, 'cached')
  put('logo-cache/index.json', JSON.stringify({ entries: {
    [channels[0].logo]: { status: 'ok', file, fetchedAt: Date.now() },
  } }))
  put('interface.txt', '旧列表')
  put('interfaceTXT.txt', '旧文本')

  fs.existsSync = (...args) => { checks++; return existsSync(...args) }
  fs.statSync = (...args) => { checks++; return statSync(...args) }
  fs.appendFileSync = (...args) => { syncAppends++; return appendFileSync(...args) }
  fs.readFileSync = (...args) => {
    if (args[0] === path('playback.xml')) playbackReads++
    return readFileSync(...args)
  }
  fs.promises.writeFile = async (target, ...args) => {
    if (target === path('interface.txt.bak')) {
      batches++
      if (batches === 2) {
        assert.ok(read('interface.txt.bak').includes(channels[0].url))
        assert.equal(read('interface.txt'), '旧列表')
        assert.equal(read('interfaceTXT.txt'), '旧文本')
        if (fail) throw new Error('模拟写入失败')
      }
    }
    return writeFile(target, ...args)
  }
  syncBuiltinESMExports()

  fail = true
  await assert.rejects(update(0, { regenerateOnly: true }), /模拟写入失败/)
  assert.equal(read('interface.txt'), '旧列表')
  assert.equal(read('interfaceTXT.txt'), '旧文本')
  fail = false
  checks = batches = syncAppends = 0
  await update(0, { regenerateOnly: true })
  assert.ok(batches >= 2 && batches < 32)
  assert.equal(syncAppends, 0)
  assert.ok(checks < 100, '台标检查不应随频道数逐个查盘')
  assert.equal((read('interfaceTXT.txt').match(/https:\/\/example.org\//g) || []).length, channels.length)
  checks = playbackReads = 0
  const raw = parseInterfaceTxt()
  assert.equal(playbackReads, 1, '首次查状态与频道名称归一共读一次 XML')
  parseInterfaceTxt()
  assert.equal(playbackReads, 1, '重复查状态复用同一份 XML 快照')
  const original = raw.find(g => g.name === '未分组').channels
  assert.deepEqual(original.map(c => c.url), channels.map(c => c.url))
  assert.equal(original[1].epgMatched, false)
  assert.equal(original[1].epgStatus, 'empty')
  assert.equal(original[1].logoStatus, 'local')
  assert.ok(original[0].logo.includes('/logo-cache/' + file))
  const groups = applyConfig(raw, {})
  assert.equal(groups.find(g => g.name === '单独').channels[0].url, channels[256].url)
  assert.equal(groups.find(g => g.name === '测试组').channels.length, channels.length - 1)
  const subscribe = () => String(interfaceStr('/interface.m3u', { host: 'localhost:1905' }, '', '').content)
  assert.ok(subscribe().includes('group-title="测试组"'))
  assert.ok(checks < 100, '解析、分组和订阅不应逐台检查规则文件')

  // 下一轮要看到删除的图、缩短的列表和变化的规则，不得混入上轮内容。
  fs.unlinkSync(path('logos/普通频道1.jpg'))
  fs.unlinkSync(path('logo-cache/' + file))
  fs.unlinkSync(path('group-keyword-rules.json'))
  source.parsedChannels = channels.slice(0, 257)
  await update(0, { regenerateOnly: true })
  const output = subscribe()
  assert.ok(output.includes('tvg-logo="https://example.org/logo.png"'))
  assert.doesNotMatch(output, /\/logo-cache\/|\/logos\/|频道257高清|group-title="单独"/)
  assert.ok(output.includes('group-title="测试组",普通频道256高清'))
  console.log('✅ 批量刷新、失败保留旧列表、台标与配置变更、文件访问次数')
} finally {
  Object.assign(fs, { existsSync, statSync, appendFileSync, readFileSync })
  fs.promises.writeFile = writeFile
  syncBuiltinESMExports()
  fs.rmSync(dir, { recursive: true, force: true })
}
