// 频道名称 / TVG 规整（EPG 别名归一）—— issue #39
//
// 目的：把异构外部源五花八门的频道名（CCTV-1 / CCTV1HD / CCTV-1综合 …）的
//   tvg-id / tvg-name 归一到「规范名」，规范名 = 本项目 EPG(playback.xml) 里真实存在的频道 id
//   （即咪咕频道名），这样外部源频道也能蹭到对应的节目单。
//
// 规范名来源（构建顺序，后者可覆盖前者；用户表优先级最高）：
//   1) cntvNames：CCTV 系列的确切咪咕规范名（静态，首次启动 EPG 还没生成时也可用）
//   2) playback.xml 的 <channel id>：当前 EPG 全集（含卫视/港台等，权威、随更新自维护）
//   3) 内置兜底别名：normalizeKey 兜不住的语义映射（如 CGTN 别称）
//   4) data/channel-aliases.json：用户自定义别名表，最高优先级
//
// 只改 tvg-id / tvg-name，不动频道显示名（与「单频道重命名只改显示名」正好互补）。
// 写进订阅的 tvg-name（getTvgNameLookup）和「统一频道显示名」（issue #56，getDisplayNameLookup）
//   规范名来源相同，比对多分 4K / 8K 档；tvg-id 不分档，4K 和高清线路共用一份节目单。

import { existsSync, readFileSync, statSync } from "node:fs"
import { dataPath } from "./paths.js"
import { aliasRuleOf } from "./aliasesAPI.js"
import { cntvNames } from "./datas.js"
import { parseXmltvTime } from "./epgXmltv.js"

// 质量/清晰度等修饰词：参与 key 比对时剔除（只影响匹配 key，不改频道显示名）
const QUALITY = /超高清|超清|高清|标清|蓝光|HD|UHD|FHD|SD|4K|8K|HEVC|H\.?265|IPV6|IPV4|50FPS/gi

// 运营商/信源/线路标注：不改变频道身份（CCTV1电信 与 CCTV1 是同一台），参与匹配时剔除。
// 只影响 EPG / 台标 的匹配 key，不改频道显示名——用户想保留「（电信）」这类信源标识仍可见。issue #40
const OPERATOR = /电信|联通|移动|广电|歌华|华数|鹏博士|IPTV|备用|备\d|线路\s*\d*|高码|低码|测试/gi

// 全角转半角（含全角空格）
function toHalfWidth(s) {
  return s
    .replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/　/g, " ")
}

// 繁体 → 简体（常用频道名字符表，轻量；让繁体 EPG / 源频道名也能对上简体规范名）。issue #62
// 只取电视频道名里高频出现的字，不做全量 OpenCC（保持轻量）；只影响匹配 key，不改频道显示名。
const T2S = {
  '衛': '卫', '視': '视', '體': '体', '綜': '综', '電': '电', '劇': '剧', '場': '场', '鳳': '凤',
  '際': '际', '國': '国', '頻': '频', '聞': '闻', '財': '财', '經': '经', '軍': '军', '農': '农',
  '資': '资', '訊': '讯',
  '紀': '纪', '錄': '录', '藝': '艺', '臺': '台', '華': '华', '廣': '广', '東': '东', '語': '语',
  '樂': '乐', '戲': '戏', '龍': '龙', '兒': '儿', '風': '风', '雲': '云', '緯': '纬', '來': '来',
  '傳': '传', '統': '统', '醫': '医', '療': '疗', '釣': '钓', '魚': '鱼', '灣': '湾', '慶': '庆',
  '寧': '宁', '號': '号', '線': '线', '聲': '声', '點': '点', '響': '响', '業': '业', '產': '产',
  '護': '护', '後': '后', '將': '将', '馬': '马', '鳥': '鸟', '寶': '宝', '萬': '万', '與': '与',
  '開': '开', '關': '关', '觀': '观', '區': '区', '縣': '县', '麗': '丽', '陸': '陆', '葉': '叶',
  '雙': '双', '豐': '丰', '頭': '头', '陽': '阳', '義': '义', '術': '术', '畫': '画', '學': '学',
  '時': '时', '間': '间', '實': '实', '現': '现', '當': '当', '發': '发', '愛': '爱', '歡': '欢',
  '兩': '两', '個': '个', '靈': '灵', '嶺': '岭', '輪': '轮', '轉': '转', '遊': '游', '橋': '桥',
}
export function toSimplified(s) {
  let out = ''
  for (const ch of s) out += (T2S[ch] || ch)
  return out
}

