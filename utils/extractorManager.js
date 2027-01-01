/**
 * 抓取模块的状态管理：配置持久化、调度、健康记账、频道输出。
 *
 * 平台知识全在 extractors/<id>/，这里只负责「什么时候调 fetch、结果放哪、
 * 失败了怎么办、后台看到什么」。
 *
 * 模块开关关掉后都是「不联网、不出现在播放列表、磁盘数据原样保留、
 * 开回来即恢复」：
 *   单模块 enabled（extractors.json）—— 用户在卡片上点过就是唯一真相。
 *   后台「批量开关」也只是一次写多张卡片的这个值，不另成一层（见 setModulesEnabled）。
 *   没点过的不存 enabled，按模块声明的 defaultEnabled（不声明即开）；v4.29.0 及以前
 *   会把没点过的落成 enabled:true，那批存量配置照旧按存的值来。
 *   代理开关的模块（咪咕→config.js:enableMigu）走自己的 getter。
 *   历史上还有「部署级 enableExtractors」和「文件级 enabled」两层，都已撤：
 *   前者的显式关闭态只在升级时迁移一次（见 #migrateMasterSwitch），后者与前者
 *   同名同义、纯属困惑源。
 *
 * 两份文件，刻意分开：
 *   extractors.json        用户配置。小、少变、进配置备份白名单。
 *   extractor-cache.json   抓取结果与健康状态。大、每轮都变、不进备份。
 * 外部源那边把 parsedChannels 塞进配置文件，实测两个源就 116KB、每次抓取全量
 * 重写——那是要避开的做法，不是要抄的。
 */
