// 关键字自动分组规则 API（issue #69）—— 可视化维护 data/group-keyword-rules.json
//
// 格式（数组，保留顺序以支持「首条命中胜」）：
//   [{ "group": "央视", "keywords": ["CCTV", "央视"] }, { "group": "影视", "keywords": ["电影","影院","电视剧"] }, ...]
//   可选 "sortByKeywords": true —— 这个分组的组内频道按关键字先后排（见 sortChannelsByKeywords）。
//   可选 "groupKeywords": ["体育", "NBA"] —— 按「源里原来的分组名」匹配：自定义订阅源里原分组名含其中
//     任一关键字的分组，整组并到这个分组（见 matchSourceGroupByRules）。keywords 可以为空，两者至少有一样。
//   可选 "enabled": false —— 停用（issue #273）：规则留着、位置不变，但不参与归组和组内排序；没有这个字段即启用。
//
// 用途：自定义订阅源里没写分组(group-title)的频道会落到「未分组」，且每次刷新新频道又回到未分组、
//   手动移动（按频道 ID 存）不顺延。这里按「频道名」配关键字规则，applyConfig 对「未分组」频道
//   按名字子串匹配（首条命中的规则胜）自动归到对应分组，刷新也不丢。频道名关键字只对未分组生效。
//   订阅自带分组但分得太碎的（「NBA体育」「足球直播」…），用原分组名关键字整组并过来：手动移动同样
//   按频道 ID 存、不跟新频道，分组改名又不能改成已有的名字，这是唯一跟得住刷新的办法。只管自定义源，
//   该档把这个源分组改过名的，以改名为准（手动优先）。
//   保存即在下次生成播放列表时生效（按文件 mtime 缓存，无需重启）。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { writeJsonFileSync } from './fileUtil.js'
import { dataPath } from './paths.js'

const RULES_PATH = dataPath('group-keyword-rules.json')

function load() {
  if (!existsSync(RULES_PATH)) return []
  try {
    const o = JSON.parse(readFileSync(RULES_PATH, 'utf-8'))
    return Array.isArray(o) ? o : []
  } catch {
    return []
  }
}

function safeMtime(p) {
  try { return existsSync(p) ? statSync(p).mtimeMs : 0 } catch { return 0 }
}

let _cache = { sig: null, rules: null }

const trimmedList = v => Array.isArray(v) ? v.map(k => String(k).trim()).filter(Boolean) : []

// 给 applyConfig 用：按 mtime 缓存的规整后规则（每条 {group, keywords[], groupKeywords[], sortByKeywords}，去空）。
// 只填了原分组名关键字的规则 keywords 为空数组，照样保留；停用的规则（enabled: false）不在其中——
// 归组、整组并入、组内按关键字排序、我的频道里「排序：关键字」都从这里取，停用一条就处处不认它。
export function getKeywordGroupRules() {
  const sig = String(safeMtime(RULES_PATH))
  if (_cache.sig === sig && _cache.rules) return _cache.rules
  const rules = load().filter(r => r?.enabled !== false).map(r => ({
    group: typeof r?.group === 'string' ? r.group.trim() : '',
    keywords: trimmedList(r?.keywords),
    groupKeywords: trimmedList(r?.groupKeywords),
    sortByKeywords: r?.sortByKeywords === true
  })).filter(r => r.group && (r.keywords.length || r.groupKeywords.length))
  _cache = { sig, rules }
  return rules
}

// 勾了「组内按关键字顺序排列」的分组 → 关键字（同名规则只认第一条，与首条命中胜一致）。
// 排序只看频道名关键字；只填了原分组名关键字的规则没有可排的依据，不算。
export function getKeywordSortGroups(rules = getKeywordGroupRules()) {
  const map = new Map()
  for (const r of rules) {
    if (r.sortByKeywords && r.keywords.length && !map.has(r.group)) map.set(r.group, r.keywords)
  }
  return map
}