// 「央视N / 央视N套 / 央视N台」→ CCTVN（含中文数字一~十七），与 CCTV 各种写法归一。
// normalizeKey 与 logoMatchName 共用，保证两边对央视写法的口径一致（issue #40）。
const CN_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12, '十三': 13, '十四': 14, '十五': 15, '十六': 16, '十七': 17 }
function yangshiToCctv(s) {
  return s.replace(/央视\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})\s*(?:套|台|频道|综合|高清)?/, (whole, num) => {
    const n = /^[0-9]+$/.test(num) ? num : CN_NUM[num]
    return n ? 'CCTV' + n : whole
  })
}

// 把频道名归一成可比较的 key：CCTV 用频道号(及 +/欧美)做 key，其余去清晰度后缀和分隔符
export function normalizeKey(name) {
  if (!name) return ""
  let s = yangshiToCctv(toSimplified(toHalfWidth(String(name)).trim().toUpperCase()))

  // CCTV 专项：靠频道号识别，丢弃「综合/财经/高清」等描述词，避免同台不同写法对不上。
  // 数字后紧跟的 K（CCTV4K / CCTV8K 超高清）是独立频道，必须纳入 key，否则会和 CCTV4 / CCTV8 撞成同一台（issue #56）。
  const m = s.match(/CCTV[-\s]*(\d{1,2})(K)?\s*(\+|PLUS|加)?/)
  if (m) {
    if (m[2]) return "CCTV" + m[1] + "K"   // 4K / 8K 超高清，与普通 CCTVn 区分
    let key = "CCTV" + m[1] + (m[3] ? "+" : "")
    // CCTV4 有 中文国际 / 欧洲 / 美洲 三路，需区分，否则会互相覆盖
    if (/欧洲|欧/.test(s)) key += "欧"
    else if (/美洲|美/.test(s)) key += "美"
    return key
  }

  s = s.replace(QUALITY, "")
  s = s.replace(OPERATOR, "")   // 去运营商/信源/线路标注（电信/联通/IPTV…），让「湖南卫视（电信）」也归一到「湖南卫视」。issue #40
  s = s.replace(/[\s\-_·.|"'’，,、（）()\[\]【】]/g, "")

  // 凤凰系专项：内置列表用长名「凤凰卫视中文台」，外部 EPG（如肥羊）用短名「凤凰中文」，
  // 繁简长短各种写法收敛到「凤凰+修饰词」才能配对（issue #97）。
  // 裸「凤凰卫视」不收敛，避免与具体频道误并。
  const fh = s.match(/^凤凰(?:卫视)?(中文|资讯|香港|电影)(?:台)?$/)
  if (fh) return "凤凰" + fh[1]

  return s
}

// 4K / 8K 档：只给「统一显示名」用。配节目单时「湖南卫视」和「湖南卫视4K」算同一个台（节目一样，
// normalizeKey 把 4K 去掉了），改显示名时两者不能互相顶替，否则高清线路被改叫 4K、4K 线路丢掉 4K。
// UHD、超高清按 4K 算。
function uhdTier(name) {
  const s = toHalfWidth(String(name || "")).toUpperCase()
  if (s.includes("8K")) return "8K"
  return /4K|UHD|超高清/.test(s) ? "4K" : ""
}

// 显示名比对 key = 归一 key + 4K/8K 档（normalizeKey 的结果里不会有 |）
function displayKey(name) {
  const k = normalizeKey(name)
  return k ? `${k}|${uhdTier(name)}` : ""
}

// XML 实体反转义（playback.xml 里频道 id 可能含 &amp; 等）
function decodeXml(s) {
  return s
    .replaceAll("&amp;", "&").replaceAll("&lt;", "<").replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"").replaceAll("&apos;", "'")
}

// 内置兜底别名：仅用于 normalizeKey 兜不住的语义映射。{ 规范名: [别名…] }
const BUILTIN_ALIASES = {
  // CGTN 常见别称
  "CGTN": ["中国国际电视台", "中国环球电视网"],
}

function fileSignature(path) {
  try {
    const st = statSync(path, { throwIfNoEntry: false })
    return st ? [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':') : ''
  } catch { return '' }
}

let _cache = { sig: null, map: null, display: null }

// 构建「归一 key → 规范名」映射；按 playback.xml / 用户别名表的文件快照缓存。
// 同时建一份「统一显示名」用的映射（display）：key 多带 4K/8K 档，见 uhdTier。
export function getCanonicalMap() {
  const playback = getPlaybackIndex()
  const aliasPath = dataPath("channel-aliases.json")
  const sig = `${playback.sig}|${fileSignature(aliasPath)}`
  if (_cache.sig === sig && _cache.map) return _cache.map

  const map = new Map()
  const display = new Map()
  // 先到先得，保持确定性；override = 用户别名表，覆盖前面的
  const put = (name, canonical, override = false) => {
    const k = normalizeKey(name)
    if (!k) return
    if (override || !map.has(k)) map.set(k, canonical)
    const dk = displayKey(name)
    if (override || !display.has(dk)) display.set(dk, canonical)
  }
  const seed = (canonicalName) => put(canonicalName, canonicalName)

  // 1) CCTV 确切规范名
  for (const name of Object.keys(cntvNames)) seed(name)

  // 2) 当前 EPG 频道全集
  for (const id of playback.ids) seed(id)

  // 3) 内置兜底别名
  for (const [canonical, aliases] of Object.entries(BUILTIN_ALIASES)) {
    seed(canonical)
    for (const a of aliases) put(a, canonical)
  }

  // 4) 用户别名表（最高优先级，覆盖前面的）；停用的规则（issue #273）整条不认，规范名也不认
  if (existsSync(aliasPath)) {
    try {
      const user = JSON.parse(readFileSync(aliasPath, "utf-8"))
      for (const [canonical, value] of Object.entries(user)) {
        const { aliases, enabled } = aliasRuleOf(value)
        if (!enabled) continue
        put(canonical, canonical, true)
        for (const a of aliases) put(a, canonical, true)
      }
    } catch { /* 用户表损坏则忽略 */ }
  }

  // 有的台节目单里只有带 4K 的规范名、没有不带的（央视频的「湖南卫视4K」）：高清线路统一成去掉 4K 的台名。
  // 只拆「台名 + 4K/8K」这种写法；「广东4K超高清」不拆，免得「广东移动」被改成「广东」。
  for (const [dk, canonical] of [...display]) {
    const at = dk.lastIndexOf("|")
    if (at === dk.length - 1) continue
    const key = dk.slice(0, at)
    if (display.has(`${key}|`)) continue
    const base = /^(.*?)[\s\-_]*(?:4K|8K)$/i.exec(canonical)?.[1]
    if (base && normalizeKey(base) === key) display.set(`${key}|`, base)
  }

  _cache = { sig, map, display }
  return map
}

// 统一显示名（issue #56）：返回 (显示名, tvg-name) → 统一后的显示名，认不出时返回 null。
// 每次生成播放列表取一次、循环里复用，不逐台去 stat 节目单和别名表。
// 比节目单配对严一档：4K / 8K 线路只认带 4K / 8K 的规范名，高清线路只认不带的。
export function getDisplayNameLookup() {
  getCanonicalMap()
  const { display } = _cache
  return (displayName, tvgName) => {
    const tier = uhdTier(displayName)
    // 先认 tvg-name（显示名写「综合频道」、tvg-name 是 CCTV1 的源），比不上再认显示名：
    // 有的订阅 tvg-name 是拼音或代号（hunan、A01），只看它就一个台也统一不了。
    for (const name of [tvgName, displayName]) {
      const key = normalizeKey(name)
      const hit = key && display.get(`${key}|${tier}`)
      if (hit) return hit
    }
    return null
  }
}

// 规整 tvg-name：返回 (源里的显示名, 源里的 tvg-name) → 写进订阅的 tvg-name。
// 和显示名一样分 4K / 8K 档：有的播放器（Ceau / 索映）列表里显示的是 tvg-name，不分档的话
// 节目单里只有「广东卫视4K」时，高清线路也会显示成「广东卫视4K」。节目单配对靠 tvg-id，不受影响。
// 同档没有规范名时保留源里的名字；源里 tvg-name 的档和显示名不一致时以显示名为准。
export function getTvgNameLookup() {
  const unify = getDisplayNameLookup()
  return (name, tvgName) => unify(name, tvgName)
    || (tvgName && uhdTier(tvgName) === uhdTier(name) ? tvgName : name)
}

// 把一个频道名归一到规范名；无对应规范名时返回 null（保持原样、不误改）
export function normalizeTvgName(name) {
  return getCanonicalMap().get(normalizeKey(name)) || null
}

let playbackIndex = { sig: null }
let playbackSources = { sig: null }

// 来源只与本进程实际写出的快照绑定。重启或换文件后不从频道名称推测，也不写入公开 XML。
export function rememberEpgSources(sourceById) {
  playbackSources = { sig: fileSignature(dataPath('playback.xml')), sourceById }
}

// 订阅归一只需要频道 id。后台额外扫一次 programme 起始标签，每台只保留数量与时间范围。
function getPlaybackIndex(withProgrammes = false) {
  const path = dataPath('playback.xml')
  const sig = fileSignature(path)
  if (playbackIndex.sig === sig && (!withProgrammes || playbackIndex.programmes)) return playbackIndex

  const ids = new Set()
  const programmes = withProgrammes ? new Map() : null
  let xml = ''
  if (sig) {
    try { xml = readFileSync(path, 'utf-8') } catch { return { sig: null, ids, programmes } }
  }
  for (const m of xml.matchAll(/<channel\b[^>]*?\sid\s*=\s*(["'])(.*?)\1/g)) ids.add(decodeXml(m[2]))
  if (withProgrammes) {
    for (const [, attrs] of xml.matchAll(/<programme\b([^>]*)>/g)) {
      const channel = /\schannel\s*=\s*(["'])(.*?)\1/.exec(attrs)?.[2]
      if (!channel) continue
      const id = decodeXml(channel)
      if (!ids.has(id)) continue
      const start = parseXmltvTime(/\sstart\s*=\s*["']([^"']+)/.exec(attrs)?.[1])
      // XMLTV 允许省略 stop。此时只能确认到开播时刻，不把旧的节目无限期视为在播。
      const stopValue = /\sstop\s*=\s*["']([^"']*)/.exec(attrs)?.[1]
      const stop = stopValue == null ? start : parseXmltvTime(stopValue)
      if (!Number.isFinite(start) || !Number.isFinite(stop) || (stopValue != null && stop <= start)) continue
      const entry = programmes.get(id) || { count: 0, firstStart: start, lastStop: stop }
      entry.count++
      entry.firstStart = Math.min(entry.firstStart, start)
      entry.lastStop = Math.max(entry.lastStop, stop)
      programmes.set(id, entry)
    }
  }
  playbackIndex = { sig, ids, programmes }
  return playbackIndex
}

// 每批列表只读一次。状态按请求时间判断，缓存未更新时也能正确过期。
export function getPlaybackStatusLookup(now = Date.now()) {
  const { sig, ids, programmes } = getPlaybackIndex(true)
  const sources = sig && sig === playbackSources.sig ? playbackSources.sourceById : null
  return id => {
    if (!ids.has(id)) return { epgMatched: false, epgName: '', epgStatus: 'unmatched' }
    const data = programmes.get(id)
    const epgStatus = !data ? 'empty' : data.lastStop > now ? 'matched' : 'expired'
    const epgDetails = { count: 0, ...data, source: sources?.get(id) || '' }
    return { epgMatched: epgStatus === 'matched', epgName: id, epgStatus, epgDetails }
  }
}

// 为「按名取台标」清洗频道名（issue #40）。目标是 fanmingming 这类公共台标库的短文件名约定
// （CCTV1.png / CCTV5+.png / CCTV4欧洲.png / 湖南卫视.png），实测库里没有 CCTV1综合.png、湖南卫视高清.png。
// 与 normalizeKey 的差异（所以不复用）：
//   - 保留大小写与中文原样（URL 区分大小写，英文台名不能被大写化）；
//   - CCTV 收敛到库里的「短名」而非 EPG 的「长规范名」（CCTV1 而非 CCTV1综合；4 路保留 欧洲/美洲 全称）；
//   - 只剔除清晰度/运营商/空括号等噪声，不做激进的分隔符压缩。
// 让「CCTV1高清（电信）」「湖南卫视（电信）」这类特殊命名的常见频道也能命中公共库；频道显示名保持不变。
export function logoMatchName(name) {
  if (!name) return ''
  // 先把「央视N套」等中文写法转成 CCTVN，与 normalizeKey 同口径（fanmingming 只有 CCTV1.png，没有 央视1套.png）；繁体转简体（issue #62）
  const raw = yangshiToCctv(toSimplified(toHalfWidth(String(name)).trim()))
  // CCTV：按频道号收敛到公共库短名（保留 + 与 CCTV4 的 欧洲/美洲 三路区分；4K/8K 超高清独立，不并入 CCTVn）（issue #56）
  const cc = raw.toUpperCase().match(/CCTV[-\s]*(\d{1,2})(K)?\s*(\+|PLUS|加)?/)
  if (cc) {
    if (cc[2]) return 'CCTV' + cc[1] + 'K'   // CCTV4K / CCTV8K 超高清
    if (cc[1] === '4') {
      if (/欧/.test(raw)) return 'CCTV4欧洲'
      if (/美/.test(raw)) return 'CCTV4美洲'
    }
    return 'CCTV' + cc[1] + (cc[3] ? '+' : '')
  }
  // 非 CCTV：去清晰度/运营商标注 → 清掉被掏空的空括号 → 去首尾分隔符（大小写与其余字符原样保留）
  let s = raw.replace(QUALITY, '').replace(OPERATOR, '')
  s = s.replace(/[（(\[【]\s*[)）\]】]/g, '')
  s = s.replace(/^[\s\-_·.|]+|[\s\-_·.|]+$/g, '').trim()
  return s || raw
}
