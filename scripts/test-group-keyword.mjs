#!/usr/bin/env node
/**
 * 关键字自动分组回归测试（issue #69）
 *
 * 不变量：
 *  1) matchGroupByRules —— 子串包含、大小写不敏感、首条命中胜、空关键字/空分组名不误命中。
 *  2) applyConfig —— 关键字规则「只对未分组生效」：源已分好的分组不动；单频道手动移动优先级
 *     高于关键字；未命中的频道留在「未分组」。
 *  3) 规则勾「组内按关键字顺序排列」（sortByKeywords）：整个分组按关键字先后排，完全同名优先、
 *     否则取最长命中；优先于本档的按名称 / 手动顺序；改关键字不传开关时沿用原值。
 *
 * 运行： node scripts/test-group-keyword.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, unlinkSync, utimesSync } from 'node:fs'
import { matchGroupByRules, moveGroupRuleAPI, setGroupRuleAPI, sortChannelsByKeywords } from '../utils/groupRulesAPI.js'
import { applyConfig } from '../utils/playlistConfig.js'
import { dataPath } from '../utils/paths.js'

for (const k of ['log', 'info', 'warn']) {
  const orig = console[k]
  console[k] = (...a) => { if (a.some(x => typeof x === 'string' && /应用播放列表配置|配置应用完成/.test(x))) return; orig.apply(console, a) }
}

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }

console.log('关键字自动分组回归测试 (issue #69)')

// 1) 纯匹配逻辑（无 I/O）
const RULES = [
  { group: '央视', keywords: ['CCTV', '央视'] },
  { group: '卫视', keywords: ['卫视'] },
  { group: '影视', keywords: ['电影', '影院', '电视剧'] },
]
check('matchGroupByRules：子串 / 大小写 / 无命中', () => {
  assert.equal(matchGroupByRules('CCTV1高清', RULES), '央视')
  assert.equal(matchGroupByRules('cctv5体育', RULES), '央视')        // 大小写不敏感
  assert.equal(matchGroupByRules('央视新闻', RULES), '央视')
  assert.equal(matchGroupByRules('湖南卫视', RULES), '卫视')
  assert.equal(matchGroupByRules('HBO电影', RULES), '影视')
  assert.equal(matchGroupByRules('凤凰中文', RULES), null)           // 无命中
  assert.equal(matchGroupByRules('', RULES), null)
})
check('matchGroupByRules：首条命中胜（顺序敏感）', () => {
  const r1 = [{ group: '体育', keywords: ['CCTV5'] }, { group: '央视', keywords: ['CCTV'] }]
  assert.equal(matchGroupByRules('CCTV5体育', r1), '体育')           // 第一条先命中
  const r2 = [{ group: '央视', keywords: ['CCTV'] }, { group: '体育', keywords: ['CCTV5'] }]
  assert.equal(matchGroupByRules('CCTV5体育', r2), '央视')           // 顺序反过来 → 第一条命中
})
check('matchGroupByRules：空关键字 / 空分组名不误命中', () => {
  assert.equal(matchGroupByRules('任意频道', [{ group: 'X', keywords: [''] }]), null)
  assert.equal(matchGroupByRules('任意频道', [{ group: '', keywords: ['任意'] }]), null)
})

check('sortChannelsByKeywords：按关键字先后，完全同名优先、否则最长命中，没命中的按原先后放最后', () => {
  const list = ['公视', '民视台湾台', '中视', '民视新闻台', '华视', '民视', '台视'].map(name => ({ name }))
  assert.deepEqual(sortChannelsByKeywords(list, ['民视', '民视台湾台', '中视', '台视']).map(c => c.name),
    ['民视', '民视新闻台', '民视台湾台', '中视', '台视', '公视', '华视'])
  assert.deepEqual(list.map(c => c.name)[0], '公视')                 // 不改输入数组
})
check('sortChannelsByKeywords：不分大小写、去首尾空白，空关键字不误命中', () => {
  const list = [{ name: 'Love Nature' }, { name: ' cna ' }, { name: 'X' }]
  assert.deepEqual(sortChannelsByKeywords(list, ['', 'CNA', 'love nature']).map(c => c.name), [' cna ', 'Love Nature', 'X'])
})

// 2) applyConfig 集成（写临时规则文件，测完还原；getKeywordGroupRules 按 mtime 缓存，写后即新）
const RP = dataPath('group-keyword-rules.json')
const backup = existsSync(RP) ? readFileSync(RP) : null
try {
  writeFileSync(RP, JSON.stringify(RULES))
  const groups = () => ([
    { name: '未分组', channels: [
      { id: 'a1', name: 'CCTV1高清' },
      { id: 'a2', name: '湖南卫视' },
      { id: 'a3', name: '某独立台' },
    ] },
    { name: '体育', channels: [{ id: 'b1', name: 'CCTV5体育' }] },
  ])
  const grpOf = (cfg, ch) => applyConfig(groups(), cfg).find(g => g.channels.some(c => c.name === ch))?.name

  check('未分组频道按关键字归位（CCTV1高清→央视、湖南卫视→卫视）', () => {
    assert.equal(grpOf({}, 'CCTV1高清'), '央视')
    assert.equal(grpOf({}, '湖南卫视'), '卫视')
  })
  check('未命中的频道留在「未分组」', () => {
    assert.equal(grpOf({}, '某独立台'), '未分组')
  })
  check('源已分好组的频道不被关键字改动（CCTV5体育 留在 体育，不进 央视）', () => {
    assert.equal(grpOf({}, 'CCTV5体育'), '体育')
  })
  check('单频道手动移动优先级高于关键字（a1→我的最爱）', () => {
    assert.equal(grpOf({ channelGroupMap: { '未分组::a1': '我的最爱' } }, 'CCTV1高清'), '我的最爱')
  })

  // 3) 规则上移/下移（issue #69 跟进）：顺序即优先级，可视化调序
  check('moveGroupRuleAPI：上移/下移交换相邻规则', () => {
    writeFileSync(RP, JSON.stringify(RULES))                       // [央视, 卫视, 影视]
    let r = moveGroupRuleAPI('影视', 'up')
    assert.equal(r.success, true)
    assert.deepEqual(r.data.map(x => x.group), ['央视', '影视', '卫视'])
    r = moveGroupRuleAPI('影视', 'up')
    assert.deepEqual(r.data.map(x => x.group), ['影视', '央视', '卫视'])
    r = moveGroupRuleAPI('央视', 'down')
    assert.deepEqual(r.data.map(x => x.group), ['影视', '卫视', '央视'])
  })
  check('moveGroupRuleAPI：顶/底幂等成功、非法输入报错', () => {
    writeFileSync(RP, JSON.stringify(RULES))
    let r = moveGroupRuleAPI('央视', 'up')                          // 已在顶
    assert.equal(r.success, true)
    assert.deepEqual(r.data.map(x => x.group), ['央视', '卫视', '影视'])
    r = moveGroupRuleAPI('影视', 'down')                            // 已在底
    assert.equal(r.success, true)
    assert.deepEqual(r.data.map(x => x.group), ['央视', '卫视', '影视'])
    assert.equal(moveGroupRuleAPI('不存在的组', 'up').success, false)
    assert.equal(moveGroupRuleAPI('央视', 'left').success, false)
  })
  check('调序后匹配按新顺序生效（首条命中胜）', () => {
    // 用 move 返回的规则集直接断言匹配语义（不依赖 mtime 缓存失效，避免快写同毫秒的偶发）
    writeFileSync(RP, JSON.stringify([
      { group: '央视', keywords: ['CCTV'] },
      { group: '体育', keywords: ['CCTV5'] },
    ]))
    assert.equal(matchGroupByRules('CCTV5体育赛事', [
      { group: '央视', keywords: ['CCTV'] },
      { group: '体育', keywords: ['CCTV5'] },
    ]), '央视')                                                     // 原顺序：央视先命中
    const r = moveGroupRuleAPI('体育', 'up')                        // 体育提到首位
    assert.equal(r.success, true)
    assert.equal(matchGroupByRules('CCTV5体育赛事', r.data), '体育') // 新顺序：体育先命中
    assert.equal(matchGroupByRules('CCTV1高清', r.data), '央视')     // 不含 CCTV5 的仍归央视
  })

  // 4) 组内按关键字顺序排列（sortByKeywords）
  // 规则缓存按 mtime 认新旧，连写两次可能落在同一毫秒：每次写完把 mtime 拨到一个新值
  let tick = Date.now() / 1000 + 100
  const writeRules = rules => { writeFileSync(RP, JSON.stringify(rules)); tick += 10; utimesSync(RP, tick, tick) }

  check('setGroupRuleAPI：开关能开能关，改关键字不传开关时沿用原值', () => {
    writeRules([])
    assert.equal(setGroupRuleAPI('台湾', '民视, 中视', true).data[0].sortByKeywords, true)
    assert.equal(setGroupRuleAPI('台湾', '民视, 中视, 台视').data[0].sortByKeywords, true)
    assert.equal('sortByKeywords' in setGroupRuleAPI('台湾', '民视', false).data[0], false)
    assert.equal('sortByKeywords' in setGroupRuleAPI('卫视', '卫视').data[1], false)
  })

  const twGroups = () => ([
    { name: '台湾', channels: [
      { id: 't1', name: '中视' }, { id: 't2', name: '公视' }, { id: 't3', name: '民视台湾台' }, { id: 't4', name: '民视' },
    ] },
    { name: '其它', channels: [{ id: 'o1', name: 'B' }, { id: 'o2', name: 'A' }] },
  ])
  const view = (cfg, name) => applyConfig(twGroups(), cfg).find(g => g.name === name)

  check('applyConfig：勾了的分组按关键字排、标 keywordSorted；源自带分组的频道也排', () => {
    writeRules([{ group: '台湾', keywords: ['民视', '民视台湾台', '中视'], sortByKeywords: true }])
    const tw = view({}, '台湾')
    assert.deepEqual(tw.channels.map(c => c.name), ['民视', '民视台湾台', '中视', '公视'])
    assert.equal(tw.keywordSorted, true)
    assert.equal(view({}, '其它').keywordSorted, undefined)
  })
  check('applyConfig：按关键字排优先于本档的按名称 / 手动顺序；没勾的分组照旧按手动顺序', () => {
    writeRules([{ group: '台湾', keywords: ['民视', '民视台湾台', '中视'], sortByKeywords: true }])
    const cfg = {
      groupSortMode: { '台湾': 'name' },
      channelOrder: { '台湾': ['台湾::t2', '台湾::t1'], '其它': ['其它::o2', '其它::o1'] },
    }
    assert.deepEqual(view(cfg, '台湾').channels.map(c => c.name), ['民视', '民视台湾台', '中视', '公视'])
    assert.deepEqual(view(cfg, '其它').channels.map(c => c.name), ['A', 'B'])
  })
  check('applyConfig：规则没勾开关时不动组内顺序', () => {
    writeRules([{ group: '台湾', keywords: ['民视', '民视台湾台', '中视'] }])
    const tw = view({}, '台湾')
    assert.deepEqual(tw.channels.map(c => c.name), ['中视', '公视', '民视台湾台', '民视'])
    assert.equal(tw.keywordSorted, undefined)
  })
} finally {
  if (backup) writeFileSync(RP, backup)
  else if (existsSync(RP)) unlinkSync(RP)
}

console.log(`\n全部通过：${passed} 项 ✅`)
