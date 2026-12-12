#!/usr/bin/env node
// 独立保留模块官方节目单。真实配置、订阅和更新流程，只有节目单接口换成离线数据。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'iptv-epg-only-'))
Object.assign(process.env, {
  mdataDir: dir, mblank: 'true', mbuiltInSourcesUrl: '', mexternalLogoIndex: '',
  menableLogoCache: 'false', menableTvgNormalize: 'true', menableEpgAggregation: 'false',
})
const read = name => readFileSync(join(dir, name), 'utf8')
const put = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value))

try {
  const { default: update } = await import('../utils/updateData.js')
  const { externalSourceManager } = await import('../utils/channelMerger.js')
  const { getModule, listModules } = await import('../extractors/registry.js')
  const { getEpgSourcesAPI, setOfficialEpgModuleAPI } = await import('../utils/epgSourcesAPI.js')
  const { appendModuleEpg } = await import('../utils/moduleEpg.js')
  const { reloadConfig } = await import('../config.js')

  const source = {
    id: 'test', mode: 'subscription', enabled: true, autoRefresh: false, group: '测试组',
    parsedChannels: ['本地别名', '北京卫视高清', '无节目单'].map((name, i) => ({ name, url: 'https://example.invalid/' + i })),
  }
  externalSourceManager.sources = { enabled: true, sources: [source] }
  put('external-sources.json', externalSourceManager.sources)
  put('channel-aliases.json', { 北京卫视: ['本地别名'] })
  const legacy = { enabled: false, sources: [{ name: '保留原配置', enabled: false }] }
  put('epg-sources.json', legacy)
  const initial = getEpgSourcesAPI()
  assert.deepEqual(initial.data.officialModules, [])
  assert.deepEqual(initial.officialModules.map(m => m.id), listModules().filter(m => m.epg).map(m => m.id))
  assert.equal(setOfficialEpgModuleAPI('migu', true).success, false)
  assert.equal(setOfficialEpgModuleAPI('unknown', true).success, false)
  assert.equal(setOfficialEpgModuleAPI('beijing', 'false').success, false)
  assert.deepEqual(JSON.parse(read('epg-sources.json')), legacy)

  const beijing = getModule('beijing')
  const channel = beijing.epg.channels().find(ch => ch.name === '北京卫视')
  const calls = []
  const programmes = [{ title: '独立节目', start: Date.now(), stop: Date.now() + 3600e3 }]
  beijing.epg.programmes = async key => { calls.push(key); return programmes }
  await update(0)
  const original = read('interface.txt')
  assert.match(original, /本地别名/)
  assert.doesNotMatch(read('playback.xml'), /独立节目/)
  assert.deepEqual(calls, [])
  assert.equal(setOfficialEpgModuleAPI('beijing', true).success, true)
  assert.deepEqual(setOfficialEpgModuleAPI('beijing', true).data, { ...legacy, officialModules: ['beijing'] })
  await update(0)
  assert.equal(read('interface.txt'), original)
  assert.equal(read('playback.xml').match(/<channel id="北京卫视"/g)?.length, 1)
  assert.match(read('playback.xml'), /独立节目/)
  assert.deepEqual(calls, Array(beijing.epg.days).fill(channel.key))
  console.log('✅ 旧配置默认不取，直播与外部 EPG 全关仍可独立补齐，别名去重，不增加线路')

  const run = async ({ channels = [], covered = new Set(), ...options } = {}) => {
    calls.length = 0
    const path = join(dir, 'test.xml')
    writeFileSync(path, '')
    const result = await appendModuleEpg(path, channels, covered, {
      officialModuleIds: ['unknown', 'beijing'], playlistChannelNames: ['北京卫视'], ...options,
    })
    return { ...result, xml: read('test.xml') }
  }
  for (const options of [{ covered: new Set(['北京卫视']) }, { skipKeys: new Set(['北京卫视']) }, { playlistChannelNames: ['北京卫视国际'] }]) {
    assert.equal((await run(options)).appended, 0)
    assert.deepEqual(calls, [])
  }
  const active = { name: '原模块', epg: { channels: () => [channel], programmes: async () => [{ ...programmes[0], title: '原节目' }] } }
  const options = { channels: [channel], resolveModule: () => active }
  assert.match((await run(options)).xml, /原节目/)
  assert.deepEqual(calls, [])
  active.epg.programmes = async () => []
  assert.match((await run(options)).xml, /独立节目/)
  assert.deepEqual(calls, Array(beijing.epg.days).fill(channel.key))
  const gd = getModule('gdtv').epg
  const gdKeys = []
  gd.programmes = async key => { gdKeys.push(key); return programmes }
  await run({ officialModuleIds: ['gdtv'], playlistChannelNames: ['广东移动'] })
  assert.deepEqual(gdKeys, Array(gd.days).fill(gd.channels().find(ch => ch.name === '广东移动').key))
  console.log('✅ 已覆盖和外部优先频道跳过，原模块没有节目才尝试独立来源')

  process.env.menableTvgNormalize = 'false'
  reloadConfig()
  const { xml } = await run({ playlistChannelNames: ['北京卫视', '北京卫视高清', '本地别名'] })
  assert.match(xml, /<channel id="北京卫视高清"/)
  assert.match(xml, /<channel id="北京卫视"/)
  assert.doesNotMatch(xml, /本地别名/)
  assert.deepEqual(calls, Array(beijing.epg.days).fill(channel.key))
  beijing.epg.programmes = async () => { throw new Error('接口不可用') }
  const covered = new Set()
  assert.deepEqual(await run({ covered, channels: [channel] }), { appended: 0, failed: 1, xml: '' })
  assert.equal(covered.size, 0)
  assert.deepEqual(setOfficialEpgModuleAPI('beijing', false).data, { ...legacy, officialModules: [] })
  await update(0)
  assert.doesNotMatch(read('playback.xml'), /独立节目/)
  console.log('✅ 关闭归一时原名输出，失败留给外部源，取消独立选择后下轮生效')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