import { existsSync, readFileSync, copyFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { getStartupProgress } from "./startupProgress.js"
import { writeJsonFileSync } from "./fileUtil.js"
import { dataPath } from "./paths.js"
import { sanitizeOpts } from "./channelOpts.js"
import { listModules, getModule, sourceIdOf, moduleRegion, REGION_NAMES } from "../extractors/registry.js"
import { printBlue, printGreen, printRed, printYellow } from "./colorOut.js"
import { mainlandRegion } from "../extractors/radio/provinces.js"
import { secretHint } from "./secretHint.js"
import { enableExtractors } from "../config.js"
import { listProfiles, readConfig, saveConfig } from "./playlistConfig.js"

const CONFIG_FILE = 'extractors.json'
const CACHE_FILE = 'extractor-cache.json'
// 北斗官方入口持续 WAF 405，2026-10-22 移除；江门直播 CDN 持续 502，2026-10-27 暂时移除。
// 辽宁省台与沈阳台 2026-11-04 换成新 id `liaoning` 加回；`beidou` 留在这里继续清，
// 旧配置 / 旧备份里它的开关、缓存和告警状态不带到新模块。
// 「高校与场馆」整类（inst-*，含 10-27 先撤的佳士得）2026-11-02 下线，代码在分支
// backup/institution-2026-11-02，按前缀清。
// 加载或导入旧备份时同步清掉这些模块的配置、频道缓存与告警状态。
const RETIRED_MODULE_IDS = ['beidou', 'jiangmen']
const isRetiredModule = id => RETIRED_MODULE_IDS.includes(id) || id.startsWith('inst-')

// 单个模块一轮的墙钟上限。模块内部也该自己设超时，这层是兜底——外部源那边
// 整轮没有任何时间上限，一个慢源能把后面全拖住。
const MODULE_TIMEOUT_MS = 90 * 1000
// 同时跑几个模块。模块自己内部还有并发，这里不需要开大。
const MODULE_CONCURRENCY = 2
// 失败退避上限。外部源那边是 360 分钟，对 2 小时就过期的直播源等于 4 小时纯播不了。
const MAX_BACKOFF_MS = 15 * 60 * 1000
const BASE_BACKOFF_MS = 60 * 1000

function defaultConfig() {
  return { enabled: true, modules: {} }
}

function defaultCache() {
  return { modules: {} }
}

/** 每个模块的健康记录。lastSuccessAt 只表示「上次成功」，永远不许被回拨。 */
function emptyHealth() {
  return {
    status: 'idle',          // idle | ok | empty | failed | risk
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: '',
    consecutiveFailures: 0,
    nextRetryAt: null,
    channelCount: 0,
    skippedCount: 0,
    warnings: [],
    // 官网不认模块里配的登录凭证（Token / Cookie）时的提示。后台登录态徽标、模块卡片和
    // 「源管理」导航红点都只看这一项，不再靠匹配警告措辞；空串表示没发现问题。
    credentialRejected: '',
    // 上面那条结论是按哪份生效配置查出来的（credentialConfigKey 摘要）；对不上就作废
    credentialConfigKey: '',
  }
}

/**
 * 生效配置（含环境变量）的摘要。凭证改了却没经后台保存（改 compose 重启、导入备份）时，
 * 靠它认出缓存里的「凭证被拒」查的是旧凭证。只存截断摘要，不落明文，也不回传前端。
 */
function credentialConfigKey(config) {
  try { return createHash('sha256').update(JSON.stringify(config ?? {})).digest('hex').slice(0, 16) } catch { return '' }
}

/** 模块在播放时记下的「凭证被拒」；模块没声明或出错都当没发现问题，不能拖垮整个后台状态接口。 */
function liveCredentialRejected(module, config) {
  if (typeof module.credentialRejected !== 'function') return ''
  try { return String(module.credentialRejected(config) || '').slice(0, 300) } catch { return '' }
}

/**
 * 延迟解析模块升级后，磁盘缓存里可能还留着新版已经不再认领的 deferredRef。
 * 若原样输出，已迁入 IPTV.m3u 的固定源会和旧模块缓存同时出现，甚至继续生成
 * 永远无法解析的本地代理地址。每次加载缓存都按模块当前 claimsRef 收口；没有
 * deferredRef 的普通缓存频道不受影响。
 */
export function pruneUnclaimedCachedChannels(module, groups) {
  const sourceGroups = Array.isArray(groups) ? groups : []
  if (module?.capabilities?.resolve !== true || typeof module.claimsRef !== 'function') {
    return { groups: sourceGroups, removed: 0 }
  }

  let removed = 0
  const current = []
  for (const group of sourceGroups) {
    const channels = []
    for (const channel of (Array.isArray(group?.dataList) ? group.dataList : [])) {
      if (channel?.deferredRef == null) {
        channels.push(channel)
        continue
      }
      let claimed = false
      try {
        claimed = (module.claimsCachedRef || module.claimsRef).call(module, String(channel.deferredRef)) === true
      } catch {
        claimed = false
      }
      if (claimed) channels.push(channel)
      else removed++
    }
    if (channels.length > 0) current.push({ ...group, dataList: channels })
  }
  return { groups: current, removed }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 按 configSchema 校验并归一一份配置。
 *
 * 与外部源那边「整份对象直接写盘、全程无校验」不同：既然模块自带 schema，
 * 就在保存前用它挡住畸形输入，不合法直接拒绝并返回字段级错误，绝不落盘。
 *
 * @param existing 已存的配置。secret 字段收到空串表示「不修改」，而不是「清空」——
 *                 否则后台每次保存表单都会把用户看不见的凭据抹掉。
 */
/**
 * 校验用户提交的配置，产出**要落盘的稀疏配置**。
 *
 * 「稀疏」是关键：只保存用户显式设过的字段，没设过的一律不写。
 * 原先存的是补齐默认值后的全量 key，于是「这个字段用户配过没有」这个状态在存储里
 * 表达不出来——导致 env 兜底对布尔字段永远失效（default:true 恒为真值就跳过 env），
 * 也导致判据没法用 hasOwnProperty（存过一次配置后每个 key 都在）。
 * 稀疏之后取值分三层：已存 → 环境变量 → schema 默认（hidden 字段环境变量优先，见 resolveConfig）。
 *
 * @param stored 已落盘的稀疏配置。secret 字段收到空串表示「不修改」而非「清空」——
 *               后台看不见凭据，不能因为保存表单就把它抹掉；显式传 null 才是清空。
 * @returns {{ok: boolean, config: object, errors: Array}} config 是要落盘的稀疏配置
 */
export function validateConfig(module, input, stored = {}) {
  const errors = []
  const config = {}
  const source = isPlainObject(input) ? input : {}

  for (const field of module.configSchema || []) {
    const key = field.key
    const has = Object.prototype.hasOwnProperty.call(source, key)
    const raw = has ? source[key] : undefined
    const kept = stored[key]              // 已存的值；undefined 表示「没配过」

    // 没提交这个字段：保持原样（存过就留着，没存过就仍然不存）
    if (!has) {
      if (kept !== undefined) config[key] = kept
      continue
    }

    if (field.type === 'boolean') {
      // 布尔显式提交就存，true / false 都算「配过」——这正是稀疏存储换来的能力
      config[key] = !!raw
      continue
    }

    if (field.type === 'select') {
      const allowed = (field.options || []).map(o => String(o.value))
      const text = raw == null ? '' : String(raw)
      if (text === '') {
        if (kept !== undefined) config[key] = kept
        continue
      }
      if (!allowed.includes(text)) {
        errors.push({ key, message: `${field.label}：不是可选值之一` })
        if (kept !== undefined) config[key] = kept
        continue
      }
      config[key] = coerceSelect(field, text)
      continue
    }

    if (field.type === 'multiselect') {
      const allowed = (field.options || []).map(o => String(o.value))
      const submitted = (Array.isArray(raw) ? raw : String(raw ?? '').split(/\r?\n/))
        .map(value => String(value).trim())
        .filter(Boolean)
      const values = [...new Set(submitted)]
      const keepOrDrop = () => { if (kept !== undefined) config[key] = kept }
      if (!values.length) {
        errors.push({ key, message: `${field.label}：至少选择一项` })
        keepOrDrop(); continue
      }
      if (values.some(value => !allowed.includes(value))) {
        errors.push({ key, message: `${field.label}：包含无效选项` })
        keepOrDrop(); continue
      }
      // 仍按换行字符串落盘，旧版 parseAreaNames 与已有配置无需迁移。
      config[key] = values.join('\n')
      continue
    }

    if (field.type === 'int') {
      if (raw === '' || raw === null) {
        // 清空 = 回到「没配过」，交给 env / 默认值
        continue
      }
      const parsed = parseInt(raw, 10)
      const keepOrDrop = () => { if (kept !== undefined) config[key] = kept }
      if (Number.isNaN(parsed)) {
        errors.push({ key, message: `${field.label}：要填数字` })
        keepOrDrop(); continue
      }
      if (field.min !== undefined && parsed < field.min) {
        errors.push({ key, message: `${field.label}：不能小于 ${field.min}` })
        keepOrDrop(); continue
      }
      if (field.max !== undefined && parsed > field.max) {
        errors.push({ key, message: `${field.label}：不能大于 ${field.max}` })
        keepOrDrop(); continue
      }
      config[key] = parsed
      continue
    }

    // type: 'text'
    const text = typeof raw === 'string' ? raw : (raw != null ? String(raw) : '')
    // headerValue：这个值会放进请求头，换行、中文之类的字符在发请求时才炸，保存时就拦下
    if (field.headerValue && text.trim() && !/^[\x21-\x7e]+$/.test(text.trim())) {
      errors.push({ key, message: `${field.label}：含空格、换行或中文等非法字符，请重新复制` })
      if (kept !== undefined) config[key] = kept
      continue
    }
    if (field.secret) {
      // 顺序要紧：null 必须先判。它会被上面的 text 计算折成空串，
      // 放在空串分支后面就永远走不到，「显式清空」这条路等于不存在。
      if (raw === null) continue                       // 清空 = 回到没配过
      if (text === '') { if (kept !== undefined) config[key] = kept; continue }
      config[key] = text.trim()
      continue
    }
    if (text === '') {
      // 文本清空 = 回到没配过（与 config.js 里字符串项用 `||` 回落 env 的语义一致）
      continue
    }
    config[key] = field.headerValue ? text.trim() : text
  }

  return { ok: errors.length === 0, config, errors }
}

/** select 的值按 options 声明的原始类型还原（下拉提交上来的都是字符串）。 */
function coerceSelect(field, text) {
  const hit = (field.options || []).find(o => String(o.value) === text)
  return hit ? hit.value : text
}

/**
 * 取生效配置：已存 → 环境变量 → schema 默认，逐字段分层；hidden 字段例外，环境变量优先。
 *
 * 这是稀疏存储换来的东西——「没配过」现在是个明确状态，所以 env 兜底对布尔和
 * 整数也能正确工作了（原先 default:true 的布尔恒为真值，env 永远读不到）。
 */
export function resolveConfig(module, stored = {}) {
  const effective = {}
  for (const field of module.configSchema || []) {
    const key = field.key
    const fromEnv = field.env ? process.env[field.env] : undefined
    const envSet = fromEnv !== undefined && fromEnv !== ''
    // hidden 字段后台不渲染、用户在界面上改不了，环境变量是它唯一的公开入口，所以 env
    // 压过已存值（两个方向都是：compose 示例里的 menableHDR=true 同样压过文件里的 false）。
    // 不这样的话 menableHDR=false 会被顶死：老「系统配置」页每次保存都把 enableHDR 连同
    // 其它字段整份写回 system-config.json（隐藏复选框默认勾着，几乎所有人存下的都是 true），
    // 迁移把它搬进模块配置成了「已存值」，用户按 README 在 compose 里关 HDR 却毫无反应，
    // 界面上也找不到开关（issue #117）。
    if (field.hidden && envSet) { effective[key] = coerceEnvValue(field, fromEnv); continue }
    if (stored[key] !== undefined) { effective[key] = stored[key]; continue }
    if (envSet) { effective[key] = coerceEnvValue(field, fromEnv); continue }
    effective[key] = field.default
  }
  return effective
}


/**
 * env 字符串按字段类型归一。
 *
 * text/secret 走最后一行；boolean/select/int 的分支是实打实在用的——咪咕模块的
 * enableH265/enableHDR/enableClientDispatch（boolean）与 rateType（select）都声明了
 * env。绝不能把字符串 "false"（真值！）直接塞进布尔字段，那会让「显式关掉」
 * 变成「强制打开」。
 */
function coerceEnvValue(field, raw) {
  const text = String(raw).trim()
  if (field.type === 'boolean') {
    // 与 config.js 的 parseBool 同款语义：只有明确的 false/0/no 才算假
    return !/^(false|0|no|off)$/i.test(text)
  }
  if (field.type === 'int') {
    const parsed = parseInt(text, 10)
    return Number.isNaN(parsed) ? field.default : parsed
  }
  if (field.type === 'select') {
    const hit = (field.options || []).find(o => String(o.value) === text)
    return hit ? hit.value : field.default
  }
  return text
}

/**
 * 给后台看的配置：secret 字段一律不回传明文，只回传「有没有值」和结尾几位（secretHint，认得出是不是自己的、拿去用不了）。
 *
 * 现有的 /api/system-config 是直接明文吐咪咕 token 和访问密码的，而未设访问
 * 密码的部署（默认状态）后台是无鉴权的。新增的凭据不该再走那条路。
 */
export function redactConfig(module, config) {
  const safe = {}
  const secretsSet = {}
  const secretHints = {}
  for (const field of module.configSchema || []) {
    if (field.secret) {
      safe[field.key] = ''
      secretsSet[field.key] = !!config[field.key]
      if (secretsSet[field.key]) secretHints[field.key] = secretHint(config[field.key])
      continue
    }
    safe[field.key] = config[field.key]
  }
  return { config: safe, secretsSet, secretHints }
}

// 平台级 HLS 路由（registry.js 的 channelHlsMode / channelHlsModeForConfig）：
// 输出播放列表和卡片的「占上行」共用这一处，两边不会各算各的
function channelHlsModeOf(module, config) {
  return typeof module.channelHlsModeForConfig === 'function'
    ? module.channelHlsModeForConfig(config)
    : module.channelHlsMode
}

/**
 * 缓存里有多少个频道的视频经服务器转发（后台卡片的「占上行」）：外网观看时占服务器所在网络的上行，
 * 每多一位观众多一份。判定照写盘与播放：有 deferredRef 的频道才会写成本机地址，其中 FLV 由本机整条转发，
 * HLS 按平台路由或频道自己的 proxyHls 写成 /proxy/（清单与分片全转发）；/relay/ 只转清单、直链与 302 不经过服务器。
 * 视频走模块自己本机媒体路由的（央视频投屏台、会员频道），由模块的 forwardsMediaForConfig 按设置认领。
 * 只读缓存、不打上游。播放时才定的少数情况（抖音拿不到 FLV 改 HLS）不在这里。
 * 还没抓到过频道的（关着、没开过）只能看模块级声明：FLV 或平台路由是 proxy 的算全部转发，
 * 按频道各自声明 proxyHls 的要等抓过一轮才知道。
 * 返回 { kind: 'all' | 'some' | '', forwarded, total }
 */
function mediaForwardingOf(module, config, groups) {
  const hlsMode = channelHlsModeOf(module, config)
  const streamType = typeof module.streamTypeForConfig === 'function'
    ? module.streamTypeForConfig(config)
    : module.streamType
  const flv = streamType === 'flv'
  let total = 0
  let forwarded = 0
  for (const group of groups || []) {
    for (const channel of group?.dataList || []) {
      if (!channel?.name) continue
      total++
      if (channel.deferredRef == null) continue
      if (flv || hlsMode === 'proxy' || (hlsMode !== 'relay' && channel.proxyHls === true)
        || module.forwardsMediaForConfig?.(config, channel.deferredRef) === true) forwarded++
    }
  }
  if (!total) return { kind: flv || hlsMode === 'proxy' ? 'all' : '', forwarded, total }
  return { kind: forwarded === 0 ? '' : forwarded === total ? 'all' : 'some', forwarded, total }
}

// 同一频率只显示一个入口，匹配的目录线路留在模块缓存中供播放失败时切换。
function listedModuleChannels(module, group) {
  const channels = group?.dataList || []
  if (!module.hasOfficialRadio) return channels
  const refs = new Set(channels.map(ch => ch?.deferredRef).filter(Boolean))
  return channels.filter(ch => !refs.has(ch?.officialRadioRef))
}

function moduleChannelGroup(module, group) {
  const rows = listedModuleChannels(module, group).filter(ch => ch?.name)
  return { name: group.name, channels: rows.map(ch => ch.name),
    ...(module.category === 'radio' ? { radioRefs: rows.map(ch => [ch.deferredRef]) } : {}) }
}

class ExtractorManager {
  constructor() {
    this.configPath = dataPath(CONFIG_FILE)
    this.cachePath = dataPath(CACHE_FILE)
    // 迁移的来源。做成实例字段是为了能被测试覆盖——否则测试会去读真实的
    // system-config.json（dataPath 默认是 cwd，跑测试时就是仓库根目录）。
    this.legacyConfigPath = dataPath('system-config.json')
    // 配置档读写（拆分模块的迁移用），由 getExtractorManager() 挂上；测试直接 new 的不挂
    this.profileStore = null
    // 配置文件损坏时置位。置位期间拒绝任何写盘——否则一次后台操作就会把
    // 损坏（被降级成空）的配置覆盖回去，用户的模块配置全没了。
    this.corrupt = null
    // 各模块在飞的抓取（id → {gen, promise}）。5 分钟 tick、启动抓取、后台
    // 「立即刷新」互不知情，不串起来会对同一平台瞬时并发翻倍（见 #runOne）。
    this.inFlight = new Map()
    // 各模块配置的内存代数（id → number），updateModuleConfig / load 时 +1。
    // 用来识别「在飞的那轮抓的是旧配置」——那样的轮不能被「立即刷新」复用，
    // 它的记账也不能把「配置已变更、立刻重抓」的信号（lastSuccessAt=null）抹掉。
    this.configGen = new Map()
    this.config = defaultConfig()
    this.cache = defaultCache()
    this.loaded = false
    // 本进程内已经尝试抓过的模块。ensureWarm 的判据必须是「这个进程还没抓过」，
    // 不能是「历史上没成功过」——cache:'memory' 的模块 groups 不落盘、health 落盘，
    // 重启后就是「groups 空 + lastSuccessAt 有值」，用后者判会把真正需要兜底的
    // 场景整个挡掉（实测：设了 updateOnStartup=false 的用户重启后一次重生成，
    // 175 条咪咕频道整批从播放列表消失）。
    this.attempted = new Set()
  }

  // ---- 持久化 ----

  load() {
    this.config = this.#readJson(this.configPath, defaultConfig(), true)
    this.cache = this.#readJson(this.cachePath, defaultCache(), false)
    if (!isPlainObject(this.config.modules)) this.config.modules = {}
    if (!isPlainObject(this.cache.modules)) this.cache.modules = {}
    // 磁盘上的配置可能整份换过（备份导入走 reload→load）：把所有模块的配置代数
    // +1，作废还在飞的抓取轮——它们跑的是换盘前的配置（见 #runOne）。
    let cacheChanged = false
    let configChanged = false
    for (const id of Object.keys(this.config.modules).filter(isRetiredModule)) {
      delete this.config.modules[id]
      configChanged = true
    }
    for (const id of Object.keys(this.cache.modules).filter(isRetiredModule)) {
      delete this.cache.modules[id]
      cacheChanged = true
    }
    // 旧版按四个地区开关补充电台。迁移到当地广播卡片，保留地区启用状态。
    for (const code of ['CN', 'HK', 'MO', 'TW']) {
      const oldId = 'radio-browser-' + code.toLowerCase()
      const old = this.config.modules[oldId]
      const oldCache = this.cache.modules[oldId]
      if (!old && !oldCache) continue
      if (old?.enabled === true) {
        const regions = listModules().filter(module => module.directoryCode === code)
        for (const module of regions) {
          const entry = this.#entry(module.id)
          if (!module.hasOfficialRadio && old.config?.useProxy) entry.config.useProxy = true
          entry.enabled = true
          this.#cacheEntry(module.id).health.lastSuccessAt = null
        }
        for (const group of oldCache?.groups || []) {
          for (const ch of group.dataList || []) {
            const region = ch.region || mainlandRegion(ch.name || '')
            const module = regions.find(m => ch.officialRadioRef && m.hasOfficialRadio && m.claimsCachedRef(ch.officialRadioRef))
              || (code === 'CN' ? regions.find(m => m.region === region) : regions[0])
            if (!module) continue
            const target = this.#cacheEntry(module.id)
            if (!target.groups.length) target.groups.push({ name: module.name, dataList: [] })
            if (!target.groups[0].dataList.some(item => item.deferredRef === ch.deferredRef)) target.groups[0].dataList.push(ch)
          }
        }
      }
      if (old) { delete this.config.modules[oldId]; configChanged = true }
      if (oldCache) { delete this.cache.modules[oldId]; cacheChanged = true }
    }
    // 要在下面按 claimsRef 清缓存之前：原模块已不认领拆走的频道，先清就搬不过来了
    if (this.#moveSplitGroups()) cacheChanged = true
    for (const module of listModules()) {
      const settings = this.config.modules[module.id]?.config
      if (module.hasOfficialRadio && settings && ('includeDirectory' in settings || 'includeOfficial' in settings)) {
        delete settings.includeDirectory
        delete settings.includeOfficial
        configChanged = true
      }
      this.configGen.set(module.id, (this.configGen.get(module.id) || 0) + 1)
      const cacheEntry = this.#cacheEntry(module.id)
      const pruned = pruneUnclaimedCachedChannels(module, cacheEntry.groups)
      if (pruned.removed > 0) {
        cacheEntry.groups = pruned.groups
        cacheEntry.health.channelCount = pruned.groups.reduce(
          (sum, group) => sum + group.dataList.length, 0)
        cacheChanged = true
        printYellow(`抓取模块 ${module.name} 已清理 ${pruned.removed} 个新版不再认领的缓存频道`)
      }
      // 配置就是完整目录的模块无需联网。停用时也备好新目录，首次打开开关就能输出。
      if (module.groupsFromConfig && module.catalogVersion != null && cacheEntry.catalogVersion !== module.catalogVersion) {
        try {
          const groups = module.groupsFromConfig(this.effectiveConfig(module))
          this.#recordSuccess(module.id, normalizeGroups(groups), {})
          cacheChanged = true
        } catch (error) {
          printYellow(`抓取模块 ${module.name} 未能从配置重建目录：${error.message}`)
        }
      }
      // 代码内置频道表升级时，旧磁盘缓存即使未到刷新周期也要立刻重建。
      // 旧 groups 先保留作失败兜底；ensureWarm 会按版本不匹配主动抓取，只有
      // 成功后 #recordSuccess 才盖上新版本。
      if (module.catalogVersion != null
        && cacheEntry.groups.length > 0
        && cacheEntry.catalogVersion !== module.catalogVersion) {
        cacheEntry.health.lastSuccessAt = null
        cacheEntry.health.nextRetryAt = null
        cacheEntry.health.consecutiveFailures = 0
        cacheChanged = true
        printYellow(`抓取模块 ${module.name} 的频道表已升级，启动时重新生成`)
      }
    }
    this.loaded = true
    if (configChanged && !this.corrupt) this.#saveConfig()
    if (cacheChanged) this.#saveCache()
    // 放在 load() 而不是启动流程里：配置导入会调 reload()，用户导入一份「搬家之前
    // 导出的备份」时，包里 extractors.json 没有这些字段、system-config.json 有，
    // 那时也必须搬一次，否则导入完就是当场降档。
    this.#migrateLegacyConfig()
    this.#migrateMasterSwitch()
    this.#migrateSplitModules()
    return this
  }

  /**
   * 拆出来的卡片（registry.js 的 splitFrom）：原模块缓存里归它的几组挪过来。
   *
   * 不靠标记、每次加载都做：挪完原模块里就没有这几组了，再跑什么也不动。原模块抓回来的
   * 新结果本来就不带这几组；挪的是升级前那份旧缓存——不挪的话，原模块这轮抓取失败时
   * 拿旧缓存兜底，会和新卡输出同一批频道。新卡自己没缓存才接收，免得旧数据盖掉新数据。
   */
  #moveSplitGroups() {
    let changed = false
    for (const module of listModules()) {
      if (!module.splitFrom) continue
      const parent = this.cache.modules[module.splitFrom.id]
      if (!parent || !Array.isArray(parent.groups)) continue
      const names = new Set(module.splitFrom.groups)
      const moved = parent.groups.filter(group => names.has(group?.name))
      if (!moved.length) continue
      const count = groups => groups.reduce((sum, group) => sum + (group.dataList?.length || 0), 0)
      parent.groups = parent.groups.filter(group => !names.has(group?.name))
      if (isPlainObject(parent.health)) parent.health.channelCount = count(parent.groups)
      const own = this.#cacheEntry(module.id)
      if (!own.groups.length) {
        own.groups = moved
        own.health.channelCount = count(moved)
      }
      changed = true
    }
    return changed
  }

  /**
   * 一次性迁移：拆出来的卡片继承原模块的开关和各配置档的按源停用。
   *
   * 新模块默认开（作者 10-10 定的规矩），可拆出来的不算新内容：原来把「吉林」整个关掉的人，
   * 升级后不该冒出「吉林风景」；某个配置档按源停用了吉林的，这一档也不该冒出来。
   * 原模块开着就什么都不写，新卡按默认开。
   *
   * 幂等，靠 config.migrated['split:<id>'] 标记：迁过之后用户再单独打开新卡，下次启动不会被关回去。
   * 导入拆分前的旧备份时 extractors.json 里没有标记，reload() 会再迁一次——配置档文件那时已经写盘。
   * 配置档的读写由 getExtractorManager() 挂上（profileStore）；测试里直接 new 的管理器没挂，
   * 只迁开关，不碰仓库目录里真实的配置档文件。
   */
  #migrateSplitModules() {
    if (this.corrupt) return
    const migrated = isPlainObject(this.config.migrated) ? this.config.migrated : {}
    const pending = listModules().filter(module => module.splitFrom && !migrated[`split:${module.id}`])
    if (!pending.length) return
    for (const module of pending) {
      const parent = getModule(module.splitFrom.id)
      const entry = this.#entry(module.id)
      if (!this.isModuleEnabled(parent) && entry.enabled === undefined) {
        entry.enabled = false
        printYellow(`${parent.name} 模块是关着的，从它拆出来的「${module.name}」也保持关闭`)
      }
      if (this.profileStore) this.#inheritProfileSourceFilter(module, parent)
      migrated[`split:${module.id}`] = true
    }
    this.config.migrated = migrated
    try {
      this.#saveConfig()
    } catch (error) {
      for (const module of pending) delete migrated[`split:${module.id}`]
      printRed(`拆分模块的迁移写盘失败，下次启动重试：${error.message}`)
    }
  }

  #inheritProfileSourceFilter(module, parent) {
    const parentSource = parent.sourceId || sourceIdOf(parent.id)
    const ownSource = module.sourceId || sourceIdOf(module.id)
    const { listProfiles, readConfig, saveConfig } = this.profileStore
    try {
      for (const profile of listProfiles()) {
        const config = readConfig(profile.id)
        const disabled = Array.isArray(config.disabledSources) ? config.disabledSources : []
        if (!disabled.includes(parentSource) || disabled.includes(ownSource)) continue
        config.disabledSources = [...disabled, ownSource]
        if (saveConfig(profile.id, config)?.success === false) continue
        printYellow(`配置档「${profile.name || profile.id}」停用了${parent.name}，从它拆出来的「${module.name}」也一并停用`)
      }
    } catch (error) {
      // 配置档读写失败不挡模块加载；这一档的新卡按默认可见，用户可在源管理里再关
      printRed(`拆分模块的配置档迁移失败：${error.message}`)
    }
  }


  /**
   * 一次性迁移：把「抓取模块总开关」的关闭态折进各模块自己的开关，之后总开关退休。
   *
   * 背景：原先 isModuleEnabled 里还有一道 `if (!enableExtractors) return false`，会
   * 静默覆盖用户已经明确设置的模块开关；界面上它又管不到走 enabledGetter 的咪咕。
   * 所以撤掉它，让每个模块的开关都真实有效。
   *
   * 但撤掉之前必须照顾一种人：设了 mblank=true / menableExtractors=false，同时又在
   * 后台点开过某个模块（当时点了不生效）。直接撤会让那个模块在升级后突然打开，
   * 把内容推给一个明确要空白部署的人。所以升级时把关闭态固化进去一次。
   *
   * 幂等，靠 config.masterSwitchRetired 标记。只处理非代理模块 —— 代理开关的模块
   * （咪咕）从来就不受总开关约束，与本次迁移无关。
   */
  #migrateMasterSwitch() {
    if (this.corrupt) return
    if (this.config.masterSwitchRetired) return
    let changed = false
    if (!enableExtractors) {
      for (const module of listModules()) {
        if (typeof module.enabledGetter === 'function') continue
        const entry = this.#entry(module.id)
        if (entry.enabled !== false) { entry.enabled = false; changed = true }
      }
      if (changed) printYellow('抓取模块总开关已退休：其关闭态已固化到各模块自己的开关上')
    }
    this.config.masterSwitchRetired = true
    this.#saveConfig()
  }

  /**
   * 把模块声明的 legacySystemConfigKeys 从 system-config.json 一次性搬进
   * extractors.json。幂等（靠 config.migrated 标记）、只搬文件里真有的键。
   *
   * 刻意直接读 system-config.json 原文而不是 config.js 的导出值——后者已经把
   * 环境变量合并进去了，搬过来等于把 mrateType=4 固化成文件值，用户改 compose
   * 就再也不生效。只搬文件里真有的，纯 env 部署什么都不写，env 继续 live 生效。
   */
  #migrateLegacyConfig() {
    if (this.corrupt) return
    const migrated = isPlainObject(this.config.migrated) ? this.config.migrated : {}
    const pending = listModules().filter(m =>
      (m.legacySystemConfigKeys || []).length && !migrated[m.id])
    if (!pending.length) return

    let legacy = null
    try {
      legacy = existsSync(this.legacyConfigPath)
        ? JSON.parse(readFileSync(this.legacyConfigPath, 'utf-8'))
        : {}
    } catch (error) {
      // 读不动就这轮不迁，不打标记——下次启动再试，绝不因为读失败就当作「迁过了」
      printYellow(`旧配置读取失败，本轮跳过迁移（下次启动重试）：${error.message}`)
      return
    }
    if (!isPlainObject(legacy)) legacy = {}

    let changed = false
    for (const module of pending) {
      // 旧文件里一个相关键都没有（全新安装 / 纯 env 部署）就**不打标记**，让迁移
      // 对该模块保持待命。首启就把标记焊死的话，用户之后在后台导入 v3 备份
      // （system-config.json 里带着账号）时 reload() 会因标记直接跳过，导入的
      // 账号成死数据、VIP 静默降档。标记的本职是防「用户清空模块配置后被旧文件
      // 反复回填」——那种场景旧文件里必然有键、标记照打，不受影响。
      const hasLegacyKeys = module.legacySystemConfigKeys.some(key => legacy[key] !== undefined)
      if (!hasLegacyKeys) continue
      const entry = this.#entry(module.id)
      const secretKeys = new Set((module.configSchema || []).filter(f => f.secret).map(f => f.key))
      const moved = []
      for (const key of module.legacySystemConfigKeys) {
        // 只搬「旧文件里真有」且「模块这边还没配过」的
        if (legacy[key] === undefined) continue
        if (entry.config[key] !== undefined) continue
        entry.config[key] = legacy[key]
        // 凭据只报「已迁移」不报值——docker 日志经常被贴进 issue
        moved.push(secretKeys.has(key) ? `${key}=<已迁移>` : `${key}=${JSON.stringify(legacy[key])}`)
      }
      migrated[module.id] = true
      changed = true
      if (moved.length) {
        printGreen(`${module.name} 的配置已从系统配置迁入模块：${moved.join('、')}`)
      }
    }
    if (!changed) return
    this.config.migrated = migrated
    try {
      this.#saveConfig()
    } catch (error) {
      // 写不动就回滚标记，下次再试——绝不留下「标记已迁但实际没落盘」的状态
      delete this.config.migrated
      printRed(`迁移结果写盘失败，下次启动重试：${error.message}`)
    }
  }

  /** configBackupAPI 导入配置后要调它，否则运行态与磁盘分叉。 */
  reload() {
    this.corrupt = null
    // 配置可能整套换了（配置导入），本进程的抓取记账要作废，让 ensureWarm 重新兜底
    this.attempted.clear()
    return this.load()
  }

  #readJson(filePath, fallback, isConfig) {
    if (!existsSync(filePath)) return fallback
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8'))
      return isPlainObject(parsed) ? parsed : fallback
    } catch (error) {
      if (isConfig) {
        // 保留原文件、另存一份 .corrupt，并把错误暴露到后台。绝不静默降级成
        // 空配置——那样下一次保存就把用户的配置永久覆盖了。
        this.corrupt = { message: error.message, at: Date.now(), path: filePath }
        try { copyFileSync(filePath, `${filePath}.corrupt`) } catch { /* 尽力而为 */ }
        printRed(`抓取模块配置损坏，已保留原文件并另存 ${filePath}.corrupt：${error.message}`)
      } else {
        printYellow(`抓取模块缓存损坏，按空缓存处理：${error.message}`)
      }
      return fallback
    }
  }

  #saveConfig() {
    if (this.corrupt) {
      throw new Error(`配置文件损坏（${this.corrupt.message}），已拒绝写入以免覆盖原数据。请修复或删除 ${this.configPath} 后重试`)
    }
    writeJsonFileSync(this.configPath, this.config)
  }

  /**
   * 写缓存文件。声明 cache:'memory' 的模块只把 groups 留在内存——咪咕那种
   * 「结果大、每轮都变、原始字段全带着」的模块落盘纯属浪费（外部源那边把
   * parsedChannels 塞进配置文件，实测两个源就 116KB）。健康状态仍然落盘，
   * 否则重启后后台就看不到上次抓取结果了。
   */
  #saveCache() {
    const persisted = { modules: {} }
    for (const [id, entry] of Object.entries(this.cache.modules)) {
      const module = getModule(id)
      const memoryOnly = module?.capabilities?.cache === 'memory'
      persisted.modules[id] = memoryOnly
        ? {
            groups: [],
            health: entry.health,
            memoryOnly: true,
            ...(entry.catalogVersion != null ? { catalogVersion: entry.catalogVersion } : {}),
          }
        : entry
    }
    writeJsonFileSync(this.cachePath, persisted)
  }

  // ---- 模块状态 ----

  /**
   * 模块是否启用。
   *
   * 模块可以声明 enabledGetter/enabledSetter 把开关代理到别处——收编既有源时
   * 必须这样：咪咕的开关是 config.js 的 enableMigu，被 updateData / channelMerger /
   * app.js 等多处直接 import，不能在 extractors.json 里另开一份，否则两个开关打架。
   */
  isModuleEnabled(module) {
    if (typeof module.enabledGetter === 'function') {
      // 代理开关的模块**不受**抓取子系统的两级总开关约束，只听自己那一个。
      // 咪咕的开关一直是 config.js 的 enableMigu，config.js 里明写着
      // 「可 mblank=true + menableMigu=true 单独留咪咕」——被 enableExtractors
      // 一起管掉的话，这个既有组合就废了，是对存量用户的破坏性变更。
      return !!module.enabledGetter()
    }
    // 这里原先还有一道 `if (!enableExtractors) return false`。已撤——旧关闭态只在
    // 升级时一次性折进各模块，运行期每张卡片的开关就是唯一真相。详见迁移注释。
    const { enabled } = this.#entry(module.id)
    if (typeof enabled === 'boolean') return enabled
    return module.defaultEnabled !== false
  }

  #setModuleEnabledValue(module, on) {
    if (typeof module.enabledSetter === 'function') {
      module.enabledSetter(!!on)
      return
    }
    if (typeof module.enabledGetter === 'function') {
      // 开关读的是别处（如咪咕读 config.js 的 enableMigu），写到 extractors.json
      // 不会有任何效果。与其静默无效，不如告诉用户该去哪改。
      throw new Error(`${module.name} 的开关在「系统配置」页，不在这里`)
    }
    this.#entry(module.id).enabled = !!on
  }

  #entry(id) {
    if (!this.config.modules[id]) this.config.modules[id] = { config: {} }
    const entry = this.config.modules[id]
    // 代理开关的模块（咪咕读 config.js 的 enableMigu）不在这里存 enabled——
    // 存了也不会被读（isModuleEnabled 走 getter），只会让看 extractors.json 的人
    // 以为模块被禁用了。
    const proxied = typeof getModule(id)?.enabledGetter === 'function'
    // 没点过的不落值：默认开关看模块声明的 defaultEnabled（见 isModuleEnabled），新模块以后改默认值
    // 存量用户跟得上。注意 v4.29.0 及以前会把这里落成 enabled:true，所以那时已有的模块改 defaultEnabled
    // 对升级上来的部署不生效，真要改得另写一次性迁移。
    if (proxied || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean')) delete entry.enabled
    if (!isPlainObject(entry.config)) entry.config = {}
    normalizeLegacyConfig(getModule(id), entry.config)
    return entry
  }

  cachedGroups(id) {
    if (!this.loaded) this.load()
    return this.#cacheEntry(id).groups
  }

  #cacheEntry(id) {
    if (!this.cache.modules[id]) this.cache.modules[id] = { groups: [], health: emptyHealth() }
    const entry = this.cache.modules[id]
    if (!Array.isArray(entry.groups)) entry.groups = []
    if (!isPlainObject(entry.health)) entry.health = emptyHealth()
    return entry
  }

  /** 生效配置：已存 → 环境变量 → schema 默认（hidden 字段环境变量优先），见 resolveConfig。 */
  effectiveConfig(module) {
    return resolveConfig(module, this.#entry(module.id).config)
  }

  refreshMinutesOf(module) {
    // 某些延迟解析模块自己维护短效签名、CDN 健康和失败重试。外层抓取周期
    // 允许用户覆盖不仅无助于续签，还会制造过密请求或陈旧频道表，因此这类
    // 模块始终使用作者声明的固定周期（也让升级前存过的旧覆盖值自然失效）。
    if (module.refreshConfigurable === false) return module.defaultRefreshMinutes || 60
    const entry = this.#entry(module.id)
    const value = parseInt(entry.refreshMinutes, 10)
    const min = module.minRefreshMinutes ?? 1
    const max = module.maxRefreshMinutes ?? 1440
    if (Number.isNaN(value) || value < min || value > max) return module.defaultRefreshMinutes || 60
    return value
  }

  // ---- 后台读写 ----

  /**
   * 后台展示用的健康状态：缓存里的记账 + 两项派生值。getState 与 alertSnapshot 共用，
   * 保证后台卡片和提醒中心（utils/alerts.js）对「失败 / 凭证被拒」的判断永远一致。
   */
  #displayHealth(module, effective, cacheEntry) {
    const cachedChannelCount = cacheEntry.groups.reduce(
      (sum, group) => sum + (group?.dataList?.length || 0), 0)
    const health = {
      ...emptyHealth(),
      ...cacheEntry.health,
      // 频道数按手上实际有的缓存算，不信落盘的记账：cache:'memory' 的模块（咪咕、大连）
      // groups 不落盘、health 落盘，重启后列表是空的，记账里却还是上一轮的数，
      // 卡片就成了「失败 · 83 频道」配「目前没有抓到频道」（TG 群反馈截图）。
      channelCount: cachedChannelCount,
      // 失败状态下的 channelCount 描述的是仍在输出的上次成功缓存，不是本轮结果。
      // 显式告诉前端，避免卡片出现「失败 · 16 频道」却不解释链接为何还在。
      usingCachedChannels: ['failed', 'risk'].includes(cacheEntry.health.status)
        && cachedChannelCount > 0,
      // 刷新时的检查结果之外，播放时才发现凭证被拒的模块也要立刻反映到后台，不等下一轮刷新
      credentialRejected: (cacheEntry.health.credentialConfigKey === credentialConfigKey(effective)
        ? cacheEntry.health.credentialRejected : '') || liveCredentialRejected(module, effective),
    }
    delete health.credentialConfigKey
    return health
  }

  /**
   * 提醒中心用的轻量快照（utils/alerts.js 每分钟读一次）。只读内存里已经记下的结论，
   * **不联网、不触发任何检查**——央视频「读账号」要开浏览器页，那是它自己保活的事。
   * configKey 是生效配置的截断摘要，只给服务端判断「凭证换过了」，不回传前端。
   */
  alertSnapshot() {
    return {
      corrupt: this.corrupt ? { message: this.corrupt.message } : null,
      modules: listModules().map(module => {
        const effective = this.effectiveConfig(module)
        const health = this.#displayHealth(module, effective, this.#cacheEntry(module.id))
        return {
          id: module.id,
          name: module.name,
          category: module.category || 'standard',
          enabled: this.isModuleEnabled(module),
          configKey: credentialConfigKey(effective),
          health: {
            status: health.status,
            lastError: health.lastError,
            lastAttemptAt: health.lastAttemptAt,
            consecutiveFailures: health.consecutiveFailures,
            channelCount: health.channelCount,
            usingCachedChannels: health.usingCachedChannels,
            credentialRejected: health.credentialRejected,
          },
        }
      }),
    }
  }

  getState() {
    const modules = listModules().map(module => {
      const entry = this.#entry(module.id)
      const cacheEntry = this.#cacheEntry(module.id)
      const effective = this.effectiveConfig(module)
      const health = this.#displayHealth(module, effective, cacheEntry)
      const channelGroups = cacheEntry.groups.map(group => moduleChannelGroup(module, group))
        .filter(group => group.channels.length)
      const enabled = this.isModuleEnabled(module)
      const { config, secretsSet, secretHints } = redactConfig(module, effective)
      // 值来自环境变量而非后台时要让用户知道，否则会遇到「后台看着是空的、
      // 但确实在生效」这种没有任何线索的状态
      const envProvided = {}
      for (const field of module.configSchema || []) {
        // 稀疏存储后「没配过」= 该 key 不存在，不用再靠真值判断（布尔 false 会被误判）
        if (field.env && (field.hidden || entry.config[field.key] === undefined) && process.env[field.env]) {
          envProvided[field.key] = field.env
        }
      }
      return {
        id: module.id,
        name: module.name,
        description: module.description || '',
        // 源管理据此分区；老模块不声明时归入免账号的普通模块。
        category: module.category || 'standard',
        // 源管理把同一地区的模块收进一个面板（见 registry.js 的 region）
        region: moduleRegion(module),
        // 专题面板（国际、直播中国…）排在各省面板前面，后台据此区分
        regionIsArea: REGION_NAMES.has(moduleRegion(module)),
        // 市县台：「批量开关」里单独成一节（registry.js 的 county），卡片仍在本省面板
        county: module.county === true,
        // 后台据此在卡片里多渲染一块辅助 UI（具体 markup 在 admin.html）
        helper: module.helper || '',
        // 助手挂在哪一段（不声明就渲染在表单最上面，咪咕就是这样）
        helperSection: module.helperSection || '',
        enabled,
        // 开关代理到别处（如咪咕代理到 config.js 的 enableMigu）时告诉前端。
        // 现在两边都能改，所以不再是「只读」，只是多一条「也可用环境变量控制」的说明。
        enabledProxied: typeof module.enabledGetter === 'function',
        enabledEnv: module.enabledEnv || '',
        // 打开前要用户确认的一句话（registry.js 的 enableNotice），卡片开关和批量开关都用
        enableNotice: module.enableNotice || '',
        // 'proxy' = 这个模块的出站都走后台「网络代理」（registry.js 的 outbound），卡片上标「走代理」
        outbound: module.outbound || '',
        // 卡片上的「占上行」：缓存里多少个频道的视频经服务器转发（见 mediaForwardingOf）
        mediaForwarding: mediaForwardingOf(module, effective, cacheEntry.groups),
        configSavedNotice: module.configSavedNotice || '',
        configSchema: module.configSchema || [],
        config,
        secretsSet,
        secretHints,
        envProvided,
        refreshMinutes: this.refreshMinutesOf(module),
        defaultRefreshMinutes: module.defaultRefreshMinutes || 60,
        minRefreshMinutes: module.minRefreshMinutes ?? 1,
        maxRefreshMinutes: module.maxRefreshMinutes ?? 1440,
        refreshConfigurable: module.refreshConfigurable !== false,
        refreshDescription: module.refreshDescription || '',
        health: module.hasOfficialRadio
          ? { ...health, channelCount: channelGroups.reduce((n, group) => n + group.channels.length, 0) } : health,
        // 频道在播放列表里的来源标记（xt:<id>，咪咕是 migu）：后台据此把下面名单里的
        // 频道名对到播放列表里的那个频道，点开看只读详情
        sourceId: module.sourceId || sourceIdOf(module.id),
        channelGroups,
      }
    })
    return {
      // 不再有「抓取模块总开关」这一层：每个模块的开关就是唯一真相。
      // 历史上这里回传过 enableExtractors，前端据此画一个顶在卡片上方的总开关；
      // 它管不到走 enabledGetter 的咪咕，还会覆盖卡片自身的明确选择。见迁移注释。
      corrupt: this.corrupt,
      modules,
    }
  }

  setModuleEnabled(id, on) {
    const module = getModule(id)
    if (!module) throw new Error(`未知的抓取模块: ${id}`)
    // 代理开关模块（咪咕）的开关落在 system-config.json，extractors.json 根本没被
    // 改动，不写盘。corrupt 期间照常写会误抛「已拒绝写入」——而开关实际已翻转
    // 生效，前端还会因此跳过播放列表重生成，报错与真实状态自相矛盾。
    if (typeof module.enabledSetter === 'function') {
      this.#setModuleEnabledValue(module, on)
      return this.getState()
    }
    const entry = this.#entry(module.id)
    const prev = entry.enabled
    this.#setModuleEnabledValue(module, on)
    try {
      this.#saveConfig()
    } catch (error) {
      // 写盘被拒（配置文件损坏）：内存回滚，保证「接口报失败 ⇒ 开关没变」——
      // 否则开关在内存里已翻转并即刻影响抓取，重启后又弹回，与报错自相矛盾。
      if (prev === undefined) delete entry.enabled
      else entry.enabled = prev
      throw error
    }
    return this.getState()
  }

  /**
   * 批量开关：一次改多张卡片各自的开关（issue #189「只想留央视频、凤凰、咪咕」）。
   *
   * 写的仍是每张卡片自己的 enabled，**不是**另起一份白名单 / 环境变量。那等于把刚退休的
   * 部署级总开关请回来——它会静默压过卡片上的明确选择，界面上还管不到咪咕（见
   * #migrateMasterSwitch）。批量只是「替用户连点几十下」，点完每张卡片照旧是唯一真相，
   * 之后单独点开某一个立刻生效。
   *
   * 与 setModuleEnabled 同一约定「接口报失败 ⇒ 开关没变」，整批要么全变、要么全不变：
   *   1. 先整份校验（id 都认识、值都是严格布尔），任何一项不过就什么都不动——批量一次
   *      动几十个模块，'false' 字符串被当真值放过去的后果是整片打开；
   *   2. 非代理模块在内存里改完只写一次盘；写盘被拒（配置损坏）就逐项精确回滚，
   *      没点过的（原先没有 enabled 键）回滚成删键，不能落成 true/false；
   *   3. 写盘成功后才调代理模块（咪咕）的 setter——它写的是 system-config.json，撤不回
   *      的动作放最后。setter 失败就撤回前面的非代理改动并尽力重新落盘，已经调过的
   *      setter 也尽力翻回去。
   * 只写与当前生效值不同的项：没点过、默认开的模块请求开时仍然不落 enabled（稀疏存储，
   * 见 #entry），以后改它的 defaultEnabled 存量用户跟得上。一个非代理模块都没变时不碰
   * extractors.json——配置损坏不该挡住只动咪咕的批量，与单开关对代理模块的处理一致。
   *
   * @param changes { [模块 id]: true/false }
   */
  setModulesEnabled(changes) {
    if (!isPlainObject(changes)) throw new Error('批量开关要传「模块 id → true/false」的对象')
    const plan = []
    for (const [id, on] of Object.entries(changes)) {
      const module = getModule(id)
      if (!module) throw new Error(`未知的抓取模块: ${id}`)
      if (typeof on !== 'boolean') throw new Error(`${module.name} 的开关值要是 true / false`)
      if (this.isModuleEnabled(module) === on) continue
      // 只读代理（有 getter 没 setter）的模块单开关也改不了，放到这里先拦，免得改到一半才抛
      if (typeof module.enabledSetter !== 'function' && typeof module.enabledGetter === 'function') {
        throw new Error(`${module.name} 的开关在「系统配置」页，不在这里`)
      }
      plan.push({ module, on })
    }

    const proxied = plan.filter(({ module }) => typeof module.enabledSetter === 'function')
    const local = plan
      .filter(({ module }) => typeof module.enabledSetter !== 'function')
      .map(({ module, on }) => {
        const entry = this.#entry(module.id)
        return { module, on, entry, prev: entry.enabled }
      })
    const rollbackLocal = () => {
      for (const { entry, prev } of local) {
        if (prev === undefined) delete entry.enabled
        else entry.enabled = prev
      }
    }

    if (local.length) {
      for (const { module, on } of local) this.#setModuleEnabledValue(module, on)
      try {
        this.#saveConfig()
      } catch (error) {
        rollbackLocal()
        throw error
      }
    }

    const applied = []
    try {
      for (const { module, on } of proxied) {
        this.#setModuleEnabledValue(module, on)
        applied.push({ module, on })
      }
    } catch (error) {
      rollbackLocal()
      if (local.length) {
        try {
          this.#saveConfig()
        } catch (saveError) {
          // 内存已回滚、磁盘还是新值：重启前一切照旧，重启后这批非代理开关会以新值出现。
          // 写不回去多半是磁盘出了问题，报出来让人看日志，比静默吞掉强。
          printRed(`批量开关回滚写盘失败（内存已撤回，磁盘上仍是新值，重启后会生效）：${saveError.message}`)
        }
      }
      for (const { module, on } of applied.reverse()) {
        try {
          this.#setModuleEnabledValue(module, !on)
        } catch (revertError) {
          printRed(`批量开关回滚 ${module.name} 失败：${revertError.message}`)
        }
      }
      throw error
    }
    return this.getState()
  }

  updateModuleConfig(id, fields, { refreshMinutes } = {}) {
    const module = getModule(id)
    if (!module) throw new Error(`未知的抓取模块: ${id}`)
    const entry = this.#entry(id)
    const { ok, config, errors } = validateConfig(module, fields, entry.config)
    if (!ok) {
      const error = new Error(errors.map(e => e.message).join('；'))
      error.fieldErrors = errors
      throw error
    }
    // 所有可能失败的校验都要在动内存**之前**做完——否则接口报了失败、新配置却已
    // 在内存生效（抓取立刻用上、getState 也回传它），用户以为没存上，实际重启前
    // 一直在用，重启后又无声回滚，手填的凭据就这样丢了。
    let refreshValue
    if (refreshMinutes !== undefined) {
      if (module.refreshConfigurable === false) {
        throw new Error(`${module.name} 的刷新策略由模块自动管理，无需手动设置`)
      }
      refreshValue = parseInt(refreshMinutes, 10)
      const min = module.minRefreshMinutes ?? 1
      const max = module.maxRefreshMinutes ?? 1440
      if (Number.isNaN(refreshValue) || refreshValue < min || refreshValue > max) {
        throw new Error(`刷新间隔要在 ${min}~${max} 分钟之间`)
      }
    }
    const localGroups = module.groupsFromConfig?.(config)
    const prevConfig = entry.config
    const prevRefresh = entry.refreshMinutes
    entry.config = config
    if (refreshValue !== undefined) entry.refreshMinutes = refreshValue
    try {
      this.#saveConfig()
    } catch (error) {
      // 写盘被拒（配置文件损坏）：内存回滚，保证「接口报失败 ⇒ 配置没变」
      entry.config = prevConfig
      if (prevRefresh === undefined) delete entry.refreshMinutes
      else entry.refreshMinutes = prevRefresh
      throw error
    }
    // 配置代数 +1：作废在飞的旧配置抓取轮（#runOne 不再复用它，它的记账也不再
    // 冻结下面那个「立刻重抓」信号）。
    this.configGen.set(id, (this.configGen.get(id) || 0) + 1)
    // 配置可能影响播放地址的解析结果（画质、编码等），不清缓存的话三小时内
    // 继续下发旧参数的流——issue #60 就是这么来的。后台「源模块」页保存走的
    // 正是这条路，而 clearUrlCache 的另外两个调用点都覆盖不到它。
    if (typeof module.clearResolveCache === 'function') module.clearResolveCache({ reason: 'config', previousConfig: prevConfig, config })
    // 配置变了，上一轮的结果不再代表当前配置——清掉「已成功过」的时间戳，
    // 让下一轮 tick 立刻重抓，而不是等到原定的刷新点。
    const cacheEntry = this.#cacheEntry(id)
    cacheEntry.health.lastSuccessAt = null
    cacheEntry.health.nextRetryAt = null
    cacheEntry.health.consecutiveFailures = 0
    // 凭证可能刚换过：旧结论作废，紧接着那轮重抓会重新检查
    cacheEntry.health.credentialRejected = ''
    if (localGroups) this.#recordSuccess(id, normalizeGroups(localGroups), {})
    this.#saveCache()
    return this.getState()
  }

  // ---- 抓取 ----

  #needsRefresh(module, now) {
    const health = this.#cacheEntry(module.id).health
    if (health.consecutiveFailures > 0 && health.nextRetryAt) return now >= health.nextRetryAt
    if (!health.lastSuccessAt) return true
    return now - health.lastSuccessAt >= this.refreshMinutesOf(module) * 60 * 1000
  }

  /**
   * 记账。健康状态是显式结构，不靠把 lastUpdated 往回拨来编码退避——
   * 那样 UI 上的「上次更新」既不是上次成功也不是上次尝试，谁也看不懂。
   *
   * @returns {boolean} 频道表是否和上一轮不同。5 分钟 tick 据此决定要不要重新生成播放列表
   *   （issue #222）：延迟解析的模块（广西、河南……）每轮抓回来的只是固定的 deferredRef，
   *   播放参数进的是解析缓存，播放列表本身一字不变——重写一遍纯属白干，还刷五十多行日志。
   */
  #recordSuccess(id, groups, meta, configKey = '') {
    const entry = this.#cacheEntry(id)
    const catalogVersion = getModule(id)?.catalogVersion
    const count = groups.reduce((sum, group) => sum + (group.dataList?.length || 0), 0)
    const changed = JSON.stringify(entry.groups) !== JSON.stringify(groups)
    entry.groups = groups
    entry.fetchedAt = Date.now()
    if (catalogVersion != null) entry.catalogVersion = catalogVersion
    else delete entry.catalogVersion
    // 只沿用同一份配置查出来的结论；凭证换过（哪怕没经后台保存）就不算数
    const previousRejected = entry.health?.credentialConfigKey === configKey ? (entry.health?.credentialRejected || '') : ''
    entry.health = {
      ...emptyHealth(),
      status: count > 0 ? 'ok' : 'empty',
      lastAttemptAt: entry.fetchedAt,
      lastSuccessAt: entry.fetchedAt,
      channelCount: count,
      skippedCount: meta?.skipped?.length || 0,
      warnings: (meta?.warnings || []).slice(0, 5),
      // 这轮凭证没查成（超时、502）不等于没问题：沿用上一轮的结论，免得提醒时有时无
      credentialRejected: meta?.credentialRejected === undefined
        ? previousRejected
        : String(meta.credentialRejected || '').slice(0, 300),
      credentialConfigKey: configKey,
    }
    return changed
  }

  #recordFailure(id, error) {
    const entry = this.#cacheEntry(id)
    const health = entry.health
    const failures = (health.consecutiveFailures || 0) + 1
    const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (failures - 1))
    const now = Date.now()
    entry.health = {
      ...health,
      status: error?.name === 'RiskControlError' ? 'risk' : 'failed',
      lastAttemptAt: now,
      // lastSuccessAt 保持不动——它只表示上次成功
      lastError: String(error?.message || error).slice(0, 300),
      consecutiveFailures: failures,
      nextRetryAt: now + backoff,
    }
    // groups 保留上一轮的结果：抓取失败不该让频道从播放列表里消失。
    // 全局的 0 频道守卫只看总数，咪咕正常时它不会为「某个模块挂了」触发。
  }

  /**
   * 冷缓存兜底：启用了但一条缓存都没有的模块，现抓一次。
   *
   * cache:'memory' 的模块（咪咕）重启后缓存是空的，而 regenerateOnly 那轮不会
   * 触发抓取——不兜底的话，重启后第一次「仅重新生成播放列表」会把它的频道全丢了。
   * 这与收编前 channelMerger 里「缓存未初始化，执行完整更新」的降级是同一语义。
   */
  async ensureWarm() {
    if (!this.loaded) this.load()
    const cold = listModules().filter(module => {
      const cacheEntry = this.#cacheEntry(module.id)
      const catalogStale = module.catalogVersion != null
        && cacheEntry.catalogVersion !== module.catalogVersion
      return this.isModuleEnabled(module)
        && (cacheEntry.groups.length === 0 || catalogStale)
        // 本进程没抓过才兜底。抓过之后即便结果是 0 条（比如 B 站房间全没开播），
        // 也不再反复重抓——那是合法的空，不是冷缓存。
        && !this.attempted.has(module.id)
    })
    if (!cold.length) return { updated: false, results: [] }
    printYellow(`抓取模块缓存待预热，现抓一次：${cold.map(m => m.name).join('、')}`)
    const results = []
    for (const module of cold) results.push(await this.#runOne(module))
    this.#saveCache()
    return { updated: results.some(r => r.success), results }
  }

  /**
   * 跑一轮。
   * @param {object} options
   *   autoOnly    只跑到点该刷新的（周期 tick 用）
   *   forceAll    忽略节流全跑（后台「立即刷新」用）
   *   onlyId      只跑某一个模块
   * @returns {{updated: boolean, results: Array}}
   */
  async updateAll({ autoOnly = false, forceAll = false, onlyId = null } = {}) {
    if (!this.loaded) this.load()

    // 总开关在抓取入口也要判（外部源那边只在输出处判，后台按钮绕过了守卫，
    // 功能被全局关掉时照样会联网）——判定在 isModuleEnabled 里，因为代理
    // 开关的模块要绕过它。全部模块都被挡住时给一句明确的说明。
    const targets = listModules().filter(module => {
      if (onlyId && module.id !== onlyId) return false
      if (!this.isModuleEnabled(module)) return false
      if (forceAll || onlyId) return true
      if (autoOnly) return this.#needsRefresh(module, Date.now())
      return true
    })

    if (!targets.length) return { updated: false, results: [] }

    const results = []
    let updated = false

    // 新部署的首次更新：把进度报给后台空白页上那一行（utils/startupProgress.js）。
    // 只有首次更新期间的第一轮整体抓取才记，单模块刷新和之后的各轮都不碰。
    const startup = onlyId ? null : getStartupProgress()
    const reportStartup = !!startup?.beginRound(targets.length)

    let cursor = 0
    const runners = Array.from({ length: Math.min(MODULE_CONCURRENCY, targets.length) }, async () => {
      while (cursor < targets.length) {
        const module = targets[cursor++]
        const outcome = await this.#runOne(module)
        if (outcome.success) updated = true
        results.push(outcome)
        if (reportStartup) {
          startup.record(outcome.success, outcome.success ? this.#cacheEntry(module.id).health.channelCount : 0, outcome.message)
        }
      }
    })
    await Promise.all(runners)

    this.#saveCache()
    return { updated, results }
  }

  async #runOne(module) {
    // 同一模块的抓取全进程串一份：5 分钟 tick、启动抓取、后台「立即刷新」
    // （fire-and-forget、还可能被连点）互不知情，撞在一起就是对同一平台的瞬时
    // 并发翻倍——B 站为防 -352 风控特意把模块内并发压到 3 路，两轮并行等于 6 路，
    // 且两轮的 recordSuccess/recordFailure 会互相覆盖健康状态。
    const gen = this.configGen.get(module.id) || 0
    const existing = this.inFlight.get(module.id)
    // 在飞且配置没变过：直接复用同一份。
    if (existing && existing.gen === gen) return existing.promise
    // 在飞但配置已变（「保存配置 → 立即刷新」的典型时序）：不能复用——那轮抓的
    // 是旧配置；也不能并行另起——对平台并发还是翻倍。等旧轮结束后串行补跑一轮。
    const promise = existing
      ? existing.promise.then(() => this.#runOneInner(module), () => this.#runOneInner(module))
      : this.#runOneInner(module)
    const record = { gen, promise }
    this.inFlight.set(module.id, record)
    try {
      return await promise
    } finally {
      // 只清自己那份：补跑轮登记的 record 可能已经替换了旧的
      if (this.inFlight.get(module.id) === record) this.inFlight.delete(module.id)
    }
  }

  async #runOneInner(module) {
    const genAtStart = this.configGen.get(module.id) || 0
    this.attempted.add(module.id)
    const config = this.effectiveConfig(module)
    printBlue(`抓取模块 ${module.name} 更新中...`)
    try {
      const payload = await withTimeout(
        module.fetch(config, { timeoutMs: 10000, isEnabled: () => this.isModuleEnabled(module) }),
        MODULE_TIMEOUT_MS,
        `${module.name} 超过 ${MODULE_TIMEOUT_MS / 1000}s 未返回`,
      )
      const groups = normalizeGroups(payload?.groups)
      const changed = this.#recordSuccess(module.id, groups, payload?.meta, credentialConfigKey(config))
      const health = this.#cacheEntry(module.id).health
      const note = health.skippedCount ? `，跳过 ${health.skippedCount}` : ''
      printGreen(`抓取模块 ${module.name}：${health.channelCount} 个频道${note}${changed ? '' : '（频道表无变化）'}`)
      return { id: module.id, name: module.name, success: true, changed, message: `${health.channelCount} 个频道${note}` }
    } catch (error) {
      this.#recordFailure(module.id, error)
      const kept = this.#cacheEntry(module.id).groups.length
      printRed(`抓取模块 ${module.name} 失败：${error.message}${kept ? '（沿用上一轮结果）' : ''}`)
      return { id: module.id, name: module.name, success: false, message: error.message }
    } finally {
      // 本轮开跑后配置又变了：把 updateModuleConfig 置下的「立刻重抓」信号
      // （lastSuccessAt=null）还原——上面的记账整份重建了 health，会把它抹掉；
      // 抹掉的话新配置要等满整个刷新周期（B 站 45 分钟、咪咕 6 小时）才生效。
      // 凭证结论同理：那是按旧配置查的，updateModuleConfig 已作废，别让它写回来冤枉新凭证。
      if ((this.configGen.get(module.id) || 0) !== genAtStart) {
        this.#cacheEntry(module.id).health.lastSuccessAt = null
        this.#cacheEntry(module.id).health.credentialRejected = ''
      }
    }
  }

  // ---- 输出 ----

  /**
   * 供 channelMerger 合并的频道分组。形状与 externalSources / builtInSources
   * 的 getValidChannels() 同构。
   *
   * 注意读的是缓存而不是现抓：抓取失败时要沿用上一轮结果，否则频道会静默
   * 从播放列表里消失，而全局的 0 频道守卫只看总数、护不住单个模块。
   */
  getValidChannels() {
    if (!this.loaded) this.load()
    // 总开关的判定下沉到 isModuleEnabled——代理开关的模块（咪咕）要绕过它
    const groupMap = new Map()
    // 补充频道（channel.supplement，如咪咕并进「上海」的上海新闻综合）等所有模块排完再追加：
    // 咪咕在注册表里排第一，照常插入会抢到组内源1，还会让它先建的分组挤到地方台最前。
    const supplements = []
    for (const module of listModules()) {
      if (!this.isModuleEnabled(module)) continue
      // 模块可以自己声明 sourceId。收编既有源时必须这样——比如咪咕的归属在
      // 老用户的「按配置档禁用源」配置里存的是字面量 'migu'，改成 'xt:migu'
      // 会让那些设置一次性失配。
      const sourceId = module.sourceId || sourceIdOf(module.id)
      const config = this.effectiveConfig(module)
      for (const group of this.#cacheEntry(module.id).groups) {
        // 模块更名分组后，抓取失败会继续沿用旧磁盘缓存。输出时先做别名
        // 迁移，避免用户必须等平台下一次成功才能看到新分组名。
        const cachedName = group?.name || module.name
        const preserveName = (module.preserveGroupSuffixes || [])
          .some(suffix => cachedName.endsWith(suffix))
        const name = preserveName
          ? cachedName
          : module.outputGroupName || cachedName
        const channels = listedModuleChannels(module, group)
        // 只装着补充频道的分组不在这里建，免得分组位置由补充频道决定
        const onlySupplements = channels.length > 0 && channels.every(channel => channel?.supplement === true)
        if (!onlySupplements && !groupMap.has(name)) groupMap.set(name, { name, dataList: [] })
        for (const channel of channels) {
          if (!channel?.name) continue
          // 平台级 HLS 模式在输出时覆盖频道缓存，既避免每条频道重复声明，
          // 也让平台防盗链规则变化后能立即修正旧磁盘缓存，无需等待下一轮抓取。
          const hlsMode = channelHlsModeOf(module, config)
          const hlsRouting = hlsMode === 'proxy'
            ? { proxyHls: true, relayHls: false }
            : hlsMode === 'relay'
              ? { proxyHls: false, relayHls: true }
              : {}
          const entry = {
            ...channel,
            ...hlsRouting,
            // 纯直播模块（capabilities.catchup: false）的频道一律不继承订阅头的咪咕回看模板：
            // 频道自己没写回看模式就补 catchup:'none'。和上面的 HLS 模式一样在输出时覆盖，
            // 升级前抓下的磁盘缓存里没有这个字段，不补要等各模块下一轮抓取（最长 6 小时）才生效
            ...(module.capabilities?.catchup === false && !channel.catchup ? { catchup: 'none' } : {}),
            groupTitle: name,
            opts: sanitizeOpts(channel.opts),
            sourceId,
            // 延迟解析模块（capabilities.resolve）产出 deferredRef 而不是 url，
            // 写盘时落成 ${replace}/<ref>、播放请求到达时才算真实地址。
            // ref 必须是**单个路径段**：buildChannelId 用 /^\$\{replace\}\/([^/?#]+)/
            // 取频道主键，多段会正则失配、让老用户的「我的频道」配置全部作废。
            ...(channel.deferredRef != null ? { deferredRef: String(channel.deferredRef) } : {}),
            // updateData 靠 source 判定写盘分支；模块频道必须有自己的类别，
            // 不能靠「有没有 url」被推断成外部源——那样会被外部源的
            // includeInPlaylists 开关连坐，用户会以为模块坏了。
            source: 'extractor',
          }
          if (channel.supplement === true) supplements.push({ name, entry })
          else groupMap.get(name).dataList.push(entry)
        }
      }
    }
    for (const { name, entry } of supplements) {
      if (!groupMap.has(name)) groupMap.set(name, { name, dataList: [] })
      const list = groupMap.get(name).dataList
      // 补充频道紧跟同台官方频道（同台已有备用线路时排在它们后面）：同台按 sameAs 认（咪咕与地方官方
      // 同台、台名不同的备用线路），没标 sameAs 的按台名完全相同认。组里没有同台的就照常排组尾
      const sameStation = entry.sameAs || entry.name
      const anchor = list.findLastIndex(channel => channel.name === sameStation || channel.sameAs === sameStation)
      if (anchor >= 0) list.splice(anchor + 1, 0, entry)
      else list.push(entry)
    }
    // 打头频道（channel.leading，如市县台并进「山东-淄博」的淄博新闻综合）排到组内最前：
    // 地市分组由区县台模块先建好（定地市顺序），市台却来自后面的模块，照常追加会落到组尾
    for (const group of groupMap.values()) {
      if (group.dataList.some(channel => channel.leading === true)) {
        group.dataList = [
          ...group.dataList.filter(channel => channel.leading === true),
          ...group.dataList.filter(channel => channel.leading !== true),
        ]
      }
    }
    return [...groupMap.values()]
  }

  /**
   * 声明了 critical、已启用、但本轮一条频道都没有的模块。
   *
   * 用于 updateData 的写盘守卫：这类模块拿不到频道时，宁可保留上一份播放列表
   * 也不要覆盖。全局的「总频道数为 0」守卫护不住它——外部源随便几十条就能把
   * 总数撑起来，而用户会看到咪咕频道整批消失且日志里只有一行「咪咕 0 个」。
   *
   * 返回 `{ id, name, sourceId }` 而不是光给名字：守卫还要拿 sourceId 去现有播放列表里
   * 查「这个源的频道到底在不在里面」，不在就没什么可保的，该照常生成（见
   * updateData 的 preservableShortfall）。
   */
  criticalShortfall() {
    if (!this.loaded) this.load()
    const groups = this.getValidChannels()
    return listModules()
      .filter(module => module.capabilities?.critical && this.isModuleEnabled(module))
      .map(module => ({ id: module.id, name: module.name, sourceId: module.sourceId || sourceIdOf(module.id) }))
      .filter(module => !groups.some(group => group.dataList.some(ch => ch.sourceId === module.sourceId)))
  }

  /**
   * 后台「按配置档禁用源」矩阵要枚举的源。
   *
   * 刻意**不**按 isModuleEnabled 过滤：这份清单是「配置档 ↔ 源」的绑定用的，
   * 与模块此刻开没开无关——关掉的模块不出频道，但绑定行要留在矩阵里，
   * 开回来才不用重设（app.js /api/source-profiles 的注释是同一句话）。
   * category / county 给配置档的「选源」弹窗按源管理的分类分节；enabled 只用来在那里标「未开启」。
   */
  listSourceIds() {
    return listModules()
      .map(module => ({
        id: module.sourceId || sourceIdOf(module.id),
        name: module.name,
        type: 'extractor',
        category: module.category || 'standard',
        county: module.county === true,
        enabled: this.isModuleEnabled(module),
      }))
  }
}

