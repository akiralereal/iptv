#!/usr/bin/env node
/**
 * 频道别名、自动分组规则的启用 / 停用回归测试（issue #273）
 *
 * 不变量：
 *  1) 自动分组：停用存 enabled:false，启用去掉这个字段（和没开过开关的规则一样）；停用的规则不参与
 *     频道名归组、原分组名整组并入、组内按关键字排序，也不挡后面规则的「首条命中」；编辑停用的规则保存后仍停用。
 *  2) 频道别名：停用的规则写成 { aliases, enabled:false }，启用的照旧是数组；停用的整条不进 getCanonicalMap
 *     （别名、规范名都不认）；接口 data 不管停没停用都是别名数组，另给 disabled 列表；编辑停用的规则保存后仍停用。
 *
 * 数据目录指到临时空目录，不碰仓库里的真实配置。
 *
 * 运行： node scripts/test-rule-toggle.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-rule-toggle-'))
process.env.mdataDir = DATA_DIR

for (const k of ['log', 'info', 'warn']) {
  const orig = console[k]
  console[k] = (...a) => { if (a.some(x => typeof x === 'string' && /应用播放列表配置|配置应用完成/.test(x))) return; orig.apply(console, a) }
}

const { getKeywordGroupRules, moveGroupRuleAPI, setGroupRuleAPI, toggleGroupRuleAPI } = await import('../utils/groupRulesAPI.js')
const { aliasRuleOf, getAliasesAPI, removeAliasRuleAPI, setAliasRuleAPI, toggleAliasRuleAPI } = await import('../utils/aliasesAPI.js')
const { normalizeTvgName } = await import('../utils/channelNormalize.js')
const { applyConfig } = await import('../utils/playlistConfig.js')

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }

// 两类规则都按文件时间缓存，连写两次可能落在同一毫秒：每次改完把时间拨到一个新值
let tick = Date.now() / 1000 + 100
const bump = p => { tick += 10; utimesSync(p, tick, tick) }
const RP = join(DATA_DIR, 'group-keyword-rules.json')
const AP = join(DATA_DIR, 'channel-aliases.json')
const writeRules = rules => { writeFileSync(RP, JSON.stringify(rules)); bump(RP) }
const readJson = p => JSON.parse(readFileSync(p, 'utf-8'))

console.log('规则启用 / 停用回归测试 (issue #273)')

try {
  // ---------- 自动分组 ----------
  const RULES = [
    { group: '央视', keywords: ['CCTV'] },
    { group: '体育', keywords: ['CCTV5'], groupKeywords: ['NBA'] },
    { group: '台湾', keywords: ['民视', '中视'], sortByKeywords: true },
  ]

  check('toggleGroupRuleAPI：停用存 enabled:false，启用去掉字段、和原来一模一样；位置不动', () => {
    writeRules(RULES)
    let r = toggleGroupRuleAPI('体育', false)
    assert.equal(r.success, true)
    assert.deepEqual(r.data[1], { ...RULES[1], enabled: false })
    assert.deepEqual(r.data.map(x => x.group), ['央视', '体育', '台湾'])
    bump(RP)
    r = toggleGroupRuleAPI('体育', true)
    assert.deepEqual(readJson(RP), RULES)
  })
  check('toggleGroupRuleAPI：规则不存在、没给布尔值时报错，文件不动', () => {
    writeRules(RULES)
    assert.equal(toggleGroupRuleAPI('不存在', false).success, false)
    assert.equal(toggleGroupRuleAPI('央视', 'false').success, false)
    assert.equal(toggleGroupRuleAPI('央视').success, false)
    assert.deepEqual(readJson(RP), RULES)
  })
  check('getKeywordGroupRules：停用的不在其中，其余顺序不变', () => {
    writeRules([RULES[0], { ...RULES[1], enabled: false }, RULES[2]])
    assert.deepEqual(getKeywordGroupRules().map(r => r.group), ['央视', '台湾'])
  })
  check('setGroupRuleAPI：编辑停用的规则保存后仍停用；新规则不带 enabled 字段', () => {
    writeRules([{ ...RULES[1], enabled: false }])
    let r = setGroupRuleAPI('体育', 'CCTV5, 五星')
    assert.deepEqual(r.data[0], { group: '体育', keywords: ['CCTV5', '五星'], groupKeywords: ['NBA'], enabled: false })
    bump(RP)
    r = setGroupRuleAPI('影视', '电影')
    assert.deepEqual(r.data[1], { group: '影视', keywords: ['电影'] })
  })
  check('moveGroupRuleAPI：停用的规则照样能调序，状态跟着走', () => {
    writeRules([RULES[0], { ...RULES[1], enabled: false }])
    const r = moveGroupRuleAPI('体育', 'up')
    assert.deepEqual(r.data, [{ ...RULES[1], enabled: false }, RULES[0]])
  })

  const groups = () => ([
    { name: '未分组', channels: [
      { id: 'u1', name: 'CCTV5体育', sourceIds: ['ext:a'] },
      { id: 'u2', name: 'CCTV1', sourceIds: ['ext:a'] },
    ] },
    { name: 'NBA直播', channels: [{ id: 'n1', name: '频道1', sourceIds: ['ext:a'] }] },
    { name: '台湾', channels: [
      { id: 't1', name: '公视', sourceIds: ['ext:a'] },
      { id: 't2', name: '中视', sourceIds: ['ext:a'] },
      { id: 't3', name: '民视', sourceIds: ['ext:a'] },
    ] },
  ])
  const groupOf = name => applyConfig(groups(), {}).find(g => g.channels.some(c => c.name === name))?.name
  const tw = () => applyConfig(groups(), {}).find(g => g.name === '台湾')

  check('applyConfig：启用时照常归组、整组并入、组内按关键字排', () => {
    writeRules([RULES[1], RULES[0], RULES[2]])
    assert.equal(groupOf('CCTV5体育'), '体育')
    assert.equal(groupOf('频道1'), '体育')
    assert.deepEqual(tw().channels.map(c => c.name), ['民视', '中视', '公视'])
    assert.equal(tw().keywordSorted, true)
  })
  check('applyConfig：停用的规则不归组、不并组，也不挡后面规则的首条命中', () => {
    writeRules([{ ...RULES[1], enabled: false }, RULES[0], RULES[2]])
    assert.equal(groupOf('CCTV5体育'), '央视')            // 体育那条停了，轮到「央视」命中
    assert.equal(groupOf('频道1'), 'NBA直播')             // 原分组名关键字也不认
    assert.equal(applyConfig(groups(), {}).some(g => g.name === '体育'), false)
  })
  check('applyConfig：停用「组内按关键字顺序排列」的规则，组内恢复原顺序、不标 keywordSorted', () => {
    writeRules([RULES[0], { ...RULES[2], enabled: false }])
    assert.deepEqual(tw().channels.map(c => c.name), ['公视', '中视', '民视'])
    assert.equal(tw().keywordSorted, undefined)
  })

  // ---------- 频道别名 ----------
  const ALIASES = { 测试规范台: ['测试别名甲', '测试别名乙'], 另一测试台: ['另一别名'] }
  const writeAliases = obj => { writeFileSync(AP, JSON.stringify(obj)); bump(AP) }

  check('aliasRuleOf：数组=启用；{aliases, enabled:false}=停用；别的写法当空别名、启用', () => {
    assert.deepEqual(aliasRuleOf(['a']), { aliases: ['a'], enabled: true })
    assert.deepEqual(aliasRuleOf({ aliases: ['a'], enabled: false }), { aliases: ['a'], enabled: false })
    assert.deepEqual(aliasRuleOf({ aliases: ['a'] }), { aliases: ['a'], enabled: true })
    assert.deepEqual(aliasRuleOf('坏值'), { aliases: [], enabled: true })
    assert.deepEqual(aliasRuleOf(null), { aliases: [], enabled: true })
  })
  check('getAliasesAPI：老文件（全是数组）原样返回、disabled 为空', () => {
    writeAliases(ALIASES)
    assert.deepEqual(getAliasesAPI(), { success: true, data: ALIASES, disabled: [] })
    assert.equal(normalizeTvgName('测试别名甲'), '测试规范台')
  })
  check('toggleAliasRuleAPI：停用后别名不再归一，文件写成 {aliases, enabled:false}，接口 data 仍是数组', () => {
    writeAliases(ALIASES)
    const r = toggleAliasRuleAPI('测试规范台', false)
    assert.equal(r.success, true)
    assert.deepEqual(r.data, ALIASES)
    assert.deepEqual(r.disabled, ['测试规范台'])
    assert.deepEqual(readJson(AP)['测试规范台'], { aliases: ['测试别名甲', '测试别名乙'], enabled: false })
    bump(AP)
    assert.equal(normalizeTvgName('测试别名甲'), null)
    assert.equal(normalizeTvgName('另一别名'), '另一测试台')  // 别的规则不受影响
  })
  check('toggleAliasRuleAPI：再启用写回数组，文件和原来一模一样', () => {
    writeAliases({ ...ALIASES, 测试规范台: { aliases: ALIASES['测试规范台'], enabled: false } })
    const r = toggleAliasRuleAPI('测试规范台', true)
    assert.deepEqual(r.disabled, [])
    assert.deepEqual(readJson(AP), ALIASES)
    bump(AP)
    assert.equal(normalizeTvgName('测试别名乙'), '测试规范台')
  })
  check('toggleAliasRuleAPI：规则不存在、没给布尔值时报错', () => {
    writeAliases(ALIASES)
    assert.equal(toggleAliasRuleAPI('不存在', false).success, false)
    assert.equal(toggleAliasRuleAPI('测试规范台', 0).success, false)
    assert.deepEqual(readJson(AP), ALIASES)
  })
  check('setAliasRuleAPI：编辑（含频道详情追加别名）停用的规则保存后仍停用；新规则是数组', () => {
    writeAliases({ 测试规范台: { aliases: ['测试别名甲'], enabled: false } })
    let r = setAliasRuleAPI('测试规范台', ['测试别名甲', '测试别名丙'])
    assert.deepEqual(r.data['测试规范台'], ['测试别名甲', '测试别名丙'])
    assert.deepEqual(r.disabled, ['测试规范台'])
    assert.deepEqual(readJson(AP)['测试规范台'], { aliases: ['测试别名甲', '测试别名丙'], enabled: false })
    bump(AP)
    assert.equal(normalizeTvgName('测试别名丙'), null)
    r = setAliasRuleAPI('新测试台', '新别名')
    assert.deepEqual(readJson(AP)['新测试台'], ['新别名'])
  })
  check('removeAliasRuleAPI：停用的规则照样能删', () => {
    writeAliases({ ...ALIASES, 测试规范台: { aliases: ['测试别名甲'], enabled: false } })
    const r = removeAliasRuleAPI('测试规范台')
    assert.deepEqual(r, { success: true, data: { 另一测试台: ['另一别名'] }, disabled: [] })
  })
} finally {
  rmSync(DATA_DIR, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项 ✅`)