/**
 * 组内按关键字先后排（规则勾了 sortByKeywords），返回新数组。
 *
 * 管的是整个分组，不只是规则从「未分组」收进来的频道：源自带分组、手动移进来的也按这串关键字排——
 * 否则订阅本来就写了分组的用户勾了也没用。每个频道取它命中的关键字的位置：名字和某个关键字完全相同
 * （去首尾空白、不分大小写）就取那个；否则取名字里包含的最长关键字，一样长取靠前的——关键字
 * 「民视, 民视台湾台」时，「民视台湾台」排在第二位，不会被「民视」吃掉。同一关键字下完全同名的
 * 排前面，其余保持原先后；一个关键字都没命中的按原先后放在最后。
 */
export function sortChannelsByKeywords(channels, keywords) {
  const kws = (Array.isArray(keywords) ? keywords : []).map(k => String(k).trim().toLowerCase())
  const rankOf = channel => {
    const name = String(channel?.name || '').trim().toLowerCase()
    if (!name) return [Infinity, 0]
    const exact = kws.indexOf(name)
    if (exact !== -1) return [exact, 0]
    let best = -1
    kws.forEach((k, i) => { if (k && name.includes(k) && (best === -1 || k.length > kws[best].length)) best = i })
    return best === -1 ? [Infinity, 0] : [best, 1]
  }
  return channels
    .map((channel, i) => ({ channel, i, rank: rankOf(channel) }))
    .sort((a, b) => {
      if (a.rank[0] !== b.rank[0]) return a.rank[0] < b.rank[0] ? -1 : 1
      return (a.rank[1] - b.rank[1]) || (a.i - b.i)
    })
    .map(item => item.channel)
}

// 纯匹配（便于测试 / 复用）：在给定规则集里，频道名按子串包含、大小写不敏感、首条命中胜。
// 空关键字（""）跳过——否则 includes("") 恒为真会误命中。无命中返回 null。
export function matchGroupByRules(name, rules) {
  if (!name || !Array.isArray(rules)) return null
  const lower = String(name).toLowerCase()
  for (const r of rules) {
    const g = r && typeof r.group === 'string' ? r.group : ''
    const kws = r && Array.isArray(r.keywords) ? r.keywords : []
    if (g && kws.some(k => { const kk = String(k).toLowerCase(); return kk && lower.includes(kk) })) return g
  }
  return null
}

// 频道名按当前已保存的规则匹配分组（首条命中胜）。无命中返回 null。
export function matchKeywordGroup(name) {
  return matchGroupByRules(name, getKeywordGroupRules())
}

// 频道是否只来自自定义订阅源（source-ids 全是 ext:<源id>）。内置模块的分组是整理好的（按省归组、
// 凤凰三台固定在「香港」等），原分组名规则不碰它们；没有源标记的旧 interface.txt 也不碰。
export function isCustomSourceChannel(sourceIds) {
  return Array.isArray(sourceIds) && sourceIds.length > 0
    && sourceIds.every(id => typeof id === 'string' && id.startsWith('ext:'))
}

/**
 * 按「源里原来的分组名」匹配规则（规则的 groupKeywords）：子串包含、大小写不敏感、首条命中胜，
 * 与频道名规则同一套口径。命中返回目标分组名（可能就是原分组自己，即「留在原地」），否则 null。
 *
 * 不管「未分组」（那里归频道名规则）；只管自定义订阅源的频道（见 isCustomSourceChannel）。
 * 勾了「忽略源自带分组」的源，频道写进 interface.txt 时已是「未分组」，原分组名已经没了，自然不受影响。
 */
export function matchSourceGroupByRules(originalGroup, sourceIds, rules) {
  if (!originalGroup || originalGroup === '未分组' || !Array.isArray(rules)) return null
  if (!isCustomSourceChannel(sourceIds)) return null
  const lower = String(originalGroup).toLowerCase()
  for (const r of rules) {
    const g = r && typeof r.group === 'string' ? r.group : ''
    const kws = r && Array.isArray(r.groupKeywords) ? r.groupKeywords : []
    if (g && kws.some(k => { const kk = String(k).toLowerCase(); return kk && lower.includes(kk) })) return g
  }
  return null
}

