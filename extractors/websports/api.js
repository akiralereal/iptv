import builtInSourceManager from '../../utils/builtInSources.js'
import { decodeM3u8FromPage, SANDBOX_UA } from '../../utils/playerPageSandbox.js'
import { printBlue, printYellow } from '../../utils/colorOut.js'
import { declaredHeight, firstUri, heightOfSegment } from './resolution.js'

export const GROUP_NAME = '赛事直播'
// 来源站常换域名：域名池放在 built-in-sources.json 的这一段，改完 push 到 main 即生效，不用发版
const SITE_CONFIG_KEY = 'websports'
// 拉不到远程、本地配置也没有那一段时的默认值（当前来源站）。jrkan.com 在国内 DNS 被污染，其余是同系备用域名；
// jrs13、jrs14 的首页只是引导壳，没有 PLAY_HOSTS，不放进来
const DEFAULT_SITE = {
  homeUrls: ['https://www.jrkan.com/', 'https://www.jrs03.com/', 'https://www.jrkan77.com/', 'https://www.jrs33.com/', 'https://www.jrkan66.com/', 'https://www.jrs15.com/'],
  playHosts: ['http://play.sportsteam368.com', 'http://play.jgdhds.com', 'http://play.sportsteam7777.com'],
  listUrl: 'https://im-imgs-bucket.oss-accelerate.aliyuncs.com/index.js?t_5',
}
const PLAY_PATH = { prefix: '/play/steam', suffix: '.html' }
const MAX_POOL_SIZE = 16
// 模块刷新有 90 秒总超时：远程配置全线路失败要 40 秒，留给首页的时间不能超过 30 秒
const MAX_HOME_ATTEMPTS = 6
const HOME_TIMEOUT_MS = 5000
// 模块 10 分钟刷新一次，略短一点才能每轮都拉到
const REMOTE_MAX_AGE_MS = 9 * 60 * 1000
const PAGE_TIMEOUT_MS = 6000
const FIND_BUDGET_MS = 20 * 1000
const MAX_LINES = 6
// 起播时并行查线路：出现 1080p 立刻选，否则最多等这么久选最高的；一条都没查出来才继续等到 FIND_BUDGET_MS
const PICK_BUDGET_MS = 3000
const TARGET_HEIGHT = 1080
// 读分片开头看分辨率：SPS 在分片最前面，几百 KB 足够，不用下完
const SEGMENT_PROBE_BYTES = 256 * 1024
// 这么久没刷新清单算退出了频道，再进来时重挑一次，晚上线的高画质线路这时能用上
const REENTRY_GAP_MS = 20 * 1000
// 一次重挑要打二十来个请求，同一场一分钟内不重复
const REPICK_MS = 60 * 1000
// 快到期的地址也留够这么久，不然每次清单刷新都要重走整条链路
const MIN_TTL_MS = 60 * 1000
// 个别线路时通时断（10-31 hello.ooo0ooo.top 通过一次检查后马上 404）：断过的地址先避开一阵，换别的线路
const AVOID_MS = 5 * 60 * 1000
// 一场解不出时播放器会连着重试，整条链路每次要打四五个请求
const FAILURE_TTL_MS = 30 * 1000
const EXPIRY_MARGIN_MS = 2 * 60 * 1000
const DEFAULT_TTL_MS = 60 * 60 * 1000
// 列表里每场 data-lid 的第二段是项目：1 足球、2 篮球（11-17 实测 122 场，对联赛名全吻合）
const SPORTS = { 1: 'football', 2: 'basketball' }
// 开赛后过了这么久算已结束、不进列表。来源站没有开赛、结束状态，自己要留到开赛后五小时左右，只能按时间推。
// 宁可晚删：足球留到加时、点球打完，篮球含加时，不知道是什么项目的按长的算
const MATCH_MINUTES = { football: 165, basketball: 180, other: 180 }
// 比赛多在开赛后两小时内打完，入口页却照样列着线路，只按上面的时长推要多挂近一小时
// （12-08 22:00 实测 19:00–20:00 开赛的 11 场，9 场已经一条在播的线路都没有）。开赛满这么久起，每轮刷新查一次还在不在播
const PROBE_AFTER_MINUTES = 100
// 线路时通时断，一次全断不算数：隔开这么久以上、连续两次都查不到在播的线路才不列出
const PROBE_GAP_MS = 5 * 60 * 1000
const DEAD_CONFIRMATIONS = 2
// 每轮同时查几场、最多等多久，没查完的在后台接着查、下一轮用上；模块一轮总超时 90 秒，开头读首页和列表用掉的要扣掉
const PROBE_CONCURRENCY = 3
const PROBE_WAIT_MS = 20 * 1000
const DISCOVER_BUDGET_MS = 75 * 1000
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

