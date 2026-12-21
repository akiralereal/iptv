#!/usr/bin/env node
/**
 * 直播间频道按房间认（TG 群 12-21：虎牙、斗鱼分好的组过一会就掉回默认组）
 *
 * 背景：移分组、隐藏、改名、排序四项都按「原始分组::频道ID」记。虎牙、B 站、抖音（HLS）这类直播间
 * 频道写成 ${replace}/relay/<ref>.m3u8，ID 由「分组 + 频道名 + 地址」算出，而频道名就是直播间标题，
 * 模块每 30 分钟刷新一次、主播一改标题 ID 就变，设置全对不上。斗鱼、YY、抖音 FLV 写的是单段
 * ${replace}/<ref>，ID 本来就是 ref，没有这个问题。
 *
 * 不变量：
 *  1. 写盘带 identity-ref 的频道，ID = ref，和名字无关；不带的照旧
 *  2. 同一分组同一个 ref 出现两次，第二条退回老算法，不能让两条频道同 ID 互相覆盖
 *  3. 旧配置里按名字算的 ID 迁到新 ID：本轮名字算出的、上一轮同址那条的都认；新键已有的以新为准
 *  4. identity-ref 是内部属性，不能出现在给播放器的列表里；迁完后配置照样生效
 *
 * 运行： node scripts/test-live-room-identity.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-live-identity-'))
process.env.mdataDir = DATA_DIR
process.env.menableMigu = 'false'
process.env.menableBuiltInSources = 'false'
process.env.menableLogoCache = 'false'
process.env.mexternalLogoBase = ''
process.env.mexternalLogoIndex = ''

for (const k of ['log', 'info', 'warn']) {
  const orig = console[k]
  console[k] = (...a) => {
    if (a.some(x => typeof x === 'string' && /应用播放列表配置|配置应用完成|播放列表配置已保存|直播间频道设置改按房间号记|内置源配置/.test(x))) return
    orig.apply(console, a)
  }
}

const {
  buildChannelId, parseInterfaceTxt, applyConfig, refIdentityKeyMoves, migrateChannelKeys,
  migrateRefIdentityConfigs, readConfig, saveConfig, createProfile,
} = await import('../utils/playlistConfig.js')

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }

const HUYA = '虎牙直播'
const relay = ref => `\${replace}/relay/${ref}.m3u8`
// 旧版本写的行（没有 identity-ref）与新版本写的行
const line = (name, ref, { group = HUYA, withRef = true, url = relay(ref) } = {}) =>
  `#EXTINF:-1 tvg-id="${name}" tvg-name="${name}" tvg-logo="" source-ids="xt:huya-live"${withRef ? ` identity-ref="${encodeURIComponent(ref)}"` : ''} group-title="${group}",${name}\n${url}\n`
const m3u = (...lines) => `#EXTM3U x-tvg-url="\${replace}/playback.xml"\n${lines.join('')}`
const channelsOf = content => parseInterfaceTxt({ content, withStatus: false }).flatMap(g => g.channels)
const legacyIdOf = (name, ref, group = HUYA) =>
  buildChannelId({ groupName: group, channelName: name, tvgName: name, url: relay(ref) })

console.log('直播间频道按房间认（虎牙 / B 站 / 抖音 HLS）')

check('带 identity-ref：ID 就是 ref，标题怎么改都不变', () => {
  const a = channelsOf(m3u(line('热门片系列：战狼2', 'huya-880261')))[0]
  const b = channelsOf(m3u(line('热门片系列：流浪地球', 'huya-880261')))[0]
  assert.equal(a.id, 'huya-880261')
  assert.equal(b.id, 'huya-880261')
})

check('同时给出改按房间认之前的 legacyId，和旧版本按名字算的一致', () => {
  const ch = channelsOf(m3u(line('热门片系列：战狼2', 'huya-880261')))[0]
  assert.equal(ch.legacyId, legacyIdOf('热门片系列：战狼2', 'huya-880261'))
  assert.match(ch.legacyId, /^ext-[0-9a-f]{16}$/)
})

check('不带 identity-ref 的行（旧版本写的、其他模块）照旧按名字算，没有 legacyId', () => {
  const ch = channelsOf(m3u(line('热门片系列：战狼2', 'huya-880261', { withRef: false })))[0]
  assert.equal(ch.id, legacyIdOf('热门片系列：战狼2', 'huya-880261'))
  assert.equal(ch.legacyId, undefined)
})

check('单段地址（抖音 FLV）本来就是 ref：带不带 identity-ref ID 都一样，不产生迁移', () => {
  const url = '${replace}/douyin-123456'
  const withRef = channelsOf(m3u(line('主播 · 标题', 'douyin-123456', { group: '抖音直播', url })))[0]
  const without = channelsOf(m3u(line('主播 · 标题', 'douyin-123456', { group: '抖音直播', url, withRef: false })))[0]
  assert.equal(withRef.id, 'douyin-123456')
  assert.equal(without.id, 'douyin-123456')
  assert.equal(withRef.legacyId, undefined)
})

check('频道名里写 identity-ref 冒充不了直播间（只认属性段）', () => {
  const fake = '#EXTINF:-1 tvg-id="x" tvg-name="x" tvg-logo="" source-ids="ext:abc" group-title="虎牙",假台 identity-ref="huya-1"\nhttp://example.com/a.m3u8\n'
  const ch = channelsOf(m3u(fake))[0]
  assert.match(ch.id, /^ext-[0-9a-f]{16}$/)
  assert.equal(ch.legacyId, undefined)
})

check('同一分组同一个 ref 出现两次：第二条退回按名字算，两条都留着', () => {
  const chs = channelsOf(m3u(line('标题甲', 'huya-1'), line('标题乙', 'huya-1')))
  assert.equal(chs.length, 2)
  assert.equal(chs[0].id, 'huya-1')
  assert.equal(chs[1].id, legacyIdOf('标题乙', 'huya-1'))
  assert.equal(new Set(chs.map(c => c.id)).size, 2)
})

check('不同分组同一个 ref 各算各的（键里带原始分组，不冲突）', () => {
  const chs = channelsOf(m3u(line('标题', 'huya-1'), line('标题', 'huya-1', { group: '体育' })))
  assert.deepEqual(chs.map(c => c.id), ['huya-1', 'huya-1'])
})

check('applyConfig：按房间号记的移分组，主播改标题后照样生效', () => {
  const config = { ...readConfig('default'), customGroups: [{ name: '电影频道', order: 0 }], channelGroupMap: { [`${HUYA}::huya-880261`]: '电影频道' } }
  for (const title of ['热门片系列：战狼2', '热门片系列：流浪地球']) {
    const groups = parseInterfaceTxt({ content: m3u(line(title, 'huya-880261'), line('一起看', 'huya-333003')), withStatus: false })
    const result = applyConfig(groups, config)
    const film = result.find(g => g.name === '电影频道')
    assert.deepEqual(film?.channels.map(c => c.name), [title], title)
    assert.deepEqual(result.find(g => g.name === HUYA)?.channels.map(c => c.name), ['一起看'])
  }
})

// 升级场景：上一轮是旧版本写的（标题 T1、没有 identity-ref），用户的设置都按 T1 算的 ID 记；
// 本轮新版本写盘时主播刚好改成了 T2
const T1 = '热门片系列：战狼2'
const T2 = '热门片系列：流浪地球'
const previous = m3u(line(T1, 'huya-880261', { withRef: false }), line('一起看', 'huya-333003', { withRef: false }))
const current = m3u(line(T2, 'huya-880261'), line('一起看', 'huya-333003'))
const oldKey = `${HUYA}::${legacyIdOf(T1, 'huya-880261')}`
const oldKey2 = `${HUYA}::${legacyIdOf('一起看', 'huya-333003')}`
const newKey = `${HUYA}::huya-880261`
const newKey2 = `${HUYA}::huya-333003`
const otherKey = '央视::608807420'

check('迁移表：上一轮同址那条（T1）和本轮按名字算的（T2）都指向新 ID', () => {
  const moves = refIdentityKeyMoves(parseInterfaceTxt({ content: current, withStatus: false }), parseInterfaceTxt({ content: previous, withStatus: false }))
  assert.equal(moves.get(oldKey), newKey)
  assert.equal(moves.get(`${HUYA}::${legacyIdOf(T2, 'huya-880261')}`), newKey)
  assert.equal(moves.get(oldKey2), newKey2)
  // 没改标题的那间房，上一轮的 ID 和本轮按名字算的是同一个，只记一次
  assert.equal(moves.size, 3)
})

check('上一轮已经是新版本写的：同址那条 ID 一样，不产生多余迁移', () => {
  const moves = refIdentityKeyMoves(parseInterfaceTxt({ content: current, withStatus: false }), parseInterfaceTxt({ content: current, withStatus: false }))
  assert.ok([...moves.values()].every(v => v === newKey || v === newKey2))
  assert.equal(moves.size, 2)
})

check('五张表一起改：移分组、改名、隐藏、组内顺序、顺序里记的名字；别的频道不动', () => {
  const moves = refIdentityKeyMoves(parseInterfaceTxt({ content: current, withStatus: false }), parseInterfaceTxt({ content: previous, withStatus: false }))
  const config = {
    channelGroupMap: { [oldKey]: '电影频道', [otherKey]: '收藏' },
    channelRenameMap: { [oldKey2]: '一起看轮播' },
    hiddenChannels: [otherKey, oldKey2],
    channelOrder: { 电影频道: [otherKey, oldKey] },
    channelOrderNames: { 电影频道: { [otherKey]: 'CCTV1', [oldKey]: T1 } },
  }
  assert.equal(migrateChannelKeys(config, moves), 5)
  assert.deepEqual(config.channelGroupMap, { [otherKey]: '收藏', [newKey]: '电影频道' })
  assert.deepEqual(config.channelRenameMap, { [newKey2]: '一起看轮播' })
  assert.deepEqual(config.hiddenChannels, [otherKey, newKey2])
  assert.deepEqual(config.channelOrder, { 电影频道: [otherKey, newKey] })
  assert.deepEqual(config.channelOrderNames, { 电影频道: { [otherKey]: 'CCTV1', [newKey]: T1 } })
  assert.equal(migrateChannelKeys(config, moves), 0, '再迁一遍什么都不改')
})

check('新键已经有记录的以新的为准，旧的丢掉；列表里新旧都在只留一个', () => {
  const moves = new Map([[oldKey, newKey]])
  const config = {
    channelGroupMap: { [oldKey]: '旧分组', [newKey]: '新分组' },
    hiddenChannels: [newKey, oldKey],
    channelOrder: { 电影频道: [oldKey, otherKey, newKey] },
  }
  migrateChannelKeys(config, moves)
  assert.deepEqual(config.channelGroupMap, { [newKey]: '新分组' })
  assert.deepEqual(config.hiddenChannels, [newKey])
  assert.deepEqual(config.channelOrder, { 电影频道: [newKey, otherKey] })
})

check('migrateRefIdentityConfigs：各配置档落盘迁好，第二轮什么都不写，没文件的档不新建', () => {
  writeFileSync(join(DATA_DIR, 'interface.txt'), current)
  assert.ok(saveConfig('default', { customGroups: [{ name: '电影频道', order: 0 }], channelGroupMap: { [oldKey]: '电影频道' } }).success)
  assert.ok(createProfile({ id: 'kids', name: '孩子' }).success)
  assert.ok(saveConfig('kids', { hiddenChannels: [oldKey2] }).success)
  assert.ok(createProfile({ id: 'empty', name: '空档' }).success)
  // 登记了、但配置文件还没生成的档（readConfig 当全集用）
  rmSync(join(DATA_DIR, 'my-playlist-config.empty.json'), { force: true })

  assert.equal(migrateRefIdentityConfigs(previous), 2)
  assert.deepEqual(readConfig('default').channelGroupMap, { [newKey]: '电影频道' })
  assert.deepEqual(readConfig('kids').hiddenChannels, [newKey2])
  assert.equal(existsSync(join(DATA_DIR, 'my-playlist-config.empty.json')), false)

  const before = readFileSync(join(DATA_DIR, 'my-playlist-config.json'), 'utf-8')
  assert.equal(migrateRefIdentityConfigs(current), 0)
  assert.equal(readFileSync(join(DATA_DIR, 'my-playlist-config.json'), 'utf-8'), before)
})

check('列表里没有直播间频道时直接返回，不读不写配置', () => {
  writeFileSync(join(DATA_DIR, 'interface.txt'), previous)
  assert.equal(migrateRefIdentityConfigs(''), 0)
  writeFileSync(join(DATA_DIR, 'interface.txt'), current)
})

const { interfaceStr } = await import('../utils/appUtils.js')
const headers = { host: '127.0.0.1:1905' }

check('给播放器的 M3U / TXT 里没有 identity-ref，迁过的移分组照样生效', () => {
  const list = interfaceStr('/interface.m3u', headers, '', '', 'default', '', '').content
  assert.doesNotMatch(list, /identity-ref=|source-ids=|\$\{replace\}/)
  const movedLine = list.split('\n').find(l => l.startsWith('#EXTINF:') && l.endsWith(`,${T2}`))
  assert.match(movedLine, /group-title="电影频道"/)
  for (const relayMode of ['1', '2']) {
    assert.doesNotMatch(interfaceStr('/interface.m3u', headers, '', '', 'default', '', relayMode).content, /identity-ref=/)
  }
  // 兼容版、全代理版的 TXT 从 M3U 总表生成（普通 TXT 读的 interfaceTXT.txt 本来就没有属性）
  for (const relayMode of ['1', '2']) {
    const txt = interfaceStr('/txt', headers, '', '', 'default', '', relayMode).content
    assert.match(txt, new RegExp(`^${T2},`, 'm'))
    assert.doesNotMatch(txt, /identity-ref=|#EXT/)
  }
})

rmSync(DATA_DIR, { recursive: true, force: true })
console.log(`\n全部通过：${passed} 项`)
