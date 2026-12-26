import { createCKey, clientConstants } from './ckey.js'

export const API_URL = 'https://bkliveinfo.ysp.cctv.cn/'
export const UPSTREAM_HEADERS = Object.freeze({
  Accept: 'application/vnd.apple.mpegurl,application/json,*/*',
  Referer: 'https://live.cctv.cn/',
  'User-Agent': 'qqlive',
})

// 只声明 AVC/H.264 能力，不向接口申报 HEVC；用于电视盒子和内置播放器兼容模式。
const H264_CAPABILITY = Buffer.from('H(30:1080,60:1080|30:1080,60:1080)').toString('base64')

function withTimeout(timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, done: () => clearTimeout(timer) }
}

export function isOfficialMediaUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && (
      url.hostname === 'cctv.cn'
      || url.hostname.endsWith('.cctv.cn')
      || url.hostname === 'ysp.cctv.cn'
      || url.hostname.endsWith('.ysp.cctv.cn')
      || url.hostname === 'cctv.com'
      || url.hostname.endsWith('.cctv.com')
    )
  } catch {
    return false
  }
}

// 请求的是靠近直播的时移窗口。分片窗口和播放器缓冲会进一步增加实际延迟。
const TIMESHIFT_OFFSET_SECONDS = 20
// 固定延时直播只接受官方时移入口，避免接口忽略时间参数时混入实时清单。
const isTimeshiftUrl = url => isOfficialMediaUrl(url) && new URL(url).hostname.endsWith('-playback-cdn.ysp.cctv.cn')

function collectUrls(payload) {
  const values = [payload?.playurl]
  const backups = payload?.backurl_list ?? payload?.backurlList ?? payload?.backurl
  if (Array.isArray(backups)) {
    for (const item of backups) values.push(typeof item === 'string' ? item : item?.url || item?.playurl)
  } else if (typeof backups === 'string') {
    values.push(...backups.split(/[;,]/))
  }
  return [...new Set(values.map(value => String(value || '').trim()).filter(isOfficialMediaUrl))]
}

export async function requestPlayUrls(channel, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const ticket = createCKey(channel.channelId, { now: options.now })
  const query = new URLSearchParams({
    atime: '120',
    livepid: channel.livePid,
    cnlid: channel.channelId,
    appVer: clientConstants.appVersion,
    app_version: '300090',
    caplv: '1',
    cmd: '2',
    defn: channel.defn || 'fhd',
    device: 'iPhone',
    encryptVer: '4.2',
    getpreviewinfo: '0',
    hevclv: '0',
    lang: 'zh-Hans_CN',
    livequeue: '0',
    logintype: '1',
    nettype: '1',
    newnettype: '1',
    newplatform: String(clientConstants.platform),
    platform: String(clientConstants.platform),
    sdtfrom: 'v3021',
    spacode: '23',
    spaudio: '1',
    spdemuxer: '6',
    spdrm: '2',
    spdynamicrange: '1',
    spflv: '1',
    spflvaudio: '1',
    sphdrfps: '60',
    sphttps: '1',
    spvcode: H264_CAPABILITY,
    spvideo: '4',
    stream: '1',
    system: '1',
    sysver: 'ios18.2.1',
    uhd_flag: '0',
    cKey: ticket.cKey,
    guid: ticket.guid,
    fntick: String(ticket.timestamp),
    flowid: ticket.flowId,
    playbacktime: options.timeshift
      ? String(Math.max(1, Math.floor((options.now ?? Date.now()) / 1000) - TIMESHIFT_OFFSET_SECONDS))
      : '0',
  })
  const timeout = withTimeout(Number(options.timeoutMs || 12_000))
  try {
    const response = await fetchImpl(`${API_URL}?${query}`, {
      redirect: 'follow',
      signal: timeout.signal,
      headers: { 'User-Agent': 'qqlive', Accept: 'application/json' },
    })
    if (!response.ok) throw new Error(`官方接口 HTTP ${response.status}`)
    const payload = await response.json()
    if (Number(payload?.iretcode) !== 0) throw new Error(payload?.errinfo || `官方接口返回 ${payload?.iretcode ?? '未知错误'}`)
    const urls = collectUrls(payload)
    if (options.timeshift) {
      const delayed = urls.filter(isTimeshiftUrl)
      if (!delayed.length) throw new Error('官方未提供该频道或当前节目的时移直播')
      return { urls: delayed, payload }
    }
    if (!urls.length) throw new Error('官方接口没有返回可用的 HLS 地址')
    return { urls, payload }
  } finally {
    timeout.done()
  }
}

