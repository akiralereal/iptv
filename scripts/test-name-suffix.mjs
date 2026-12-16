#!/usr/bin/env node
/**
 * 去掉名称后缀回归测试
 *
 * 不变量：
 *  1) stripNameSuffixes —— 不分大小写、括号里的也认、连带末尾分隔符、反复去、长的先比；
 *     英文 / 数字后缀前面紧贴英文或数字时不去（CCTV4K 不被「4K」削成 CCTV）；不削成空名。
 *  2) applyConfig —— 只改显示名，tvg-name 不动；手动重命名优先；
 *     去掉后缀的名字参与关键字分组；屏蔽规则仍认原名。
 *  3) previewNameSuffixes —— 统计会变的名字和去掉后撞成同名的台。
 *
 * 运行： node scripts/test-name-suffix.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { stripNameSuffixes, parseSuffixList, previewNameSuffixes, setNameSuffixAPI } from '../utils/nameSuffixAPI.js'
import { applyConfig } from '../utils/playlistConfig.js'
import { dataPath } from '../utils/paths.js'

for (const k of ['log', 'info', 'warn']) {
  const orig = console[k]
  console[k] = (...a) => { if (a.some(x => typeof x === 'string' && /应用播放列表配置|配置应用完成/.test(x))) return; orig.apply(console, a) }
}

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }

console.log('去掉名称后缀回归测试')

const SUFFIXES = ['HD', '1080P', '备用', '高清', '超高清', '4K']

check('parseSuffixList：逗号 / 全角逗号 / 换行分隔，去空去重', () => {
  assert.deepEqual(parseSuffixList('HD, 1080P，备用\n\nHD\n  高清 '), ['HD', '1080P', '备用', '高清'])
  assert.deepEqual(parseSuffixList(['HD', ' ', 'HD']), ['HD'])
  assert.deepEqual(parseSuffixList(undefined), [])
})

check('末尾后缀去掉，连带空格 / 横线等分隔符；不分大小写', () => {
  assert.equal(stripNameSuffixes('民視 HD', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視-1080p', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視 - HD', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視HD', SUFFIXES), '民視')          // 前面是中文，照样去
  assert.equal(stripNameSuffixes('民視高清', SUFFIXES), '民視')
})

check('括号里的后缀也认（半角 / 全角 / 方括号 / 黑括号）', () => {
  assert.equal(stripNameSuffixes('民視(备用)', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視（备用）', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視[HD]', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視 【备用】', SUFFIXES), '民視')
})

check('其余中英文括号也认（#280）；左右不成对的不去', () => {
  for (const [l, r] of [['{', '}'], ['［', '］'], ['｛', '｝'], ['〖', '〗'], ['〔', '〕'], ['「', '」'], ['『', '』'], ['《', '》'], ['〈', '〉']]) {
    assert.equal(stripNameSuffixes(`民視${l}备用${r}`, SUFFIXES), '民視', `${l}备用${r}`)
  }
  assert.equal(stripNameSuffixes('睛彩竞技「移动」', ['移动']), '睛彩竞技')   // 公开订阅里的真实写法
  assert.equal(stripNameSuffixes('民視 HD「备用」', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視「备用》', SUFFIXES), '民視「备用》')
  assert.equal(stripNameSuffixes('民視《新闻》', SUFFIXES), '民視《新闻》')     // 括号里不是所列后缀
})

check('反复去到底；长的先比', () => {
  assert.equal(stripNameSuffixes('民視 HD (备用)', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視 1080P HD', SUFFIXES), '民視')
  assert.equal(stripNameSuffixes('民視超高清', SUFFIXES), '民視')        // 不是「民視超」
})

check('英文 / 数字后缀紧贴英文或数字时不去', () => {
  assert.equal(stripNameSuffixes('CCTV4K', SUFFIXES), 'CCTV4K')          // 不削成 CCTV
  assert.equal(stripNameSuffixes('UHD', ['HD']), 'UHD')
  assert.equal(stripNameSuffixes('TVBS HD', SUFFIXES), 'TVBS')
  assert.equal(stripNameSuffixes('广东 4K', SUFFIXES), '广东')
})

check('不在末尾的不动；整个名字就是后缀时不去；没命中原样返回', () => {
  assert.equal(stripNameSuffixes('HD 民視', SUFFIXES), 'HD 民視')
  assert.equal(stripNameSuffixes('高清', SUFFIXES), '高清')
  assert.equal(stripNameSuffixes('(备用)', SUFFIXES), '(备用)')
  assert.equal(stripNameSuffixes(' 中視 ', SUFFIXES), ' 中視 ')           // 没去任何后缀，空格也不动
  assert.equal(stripNameSuffixes('民視 HD', []), '民視 HD')
})

check('previewNameSuffixes：会变的名字与撞成同名的台', () => {
  const p = previewNameSuffixes(['民視', '民視 HD', '民視(备用)', '中視 HD', '華視', '民視 HD'], SUFFIXES)
  assert.equal(p.changed, 3)                                             // 民視 HD / 民視(备用) / 中視 HD
  assert.equal(p.merged, 1)                                              // 只有「民視」合成一个台
  assert.deepEqual(p.samples[0], ['民視 HD', '民視'])
})

// applyConfig 集成（写临时规则文件，测完还原；getNameSuffixRules 按 mtime 缓存，写后即新）
const RP = dataPath('name-suffix-rules.json')
const GP = dataPath('group-keyword-rules.json')
const backup = existsSync(RP) ? readFileSync(RP) : null
const groupBackup = existsSync(GP) ? readFileSync(GP) : null
try {
  assert.equal(setNameSuffixAPI('HD, 备用').success, true)
  writeFileSync(GP, JSON.stringify([{ group: '台湾', keywords: ['民視'] }]))
  const groups = () => ([
    { name: '台湾', channels: [
      { id: 't1', name: '民視 HD', tvgName: '民視 HD' },
      { id: 't2', name: '民視(备用)', tvgName: '民視(备用)' },
      { id: 't3', name: '中視 HD', tvgName: '中視 HD' },
    ] },
    { name: '未分组', channels: [{ id: 'u1', name: '民視 HD', tvgName: '民視 HD' }] },
  ])
  const flat = cfg => applyConfig(groups(), cfg).flatMap(g => g.channels.map(c => ({ group: g.name, ...c })))

  check('applyConfig：显示名去掉后缀，tvg-name 不动', () => {
    const list = flat({})
    const t1 = list.find(c => c.id === 't1')
    assert.equal(t1.name, '民視')
    assert.equal(t1.tvgName, '民視 HD')
    assert.equal(list.find(c => c.id === 't2').name, '民視')
    assert.equal(list.find(c => c.id === 't3').name, '中視')
  })
  check('applyConfig：手动重命名优先', () => {
    const list = flat({ channelRenameMap: { '台湾::t1': '民視 HD 主线' } })
    assert.equal(list.find(c => c.id === 't1').name, '民視 HD 主线')
  })
  check('applyConfig：去掉后缀的未分组频道照常按关键字归组', () => {
    assert.equal(flat({}).find(c => c.id === 'u1').group, '台湾')
  })
  check('applyConfig：屏蔽规则仍认原名', () => {
    const list = flat({ hiddenRules: ['民視(备用)'] })
    assert.equal(list.some(c => c.id === 't2'), false)
    assert.equal(list.some(c => c.id === 't1'), true)
  })
} finally {
  if (backup) writeFileSync(RP, backup)
  else if (existsSync(RP)) unlinkSync(RP)
  if (groupBackup) writeFileSync(GP, groupBackup)
  else if (existsSync(GP)) unlinkSync(GP)
}

console.log(`\n全部通过：${passed}/12 ✅`)