/** 与广东体育赛事同一处理：比赛名会写进 EXTINF 属性，引号、逗号不能原样留着 */
function cleanTitle(value) {
  return String(value || '').replace(/\\/g, '').replace(/[\x00-\x1f]+/g, ' ').replace(/"/g, "'").replace(/,/g, '，').replace(/\s+/g, ' ').trim()
}

/** 首页内联脚本：PLAY_HOSTS（base64 的播放域名）、getPlayUrl 的路径规则、列表脚本 index.js 的地址 */
export function parseSite(html, baseUrl) {
  const hosts = []
  for (const m of html.matchAll(/\bline\d+\s*:\s*atob\(\s*["']([A-Za-z0-9+/=]+)["']\s*\)/g)) {
    const origin = originOf(Buffer.from(m[1], 'base64').toString().trim())
    if (origin) hosts.push(origin)
  }
  const path = html.match(/host\s*\+\s*["']([^"']*)["']\s*\+\s*id\s*\+\s*["']([^"']*)["']/)
  const script = html.match(/<script\b[^>]*\bsrc=["']([^"']*\/index\.js[^"']*)["']/i)?.[1]
  if (!hosts.length || !path || !script) return null
  return { hosts, prefix: path[1], suffix: path[2], home: baseUrl, listUrl: new URL(script, baseUrl).href }
}

/** index.js 用 document.write 一行行写比赛，每场一个 <ul class="item play"> */
export function parseMatches(script) {
  const matches = new Map()
  for (const block of script.split(/<ul class="item play/).slice(1)) {
    const id = block.match(/getPlayUrl\("\w+",\s*"(\d{1,12})"\)/)?.[1]
    const time = block.match(/lab_time">(\d{2}-\d{2} \d{2}:\d{2})/)?.[1]
    const league = block.match(/lab_events"[^>]*><span class="name">([^<]*)/)?.[1]
    const home = block.match(/lab_team_home"><strong class="name">([^<]*)/)?.[1]
    const away = block.match(/lab_team_away"><strong class="name">([^<]*)/)?.[1]
    const sport = SPORTS[block.match(/data-lid="\d+,(\d+)/)?.[1]] || 'other'
    if (id && time && home && away && !matches.has(id)) matches.set(id, { id, time, sport, league: cleanTitle(league), home: cleanTitle(home), away: cleanTitle(away) })
  }
  return [...matches.values()]
}

/** 「MM-DD HH:MM」是北京时间、不带年份：按离现在最近的那一年算，跨年前后不会差出一年；格式不对返回 NaN */
export function kickoffOf(time, now) {
  const m = String(time).match(/^(\d{2})-(\d{2}) (\d{2}):(\d{2})$/)
  if (!m) return NaN
  const [month, day, hour, minute] = m.slice(1).map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return NaN
  const year = new Date(now + BEIJING_OFFSET_MS).getUTCFullYear()
  return [year - 1, year, year + 1].map(y => Date.UTC(y, month - 1, day, hour, minute) - BEIJING_OFFSET_MS)
    .reduce((best, at) => (Math.abs(at - now) < Math.abs(best - now) ? at : best))
}

/** 开赛时间加上这个项目的比赛时长已经过了；时间读不出来的留着 */
export function hasEnded(match, now) {
  const kickoff = kickoffOf(match.time, now)
  return Number.isFinite(kickoff) && now > kickoff + (MATCH_MINUTES[match.sport] ?? MATCH_MINUTES.other) * 60 * 1000
}

/** 开赛满 PROBE_AFTER_MINUTES，可能已经打完，要查线路才知道 */
export function mayHaveEnded(match, now) {
  const kickoff = kickoffOf(match.time, now)
  return Number.isFinite(kickoff) && now > kickoff + PROBE_AFTER_MINUTES * 60 * 1000
}

// 线路都是并行查、按实际分辨率选，顺序只决定分辨率相同时选谁，以及 MAX_LINES 截掉哪些。
// 10-31 实测 pao 上线后是 1080p，同分辨率时优先；sm.html 不走下面的播放器包装，放最后
const lineRank = path => (path.startsWith('/play/pao/') ? 0 : path.startsWith('/play/sm.html') ? 2 : 1)

/** 入口页的线路；被注释掉的和「=&id2=」这种空线路不算 */
export function linePaths(html) {
  const paths = [...html.replace(/<!--[\s\S]*?-->/g, ' ').matchAll(/\bdata-play="(\/[^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&'))
  return [...new Set(paths)].sort((a, b) => lineRank(a) - lineRank(b))
}

/** 线路页把播放器地址拆开放：playerUrlBase64 是前缀，encodedStr 是加密参数，pjs.js 拼成 iframe */
export function wrappedPlayerUrl(html) {
  const base = html.match(/playerUrlBase64\s*:\s*"([A-Za-z0-9+/=]+)"/)?.[1]
  const param = html.match(/encodedStr\s*=\s*"([^"]+)"/)?.[1]
  if (!base || !param) return ''
  const prefix = Buffer.from(base, 'base64').toString().trim()
  return /^https?:\/\/[a-z0-9.-]+\/\S*[?&]id=$/i.test(prefix) ? `${prefix}${param}` : ''
}

/** 地址来自第三方页面或远程配置，服务端要去取：只放行公网域名，不碰内网和 IP 字面量 */
export function isPublicUrl(raw) {
  try {
    const { protocol, hostname, username, password } = new URL(raw)
    return /^https?:$/.test(protocol) && !username && !password && hostname.includes('.')
      && !/^[\d.]+$/.test(hostname) && !hostname.startsWith('[') && !/\.(local|localhost|internal|lan|test)$/i.test(hostname)
  } catch { return false }
}

/** 只有域名、没有路径的地址，返回它的 origin；其余返回空串 */
function originOf(raw) {
  if (typeof raw !== 'string' || !isPublicUrl(raw)) return ''
  const url = new URL(raw)
  return url.pathname === '/' && !url.search && !url.hash ? url.origin : ''
}

/** 远程配置可能经第三方 GitHub 镜像送达，且模块会去访问这些地址：逐项校验、超量截断，哪个字段不可用就只退回它的默认值 */
export function normalizeSiteConfig(raw) {
  const origins = list => [...new Set((Array.isArray(list) ? list : []).map(originOf).filter(Boolean))].slice(0, MAX_POOL_SIZE)
  const homes = origins(raw?.homeUrls), hosts = origins(raw?.playHosts)
  return {
    homeUrls: homes.length ? homes.map(origin => `${origin}/`) : DEFAULT_SITE.homeUrls,
    playHosts: hosts.length ? hosts : DEFAULT_SITE.playHosts,
    listUrl: typeof raw?.listUrl === 'string' && isPublicUrl(raw.listUrl) ? raw.listUrl : DEFAULT_SITE.listUrl,
  }
}

const readSiteConfig = () => builtInSourceManager.moduleSiteConfig(SITE_CONFIG_KEY, REMOTE_MAX_AGE_MS)

export function isLiveManifest(text) {
  return text.trimStart().startsWith('#EXTM3U') && !/#EXT-X-ENDLIST/.test(text) && /#EXTINF|#EXT-X-STREAM-INF/.test(text)
}

/** 签名到期时间：auth_key=<秒>-… 或 expire=<秒>；没有签名的线路给默认值，到期后重走一遍 */
export function expiryOf(raw, now) {
  const { searchParams } = new URL(raw)
  const seconds = Number(searchParams.get('auth_key')?.match(/^(\d{10})-/)?.[1] || searchParams.get('expire'))
  return seconds > 0 ? seconds * 1000 - EXPIRY_MARGIN_MS : now + DEFAULT_TTL_MS
}

/** 分辨率高的在前，一样高时按线路顺序；分辨率未知（0）的排最后，但仍然能用 */
const bestOf = streams => [...streams].sort((a, b) => b.height - a.height || a.order - b.order)[0]
const heightLabel = height => (height ? `${height}p` : '分辨率未知')

export function createProvider({ fetchImpl = fetch, now = Date.now, decode = decodeM3u8FromPage, siteConfig = readSiteConfig, pickBudgetMs = PICK_BUDGET_MS } = {}) {
  let site = null, lastHome = ''
  const streams = new Map()  // 场次 id → { url, line, height, expiresAt, pickedAt, usedAt }
  const later = new Map()    // 场次 id → 这次没赶上、比当前线路好的结果，下次进频道用
  const failures = new Map() // 场次 id → { message, until }
  const avoided = new Map()  // 播放地址 → 避开到什么时候
  const pending = new Map()
  const checks = new Map()   // 可能已打完的场次 id → { dead: 连续几次查到停播, at: 上次记下的时间 }
  const checking = new Map() // 场次 id → 正在查的 Promise

  async function request(url, { referer, timeout = PAGE_TIMEOUT_MS } = {}) {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': SANDBOX_UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', ...(referer ? { Referer: referer } : {}) },
      redirect: 'follow', signal: AbortSignal.timeout(timeout),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
    }
    return response
  }
  const read = (url, options) => request(url, options).then(response => response.text())
  const expiresAtOf = url => Math.max(expiryOf(url, now()), now() + MIN_TTL_MS)

  /** 取在播的清单；不在播、取不到都返回 null。text 交回给 resolve 直出，播放器不再等本机二次回源 */
  async function liveManifest(url) {
    try {
      const response = await request(url)
      const text = await response.text()
      return isLiveManifest(text) ? { text, manifestUrl: response.url || url } : null
    } catch { return null }
  }

  /** 只读开头，够看 SPS 就断开 */
  async function readHead(url, limit) {
    const response = await request(url)
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (total < limit) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        total += value.length
      }
    } finally { await reader.cancel().catch(() => {}) }
    return Buffer.concat(chunks)
  }

  /** 在播清单的视频高度，取不到返回 0：清单写了 RESOLUTION 就用，否则看第一个分片 */
  async function streamHeight(text, manifestUrl) {
    try {
      const declared = declaredHeight(text)
      if (declared) return declared
      let media = text, base = manifestUrl
      if (text.includes('#EXT-X-STREAM-INF')) {
        const variant = new URL(firstUri(text), base).href
        const response = await request(variant)
        media = await response.text()
        base = response.url || variant
      }
      if (/#EXT-X-KEY:METHOD=(?!NONE)/.test(media)) return 0
      const segment = new URL(firstUri(media), base).href
      return isPublicUrl(segment) ? heightOfSegment(await readHead(segment, SEGMENT_PROBE_BYTES)) : 0
    } catch { return 0 }
  }

  async function loadSite() {
    const pool = normalizeSiteConfig(await siteConfig().catch(() => null))
    // 上次打开过的排最前，死域名不用每轮都等一遍超时
    const homes = pool.homeUrls.includes(lastHome) ? [lastHome, ...pool.homeUrls.filter(home => home !== lastHome)] : pool.homeUrls
    for (const home of homes.slice(0, MAX_HOME_ATTEMPTS)) {
      const parsed = await read(home, { timeout: HOME_TIMEOUT_MS }).then(html => parseSite(html, home)).catch(() => null)
      if (parsed) {
        lastHome = home
        return (site = parsed)
      }
    }
    // 首页全打不开：列表在阿里云 OSS，不受首页域名影响。配置里的播放域名排前面，上次从首页读到的留作备用
    return (site = { ...PLAY_PATH, home: pool.homeUrls[0], listUrl: pool.listUrl, hosts: [...new Set([...pool.playHosts, ...(site?.hosts || [])])] })
  }

  /** 线路页打不开时抛错，打开了但不在播返回 null；measure 为假时只看在不在播、不读分片量分辨率（查比赛是否打完用） */
  async function lineStream(lineUrl, entryUrl, { measure = true } = {}) {
    const player = wrappedPlayerUrl(await read(lineUrl, { referer: entryUrl }))
    if (!player) return null
    const { links } = await decode(player, { referer: lineUrl })
    for (const url of links.filter(isPublicUrl)) {
      if ((avoided.get(url) || 0) > now()) continue
      const manifest = await liveManifest(url)
      if (manifest) return { url, ...manifest, height: measure ? await streamHeight(manifest.text, manifest.manifestUrl) : 0 }
    }
    return null
  }

  /** 线路全部同时查，详见 PICK_BUDGET_MS。选完后还没查完的继续跑，比选中的好就记进 later */
  async function pickLine(id, paths, entryUrl, seeds, budgetMs) {
    const found = [...seeds]
    const watchers = new Set()
    const wake = () => watchers.forEach(check => check())
    let finished = false
    const settled = Promise.allSettled(paths.map((path, order) => lineStream(new URL(path, entryUrl).href, entryUrl).then(stream => {
      if (stream) found.push({ ...stream, line: path, order })
      wake()
    }))).then(() => { finished = true; wake() })
    const waitUntil = (test, ms) => new Promise(resolve => {
      const stop = () => { clearTimeout(timer); watchers.delete(check); resolve() }
      const check = () => { if (test()) stop() }
      const timer = setTimeout(stop, ms)
      watchers.add(check)
      check()
    })
    const firstWait = Math.min(pickBudgetMs, budgetMs)
    await waitUntil(() => finished || found.some(stream => stream.height >= TARGET_HEIGHT), firstWait)
    if (!found.length) await waitUntil(() => finished || found.length > 0, budgetMs - firstWait)
    const chosen = bestOf(found)
    if (chosen) settled.then(() => {
      const top = bestOf(found)
      if (top.height > chosen.height) later.set(id, { ...top, expiresAt: expiresAtOf(top.url) })
    })
    return chosen && { ...chosen, candidates: [...found] }
  }

  async function findStream(id, seeds) {
    const { hosts, prefix, suffix, home } = site || await loadSite()
    const noLines = '赛事网站入口页没有列出可识别的播放线路'
    // 入口并行读取。优先查最先返回线路的入口，只有它取不到清单才使用其它已请求的入口。
    async function readEntry(host) {
      const url = `${host}${prefix}${id}${suffix}`
      const paths = linePaths(await read(url, { referer: home }))
      if (!paths.length) throw new Error(noLines)
      return { host, url, paths }
    }
    const entries = new Map()
    for (const host of new Set(hosts)) entries.set(host, readEntry(host))
    let entry = await Promise.any(entries.values()).catch(({ errors }) => {
      if (errors.every(error => error.status === 403)) throw new Error('赛事网站播放入口均拒绝访问（HTTP 403）：这台机器的网络需要是大陆或香港出口')
      if (errors.some(error => error.message === noLines)) throw new Error(noLines)
      throw new Error('赛事网站播放入口打不开，请检查网络')
    })
    const deadline = Date.now() + FIND_BUDGET_MS
    while (entry && Date.now() < deadline) {
      entries.delete(entry.host)
      const chosen = await pickLine(id, entry.paths.slice(0, MAX_LINES), entry.url, seeds, deadline - Date.now())
      if (chosen) return chosen
      entry = await Promise.any(entries.values()).catch(() => null)
    }
    throw new Error('赛事网站已列出播放线路，但未取得可用的直播清单')
  }

  /** 手上已有的结果（当前线路、上次没赶上的）：还活着才算，已到目标分辨率就不用再查站点 */
  async function liveSeeds(id, current) {
    const kept = later.get(id)
    later.delete(id)
    const seeds = await Promise.all([current, kept].filter(stream => stream && now() < stream.expiresAt).map(async stream => {
      const manifest = await liveManifest(stream.url)
      return manifest && { ...stream, ...manifest, order: -1 }
    }))
    return seeds.filter(Boolean)
  }

  async function freshStream(id, current) {
    const failed = failures.get(id)
    if (failed && now() < failed.until && !current) throw new Error(failed.message)
    const startedAt = Date.now()
    try {
      const seeds = await liveSeeds(id, current)
      const seeded = bestOf(seeds)
      const found = seeded?.height >= TARGET_HEIGHT ? { ...seeded, candidates: seeds }
        : await findStream(id, seeds).catch(error => {
          if (!seeded) throw error
          return { ...seeded, candidates: seeds }
        })
      streams.set(id, {
        url: found.url, line: found.line, height: found.height,
        expiresAt: found.expiresAt ?? expiresAtOf(found.url), pickedAt: now(), usedAt: now(),
      })
      failures.delete(id)
      // 查过一次停播的场次有人播成功了，说明那次是线路一时断开，从头算
      if (checks.has(id)) record(id, true)
      const summary = found.candidates.map(stream => `${stream.line.split('?')[0]} ${heightLabel(stream.height)}`).join('、')
      printBlue(`WebSports ${id}：选 ${found.line.split('?')[0]} ${heightLabel(found.height)} → ${new URL(found.url).host}，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒（可用：${summary}）`)
      return found
    } catch (error) {
      streams.delete(id)
      failures.set(id, { message: error.message, until: now() + FAILURE_TTL_MS })
      printYellow(`WebSports ${id}：${error.message}`)
      throw error
    }
  }

  async function resolve(id) {
    const hit = streams.get(id)
    const valid = hit && now() < hit.expiresAt
    const returning = valid && hit.height < TARGET_HEIGHT && now() - hit.usedAt > REENTRY_GAP_MS && now() - hit.pickedAt > REPICK_MS
    if (valid && !returning) {
      // 播放器几秒刷新一次清单、每次都到这里：清单由这里取，断了当场换线路，不用等播放器报错
      const manifest = await liveManifest(hit.url)
      if (manifest) {
        hit.usedAt = now()
        return { ...hit, ...manifest }
      }
      avoided.set(hit.url, now() + AVOID_MS)
    }
    if (!returning) streams.delete(id)
    if (!pending.has(id)) pending.set(id, freshStream(id, returning ? hit : null).finally(() => pending.delete(id)))
    return pending.get(id)
  }

  /**
   * 这场还有没有在播的线路：true 有；false 入口页列出了线路，但一条在播的都没有（12-08 实测打完的场次就是这样）；
   * null 入口页、线路页都打不开或没列线路（被拦、改版），查不清不算数
   */
  async function stillLive(id) {
    const watched = streams.get(id)
    if (watched && now() - watched.usedAt < REENTRY_GAP_MS) return true
    const { hosts, prefix, suffix, home } = site || await loadSite()
    for (const host of new Set(hosts)) {
      const url = `${host}${prefix}${id}${suffix}`
      const paths = await read(url, { referer: home }).then(linePaths, () => [])
      let opened = 0
      // 一条条查、有一条在播就停：在播的场次一般第一条就有，不用每轮把每条线路都打一遍
      for (const path of paths.slice(0, MAX_LINES)) {
        const stream = await lineStream(new URL(path, url).href, url, { measure: false }).then(found => { opened++; return found }, () => null)
        if (stream) return true
      }
      // 线路页一条都没打开（这个入口被拦）换下一个入口，和起播时一样
      if (opened) return false
    }
    return null
  }

  function record(id, alive) {
    const last = checks.get(id)
    if (alive) checks.set(id, { dead: 0, at: now() })
    else if (alive === false && (!last?.dead || now() - last.at >= PROBE_GAP_MS)) checks.set(id, { dead: (last?.dead || 0) + 1, at: now() })
  }

  const confirmedEnded = id => (checks.get(id)?.dead || 0) >= DEAD_CONFIRMATIONS

  /** 查一遍可能已打完的场次：同时最多查 PROBE_CONCURRENCY 场、最多等 waitMs，没查完的在后台接着查 */
  async function checkEnded(matches, waitMs) {
    const due = matches.map(match => match.id).filter(id => {
      const last = checks.get(id)
      return !checking.has(id) && !confirmedEnded(id) && !(last && now() - last.at < PROBE_GAP_MS)
    })
    if (!due.length || waitMs <= 0) return
    const probe = id => {
      const run = stillLive(id).catch(() => null).then(alive => record(id, alive)).finally(() => checking.delete(id))
      checking.set(id, run)
      return run
    }
    const worker = async () => { while (due.length) await probe(due.shift()) }
    let timer
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, due.length) }, worker)),
      new Promise(resolve => { timer = setTimeout(resolve, waitMs) }),
    ]).finally(() => clearTimeout(timer))
  }

  async function discover() {
    const startedAt = Date.now()
    const { listUrl, home } = await loadSite()
    const matches = parseMatches(await read(listUrl, { referer: home, timeout: 15000 }))
    if (!matches.length) throw new Error('赛事列表为空或页面已改版')
    const ids = new Set(matches.map(match => match.id))
    for (const id of checks.keys()) if (!ids.has(id)) checks.delete(id)
    // 已结束的播不了，又按时间排在最前面，不列出来；还没开赛的照样列，播放器不常重拉列表，砍掉会漏后面的比赛
    const listed = matches.filter(match => !hasEnded(match, now()))
    await checkEnded(listed.filter(match => mayHaveEnded(match, now())), Math.min(PROBE_WAIT_MS, DISCOVER_BUDGET_MS - (Date.now() - startedAt)))
    return listed.filter(match => !confirmedEnded(match.id))
  }

  return { discover, resolve }
}