function firstVariant(text, base) {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('#EXT-X-STREAM-INF')) continue
    for (let j = i + 1; j < lines.length; j++) {
      const value = lines[j].trim()
      if (!value || value.startsWith('#')) continue
      try { return new URL(value, base).href } catch { return '' }
    }
  }
  return ''
}

function mediaSegments(text, base) {
  return text.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => {
      try { return new URL(line, base).href } catch { return '' }
    })
    .filter(isOfficialMediaUrl)
}

async function fetchManifest(url, fetchImpl, signal) {
  const response = await fetchImpl(url, { redirect: 'follow', signal, headers: UPSTREAM_HEADERS })
  if (!response.ok) throw Object.assign(new Error(`清单 HTTP ${response.status}`), { status: response.status })
  const text = await response.text()
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('响应不是 HLS 清单')
  return { text, url: response.url || url }
}

/**
 * 逐一检查官方主/备 CDN，取回能拍平成媒体清单的那一条。
 *
 * 只验证清单本身，不去试拉分片。v4.27.0 曾加过「每频道每 CDN 一分钟探一次分片」的选线，随后收回：
 * 官方 CDN 对同一票据地址的重复请求大面积 403（2026-10-03 从家宽实测三家 CDN：阿里落到 ens 边缘
 * 节点即拒、腾讯放行两次后拒、网宿看节点），服务端多打的这一枪既代表不了播放器出口的结果，在服务端
 * 与播放器同出口的家庭部署里还会直接吃掉播放器取这一片的机会。分片能否取到由播放器在真正播放时
 * 决定，它自己会重试，不需要这里替它预判。
 *
 * 每个入口最多等 MANIFEST_TIMEOUT_MS。官方入口偶尔会挂住不回应，原先等满 10 秒才换备用入口，
 * 而播放器手里只有十几秒内容，这一等画面必停（libVLC 实测晚到 5～8 秒，主备都挂时等了 20 秒）。
 * 正常取清单很快：经 NAS 实例统计 205 次，中位 0.15 秒、95% 在 0.7 秒内、最慢的正常响应不到 1 秒。
 */
export const MANIFEST_TIMEOUT_MS = 3_000

export async function selectWorkingManifest(urls, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const errors = []
  let forbidden = 0
  for (const url of urls) {
    const timeout = withTimeout(Number(options.timeoutMs || MANIFEST_TIMEOUT_MS))
    try {
      let manifest = await fetchManifest(url, fetchImpl, timeout.signal)
      const variant = firstVariant(manifest.text, manifest.url)
      if (options.timeshift && variant && !isTimeshiftUrl(variant)) throw new Error('未提供时移子清单')
      if (variant && isOfficialMediaUrl(variant)) manifest = await fetchManifest(variant, fetchImpl, timeout.signal)
      if (options.timeshift && !isTimeshiftUrl(manifest.url)) throw new Error('时移清单地址不匹配')
      const segments = mediaSegments(manifest.text, manifest.url)
      if (!segments.length) throw new Error('媒体清单没有分片')
      return { ...manifest, sourceUrl: url }
    } catch (error) {
      if (error?.status === 403) forbidden++
      let host = '未知节点'
      try { host = new URL(url).hostname } catch { /* 保留默认文案 */ }
      errors.push(`${host}: ${error?.name === 'AbortError' ? '超时' : error?.message || error}`)
    } finally {
      timeout.done()
    }
  }
  // allForbidden：主备全是 403，即本机出口被 CDN 限流的特征，由解析层据此冷却
  throw Object.assign(new Error(`主、备用 CDN 均不可用（${errors.join('；')}）`), {
    allForbidden: urls.length > 0 && forbidden === urls.length,
  })
}
