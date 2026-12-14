// 频道别名管理 API（issue #56）—— 可视化维护 data/channel-aliases.json
//
// 格式：{ "规范名": ["别名1", "别名2", ...] }
//   停用的规则（issue #273）写成 { "规范名": { "aliases": [...], "enabled": false } }，启用的照旧是数组——
//   没停用过任何规则的文件和以前一模一样。读的地方一律走 aliasRuleOf。
// 用途：normalizeKey 兜不住的写法（如「央视5套」之外的语义别名），在这里定义一条规则即可批量统一。
// channelNormalize.getCanonicalMap() 已按文件 mtime 读取该文件，保存即在下次生成播放列表时生效（无需重启）。
//
// 接口返回 { data: { 规范名: [别名…] }, disabled: [停用的规范名…] }：data 不管停没停用都是数组，
// 前端「频道详情 → 设别名」按 data[规范名] 追加别名的老写法不用改。

import { existsSync, readFileSync } from 'node:fs'
import { writeJsonFileSync } from './fileUtil.js'
import { dataPath } from './paths.js'

const ALIASES_PATH = dataPath('channel-aliases.json')

// 一条规则的值 → { aliases[], enabled }。数组=启用；{ aliases, enabled:false }=停用；别的写法当空别名、启用
// （与以前「值不是数组就当没有别名、规范名照认」一致）。
export function aliasRuleOf(value) {
  if (Array.isArray(value)) return { aliases: value, enabled: true }
  if (value && typeof value === 'object') {
    return { aliases: Array.isArray(value.aliases) ? value.aliases : [], enabled: value.enabled !== false }
  }
  return { aliases: [], enabled: true }
}

function load() {
  if (!existsSync(ALIASES_PATH)) return {}
  try {
    const o = JSON.parse(readFileSync(ALIASES_PATH, 'utf-8'))
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}
  } catch {
    return {}
  }
}

function view(obj) {
  const data = {}
  const disabled = []
  for (const [canonical, value] of Object.entries(obj)) {
    const rule = aliasRuleOf(value)
    data[canonical] = rule.aliases
    if (!rule.enabled) disabled.push(canonical)
  }
  return { success: true, data, disabled }
}

export function getAliasesAPI() {
  try {
    return view(load())
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 新增 / 更新一条规则：canonical（统一后的规范名）+ aliases（别名，数组或逗号/换行分隔的字符串）。
// 编辑一条停用的规则，保存后仍是停用；启用 / 停用只由 toggleAliasRuleAPI 改。
export function setAliasRuleAPI(canonical, aliases) {
  try {
    const name = typeof canonical === 'string' ? canonical.trim() : ''
    if (!name) return { success: false, message: '请填写规范名（统一后的频道名）' }
    let list = Array.isArray(aliases) ? aliases : String(aliases || '').split(/[,，\n]/)
    list = [...new Set(list.map(s => String(s).trim()).filter(Boolean))]
    if (list.length === 0) return { success: false, message: '请至少填写一个别名' }
    const obj = load()
    obj[name] = name in obj && !aliasRuleOf(obj[name]).enabled ? { aliases: list, enabled: false } : list
    writeJsonFileSync(ALIASES_PATH, obj)
    return view(obj)
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 启用 / 停用一条规则（issue #273）：临时不用的规则不必删掉重填
export function toggleAliasRuleAPI(canonical, enabled) {
  try {
    if (typeof enabled !== 'boolean') return { success: false, message: '缺少启用状态' }
    const obj = load()
    if (!(canonical in obj)) return { success: false, message: '规则不存在' }
    const { aliases } = aliasRuleOf(obj[canonical])
    obj[canonical] = enabled ? aliases : { aliases, enabled: false }
    writeJsonFileSync(ALIASES_PATH, obj)
    return view(obj)
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 删除一条规则
export function removeAliasRuleAPI(canonical) {
  try {
    const obj = load()
    if (!(canonical in obj)) return { success: false, message: '规则不存在' }
    delete obj[canonical]
    writeJsonFileSync(ALIASES_PATH, obj)
    return view(obj)
  } catch (e) {
    return { success: false, message: e.message }
  }
}