export function getGroupRulesAPI() {
  try {
    return { success: true, data: load() }
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 逗号（中英文）或换行分隔的关键字 → 去空去重的数组；已是数组的同样规整
function parseKeywordList(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(/[,，\n]/)
  return [...new Set(list.map(s => String(s).trim()).filter(Boolean))]
}

// 新增 / 更新一条规则（按分组名 upsert，原位更新以保持「首条命中胜」的顺序）。
// sortByKeywords、groupKeywords 不传（旧前端 / 脚本）时沿用原值，免得改关键字顺手把它们清掉。
// 启用 / 停用只由 toggleGroupRuleAPI 改：编辑一条停用的规则，保存后仍是停用。
export function setGroupRuleAPI(group, keywords, sortByKeywords, groupKeywords) {
  try {
    const g = typeof group === 'string' ? group.trim() : ''
    if (!g) return { success: false, message: '请填写分组名' }
    if (g === '未分组') return { success: false, message: '不能把频道自动归到「未分组」' }
    const rules = load()
    const idx = rules.findIndex(r => r && r.group === g)
    const list = parseKeywordList(keywords)
    const groupList = groupKeywords === undefined
      ? parseKeywordList(Array.isArray(rules[idx]?.groupKeywords) ? rules[idx].groupKeywords : [])
      : parseKeywordList(groupKeywords)
    if (list.length === 0 && groupList.length === 0) {
      return { success: false, message: '频道名关键字和原分组名关键字至少填一项' }
    }
    // 组内排序只按频道名关键字排；没填频道名关键字时这个开关没有意义，不存
    const sort = list.length > 0
      && (typeof sortByKeywords === 'boolean' ? sortByKeywords : rules[idx]?.sortByKeywords === true)
    const entry = {
      group: g,
      keywords: list,
      ...(groupList.length ? { groupKeywords: groupList } : {}),
      ...(sort ? { sortByKeywords: true } : {}),
      ...(rules[idx]?.enabled === false ? { enabled: false } : {})
    }
    if (idx >= 0) rules[idx] = entry   // 原位更新，保持顺序
    else rules.push(entry)
    writeJsonFileSync(RULES_PATH, rules)
    return { success: true, data: rules }
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 启用 / 停用一条规则（issue #273）：临时不用的规则不必删掉重填。停用存 enabled: false，启用就去掉这个字段，
// 和没开过开关的规则一模一样；位置不动，再启用时优先级照旧。
export function toggleGroupRuleAPI(group, enabled) {
  try {
    if (typeof enabled !== 'boolean') return { success: false, message: '缺少启用状态' }
    const rules = load()
    const idx = rules.findIndex(r => r && r.group === group)
    if (idx < 0) return { success: false, message: '规则不存在' }
    const { enabled: _old, ...rest } = rules[idx]
    rules[idx] = enabled ? rest : { ...rest, enabled: false }
    writeJsonFileSync(RULES_PATH, rules)
    return { success: true, data: rules }
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 上移 / 下移一条规则（issue #69 跟进）：顺序即优先级（首条命中胜），提供可视化调序。
// 已在顶/底时原样返回成功（幂等，前端按钮置灰只是体验层，不依赖它保证正确性）。
export function moveGroupRuleAPI(group, direction) {
  try {
    if (direction !== 'up' && direction !== 'down') return { success: false, message: '方向无效' }
    const rules = load()
    const idx = rules.findIndex(r => r && r.group === group)
    if (idx < 0) return { success: false, message: '规则不存在' }
    const to = direction === 'up' ? idx - 1 : idx + 1
    if (to >= 0 && to < rules.length) {
      ;[rules[idx], rules[to]] = [rules[to], rules[idx]]
      writeJsonFileSync(RULES_PATH, rules)
    }
    return { success: true, data: rules }
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// 删除一条规则
export function removeGroupRuleAPI(group) {
  try {
    const rules = load()
    const next = rules.filter(r => r && r.group !== group)
    if (next.length === rules.length) return { success: false, message: '规则不存在' }
    writeJsonFileSync(RULES_PATH, next)
    return { success: true, data: next }
  } catch (e) {
    return { success: false, message: e.message }
  }
}
