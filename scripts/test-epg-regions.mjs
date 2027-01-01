#!/usr/bin/env node
// 走真实的订阅解析、源管理 API 和完整更新，节目单仅用本地夹具。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const dir = mkdtempSync(join(tmpdir(), 'iptv-epg-regions-'))
Object.assign(process.env, {
  mdataDir: dir, mblank: 'true', mbuiltInSourcesUrl: '', mexternalLogoIndex: '',
  menableLogoCache: 'false', menableTvgNormalize: 'true', menableEpgAggregation: 'true'
})
const put = (file, obj) => writeFileSync(join(dir, file), JSON.stringify(obj))
const read = file => readFileSync(join(dir, file), 'utf8')
try {
  const { default: update } = await import('../utils/updateData.js')
  const { externalSourceManager } = await import('../utils/channelMerger.js')
  const { parsePlaylistContent } = await import('../utils/externalSources.js')
  const { getModule } = await import('../extractors/registry.js')
  const { playlistEpgRegions } = await import('../utils/epgPlaylistRegions.js')
  const { addEpgSourceAPI, updateEpgSourceAPI, getEpgSourcesAPI } = await import('../utils/epgSourcesAPI.js')
  const src = { name: '全球', url: 'https://example.invalid/global' }
  const added = addEpgSourceAPI(src).data.sources[0]
  assert.deepEqual(added.regions, ['mainland', 'hmt', 'overseas'])
  assert.equal(added.overrideOfficial, false)
  for (const regions of [[], ['invalid'], 'overseas', null]) {
    assert.equal(updateEpgSourceAPI(0, { regions }).success, false)
    assert.equal(addEpgSourceAPI({ ...src, url: src.url + '2', regions }).success, false)
  }
  assert.equal(addEpgSourceAPI({ name: '其他', url: src.url + '2', regions: ['mainland'] }).success, true)
  assert.equal(updateEpgSourceAPI(0, { regions: ['overseas', 'hmt', 'hmt'] }).success, true)
  assert.deepEqual(getEpgSourcesAPI().data.sources.map(s => s.regions), [['hmt', 'overseas'], ['mainland']])
  assert.equal(updateEpgSourceAPI(0, { priority: 50 }).data.sources[0].overrideOfficial, false)
  console.log('✅ 按源独立保存地区，新增默认全选、官方优先，拒绝无效和空选择')

  const test = playlistEpgRegions([{ name: '体育', dataList: [
    { name: '甲', sourceId: 'migu' }, { name: '乙', sourceId: 'xt:tdm' },
    { name: '丙', sourceId: 'xt:overseas' }, { name: '丁', sourceId: 'xt:gdtv' },
    { name: '同名', tvgCountry: 'HK' }, { name: '同名', tvgCountry: 'US' }
  ] }], true)
  assert.deepEqual([...test.values()], ['mainland', 'hmt', 'overseas', 'mainland', 'conflict'])

  const entries = [
    ['本地别名', '北京'], ['地方测试', '广东'], ['香港测试', '香港'], ['海外测试', '体育', 'tvg-country="US"'],
    ['台湾测试', '其他', 'tvg-id="demo.tw"'], ['未知台', '电影'], ['分区台', '电影'], ['同名台', '日本'],
  ]
  const playlist = entries.map(([name, group, extra = ''], i) =>
    `#EXTINF:-1 group-title="${group}" ${extra},${name}\nhttps://example.invalid/${i}`).join('\n')
  const parsedChannels = parsePlaylistContent('#EXTM3U\n' + playlist)
  assert.equal(parsedChannels[3].tvgCountry, 'US')
  assert.equal(parsedChannels[4].tvgCountry, 'tw')
  const subscription = { id: 'test', mode: 'subscription', enabled: true, autoRefresh: false, parsedChannels }
  externalSourceManager.sources = { enabled: true, sources: [subscription] }
  put('external-sources.json', externalSourceManager.sources)
  put('channel-aliases.json', { 北京卫视: ['本地别名'] })
  const beijing = getModule('beijing')
  beijing.epg.programmes = async () => [{ title: '自带排期', start: Date.now(), stop: Date.now() + 3600e3 }]

  const channels = ['北京卫视', '地方测试', '香港测试', '海外测试', '台湾测试', '未知台', '分区台', '同名台', '同名台']
  const country = ['', '', '', '', '', '', 'HK', 'CN', 'JP']
  const guide = label => '<tv generator-info-name="epg.pw">' + channels.map((name, i) =>
    `<channel id="${i + 100}"><display-name lang="${country[i]}">${name}</display-name></channel>`).join('') +
    channels.map((name, i) => `<programme channel="${i + 100}" start="20990101080000 +0000" stop="20990101090000 +0000"><title>${label}${i}</title></programme>`).join('') + '</tv>'
  mkdirSync(join(dir, 'epg-cache'), { recursive: true })
  const run = async (...sources) => {
    const ordered = sources.map((fields, i) => ({
      name: '源' + i, url: src.url + i, lastUpdated: '2099-01-01T00:00:00Z', ...fields
    }))
    put('epg-sources.json', { enabled: true, officialModules: ['beijing'], sources: ordered })
    ordered.forEach((s, i) => writeFileSync(join(dir, 'epg-cache', s.name + '_' + i + '.xml'), gzipSync(guide(i ? '备用' : '外部'))))
    await update(0)
    return read('playback.xml')
  }
  const titles = xml => [...xml.matchAll(/<title[^>]*>([^<]+)<\/title>/g)].map(m => m[1]).sort()
  const legacy = await run({})
  assert.match(legacy, /自带排期/)
  assert.doesNotMatch(legacy, /外部0/)
  assert.match(legacy, /外部5/)
  assert.deepEqual(titles(await run({ regions: added.regions })), titles(legacy))
  assert.deepEqual(titles(await run({ regions: ['mainland'] })), ['外部1', '自带排期'].sort())
  const hmt = await run({ regions: ['hmt'] })
  assert.deepEqual(titles(hmt), ['外部2', '外部4', '外部6', '自带排期'].sort())
  const overseas = await run({ regions: ['overseas'], overrideOfficial: true })
  assert.deepEqual(titles(overseas), ['外部3', '外部8', '自带排期'].sort())
  assert.equal(getEpgSourcesAPI().data.sources[0].matchedCount, 2)
  const domestic = await run({ regions: ['mainland'], overrideOfficial: true })
  assert.deepEqual(titles(domestic), ['外部0', '外部1'])
  const mixed = await run({ regions: ['hmt', 'overseas'] }, { regions: ['mainland'] })
  assert.deepEqual(titles(mixed), ['外部2', '外部3', '外部4', '外部6', '外部8', '备用1', '自带排期'].sort())
  console.log('✅ 官方优先、限定地区覆盖、分区补缺、旧源全选、未知地区、别名和同名台隔离')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
