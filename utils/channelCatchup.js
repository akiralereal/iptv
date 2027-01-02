/**
 * 频道级回看声明（catchup / catchup-days / catchup-source）的统一契约。
 *
 * 订阅头（updateData.js / playlistConfig.generateM3u8）声明的是咪咕的回看模板
 * `?playbackbegin=…&playbackend=…`，所有没在行内声明的频道都会继承它。第三方订阅
 * 往往自带另一套模板（如 `?playseek=${(b)…}-${(e)…}`）和回看天数，以前解析时被整个
 * 丢掉，频道只能继承咪咕模板：服务端忽略陌生参数照给直播，播放器不报错，表现为
 * 「回放入口消失 / 点了只有直播」（issue #190）。
 *
 * 频道对象上以三个可选字段承载：catchup（模式）、catchupDays（天数）、catchupSource（模板）。
 * 解析、回读、生成三处都走这里，避免各写一套。没有声明的频道不长出这些字段，
 * 生成结果与改动前逐字节一致、照旧继承订阅头。
 *
 * 注意：这些值来自用户添加的第三方订阅（不可信输入），要原样写回一个换行、引号敏感的
 * 格式里，因此：模式过白名单、天数只收正整数、模板含引号 / 空白 / 控制字符者整条拒收
 * （与 channelOpts 的 opt 消毒同理）。逗号放行：运营商 IPTV 的回放地址常写成
 * `rrsip=A,rrsip=B`（issue #200），interface.txt 回读时跳过引号内的逗号再切频道名；
 * 模板里也不许出现 `${replace}`——输出订阅时它会被替换成本机地址连同访问密码 / 用户令牌，
 * 写进第三方模板等于把凭据发给第三方。
 */

import { hasReplaceToken } from './replaceToken.js'

// 主流播放器（Kodi IPTV Simple、TiviMate、OTT Navigator 等）认的回看模式，
// 外加本项目用来关掉继承的 none。白名单外的模式丢弃，频道回退为继承订阅头。
const MODES = new Set([
  'default',
  'append',
  'shift',
  'timeshift',
  'flussonic',
  'flussonic-hls',
  'flussonic-ts',
  'fs',
  'xc',
  'vod',
  'none',
])

// 模板长度上限。正常模板不过一两百字符，留足余量即可，
// 免得畸形订阅把超长串灌进每一行播放列表。
const MAX_SOURCE_LENGTH = 1024

// 回看天数上限。各家实际都在 1～30 天，给到一年足够宽松
const MAX_DAYS = 365

// 完整地址形式的模板（http://…、rtsp://…）只在 default 模式下能用：其余模式都把模板
// 拼在直播地址后面，会拼出 `…/live.m3u8http://…` 这种死链
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i

/** 从一行 EXTINF / EXTM3U 里取属性值；属性名前必须是行首、空白或逗号，免得 x-catchup 之类误中 */
function attr(line, name) {
  const m = line.match(new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, 'i'))
  return m ? m[1] : undefined
}

function cleanMode(raw) {
  if (typeof raw !== 'string') return undefined
  const mode = raw.trim().toLowerCase()
  return MODES.has(mode) ? mode : undefined
}

function cleanDays(raw) {
  const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
  if (!/^\d{1,3}$/.test(s)) return undefined
  const days = Number(s)
  return days > 0 && days <= MAX_DAYS ? days : undefined
}

/**
 * 清洗回看模板：含引号、换行、控制字符、`${replace}` 或超长者整条拒收，返回 undefined。
 *
 * 含换行的整条丢弃而不是剔掉换行后留用——那会把注入内容粘成一条语法合法、
 * 值却是垃圾的模板，回看静默失败。宁可丢掉，让频道回退为继承订阅头的确定状态。
 *
 * 中间夹空白或以 `=` 结尾的也拒收：写回后值的收尾引号紧跟在后面，`…&group-title=`
 * 会拼成 `group-title="` 冒充下一个属性（回读时分组被解析错）；` source-ids=` 更会被
 * 输出时剥离内部属性的正则连同后面的真属性一起吃掉，把模板尾巴和分组名拼起来——
 * `${re` + `place}` 就这样凑出 `${replace}`，绕过上面的字面量检查。模板本是网址或
 * 查询串，正常不含空白，也不会以 `=` 结尾。
 */
