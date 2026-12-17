import { readFileSync, existsSync } from "node:fs"
import { writeJsonFileSync } from "./fileUtil.js"
import { dataPath } from "./paths.js"
import { enableBuiltInSources } from "../config.js"
import { printBlue, printGreen, printYellow, printRed } from "./colorOut.js"
import { extractM3u8FromWeb, validateM3u8 } from "./webSourceExtractor.js"
import { decodeM3u8FromWeb } from "./playerPageSandbox.js"
import { FailureBackoff } from "./refreshBackoff.js"
import { editBuiltInSource, validateBuiltInLocalConfig } from './builtInSourceConfig.js'
import fetch from "node-fetch"

// 内置源配置的远程地址：运行时优先从此拉取（含 GitHub 镜像回退），让 webUrl 等配置「push 即更新」、无需重建镜像。
// 设为空字符串(mbuiltInSourcesUrl=)可关闭远程拉取，只用镜像内置的本地 built-in-sources.json（便于本地开发调试）。
const BUILT_IN_SOURCES_URL = process.env.mbuiltInSourcesUrl !== undefined
  ? process.env.mbuiltInSourcesUrl
  : 'https://raw.githubusercontent.com/akiralereal/iptv/refs/heads/main/built-in-sources.json'

// GitHub raw 镜像（与 externalSources.js 保持一致；国内直连 raw 失败时回退，多为给国内访问 GitHub 用的代理/CDN）
function toJsdelivr(url, base) {
  let u = url.replace('https://raw.githubusercontent.com/', base)
  if (u.includes('/refs/heads/')) u = u.replace('/refs/heads/', '@')
  else u = u.replace(/(\/gh\/[^/]+\/[^/]+)\//, '$1@')
  return u
}
const GITHUB_RAW_MIRRORS = [
  (url) => url, // 原始地址优先
  (url) => url.replace('https://raw.githubusercontent.com/', 'https://ghfast.top/https://raw.githubusercontent.com/'),
  (url) => url.replace('https://raw.githubusercontent.com/', 'https://gh-proxy.com/https://raw.githubusercontent.com/'),
  (url) => toJsdelivr(url, 'https://gcore.jsdelivr.net/gh/'),
  (url) => toJsdelivr(url, 'https://cdn.jsdelivr.net/gh/'),
]

// 一轮刷新里最多尝试几个抓取网址。抓一个地址就要起一次 Chromium（页面超时 30s），
// 远程配置塞十几个备用域名时不加限制会让单轮跑掉十几分钟，低配 NAS 上尤其难受。
// 可按源用 maxAttemptsPerRun 覆盖。
const DEFAULT_MAX_FETCH_ATTEMPTS = 3

/**
 * 源的抓取网址候选清单：webUrl（主地址）+ webUrls（备用地址数组），去重保序。
 *
 * webUrl 必须一直保留、且是第一顺位：远程配置会被**线上跑着的旧版本**拉走，旧版只认
 * source.webUrl；只写 webUrls 会让老镜像抓 undefined。所以「换主站」= 改 webUrl，
 * 「加备胎」= 往 webUrls 里追加。
 */
export function getWebUrlCandidates(source) {
  const list = []
  const push = (value) => {
    if (typeof value !== 'string') return
    const url = value.trim()
    if (!/^https?:\/\//i.test(url)) return
    if (!list.includes(url)) list.push(url)
  }
  push(source?.webUrl)
  if (Array.isArray(source?.webUrls)) source.webUrls.forEach(push)
  return list
}

/**
 * 本轮的尝试顺序：上次抓成功的地址排最前（它多半还活着，省掉前面几个死站各一次
 * Chromium 启动），其余按配置顺序；再按 maxAttemptsPerRun 截断。
 * 整轮失败时只有缓存链接经校验确已失效才会被清掉、下轮回到配置顺序；链接仍可用则继续沿用，
 * 下轮也仍优先重试它（见 dropCacheUnlessStillValid）。
 */
export function orderWebUrlCandidates(candidates, lastUsedUrl, maxAttempts = DEFAULT_MAX_FETCH_ATTEMPTS) {
  const ordered = candidates.includes(lastUsedUrl)
    ? [lastUsedUrl, ...candidates.filter(u => u !== lastUsedUrl)]
    : [...candidates]
  const limit = Math.max(1, Number(maxAttempts) || DEFAULT_MAX_FETCH_ATTEMPTS)
  return ordered.slice(0, limit)
}

/**
 * 远程配置更新后，某个 fetch 源的抓取缓存还能不能继续用。
 * 判据是「缓存里那条链接是从哪个地址抓来的，那个地址还在不在新清单里」——
 * 只是给清单**追加备用地址**时不该白白重抓，而主地址被换掉/移除时必须重抓。
 * 老缓存没记 webUrl（升级前写的）时退回比对主地址。
 */
export function shouldInvalidateFetchCache(oldSource, newSource, cacheEntry) {
  if (!cacheEntry) return false
  const newList = getWebUrlCandidates(newSource)
  if (newList.length === 0) return true
  const usedUrl = cacheEntry.webUrl
  if (usedUrl) return !newList.includes(usedUrl)
  return getWebUrlCandidates(oldSource)[0] !== newList[0]
}

/**
 * 内置源管理器
 * 内置源特点：
 * 1. 打包在项目中，不可删除
 * 2. 用户可编辑；首次保存后以本地配置为准，网页抓取仍可自动更新播放地址
 * 3. 版本更新时可以添加新的内置源
 * 4. 支持直连和抓取两种模式
 */
class BuiltInSourceManager {
  constructor() {
    this.configPath = `${process.cwd()}/built-in-sources.json`       // 随镜像分发的只读配置（兜底），留在代码目录
    this.remoteConfigPath = dataPath('built-in-sources-remote.json') // 上次成功拉取的远程配置缓存，持久化到数据目录
    this.cachePath = dataPath('built-in-sources-cache.json')         // 运行时抓取缓存（m3u8），持久化到数据目录
    this.localConfigPath = dataPath('built-in-sources-local.json')
    this.configRevision = 0
    this.sources = { enabled: true, sources: [] }
    this.cache = {} // { sourceId: { m3u8Url, lastUpdate } }
    // 抓取失败的退避（内存态）。失败会清缓存，而「没缓存 = 需要刷新」会让一个当前
    // 抓不到的源在每个 5 分钟 tick 都起一次 Chromium 重抓（用户日志里纬来体育即如此）
    this.backoff = new FailureBackoff()
    this.fetching = false // 一轮抓取进行中（防重入，见 updateFetchSources）
    this.remoteCheckedAt = 0 // 抓取模块上次触发远程拉取的时间（见 moduleSiteConfig）
    this.loadConfig()
    this.loadCache()
  }

  /**
   * 加载内置源配置
   * 远程开启时：优先用上次成功拉取的「远程缓存」(含最新 webUrl)，没有/损坏则回退镜像内置的本地配置。
   * 远程关闭(mbuiltInSourcesUrl=)时：只用镜像内置的本地配置（便于本地开发调试）。
   */
  loadConfig() {
    if (existsSync(this.localConfigPath)) {
      // 用户配置损坏时不回退到上游覆盖；保留文件并报告错误。
      const config = validateBuiltInLocalConfig(JSON.parse(readFileSync(this.localConfigPath, 'utf8')))
      this.invalidateChangedFetchCaches(config)
      this.sources = config
      this.configRevision++
      return
    }
    if (BUILT_IN_SOURCES_URL && this.applyConfigFromFile(this.remoteConfigPath, '远程缓存')) return
    this.applyConfigFromFile(this.configPath, '本地内置')
  }

  /**
   * 从指定文件读取并应用内置源配置，成功返回 true、失败返回 false（由调用方决定是否兜底）
   */
  applyConfigFromFile(path, label) {
    try {
      if (!existsSync(path)) return false
      const parsed = JSON.parse(readFileSync(path, 'utf-8'))
      if (!parsed || !Array.isArray(parsed.sources)) return false
      this.sources = parsed
      if (this.sources.enabled) {
        const enabledCount = this.sources.sources.filter(s => s.enabled).length
        const fetchCount = this.sources.sources.filter(s => s.mode === 'fetch').length
        printGreen(`加载内置源配置(${label}): ${enabledCount}/${this.sources.sources.length} 个启用 (${fetchCount} 个需要抓取)`)
      } else {
        printYellow(`内置源功能已禁用(${label})`)
      }
      return true
    } catch (error) {
      printYellow(`读取内置源配置失败(${label}): ${error.message}`)
      return false
    }
  }

  /**
   * 加载缓存
   */
  loadCache() {
    try {
      if (existsSync(this.cachePath)) {
        const content = readFileSync(this.cachePath, 'utf-8')
        this.cache = JSON.parse(content)
      }
    } catch (error) {
      printYellow(`加载内置源缓存失败: ${error.message}`)
      this.cache = {}
    }
  }

  /**
   * 保存缓存
   */
  saveCache() {
    try {
      writeJsonFileSync(this.cachePath, this.cache)
    } catch (error) {
      printRed(`保存内置源缓存失败: ${error.message}`)
    }
  }

  /**
   * 从远程拉取内置源配置（raw → GitHub 镜像回退）。
   * 成功且合法：更新内存配置 + 写入数据卷缓存（含 webUrl 变更则清抓取缓存重抓）。
   * 失败/非法：保持当前配置（本地内置或上次远程缓存兜底），绝不让 app 出错。
   * 这样 webUrl 等「push 即更新」、无需重建镜像；国内拉不到时退回本地配置，和纯本地一样稳。
   * @returns {Promise<boolean>} 生效的配置是否变了（调用方据此决定要不要重新生成播放列表）
   */
  async refreshRemoteConfig() {
    if (existsSync(this.localConfigPath)) { this.loadConfig(); return false }
    if (!BUILT_IN_SOURCES_URL) return false
    const text = await this.fetchRemoteText(BUILT_IN_SOURCES_URL)
    // 等待远程响应时可能刚保存了编辑，旧请求不能再覆盖本地配置。
    if (existsSync(this.localConfigPath)) { this.loadConfig(); return }
    if (!text) {
      printYellow("内置源远程配置拉取失败，沿用当前配置（本地/缓存兜底）")
      return false
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      printYellow("内置源远程配置非法 JSON，忽略本次")
      return false
    }
    if (!parsed || !Array.isArray(parsed.sources)) {
      printYellow("内置源远程配置结构异常（缺少 sources 数组），忽略本次")
      return false
    }
    // 和当前生效的配置一样就什么都不做：5 分钟拉一次，绝大多数时候没变，
    // 此前每次都写一遍缓存文件、再打一行「已更新」，日志里全是它（issue #222）
    if (JSON.stringify(parsed) === JSON.stringify(this.sources)) return false
    this.invalidateChangedFetchCaches(parsed) // webUrl 变了就清旧抓取缓存、强制重抓
    this.sources = parsed
    this.configRevision++
    try {
      writeJsonFileSync(this.remoteConfigPath, parsed)
    } catch (e) {
      printYellow(`内置源远程配置缓存写入失败: ${e.message}`)
    }
    const fetchCount = parsed.sources.filter(s => s.mode === 'fetch').length
    printGreen(`内置源远程配置已更新: ${parsed.sources.length} 个源（${fetchCount} 个需抓取）`)
    return true
  }

  /**
   * 抓取模块放在这份文件里的站点配置（如 WebSports 的域名池），改完 push 即生效。没有这一段时返回 null。
   * 内置源关闭时 runFetchSources 不拉远程，而模块开关和它无关，所以由模块按 maxAgeMs 自己触发。
   */
  async moduleSiteConfig(key, maxAgeMs) {
    if (Date.now() - this.remoteCheckedAt >= maxAgeMs) {
      this.remoteCheckedAt = Date.now()
      await this.refreshRemoteConfig()
    }
    return this.sources[key] ?? null
  }

  /**
   * 拉取远程文本：raw 地址走镜像回退（直连失败依次尝试镜像），任一通即返回；全失败返回 null
   */
  async fetchRemoteText(url) {
    const isRaw = url.includes('raw.githubusercontent.com')
    const candidates = isRaw ? GITHUB_RAW_MIRRORS.map(t => t(url)) : [url]
    for (const target of candidates) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 8000)
      try {
        const res = await fetch(target, { signal: ctrl.signal, headers: { 'User-Agent': 'iptv-builtin' } })
        if (res.ok) return await res.text()
      } catch {
        // 当前线路失败，尝试下一个镜像
      } finally {
        clearTimeout(timer)
      }
    }
    return null
  }

  /**
   * 远程配置里 fetch 源的抓取网址若已换掉，清其旧抓取缓存以便用新地址重抓。
   * 判据见 shouldInvalidateFetchCache：只往清单里追加备用地址不算变更、不重抓。
   */
  invalidateChangedFetchCaches(newConfig) {
    const oldById = {}
    for (const s of (this.sources.sources || [])) oldById[s.id] = s
    let changed = false
    for (const s of newConfig.sources) {
      if (s.mode !== 'fetch') continue
      const old = oldById[s.id]
      if (!old) continue
      if (shouldInvalidateFetchCache(old, s, this.cache[s.id])) {
        delete this.cache[s.id]
        changed = true
        printYellow(`内置源 ${s.name} 的抓取网址已变更，清除旧抓取缓存以重新抓取`)
      }
    }
    if (changed) this.saveCache()
  }

  /**
   * 依次尝试源的多个抓取网址，取第一个能抓到可用直播地址的结果。
   *
   * 单个站点被墙 / 换域名 / 挂掉是常态（纬来体育所在的 jrs 系尤其能换），所以这里
   * 允许配多个入口：顺序见 orderWebUrlCandidates（上次成功的优先），一个抓不到就换下一个。
   * 「抓到了」不等于「能播」——站还在但流停了也会抓出链接，故逐个 validateM3u8；
   * 某个地址抓到了但都没过校验，先留作兜底、继续试下一个，全都没过再用兜底
   * （与改造前「抓到什么用什么」保持一致，不会因为校验误判而倒退成没有频道）。
   *
   * 每个入口先走沙箱解析（playerPageSandbox.js：几秒钟、不起 Chromium，把页内解密脚本在 node:vm
   * 里跑一遍拿地址），拿到且校验通过即用；沙箱拿不到或校验不过才起浏览器嗅探。既省掉 NAS 上起一次
   * Chromium 的几百 MB 与十几秒，也绕开镜像里 Alpine Chromium 遇混淆脚本深递归即崩的问题（见
   * browserLauncher.platformArgs）。源可用 extractOptions.sandbox=false 关掉沙箱只走浏览器。
   *
   * @returns {Promise<{m3u8Url: string|null, webUrl: string|null, error?: string}>}
   */
  async extractWithFallback(source) {
    const candidates = getWebUrlCandidates(source)
    if (candidates.length === 0) {
      return { m3u8Url: null, webUrl: null, error: '未配置抓取网址（webUrl / webUrls）' }
    }
    const order = orderWebUrlCandidates(candidates, this.cache[source.id]?.webUrl, source.maxAttemptsPerRun)
    const multi = order.length > 1
    let fallback = null      // 抓到了但没过校验的兜底结果
    let lastError = ''

    for (let i = 0; i < order.length; i++) {
      const webUrl = order[i]
      if (multi) printBlue(`  [${i + 1}/${order.length}] 尝试抓取网址: ${webUrl}`)
      let links = []

      // 先沙箱：拿到且校验通过就不起浏览器
      if (source.extractOptions?.sandbox !== false) {
        const sandboxLinks = await decodeM3u8FromWeb(webUrl)
        for (const link of sandboxLinks) {
          if (await validateM3u8(link, { referer: webUrl })) {
            printGreen(`  沙箱解析到可用地址，无需起浏览器: ${link}`)
            return { m3u8Url: link, webUrl }
          }
        }
        if (sandboxLinks.length) {
          printYellow(`  沙箱解析到 ${sandboxLinks.length} 条链接但校验未通过，改用浏览器嗅探`)
          if (!fallback) fallback = { m3u8Url: [...sandboxLinks].sort((a, b) => b.length - a.length)[0], webUrl }
        }
      }

      try {
        const extracted = await extractM3u8FromWeb(webUrl, { ...(source.extractOptions || {}), returnAll: true })
        links = Array.isArray(extracted) ? extracted : extracted ? [extracted] : []
      } catch (error) {
        lastError = error.message
        printYellow(`  ${webUrl} 抓取异常: ${error.message}`)
        continue
      }

      if (links.length === 0) {
        lastError = '未找到m3u8链接'
        if (multi) printYellow(`  ${webUrl} 未找到 m3u8，换下一个地址`)
        continue
      }

      for (const link of links) {
        if (await validateM3u8(link, { referer: webUrl })) {
          return { m3u8Url: link, webUrl }
        }
      }

      // 校验全没过：留最长的那条（通常参数最全）作兜底，继续试下一个地址
      if (!fallback) fallback = { m3u8Url: [...links].sort((a, b) => b.length - a.length)[0], webUrl }
      lastError = 'm3u8校验未通过'
      if (multi) printYellow(`  ${webUrl} 抓到 ${links.length} 个链接但校验未通过，换下一个地址`)
    }

    if (fallback) {
      printYellow(`${source.name} 所有地址均未通过 m3u8 校验，沿用 ${fallback.webUrl} 抓到的链接`)
      return fallback
    }
    return { m3u8Url: null, webUrl: null, error: lastError || '未找到m3u8链接' }
  }

  /**
   * 获取源的m3u8地址（优先使用缓存）
   */
  getM3u8Url(source) {
    // 直连模式直接返回配置的URL
    if (source.mode === 'direct' || !source.mode) {
      return source.m3u8Url
    }

    // 抓取模式：优先使用缓存
    if (this.cache[source.id]) {
      return this.cache[source.id].m3u8Url
    }

    return null
  }

  /**
   * 检查内置源是否需要刷新
   */
  needsRefresh(source) {
    // 未设置自动刷新
    if (source.autoRefresh === false) {
      return false
    }
    
    // 直连模式不需要刷新
    if (source.mode === 'direct') {
      return false
    }

    // 连续失败：退避窗口内不重抓
    if (this.backoff.isCooling(source.id)) {
      return false
    }
    
    // 没有缓存，需要刷新
    if (!this.cache[source.id]) {
      return true
    }
    
    // 检查时间间隔
    const lastUpdateTime = this.cache[source.id].lastUpdate
    const now = Date.now()
    const intervalMs = (source.refreshInterval || 240) * 60 * 1000 // 转换为毫秒
    
    return (now - lastUpdateTime) >= intervalMs
  }

  /**
   * 更新需要抓取的内置源
   * @param {Object} options - 更新选项
   * @param {boolean} options.startupMode - 启动模式，只更新updateOnStartup=true的源
   * @param {boolean} options.autoOnly - 仅更新需要自动刷新的源（检查时间间隔）
   * @param {boolean} options.forceAll - 强制更新所有抓取源
   */
  async updateFetchSources(options = {}) {
    // 防重入：一轮抓取要起 Chromium、跑几个入口，最长几分钟；启动后的后台抓取、5 分钟 tick、
    // 定时全量更新都可能撞上。撞上就跳过本次，不把同一个源抓两遍——那会两个 Chromium 同时
    // 压一台 NAS，退避计数也被记两次（v4.6.1 用户日志：启动那轮与第一个 tick 各抓了一遍纬来体育）
    if (this.fetching) {
      printYellow('内置源上一轮抓取仍在进行，跳过本次')
      return { success: true, message: '正在抓取中', results: [], skipped: true }
    }
    this.fetching = true
    try {
      return await this.runFetchSources(options)
    } finally {
      this.fetching = false
    }
  }

  /** updateFetchSources 的实际工作，调用方请走带防重入的 updateFetchSources */
  async runFetchSources(options = {}) {
    const { startupMode = false, autoOnly = false, forceAll = false } = options

    // 全局关闭内置源时直接跳过（连远程配置也不拉）
    if (!enableBuiltInSources) {
      return { success: true, message: "内置源已禁用" }
    }

    // 先刷新远程内置源配置（webUrl / 源列表等可能已 push 更新），再据此抓取。
    // 配置变了（停用 / 删掉某源、改分组名……）播放列表也要跟着重生成，哪怕本轮一个源都没抓：
    // 返回值带 configChanged，app.js 的 tick 据此置脏（issue #222 审查）
    const configChanged = (await this.refreshRemoteConfig()) === true

    if (!this.sources.enabled) {
      return { success: true, message: "内置源已禁用", configChanged }
    }

    const fetchSources = this.sources.sources.filter(source => {
      if (!source.enabled) return false
      if (source.mode !== 'fetch') return false
      if (startupMode && !source.updateOnStartup) return false
      return true
    })

    if (fetchSources.length === 0) {
      return { success: true, message: "无需更新", configChanged }
    }

    const results = []
    let skipped = 0
    let hasWork = false

    for (const source of fetchSources) {
      if (!this.sources.sources.includes(source)) { skipped++; continue }
      const revision = this.configRevision
      // autoOnly 模式下检查是否需要刷新
      if (autoOnly && !forceAll && !startupMode) {
        if (!this.needsRefresh(source)) {
          skipped++
          continue
        }
      }
      
      // 首次有实际工作时才打印日志
      if (!hasWork) {
        printBlue(`开始更新内置源${startupMode ? '（启动模式）' : ''}...`)
        hasWork = true
      }
      
      try {
        printBlue(`更新内置源: ${source.name}`)

        // 多个抓取网址依次重试，见 extractWithFallback
        const { m3u8Url, webUrl, error: extractError } = await this.extractWithFallback(source)
        if (revision !== this.configRevision) { skipped++; continue }

        if (m3u8Url) {
          // 地址没变就不必重新生成播放列表：纬来体育这类源的 m3u8 多日不变（见 dropCacheUnlessStillValid）
          const changed = this.cache[source.id]?.m3u8Url !== m3u8Url
          this.cache[source.id] = {
            m3u8Url,
            webUrl,                       // 本次成功的抓取网址：下轮优先重试它，也方便排查是哪个站在供源
            lastUpdate: Date.now(),
            updateTime: new Date().toISOString()
          }
          this.saveCache()
          this.backoff.clear(source.id)
          
          printGreen(`✓ ${source.name} 更新成功`)
          
          results.push({
            id: source.id,
            name: source.name,
            success: true,
            changed,
            m3u8Url,
            webUrl
          })
        } else {
          const reason = extractError || '未找到m3u8链接'
          printRed(`✗ ${source.name} 更新失败: ${reason}`)
          const changed = await this.dropCacheAfterFailure(source)
          if (revision !== this.configRevision) { skipped++; continue }
          this.noteFailure(source, reason)
          results.push({ 
            id: source.id, 
            name: source.name, 
            success: false,
            changed,
            error: reason
          })
        }
      } catch (error) {
        if (revision !== this.configRevision) { skipped++; continue }
        printRed(`✗ ${source.name} 更新失败: ${error.message}`)
        const changed = await this.dropCacheAfterFailure(source)
        if (revision !== this.configRevision) { skipped++; continue }
        this.noteFailure(source, error.message)
        results.push({ 
          id: source.id, 
          name: source.name, 
          success: false,
          changed,
          error: error.message
        })
      }
    }

    const successful = results.filter(r => r.success).length
    if (results.length === 0 && skipped > 0) {
      // 全部跳过，不打印日志
    } else if (successful === results.length) {
      printGreen(`内置源更新完成: 全部成功 (${successful}/${results.length})${skipped > 0 ? `, ${skipped} 个跳过` : ''}`)
    } else if (successful > 0) {
      printYellow(`内置源更新完成: 部分成功 (${successful}/${results.length})${skipped > 0 ? `, ${skipped} 个跳过` : ''}`)
    } else {
      printRed(`内置源更新完成: 全部失败 (0/${results.length})${skipped > 0 ? `, ${skipped} 个跳过` : ''}`)
    }

    return { success: true, results, configChanged }
  }

  /**
   * 抓取失败后处理旧缓存，返回播放列表是否因此变了：之前有地址、本轮校验不过被清掉，
   * 该台会从列表里消失——这也是一次要重新生成的变化，不能因为 success:false 就不算，
   * 否则死链要挂到下次全量更新（issue #222 审查）。
   */
  async dropCacheAfterFailure(source) {
    const hadCache = Boolean(this.cache[source.id]?.m3u8Url)
    const kept = await this.dropCacheUnlessStillValid(source)
    return hadCache && !kept
  }

  /**
   * 抓取失败时旧缓存的去留：链接还能用就留着。
   * 纬来体育这类源的 m3u8 是静态的（expire / sign 多日不变、服务端不校验 expire），一次抓不到
   * （入口站抽风、跨境链路卡住）不代表链接失效；此前一失败就删缓存，频道整个从播放列表消失、
   * 要等下次抓成功才回来。现在先带 Referer 校验旧链接，校验不过（流真停了 / 换了地址）才删。
   * @param {Function} [validate] 校验函数，便于单测注入
   * @returns {Promise<boolean>} 是否保留了缓存
   */
  async dropCacheUnlessStillValid(source, validate = validateM3u8) {
    const revision = this.configRevision
    const cached = this.cache[source.id]
    if (!cached?.m3u8Url) return false
    let stillValid = false
    try {
      stillValid = await validate(cached.m3u8Url, { referer: cached.webUrl })
    } catch {
      stillValid = false
    }
    if (revision !== this.configRevision || this.cache[source.id] !== cached) return false
    if (stillValid) {
      printYellow(`✗ ${source.name} 本轮抓取失败，但缓存的直播地址仍可用，继续沿用`)
      return true
    }
    delete this.cache[source.id]
    this.saveCache()
    printYellow(`✗ ${source.name} 缓存的直播地址也已失效，已清除`)
    return false
  }

  /** 记一次抓取失败并打印下次重试时间（退避规则见 refreshBackoff.js） */
  noteFailure(source, error) {
    const entry = this.backoff.record(source.id, source.refreshInterval || 240, { error })
    printYellow(`${source.name} 已连续失败 ${entry.count} 次，${entry.waitMinutes} 分钟后再试`)
  }

  /**
   * 获取所有有效的内置源频道（按分组）
   */
  getValidChannels() {
    if (!this.sources.enabled || !enableBuiltInSources) {
      return []
    }

    const groups = {}
    
    this.sources.sources
      .filter(source => source.enabled)
      .forEach(source => {
        const m3u8Url = this.getM3u8Url(source)
        
        // 如果是抓取模式但没有缓存URL，跳过
        if (!m3u8Url) {
          printYellow(`内置源 ${source.name} 尚未抓取，跳过`)
          return
        }
        
        const groupName = source.group || '未分组'
        
        if (!groups[groupName]) {
          groups[groupName] = {
            name: groupName,
            dataList: []
          }
        }

        groups[groupName].dataList.push({
          id: source.id,
          name: source.name,
          playURL: m3u8Url,
          builtIn: true,
          mode: source.mode || 'direct',
          description: source.description || '',
          ...(source.logo ? { logo: source.logo } : {}),
          // 源归属（issue #29/#68）。id 来自远程下发的 built-in-sources.json → 白名单消毒，
          // 防含引号等字符破坏 interface.txt 的 EXTINF 属性或后台 HTML
          sourceId: source.id ? `bi:${String(source.id).replace(/[^\w.-]/g, '')}` : undefined
        })
      })

    return Object.values(groups)
  }

  /**
   * 获取内置源列表（用于管理后台）
   */
  getSourceList() {
    return {
      enabled: this.sources.enabled,
      locallyManaged: existsSync(this.localConfigPath),
      sources: this.sources.sources.map(source => {
        const cachedUrl = this.cache[source.id]?.m3u8Url
        return {
          ...source,
          builtIn: true,
          webUrls: getWebUrlCandidates(source),        // 完整候选清单（含主地址），排查用
          cachedM3u8Url: cachedUrl || null,
          cachedWebUrl: this.cache[source.id]?.webUrl || null, // 当前这条链接是从哪个地址抓来的
          lastUpdate: this.cache[source.id]?.updateTime || null
        }
      })
    }
  }

  /**
   * 获取配置
   */
  getConfig() {
    const fetchCount = this.sources.sources.filter(s => s.mode === 'fetch').length
    const cachedCount = Object.keys(this.cache).length
    
    return {
      enabled: this.sources.enabled,
      totalCount: this.sources.sources.length,
      enabledCount: this.sources.sources.filter(s => s.enabled).length,
      fetchCount,
      cachedCount
    }
  }

  editSource(id, patch) {
    const current = existsSync(this.localConfigPath)
      ? validateBuiltInLocalConfig(JSON.parse(readFileSync(this.localConfigPath, 'utf8')))
      : this.sources
    const index = current.sources.findIndex(source => source.id === id)
    if (index < 0) throw new Error('内置频道已不存在，请刷新列表')
    const before = current.sources[index]
    const after = editBuiltInSource(before, patch)
    const config = { ...current, version: 1, sources: current.sources.map((source, i) => i === index ? after : source) }
    validateBuiltInLocalConfig(config)
    writeJsonFileSync(this.localConfigPath, config)
    this.sources = config
    this.configRevision++
    if (before.mode !== after.mode || JSON.stringify(getWebUrlCandidates(before)) !== JSON.stringify(getWebUrlCandidates(after))) {
      delete this.cache[id]
      this.saveCache()
      this.backoff.clear(id)
    }
    return this.getSourceList()
  }
}

// 创建单例
const builtInSourceManager = new BuiltInSourceManager()

export default builtInSourceManager
