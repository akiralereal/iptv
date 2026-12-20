#!/usr/bin/env node
/**
 * 按名字长期屏蔽频道的规则匹配测试（issue #123）
 *
 * 背景：hiddenChannels 按 `原始分组::频道ID` 存，而频道 ID 含播放地址——上游换路径就换 ID，
 * 那条隐藏静默失效。另有一类频道（每天重建的赛事 / 事件直播）根本没有稳定 ID，
 * 逐条隐藏对它们没意义。规则按**名字**匹配，两种情况都盖得住。
 *
 * 最危险的失败模式：空 value 的规则。'' 会让 includes('') 恒为真，一条手滑存下的空规则
 * 将清空整份播放列表。normalizeHiddenRules 必须在存盘与匹配两侧都把它丢掉——本文件钉死这条。
 *
 * 运行： node scripts/test-hidden-rules.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { normalizeHiddenRules, matchHiddenRule, normalizeRuleSources, createKeepFilter } from '../utils/hiddenRules.js'
import { applyConfig, collectGroupConflicts } from '../utils/playlistConfig.js'

for (const k of ['log', 'info', 'warn']) {
  const orig = console[k]
  console[k] = (...a) => { if (a.some(x => typeof x === 'string' && /应用播放列表配置|配置应用完成/.test(x))) return; orig.apply(console, a) }
}

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }
const hit = (names, rules) => matchHiddenRule(names, rules) !== null

console.log('按名字屏蔽频道的规则匹配测试 (issue #123)')

// ── 安全底线：空规则永不命中 ───────────────────────────────────────────────
check('空 value 的规则被丢弃，绝不命中（否则一条空规则清空整份播放列表）', () => {
  for (const bad of [[{ value: '' }], [{ value: '   ' }], [''], ['   '], [{ mode: 'exact' }]]) {
    assert.deepEqual(normalizeHiddenRules(bad), [], `未丢弃: ${JSON.stringify(bad)}`)
    assert.equal(hit('CCTV1综合', bad), false, `空规则命中了: ${JSON.stringify(bad)}`)
  }
})

check('规则数组本身非法（null / 非数组 / 元素是数字）→ 一律不命中，不抛错', () => {
  for (const bad of [null, undefined, 'CCTV', {}, [null], [123], [[]]]) {
    assert.equal(hit('CCTV1综合', bad), false)
  }
  assert.deepEqual(normalizeHiddenRules(null), [])
})

check('频道名为空 / 非字符串 → 不命中（不能让无名频道被任意规则扫掉）', () => {
  const rules = [{ value: 'CCTV', mode: 'contains' }]
  for (const bad of [[], [''], ['   '], [null], [undefined], [123]]) {
    assert.equal(hit(bad, rules), false)
  }
})

// ── exact：一键「永久屏蔽此频道名」用的形态 ────────────────────────────────
check('exact：整名相等才命中', () => {
  const rules = [{ value: 'CCTV5+体育赛事', mode: 'exact' }]
  assert.equal(hit('CCTV5+体育赛事', rules), true)
  assert.equal(hit('CCTV5体育', rules), false)
  assert.equal(hit('CCTV5+体育赛事高清', rules), false, 'exact 不得退化成前缀匹配')
})

check('exact 不误伤：屏蔽 CCTV5 不得连 CCTV5+ 一起带走', () => {
  const rules = [{ value: 'CCTV5', mode: 'exact' }]
  assert.equal(hit('CCTV5', rules), true)
  assert.equal(hit('CCTV5+体育赛事', rules), false)
})

check('exact 命中时返回那条规则本身（界面要标注「按规则隐藏」）', () => {
  const r = matchHiddenRule('CCTV5', [{ value: 'CCTV5', mode: 'exact' }])
  assert.deepEqual(r, { value: 'CCTV5', mode: 'exact' })
})

// ── contains：手输、一次盖住一批 ───────────────────────────────────────────
check('contains：子串命中', () => {
  const rules = [{ value: '购物', mode: 'contains' }]
  assert.equal(hit('优购物', rules), true)
  assert.equal(hit('家家购物', rules), true)
  assert.equal(hit('CCTV1综合', rules), false)
})

check('缺省 mode 按 contains 解释；裸字符串规则同样按 contains', () => {
  assert.equal(hit('优购物', [{ value: '购物' }]), true)
  assert.equal(hit('优购物', ['购物']), true)
  assert.deepEqual(normalizeHiddenRules(['购物']), [{ value: '购物', mode: 'contains' }])
})

check('大小写不敏感（两种 mode 都是）', () => {
  assert.equal(hit('cctv5+体育赛事', [{ value: 'CCTV5+体育赛事', mode: 'exact' }]), true)
  assert.equal(hit('CCTV5+体育赛事', [{ value: 'cctv5', mode: 'contains' }]), true)
})

check('规则与频道名两侧都去空白（用户粘贴时常带首尾空格）', () => {
  assert.equal(hit('  CCTV5  ', [{ value: 'CCTV5', mode: 'exact' }]), true)
  assert.equal(hit('CCTV5', [{ value: '  CCTV5  ', mode: 'exact' }]), true)
})

// ── 多名字：原始名与重命名后的显示名，任一命中 ──────────────────────────────
check('重命名过的频道：按原始名配的规则仍然命中', () => {
  const rules = [{ value: 'CCTV5+体育赛事', mode: 'exact' }]
  assert.equal(hit(['CCTV5+体育赛事', '体育台'], rules), true)
})

check('重命名过的频道：按界面上改后的名字配的规则也命中', () => {
  const rules = [{ value: '体育台', mode: 'exact' }]
  assert.equal(hit(['CCTV5+体育赛事', '体育台'], rules), true)
})

// ── 规整：去重、保序、混合形态 ─────────────────────────────────────────────
check('同模式同值去重（大小写不同视为同一条），不同模式各留一条', () => {
  assert.deepEqual(
    normalizeHiddenRules([{ value: 'CCTV5' }, { value: 'cctv5' }, { value: 'CCTV5', mode: 'exact' }]),
    [{ value: 'CCTV5', mode: 'contains' }, { value: 'CCTV5', mode: 'exact' }]
  )
})

check('非法 mode 一律落到 contains（不静默丢规则，也不放行未知语义）', () => {
  assert.deepEqual(normalizeHiddenRules([{ value: 'X', mode: 'regex' }]), [{ value: 'X', mode: 'contains' }])
})

check('多条规则：任一命中即可，返回第一条命中的', () => {
  const rules = [{ value: '购物', mode: 'contains' }, { value: 'CCTV5', mode: 'exact' }]
  assert.deepEqual(matchHiddenRule('CCTV5', rules), { value: 'CCTV5', mode: 'exact' })
  assert.equal(hit('CCTV1综合', rules), false)
})

// ── 接线：规则必须真的作用到播放列表上 ─────────────────────────────────────
// 纯匹配对了不代表接线对——applyConfig 的判定、collectGroupConflicts 的占名判定
// 是两处独立的调用点，任一漏接都会变成隐性 bug（前者规则不生效，后者分组改名被误锁）。
const groups = (id = 'ext-aaa') => ([
  { name: '央视', channels: [{ id, name: 'CCTV5+体育赛事' }, { id: 'ext-keep', name: 'CCTV1综合' }] },
  { name: '购物', channels: [{ id: 'ext-shop', name: '优购物' }] },
])
const cfg = (over = {}) => ({
  channelGroupMap: {}, channelRenameMap: {}, channelOrder: {}, hiddenChannels: [],
  customGroups: [], groupOrder: [], deletedGroups: [], groupRenameMap: {}, groupSortMode: {},
  hiddenRules: [], ...over
})
const names = (c, id) => applyConfig(groups(id), c).flatMap(g => g.channels.map(ch => ch.name))

check('接线：exact 规则真的把频道从播放列表里去掉，其它频道不受影响', () => {
  const out = names(cfg({ hiddenRules: [{ value: 'CCTV5+体育赛事', mode: 'exact' }] }))
  assert.ok(!out.includes('CCTV5+体育赛事'))
  assert.ok(out.includes('CCTV1综合') && out.includes('优购物'))
})

check('接线：contains 规则一次盖住一批', () => {
  const out = names(cfg({ hiddenRules: [{ value: 'CCTV', mode: 'contains' }] }))
  assert.deepEqual(out, ['优购物'])
})

check('接线：没有规则时行为与从前完全一致（零回归）', () => {
  assert.equal(names(cfg()).length, 3)
  assert.equal(names(cfg({ hiddenRules: undefined })).length, 3)
})

check('接线：空 value 的规则不得清空播放列表（端到端守住最危险的失败模式）', () => {
  for (const bad of [[{ value: '' }], [''], [{ value: '  ', mode: 'exact' }]]) {
    assert.equal(names(cfg({ hiddenRules: bad })).length, 3, `被空规则清空了: ${JSON.stringify(bad)}`)
  }
})

check('接线：hiddenRules 被写成字符串（手改配置文件）不得拆成字符规则屏蔽一大片', () => {
  // protectAnnouncementConfig 曾经用 [...(input.hiddenRules || [])] 拷贝，
  // 展开字符串会得到 ['C','C','T','V']，单字 contains 命中一大片——实测屏蔽了 251/967 个频道。
  assert.equal(names(cfg({ hiddenRules: 'CCTV' })).length, 3)
  assert.equal(names(cfg({ hiddenRules: '购物' })).length, 3)
  assert.equal(names(cfg({ hiddenRules: 42 })).length, 3)
  assert.equal(names(cfg({ hiddenRules: { value: 'CCTV' } })).length, 3)
})

check('接线：频道 ID 变了（源换址）规则照样生效——这正是规则存在的理由', () => {
  const c = cfg({ hiddenRules: [{ value: 'CCTV5+体育赛事', mode: 'exact' }] })
  assert.ok(!names(c, 'ext-aaa').includes('CCTV5+体育赛事'))
  assert.ok(!names(c, 'ext-bbb').includes('CCTV5+体育赛事'), '换 ID 后必须仍然屏蔽')
  // 对照：hiddenChannels 绑 ID，换 ID 就失效（规则要解决的就是这个）
  const byId = cfg({ hiddenChannels: ['央视::ext-aaa'] })
  assert.ok(!names(byId, 'ext-aaa').includes('CCTV5+体育赛事'))
  assert.ok(names(byId, 'ext-bbb').includes('CCTV5+体育赛事'), '按 ID 隐藏换 ID 后失效——对照组')
})

check('接线：重命名过的频道，按原始名与按新名配的规则都生效', () => {
  const renamed = { '央视::ext-aaa': '体育台' }
  assert.ok(!names(cfg({ channelRenameMap: renamed, hiddenRules: [{ value: 'CCTV5+体育赛事', mode: 'exact' }] })).includes('体育台'))
  assert.ok(!names(cfg({ channelRenameMap: renamed, hiddenRules: [{ value: '体育台', mode: 'exact' }] })).includes('体育台'))
})

check('接线：被规则清空的分组不再占用分组名（否则改名 / 新建同名会被误锁）', () => {
  const c = cfg({ hiddenRules: [{ value: '购物', mode: 'contains' }] })
  // 「购物」组已被规则清空 → 可以把自定义分组建成同名而不报冲突
  c.customGroups = [{ name: '购物' }]
  assert.deepEqual(collectGroupConflicts(groups(), c), [])
  // 对照：没有规则时，同名自定义分组必须仍然报冲突
  const c2 = cfg({ customGroups: [{ name: '购物' }] })
  assert.equal(collectGroupConflicts(groups(), c2).length, 1)
})

// ── 只保留匹配项（2026-11-23 Telegram 群）─────────────────────────────────
// 第三方订阅不时加新频道，用屏蔽规则追着挡挡不干净。只保留规则管勾选的来源：
// 没命中的不出现，源以后新加的也一样；没勾的来源、新装的源不受影响（配置档仍是黑名单视图）。
console.log('\n只保留匹配项')

const mixed = () => ([
  { name: '央视', channels: [
    { id: 'migu-1', name: 'CCTV1综合', sourceIds: ['migu'] },
    { id: 'ext-c1', name: 'CCTV1', sourceIds: ['ext:third'] },
  ] },
  { name: '第三方', channels: [
    { id: 'ext-t1', name: '翡翠台', sourceIds: ['ext:third'] },
    { id: 'ext-t2', name: '明珠台', sourceIds: ['ext:third'] },
    { id: 'ext-t3', name: '新加的购物台', sourceIds: ['ext:third'] },
  ] },
  { name: '另一个源', channels: [{ id: 'ext-o1', name: '某台', sourceIds: ['ext:other'] }] },
  { name: '旧格式', channels: [{ id: 'ext-legacy', name: '无源标记', sourceIds: [] }] },
  { name: '多源', channels: [{ id: 'ext-m1', name: '双源台', sourceIds: ['ext:third', 'migu'] }] },
])
const keepNames = (over = {}) => applyConfig(mixed(), cfg(over)).flatMap(g => g.channels.map(ch => ch.name)).sort()
const allMixed = keepNames()

check('只保留：勾选来源里只剩命中的频道，没勾的来源原样保留', () => {
  const out = keepNames({ keepRules: [{ value: '翡翠台', mode: 'exact' }, { value: 'CCTV', mode: 'contains' }], keepRuleSources: ['ext:third'] })
  assert.ok(out.includes('翡翠台') && out.includes('CCTV1'))
  assert.ok(!out.includes('明珠台') && !out.includes('新加的购物台'), '没命中的必须排除')
  for (const name of ['CCTV1综合', '某台', '无源标记']) assert.ok(out.includes(name), `范围外的 ${name} 不该受影响`)
})

check('只保留：源以后新加的频道没命中也自动排除（这正是要它的理由）', () => {
  const c = { keepRules: [{ value: '翡翠台', mode: 'exact' }], keepRuleSources: ['ext:third'] }
  const later = mixed()
  later[1].channels.push({ id: 'ext-t9', name: '刚冒出来的新台', sourceIds: ['ext:third'] })
  const out = applyConfig(later, cfg(c)).flatMap(g => g.channels.map(ch => ch.name))
  assert.ok(!out.includes('刚冒出来的新台'))
})

check('只保留：没选来源 = 不生效（不是对全部生效）；没有规则 = 不生效', () => {
  assert.deepEqual(keepNames({ keepRules: [{ value: '翡翠台', mode: 'exact' }] }), allMixed)
  assert.deepEqual(keepNames({ keepRules: [{ value: '翡翠台', mode: 'exact' }], keepRuleSources: [] }), allMixed)
  assert.deepEqual(keepNames({ keepRules: [], keepRuleSources: ['ext:third'] }), allMixed)
  assert.equal(createKeepFilter([{ value: 'x' }], []), null)
  assert.equal(createKeepFilter([], ['ext:third']), null)
})

check('只保留：空规则 / 字符串写法不生效，不会把勾选来源整个清空', () => {
  for (const bad of [[{ value: '' }], [''], [{ value: '  ', mode: 'exact' }], 'CCTV', 42, { value: 'CCTV' }]) {
    assert.deepEqual(keepNames({ keepRules: bad, keepRuleSources: ['ext:third'] }), allMixed, `被坏规则清空了: ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(keepNames({ keepRules: [{ value: '翡翠台' }], keepRuleSources: 'ext:third' }), allMixed, '范围写成字符串不得生效')
  assert.deepEqual(normalizeRuleSources(['ext:a', ' ext:a ', '', null, 3, 'migu']), ['ext:a', 'migu'])
})

check('只保留：多源频道只要有一个来源不在范围内就照常保留（与按档禁用源同一判法）', () => {
  const out = keepNames({ keepRules: [{ value: '翡翠台', mode: 'exact' }], keepRuleSources: ['ext:third'] })
  assert.ok(out.includes('双源台'))
  const both = keepNames({ keepRules: [{ value: '翡翠台', mode: 'exact' }], keepRuleSources: ['ext:third', 'migu'] })
  assert.ok(!both.includes('双源台') && !both.includes('CCTV1综合'))
})

check('只保留：屏蔽规则优先；重命名后的名字也算命中', () => {
  const blocked = keepNames({
    keepRules: [{ value: '台', mode: 'contains' }], keepRuleSources: ['ext:third'],
    hiddenRules: [{ value: '明珠台', mode: 'exact' }],
  })
  assert.ok(blocked.includes('翡翠台') && !blocked.includes('明珠台'))
  const renamed = keepNames({
    keepRules: [{ value: 'TVB Jade', mode: 'exact' }], keepRuleSources: ['ext:third'],
    channelRenameMap: { '第三方::ext-t1': 'TVB Jade' },
  })
  assert.ok(renamed.includes('TVB Jade') && !renamed.includes('明珠台'))
})

check('只保留：被排除空的分组不再占用分组名', () => {
  const c = cfg({ keepRules: [{ value: 'CCTV', mode: 'contains' }], keepRuleSources: ['ext:third'], customGroups: [{ name: '第三方' }] })
  assert.deepEqual(collectGroupConflicts(mixed(), c), [])
  assert.equal(collectGroupConflicts(mixed(), cfg({ customGroups: [{ name: '第三方' }] })).length, 1)
})

// ── 屏蔽规则的来源范围（2026-12-20 Telegram 群）───────────────────────────
// 两个源里都有同名台、只想挡其中一个源的：规则带 sources 只管这些来源，不带 = 全部来源（老规则不变）。
console.log('\n屏蔽规则的来源范围')

check('来源范围：不带 sources 的老规则照旧管全部来源', () => {
  const out = keepNames({ hiddenRules: [{ value: 'CCTV1', mode: 'contains' }] })
  assert.ok(!out.includes('CCTV1') && !out.includes('CCTV1综合'))
  assert.deepEqual(normalizeHiddenRules([{ value: 'a', mode: 'exact', sources: [] }]), [{ value: 'a', mode: 'exact' }])
})

check('来源范围：带 sources 只挡范围内的源，别的源里同名的照常保留', () => {
  const out = keepNames({ hiddenRules: [{ value: 'CCTV1', mode: 'contains', sources: ['ext:third'] }] })
  assert.ok(!out.includes('CCTV1'), '范围内的必须挡掉')
  assert.ok(out.includes('CCTV1综合'), '咪咕里名字也命中，但不在范围内，不该挡')
  assert.equal(out.length, allMixed.length - 1)
})

check('来源范围：多源频道有一个来源不在范围内就不挡；没有来源标记的频道不挡', () => {
  const one = keepNames({ hiddenRules: [{ value: '双源台', mode: 'exact', sources: ['ext:third'] }] })
  assert.ok(one.includes('双源台'))
  const both = keepNames({ hiddenRules: [{ value: '双源台', mode: 'exact', sources: ['ext:third', 'migu'] }] })
  assert.ok(!both.includes('双源台'))
  const legacy = keepNames({ hiddenRules: [{ value: '无源标记', mode: 'exact', sources: ['ext:third'] }] })
  assert.ok(legacy.includes('无源标记'))
  assert.equal(matchHiddenRule(['无源标记'], [{ value: '无源标记', sources: ['ext:third'] }]), null, '不传来源时带范围的规则不命中')
})

check('来源范围：只会收窄不会放宽——范围写坏的规则整条丢弃，范围里的源没了就什么都不挡', () => {
  for (const bad of [[''], [null, 3], 'ext:third', {}]) {
    assert.deepEqual(normalizeHiddenRules([{ value: 'CCTV', sources: bad }]), [], `没丢弃: ${JSON.stringify(bad)}`)
  }
  assert.deepEqual(keepNames({ hiddenRules: [{ value: '台', mode: 'contains', sources: ['ext:deleted'] }] }), allMixed)
})

check('来源范围：同名同模式、范围不同的规则可以并存，范围相同的去重（不看顺序）', () => {
  const list = normalizeHiddenRules([
    { value: 'CCTV1', mode: 'exact', sources: ['ext:third', 'migu'] },
    { value: 'cctv1', mode: 'exact', sources: ['migu', 'ext:third', 'migu'] },
    { value: 'CCTV1', mode: 'exact', sources: ['ext:other'] },
  ])
  assert.deepEqual(list, [
    { value: 'CCTV1', mode: 'exact', sources: ['ext:third', 'migu'] },
    { value: 'CCTV1', mode: 'exact', sources: ['ext:other'] },
  ])
})

check('来源范围：重命名后的名字也认；被挡空的分组不再占用分组名', () => {
  const renamed = keepNames({
    hiddenRules: [{ value: 'TVB Jade', mode: 'exact', sources: ['ext:third'] }],
    channelRenameMap: { '第三方::ext-t1': 'TVB Jade' },
  })
  assert.ok(!renamed.includes('TVB Jade') && !renamed.includes('翡翠台') && renamed.includes('明珠台'))
  const c = cfg({ hiddenRules: [{ value: '台', mode: 'contains', sources: ['ext:third'] }], customGroups: [{ name: '第三方' }] })
  assert.deepEqual(collectGroupConflicts(mixed(), c), [])
})

check('来源范围：只保留规则不认单条规则上的 sources（范围只看 keepRuleSources）', () => {
  const out = keepNames({ keepRules: [{ value: '翡翠台', mode: 'exact', sources: ['ext:other'] }], keepRuleSources: ['ext:third'] })
  assert.ok(out.includes('翡翠台') && !out.includes('明珠台'))
})

console.log(`\n全部通过：${passed}/37 ✅`)