function cleanSource(raw) {
  if (typeof raw !== 'string') return undefined
  if (raw.length > MAX_SOURCE_LENGTH) return undefined
  if (/["\r\n\u0000-\u001f\u007f-\u009f]/.test(raw)) return undefined
  if (hasReplaceToken(raw)) return undefined
  const value = raw.trim()
  if (!value || /\s/.test(value) || value.endsWith('=')) return undefined
  return value
}

/**
 * 清洗一组回看声明，只保留合法字段；一个都不剩时返回空对象。
 * 也用来从频道对象上挑出回看字段展开进新对象：`...sanitizeCatchup(ch)`。
 * 模式为 none 时只留 catchup——关掉回看后天数和模板都没意义。
 */
export function sanitizeCatchup(info) {
  if (!info || typeof info !== 'object') return {}
  const catchup = cleanMode(info.catchup)
  if (catchup === 'none') return { catchup }
  const catchupDays = cleanDays(info.catchupDays)
  const catchupSource = cleanSource(info.catchupSource)
  return {
    ...(catchup ? { catchup } : {}),
    ...(catchupDays ? { catchupDays } : {}),
    ...(catchupSource ? { catchupSource } : {}),
  }
}

/**
 * 从一行 #EXTINF 或 #EXTM3U 解析回看声明（已清洗）。
 * 兼容 Kodi IPTV Simple 也认的别名：模式 catchup-type，天数 tvg-rec / timeshift；正名优先。
 */
export function parseCatchupAttrs(line) {
  if (typeof line !== 'string') return {}
  return sanitizeCatchup({
    catchup: ['catchup', 'catchup-type'].map(name => attr(line, name)).find(cleanMode),
    catchupDays: ['catchup-days', 'tvg-rec', 'timeshift'].map(name => attr(line, name)).find(cleanDays),
    catchupSource: attr(line, 'catchup-source'),
  })
}

/**
 * 算出一个频道最终的回看声明：订阅文件头（已解析）与 #EXTINF 行逐字段合并，行内为准。
 * 常见写法是文件头写模式和模板、行内只写天数，只认行内会漏掉模板。
 *
 * 合并后仍没有（合法的）模式时，按源的写法补上，因为我们的订阅头带 catchup="append"，
 * 不补就会被它接管：
 *  - SIPTV 老写法 `timeshift="N"` 等于 catchup="shift" 加 N 天（Kodi 同此处理）；
 *  - 完整地址模板补成 default，否则播放器会把它拼到直播地址后面。
 * 只在合并后判断一次：文件头单独推断出的 default 配上行内的相对模板就错了。
 */
export function resolveCatchup(header, line) {
  const merged = { ...sanitizeCatchup(header), ...parseCatchupAttrs(line) }
  if (!merged.catchup && typeof line === 'string' && cleanDays(attr(line, 'timeshift'))) merged.catchup = 'shift'
  if (!merged.catchup && merged.catchupSource && ABSOLUTE_URL.test(merged.catchupSource)) merged.catchup = 'default'
  return sanitizeCatchup(merged)
}

// 靠 catchup-source 拼回看地址的模式。shift、flussonic、xc 等由播放器按自己的规则改写地址，不读模板
const TEMPLATE_MODES = new Set(['default', 'append'])

/**
 * 订阅源卡片上填的回看设置（字段与频道同名，存在订阅源对象上）。只有两种：
 *  - catchup="none"：本源不支持回看；
 *  - 填了模板：完整网址按 default，其余（? / & 开头）按 append。模式不让用户选，
 *    选错了（append 配完整网址）会拼出死链。
 * 只填了天数、没填模板的视同没设：频道照样拼咪咕模板，光有天数没用。
 */
export function sourceCatchupDefaults(source) {
  const { catchup, catchupDays, catchupSource } = sanitizeCatchup(source)
  if (catchup === 'none') return { catchup }
  if (!catchupSource) return {}
  return {
    catchup: ABSOLUTE_URL.test(catchupSource) ? 'default' : 'append',
    ...(catchupDays ? { catchupDays } : {}),
    catchupSource,
  }
}

/**
 * 订阅里的一个频道套上订阅源卡片上的回看设置（返回清洗后的回看字段）。
 *
 * 订阅自己写了回看的频道保持原样：写了模板的，写了不用模板的模式（shift 等）或 none 的。
 * 只写了 default / append 却没给模板的，输出后要拼订阅头的咪咕模板，照样回看不了，
 * 也换成卡片上的设置。只写了天数的，天数以订阅为准。
 */
export function withSourceCatchup(channel, source) {
  const own = sanitizeCatchup(channel)
  const fallback = sourceCatchupDefaults(source)
  if (!fallback.catchup) return own
  if (own.catchupSource || (own.catchup && !TEMPLATE_MODES.has(own.catchup))) return own
  return sanitizeCatchup({ ...fallback, ...(own.catchupDays ? { catchupDays: own.catchupDays } : {}) })
}

/**
 * 渲染成 EXTINF 属性片段（含前导空格）；没有声明时返回空串，输出与改动前逐字节一致。
 */
export function renderCatchupAttrs(channel) {
  const { catchup, catchupDays, catchupSource } = sanitizeCatchup(channel)
  return (catchup ? ` catchup="${catchup}"` : '')
    + (catchupDays ? ` catchup-days="${catchupDays}"` : '')
    + (catchupSource ? ` catchup-source="${catchupSource}"` : '')
}

/** 订阅文件头的回看声明（咪咕模板）。updateData 与 generateM3u8 写文件头、兜底补写都用这一份 */
export const HEADER_CATCHUP = Object.freeze({
  catchup: 'append',
  catchupSource: '?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}',
})

/**
 * 兼容版订阅 `?catchup=shift`（issue #265）用的回看声明。
 *
 * Kodi IPTV Simple 不认 `${(b)yyyyMMddHHmmss}` 这种模板，IPTVnator 不认 append 模式、没天数就不给回看。
 * 两家（以及 TiviMate 等）都认 SIPTV 式的 shift：播放器自己在频道地址后拼 `utc=节目开始&lutc=现在`
 * （Unix 秒，已有 `?` 就用 `&`），服务端由 normalizeCatchupParams 换成咪咕要的北京时间。
 * 天数按咪咕回看窗口（滚动 168 小时）。
 */
export const SHIFT_CATCHUP = Object.freeze({ catchup: 'shift', catchupDays: 7 })

// 我们自己写出的回看属性（renderCatchupAttrs 只写这三个，值里没有引号和空白）
const OWN_CATCHUP_ATTRS = / (?:catchup|catchup-days|catchup-source)="[^"\s]*"/g

/**
 * 把一份 M3U 的回看声明改成 shift 版（SHIFT_CATCHUP）。
 *
 * 只改「用咪咕模板回看」的频道：行内没写回看、继承文件头的，和行内显式写了咪咕模板的
 * （createCatchupRenderer 补写的那份）。第三方订阅自带的模板、shift 等其它模式、none 一概不动。
 * 每个改到的频道都在行内写明，不靠文件头继承：IPTVnator 只看频道行。行内写了天数的保留天数。
 */
export function toShiftCatchupPlaylist(content) {
  const miguAttrs = renderCatchupAttrs(HEADER_CATCHUP)
  const shiftAttrs = renderCatchupAttrs(SHIFT_CATCHUP)
  return String(content).split('\n').map(line => {
    if (/^﻿?#EXTM3U/i.test(line)) {
      const rest = line.replace(miguAttrs, '')
      return / catchup="/.test(rest) ? rest : rest + shiftAttrs
    }
    if (!line.startsWith('#EXTINF:')) return line
    const own = parseCatchupAttrs(line)
    const usesMigu = own.catchupSource
      ? own.catchupSource === HEADER_CATCHUP.catchupSource && (!own.catchup || TEMPLATE_MODES.has(own.catchup))
      : !own.catchup || TEMPLATE_MODES.has(own.catchup)
    if (!usesMigu) return line
    const attrs = renderCatchupAttrs({ ...SHIFT_CATCHUP, ...(own.catchupDays ? { catchupDays: own.catchupDays } : {}) })
    return line.replace(OWN_CATCHUP_ATTRS, '').replace(/^(#EXTINF:[^\s,]+)/, `$1${attrs}`)
  }).join('\n')
}

/**
 * 把一份 M3U 改成「回看只写在频道行」的版本（`?catchup=inline`，issue #307）。
 *
 * 有的播放器（报告的是酷9）不认行内的 catchup="none"，不支持回看的频道照样套文件头的模板、
 * 显示回看入口。这一版文件头不写回看声明，原先靠继承文件头的字段在每个频道行内写明：
 * 没写模式的补 append，拼模板的模式没写模板的补咪咕模板（同 createCatchupRenderer 的补写规则）。
 * 行内已经写全的、shift 等不读模板的模式、none 都不动，所以各频道的回看效果与标准订阅相同。
 */
export function toInlineCatchupPlaylist(content) {
  const miguAttrs = renderCatchupAttrs(HEADER_CATCHUP)
  return String(content).split('\n').map(line => {
    if (/^\uFEFF?#EXTM3U/i.test(line)) return line.replace(miguAttrs, '')
    if (!line.startsWith('#EXTINF:')) return line
    const own = parseCatchupAttrs(line)
    const filled = { ...own, catchup: own.catchup || HEADER_CATCHUP.catchup }
    if (TEMPLATE_MODES.has(filled.catchup) && !filled.catchupSource) filled.catchupSource = HEADER_CATCHUP.catchupSource
    const attrs = renderCatchupAttrs(filled)
    if (attrs === renderCatchupAttrs(own)) return line
    return line.replace(OWN_CATCHUP_ATTRS, '').replace(/^(#EXTINF:[^\s,]+)/, `$1${attrs}`)
  }).join('\n')
}

// 咪咕回看参数是北京时间（UTC+8，无夏令时）的 yyyyMMddHHmmss
const BEIJING_OFFSET_MS = 8 * 3600 * 1000
// 播放器没展开的模板占位符：`${(b)…}`、`{utc}`、`${start}` 之类。时间参数正常只有数字
const UNEXPANDED = /[{}$]/
// shift 式与 Kodi / TiviMate 模板里常见的 Unix 时间戳参数名
const UNIX_START_KEYS = ['utc', 'start']
const UNIX_END_KEYS = ['utcend', 'end']
const UNIX_NOW_KEYS = ['lutc']
// 开始时间比这更早、播放器又没给结束的，结束按节目单里那档节目的结束补（见 normalizeCatchupParams）
const PROGRAMME_ALIGNED_AFTER_MS = 24 * 3600 * 1000

function beijingStamp(seconds) {
  return new Date(seconds * 1000 + BEIJING_OFFSET_MS).toISOString().slice(0, 19).replace(/\D/g, '')
}

/** Unix 时间戳：10 位上下按秒，13 位按毫秒；其它写法不认 */
function unixSeconds(raw) {
  if (typeof raw !== 'string') return undefined
  if (/^\d{9,10}$/.test(raw)) return Number(raw)
  if (/^\d{13}$/.test(raw)) return Math.floor(Number(raw) / 1000)
  return undefined
}

function firstOf(search, keys) {
  for (const key of keys) if (search.has(key)) return search.get(key)
  return undefined
}

/**
 * 播放请求里的回看参数整理成咪咕认的样子（issue #265），返回 { entries, dropped, converted }：
 *  - 值或参数名里带没展开的模板占位符的参数丢掉（dropped 记参数名）。以前原样拼给咪咕，
 *    上游回 nginx 400 网页；丢掉后两个时间都没了，按直播播。
 *  - 没有 playbackbegin、有 Unix 时间戳 utc / start 的，换成北京时间 playbackbegin；
 *    结束取 utcend / end，没有就取 lutc（shift 式的「现在」），再没有就用当前时间。
 *    咪咕从开始时间起最多给 8 小时，结束给到「现在」也没关系。结束不晚于开始的不换，按直播播。
 *    换过的 Unix 参数不再转给上游。
 *  - 播放器没给结束（Kodi、IPTVnator 的 shift 式只有 utc + lutc）、开始又在 24 小时以前的，先问
 *    resolveEnd(开始秒)：调用方查得到这档节目就返回它的结束秒，用它当结束。个别台（咪咕 CHC影迷电影）
 *    24 小时外的回看按整档节目存，起止和节目单完全一致才取得到，结束填「现在」必定 404
 *    （2026-12-20 实测 12 档：对齐 3 档可播，不对齐 12 档全 404）。查不到的照旧取 lutc / 当前时间；
 *    24 小时内的不问，照旧给到「现在」，可以接着往后看。
 * entries 是解码后的 [键, 值] 列表，调用方照旧裸拼进上游地址（不能重新编码，见 appUtils.channel）。
 */
export function normalizeCatchupParams(params, nowMs = Date.now(), { resolveEnd } = {}) {
  const search = new URLSearchParams(params)
  const dropped = []
  for (const [key, value] of [...search]) {
    if ((UNEXPANDED.test(key) || UNEXPANDED.test(value)) && !dropped.includes(key)) {
      dropped.push(key)
      search.delete(key)
    }
  }
  let converted = false
  const start = unixSeconds(firstOf(search, UNIX_START_KEYS))
  if (!search.has('playbackbegin') && start !== undefined) {
    let end = unixSeconds(firstOf(search, UNIX_END_KEYS))
    if (end === undefined && resolveEnd && nowMs - start * 1000 > PROGRAMME_ALIGNED_AFTER_MS) {
      const stop = Number(resolveEnd(start))
      if (Number.isFinite(stop) && stop > start) end = Math.floor(stop)
    }
    end ??= unixSeconds(firstOf(search, UNIX_NOW_KEYS)) ?? Math.floor(nowMs / 1000)
    for (const key of [...UNIX_START_KEYS, ...UNIX_END_KEYS, ...UNIX_NOW_KEYS]) search.delete(key)
    if (end > start) {
      search.delete('playbackend')
      search.set('playbackbegin', beijingStamp(start))
      search.set('playbackend', beijingStamp(end))
      converted = true
    }
  }
  return { entries: [...search], dropped, converted }
}

/**
 * 一份播放列表用一个，按输出顺序逐行调用，返回该行的回看属性片段。
 *
 * 行内没写回看的频道按 M3U 语义继承文件头。可有的播放器把上一行的行内声明带到后面没写的行上：
 * 一个 catchup="none"（央视频等不支持回看的模块）之后，靠文件头回看的咪咕频道全都回看不了
 * （2026-12-04 群里报酷9，咪咕与央视频合并的央视组从央视频那台起往下都不能回看）。
 * 所以从第一条行内声明之后，行内缺的字段按文件头补写出来：没写模式补 append，
 * 拼模板的模式没写模板补咪咕模板。第一条声明之前的行照旧不写，没有任何行内声明的列表输出不变。
 */
export function createCatchupRenderer() {
  let declared = false
  return channel => {
    const own = sanitizeCatchup(channel)
    if (!declared) {
      declared = Object.keys(own).length > 0
      return renderCatchupAttrs(own)
    }
    const filled = { ...own, catchup: own.catchup || HEADER_CATCHUP.catchup }
    if (TEMPLATE_MODES.has(filled.catchup) && !filled.catchupSource) filled.catchupSource = HEADER_CATCHUP.catchupSource
    return renderCatchupAttrs(filled)
  }
}
