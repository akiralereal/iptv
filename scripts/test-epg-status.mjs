#!/usr/bin/env node
// 用临时 XMLTV 文件和离线节目验证后台状态，不访问真实节目单。
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'iptv-epg-status-'))
Object.assign(process.env, { mdataDir: dir, mblank: 'true', menableTvgNormalize: 'true', mbuiltInSourcesUrl: '' })
const now = Date.parse('2026-12-12T08:00:00+08:00')
const realNow = Date.now

try {
  const { parseInterfaceTxt } = await import('../utils/playlistConfig.js')
  const { rememberEpgSources } = await import('../utils/channelNormalize.js')
  const { updatePlaybackData } = await import('../utils/playback.js')
  const file = join(dir, 'playback.xml')
  const sources = new Map()
  Date.now = () => now
  writeFileSync(join(dir, 'channel-aliases.json'), JSON.stringify({ '甲&乙': ['测试别名'] }))
  const content = [
    ['测试别名', '旧编号'], ['预告'], ['旧节目'], ['空台'], ['错名', '未知编号', '预告'], ['另一个名字', '预告'],
  ].map(([name, id = name, display = name], i) =>
    `#EXTINF:-1 tvg-id="${id}" tvg-name="${name}" group-title="测试",${display}\nhttps://example.org/${i}\n`).join('')
  const list = (withStatus = true) => parseInterfaceTxt({ content, withStatus })[0].channels
  assert.ok(list().every(ch => ch.epgStatus === 'unmatched'))

  writeFileSync(file, `<tv>
    <channel id="预告"/><channel id="旧节目"/><channel id="空台"/>
    <programme stop="20261213100000 +0800" channel="预告" start="20261213090000 +0800"><title>明天</title></programme>
    <programme channel="旧节目" start="20261211000000" stop="20261212000000"><title>结束时间恰好为现在</title></programme>
    <programme channel="空台" start="无效" stop="20261213100000 +0800"><title>无效</title></programme>
    <programme channel="空台" start="20261213100000 +0800" stop="20261213090000 +0800"><title>倒挂</title></programme>`)
  await updatePlaybackData({ name: '甲&乙', pID: '123' }, file, 100, {
    now, sourceById: sources,
    fetchJson: async () => ({ body: { program: [{ content: [
      { contName: '当前', startTime: now - 60000, endTime: now + 60000 },
      { contName: '往日', startTime: now - 86400000, endTime: now - 3600000 },
    ] }] } }),
  })
  appendFileSync(file, '</tv>')
  rememberEpgSources(sources)
  const channels = list()
  assert.deepEqual(channels.map(c => c.epgStatus), ['matched', 'matched', 'expired', 'empty', 'unmatched', 'matched'])
  assert.deepEqual(channels.map(c => c.epgMatched), [true, true, false, false, false, true])
  assert.deepEqual(channels.map(c => c.epgName), ['甲&乙', '预告', '旧节目', '空台', '', '预告'])
  assert.deepEqual(channels[0].epgDetails, {
    source: '咪咕', count: 2, firstStart: now - 86400000, lastStop: now + 60000,
  })
  assert.equal(channels[3].epgDetails.count, 0)
  assert.equal(channels[4].epgDetails, undefined)
  assert.ok(list(false).every(ch => !('epgStatus' in ch) && !('epgDetails' in ch)))

  Date.now = () => now + 60000
  assert.equal(list()[0].epgStatus, 'expired', '不改文件也应准时过期')
  writeFileSync(file + '.bak', '<tv><channel id="甲&amp;乙"/></tv>')
  renameSync(file + '.bak', file)
  const replacement = list()
  assert.equal(replacement[0].epgStatus, 'empty')
  assert.equal(replacement[0].epgDetails.source, '', '文件已替换，不沿用旧来源')
  assert.equal(replacement[1].epgStatus, 'unmatched')
  console.log('节目单状态测试通过，覆盖别名、实际 tvg-id、来源、当前与未来、过期、空台、未匹配和文件替换')
} finally {
  Date.now = realNow
  rmSync(dir, { recursive: true, force: true })
}
