// 去掉名称后缀 —— 可视化维护 data/name-suffix-rules.json
//
// 格式：["HD", "1080P", "备用", ...]
// 用途：订阅源里同一个台常带不同后缀（民視 HD / 民視-1080P / 民視(備用)），名字不一样，
//   播放器就当成几个台。「统一频道显示名」只认节目单里有的台名和别名规则，
//   没有节目单的台得一条条写别名。这里按后缀批量去掉，名字一样后，
//   按名字合并线路的播放器（TXT 订阅的 TVBox / DIYP 等）就合成一个台。
//
// 只改显示名（tvg-id / tvg-name 不动，节目单匹配照旧）；手动重命名优先；
// 不依赖「统一频道显示名」开关。按文件 mtime 缓存，保存后下次生成播放列表即生效。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { writeJsonFileSync } from './fileUtil.js'
import { dataPath } from './paths.js'

const RULES_PATH = dataPath('name-suffix-rules.json')

// 去掉后缀后，名字末尾留下的分隔符一并去掉：「民視 - HD」→「民視」
const TAIL_SEPARATORS = /[\s\-_·|.:：~]+$/
// 括号里的后缀也认：写「备用」能去掉「(备用)」「（备用）」「[备用]」「【备用】」「「备用」」「《备用》」等。
// 左右必须成对；只有括号里的内容正好是所列后缀才去，多认几种括号不会误删（#280）
const BRACKETS = [
  ['(', ')'], ['（', '）'], ['[', ']'], ['［', '］'], ['{', '}'], ['｛', '｝'],
  ['【', '】'], ['〖', '〗'], ['〔', '〕'], ['「', '」'], ['『', '』'], ['《', '》'], ['〈', '〉'],
]
const ASCII_ALNUM = /[0-9A-Za-z]/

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

/** 逗号 / 换行分隔的字符串或数组 → 去空、去重的后缀清单（保留填写顺序） */
export function parseSuffixList(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,，\n]/)
  return [...new Set(list.map(s => String(s).trim()).filter(Boolean))]
}

/** 名字末尾 n 个字符是否等于 suffix（不分大小写） */
function endsWithIgnoreCase(name, suffix) {
  if (name.length < suffix.length) return false
  return name.slice(name.length - suffix.length).toLowerCase() === suffix.toLowerCase()
}

/**
 * 去掉频道名末尾的后缀（纯函数，便于测试）。
 * - 不分大小写；括号里的也认；去掉后连带末尾的空格、横线等分隔符。
 * - 反复去，直到末尾没有可去的：「民視 HD (备用)」→「民視」。
 * - 长的先比：同时有「高清」「超高清」时，「民視超高清」不会只去掉「高清」剩下「民視超」。
 * - 英文 / 数字开头的后缀，前一个字符也是英文或数字时不去：「4K」不会把 CCTV4K 削成 CCTV。
 * - 整个名字就是后缀时不去，不会削成空名。
 */
export function stripNameSuffixes(name, suffixes) {
  const original = typeof name === 'string' ? name : String(name ?? '')
  if (!original || !Array.isArray(suffixes) || suffixes.length === 0) return original
  const ordered = [...suffixes].filter(Boolean).sort((a, b) => b.length - a.length)
  let s = original.trim()
  let stripped = false
  for (let round = 0; round < 20; round++) {
    let next = null
    for (const suffix of ordered) {
      const wrapped = BRACKETS.map(([l, r]) => l + suffix + r).find(w => endsWithIgnoreCase(s, w))
      if (wrapped) { next = s.slice(0, s.length - wrapped.length); break }
      if (!endsWithIgnoreCase(s, suffix)) continue
      const before = s[s.length - suffix.length - 1] || ''
      if (ASCII_ALNUM.test(suffix[0]) && ASCII_ALNUM.test(before)) continue
      next = s.slice(0, s.length - suffix.length)
      break
    }
    if (next === null) break
    next = next.replace(TAIL_SEPARATORS, '')
    if (!next.trim()) break
    s = next
    stripped = true
  }
  return stripped ? s : original
}

let _cache = { sig: null, list: null }

/** 给 applyConfig 用：按 mtime 缓存的后缀清单 */
export function getNameSuffixRules() {
  const sig = String(safeMtime(RULES_PATH))
  if (_cache.sig === sig && _cache.list) return _cache.list
  const list = parseSuffixList(load())
  _cache = { sig, list }
  return list
}

/**
 * 按给定后缀清单预览：哪些频道名会变、变成什么。
 * names 为源里的原始频道名（可重复，同名只算一次）；samples 最多 limit 条。
 */
export function previewNameSuffixes(names, suffixes, limit = 12) {
  const list = parseSuffixList(suffixes)
  const seen = new Set()
  const changes = []
  for (const raw of names || []) {
    const name = String(raw ?? '')
    if (!name || seen.has(name)) continue
    seen.add(name)
    const stripped = stripNameSuffixes(name, list)
    if (stripped !== name) changes.push([name, stripped])
  }
  // 去后缀后撞成同名的：几条线路在按名字合并的播放器里合成一个台
  const byResult = new Map()
  for (const [from, to] of changes) byResult.set(to, (byResult.get(to) || 0) + 1)
  for (const name of seen) if (byResult.has(name.trim())) byResult.set(name.trim(), byResult.get(name.trim()) + 1)
  const merged = [...byResult.values()].filter(n => n > 1).length
  return { changed: changes.length, merged, samples: changes.slice(0, limit) }
}

export function getNameSuffixAPI() {
  try {
    return { success: true, data: parseSuffixList(load()) }
  } catch (e) {
    return { success: false, message: e.message }
  }
}

/** 整份覆盖保存；清空即关掉这项功能 */
export function setNameSuffixAPI(suffixes) {
  try {
    const list = parseSuffixList(suffixes)
    if (list.some(s => s.length > 40)) return { success: false, message: '单个后缀不要超过 40 个字' }
    if (list.length > 200) return { success: false, message: '后缀最多 200 个' }
    writeJsonFileSync(RULES_PATH, list)
    return { success: true, data: list }
  } catch (e) {
    return { success: false, message: e.message }
  }
}