/**
 * 把老版本写下的「全量 key」配置就地归一成稀疏形态。
 *
 * 改成稀疏存储之前，validateConfig 会给 schema 里每个 key 都补上值，于是磁盘上
 * 存着 `sessdata: ""` 这种「配过但是空」的条目。老代码的 env 兜底用真值判断，
 * 空串会正常回落到 env；新代码用「键存不存在」判断，空串会被当成「配过」——
 * 设了 mbiliSessdata 又在后台存过一次配置的用户，env 会突然失效。
 *
 * 这里只丢掉 text/secret 的空串：新 writer 从不写空串，所以空串必定来自老版本，
 * 丢掉它精确还原了老行为。boolean/int 不动——它们在老版本里本来就没有可用的
 * env 兜底，保留成「配过」正是维持现状。
 */
function normalizeLegacyConfig(module, config) {
  if (!module) return
  for (const field of module.configSchema || []) {
    const type = field.type || 'text'
    if (type !== 'text' && type !== 'select' && type !== 'multiselect') continue
    if (config[field.key] === '') delete config[field.key]
  }
}

/** 分组结构兜底：模块返回畸形数据不能把整轮合并搞崩。 */
function normalizeGroups(groups) {
  if (!Array.isArray(groups)) return []
  return groups
    .filter(group => isPlainObject(group) && group.name && Array.isArray(group.dataList))
    .map(group => ({ name: String(group.name), dataList: group.dataList.filter(isPlainObject) }))
}

function withTimeout(promise, ms, message) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
  ])
}

/**
 * 按模块 id 取生效配置。给路由层用——app.js 与 appUtils.js 需要咪咕账号做
 * 「地址里没带账号段时的默认值」，而那时还不知道请求属于哪个模块。
 *
 * 纯内存计算，不碰磁盘；模块不存在时返回空对象，调用方按缺省处理即可。
 */
export function getModuleConfig(id) {
  const module = getModule(id)
  if (!module) return {}
  try {
    return getExtractorManager().effectiveConfig(module)
  } catch {
    return {}
  }
}

// 懒初始化：import 时不碰磁盘，测试可以自己 new 一个不落盘的实例。
// 外部源那个单例在 import 阶段就同步读写磁盘，任何 import 它的测试都会碰盘。
let singleton = null

export function getExtractorManager() {
  if (!singleton) {
    singleton = new ExtractorManager()
    // 拆分模块的迁移要改各配置档的按源停用（见 #migrateSplitModules）；只有真实运行的这一份挂上
    singleton.profileStore = { listProfiles, readConfig, saveConfig }
    singleton.load()
  }
  return singleton
}

export { ExtractorManager, emptyHealth, normalizeGroups, CONFIG_FILE, CACHE_FILE }
