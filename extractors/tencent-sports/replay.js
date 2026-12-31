import { setTimeout as delay } from 'node:timers/promises'
import { replayEvents, scheduleData } from './catalog.js'
import { limitPlayerRequests, switchQuality } from './playback.js'
import { accountVersion, hasLogin, withBrowser } from './session.js'

export const replayRef = /^txvod-(\d{1,12})-(\d{1,16})-([a-zA-Z0-9]{1,32})$/
const game = mid => 'https://sports.qq.com/kbsweb/game.htm?mid=' + mid
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9]{1,32}$/.test(value)
const clean = value => String(value || '').replace(/[\r\n\t"]/g, ' ').trim()

// Replay access is independent of live access. Check each recording, not the live icon.
export function recordings(mid, rows, allowMembers = false) {
  const items = new Map()
  for (const row of rows) {
    const member = row?.isPay === '1' && ['10', '14'].includes(row.iconType) && row.payStatus === '6'
    // NFL full games are in playbackList with isPlayback=0, unlike NBA.
    const nfl = member && mid.startsWith('100005:') && row.iconType === '14' &&
      row.isPlayback === '0' && /NFL.*全场回放/.test(row.title)
    if (row?.type !== 'video' || (row.isPlayback !== '1' && !nfl) ||
        (member ? !allowMembers : row.isPay !== '0' || row.iconType !== '0') ||
        !validId(row.vid) || typeof row.covers !== 'string' || !/^[a-zA-Z0-9]{1,32}(?:\+[a-zA-Z0-9]{1,32})*$/.test(row.covers) ||
        row.covers.length > 160 || !/^\d{1,2}:[0-5]\d:[0-5]\d$/.test(row.duration)) continue
    const title = clean(row.title)
    const seconds = row.duration.split(':').reduce((s, n) => s * 60 + Number(n), 0)
    const round = title.match(/第\s*(\d+)\s*局/)
    if (!seconds || (!title.includes('全场') && (member || !round))) continue
    items.set(row.vid, { mid, title, seconds, member, vid: row.vid, covers: row.covers,
      round: round ? Number(round[1]) : 0, original: row.language === '英语' || /英文|原声/.test(title) })
  }
  return [...items.values()]
}

function choose(items, config) {
  const full = items.filter(v => !v.round)
  if (!full.length) return items.slice().sort((a, b) => a.round - b.round)
  const chinese = full.find(v => !v.original && /中文解说/.test(v.title)) || full.find(v => !v.original)
  const originals = full.filter(v => v.original)
  if (!chinese) return originals
  const other = full.filter(v => v !== chinese && !v.original && v.member)
  return [chinese, ...other, ...(config.replayOriginal ? originals : [])]
}

async function fetchRecordings(mid, fetchImpl, signal, member) {
  const res = await fetchImpl('https://matchweb.sports.qq.com/kbs/matchVideoAll?mid=' + mid, {
    headers: { referer: game(mid) }, signal, redirect: 'error'
  })
  if (!res.ok) throw Error('回放目录暂不可用')
  const result = await res.json()
  if (result?.code !== 0 || !Array.isArray(result.data?.playbackList)) throw Error('回放目录响应异常')
  return recordings(mid, result.data.playbackList, member)
}

function channel(item, event) {
  const league = clean(event.event)
  const title = item.title.startsWith(league) || item.title.startsWith('KPL') ? item.title : league + ' ' + item.title
  const suffix = item.member ? (item.original && !/英文|原声/.test(title) ? '（会员·原声）' : '（会员）') : ''
  return { name: title.trim() + suffix, deferredRef: 'txvod-' + item.mid.replace(':', '-') + '-' + item.vid,
    refIdentity: true, relayHls: true, vodSeconds: item.seconds, logo: '', catchup: 'none' }
}

const includeMembers = (config, loggedIn) => config.members !== false && loggedIn()

export function createReplayCatalog({ loggedIn = hasLogin } = {}) {
  const cache = new Map()
  return async (schedule, config, fetchImpl, now, liveByDay = new Map()) => {
    const member = includeMembers(config, loggedIn)
    const events = replayEvents(schedule, now, config)
    const active = new Set(events.map(e => e.mid))
    for (const key of cache.keys()) if (!active.has(key)) cache.delete(key)
    const deadline = AbortSignal.timeout(18000)
    let cursor = 0, failures = 0
    // Limit both concurrency and total refresh time. Never hold up live listings on a failed replay.
    async function worker() {
      while (cursor < events.length) {
        const event = events[cursor++]
        const cached = cache.get(event.mid)
        let items = cached?.items || []
        if (!cached || cached.expires <= now) {
          try {
            deadline.throwIfAborted()
            items = await fetchRecordings(event.mid, fetchImpl, AbortSignal.any([deadline, AbortSignal.timeout(5000)]), true)
            cache.set(event.mid, { items, expires: now + (items.length ? 1200000 : 300000) })
          } catch { failures++ }
        }
        event.channels = choose(member ? items : items.filter(v => !v.member), config).map(item => channel(item, event))
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, events.length) }, worker))
    const groups = ['昨天', '今天', '明天'].map(day => ({
      name: '腾讯体育-' + day,
      dataList: [...(liveByDay.get(day) || []), ...events.filter(e => e.day === day).flatMap(e => e.channels)],
    })).filter(g => g.dataList.length)
    return { groups, warnings: failures ? [failures + ' 场回放目录更新失败，已有条目沿用缓存'] : [] }
  }
}

// A paid catalogue entry alone never authorizes playback. Require a matching
// per-video grant, an unrestricted clear rendition and a complete plain TS playlist.
export function grantedReplay(item, url, result) {
  const data = result?.data
  return item.member && url.origin === 'https://vipapi.sports.qq.com' && url.pathname === '/vip/webPlayer' &&
    url.searchParams.get('vid') === item.vid && result?.code === 0 && String(data?.ret) === '0' &&
    data.isPay === '1' && data.isUserPay === '1' && data.isUserVip === '1'
}

function replayCdn(url) {
  return url.protocol === 'https:' && /\.(tc\.qq\.com|v\.smtcdns\.com|gtimg\.com)$/.test(url.hostname) &&
    !url.port && !url.username && !url.password
}

// Some Chromium builds get a single MP4 instead of HLS. Only use the file
// issued for this public vid, never the first media request (often a pre-roll).
function publicMp4(video) {
  if (![0, '0'].includes(video.enc) || video.isprevid !== 0 || video.cl?.fc !== 0 ||
      !Number.isSafeInteger(video.fs) || video.fs <= 0 ||
      typeof video.fn !== 'string' || !/^[\w-][\w.-]{0,254}\.mp4$/.test(video.fn) ||
      typeof video.fvkey !== 'string' || !video.fvkey || video.fvkey.length > 4096) return null
  const base = video.ul?.ui?.[0]?.url
  if (typeof base !== 'string' || !URL.canParse(base)) return null
  const url = new URL(base)
  if (!replayCdn(url) || !url.pathname.endsWith('/') || url.search || url.hash) return null
  url.pathname += video.fn
  url.searchParams.set('vkey', video.fvkey)
  return url.href
}

export function selectRecording(item, info, granted = false) {
  const video = info?.vl?.vi?.find(v => v.vid === item.vid)
  if (!video || ![0, '0', '0.0'].includes(info.code)) return null
  // Linux can receive a 1920x1080 AVC encode for the public 720P (shd) menu entry.
  // Match that exact rendition. The separate fhd entry can still be restricted.
  const publicShd = !item.member && video.vh === 1080 && video.vw === 1920 && video.hevc === 0 &&
    video.ul?.m3u8 && video.isprevid === 0 && [0, '0'].includes(video.enc) &&
    Number.isSafeInteger(video.fs) && video.fs > 0 && video.totalduration === Math.round(video.td * 1000) &&
    info.fl?.fi?.some(f => f.name === 'shd' && f.lmt === 0 && f.drm === 0 && f.fs === video.fs &&
      Number.isSafeInteger(f.id) && video.keyid?.endsWith('.f' + f.id))
  const tolerance = publicShd ? Math.min(10, item.seconds / 1000) : 2
  if (!(Math.abs(Number(video.td) - item.seconds) <= tolerance) ||
      (!publicShd && !(video.vh > 0 && video.vh <= 720))) return null
  const clear = name => info.fl?.fi?.some(f => f.name === name && f.lmt === 0 && f.drm === 0)
  if (item.member) {
    // Authorized full replays can report preview=60 even after seeking past an hour.
    // Never infer access from that field. vodManifest also rejects all key/URI tags.
    if (!video.ul?.m3u8 || !granted || ![0, 1].includes(video.drm) || !clear(video.vh === 720 ? 'shd' : 'hd') ||
        ![480, 486, 720].includes(video.vh)) return null
  } else if (video.drm !== 0 || !(Number(info.preview) >= item.seconds - 2)) return null
  const canSwitch = clear('shd')
  if (video.vh === 720 && !canSwitch) return null
  if (!video.ul?.m3u8) {
    if (![480, 486, 720].includes(video.vh) || !clear(video.vh === 720 ? 'shd' : 'hd')) return null
    const mp4Url = publicMp4(video)
    return mp4Url ? { video, canSwitch: false, mp4Url } : null
  }
  return { video, canSwitch, renditionSeconds: publicShd ? Number(video.td) : undefined }
}

function playerUrl(item) {
  return 'https://sports.qq.com/kbsweb/video-player.htm?' + new URLSearchParams({ vid: item.vid, covers: item.covers })
}

export async function captureReplay(item, useBrowser = withBrowser) {
  return useBrowser(item.member, async browser => {
    const page = (await browser.pages())[0] || await browser.newPage()
    // Some anonymous Linux players have no quality menu during pre-roll.
    // Use the site's normal 720P preference, only inside the temporary profile.
    if (!item.member && process.platform === 'linux') {
      try {
        await page.evaluateOnNewDocument(() => {
          if (location.origin === 'https://sports.qq.com') {
            localStorage.setItem('__thumbplayer_setting__definition_vod', 'shd')
          }
        })
        const preferred = await readPlayer(item, page, true)
        if (preferred?.mp4Url) return preferred
        if (preferred) return replayManifest(item, preferred)
      } catch { /* Retry the default rendition if the preferred one is unusable. */ }
      await page.goto('about:blank', { timeout: 2000 })
      const fallback = await browser.newPage()
      await fallback.evaluateOnNewDocument(() => {
        if (location.origin === 'https://sports.qq.com') {
          localStorage.removeItem('__thumbplayer_setting__definition_vod')
        }
      })
      return readPlayer(item, fallback)
    }
    const result = await readPlayer(item, page)
    if (result) return result
    // A valid grant occasionally comes with MP4 only. Retry once in the same browser.
    await page.goto('about:blank', { timeout: 2000 })
    const retry = await readPlayer(item, await browser.newPage())
    if (!retry) throw Error('该回放没有 HLS 清单')
    return retry
  }, { allowGpu: true }) // Disabling video acceleration can yield MP4-only responses for NBA replays.
}

async function readPlayer(item, page, upgrading = false) {
  await limitPlayerRequests(page, item.member)
  let selected, grant, pendingInfo, nonHls = false
  function consider(info) {
    const choice = selectRecording(item, info, grant)
    if (choice && (!selected || choice.video.vh > selected.video.vh)) selected = choice
  }
  page.on('response', async res => {
    const u = new URL(res.url())
    if (u.protocol !== 'https:') return
    try {
      if (item.member && u.origin === 'https://vipapi.sports.qq.com' && u.pathname === '/vip/webPlayer' &&
          u.searchParams.get('vid') === item.vid) {
        grant = grantedReplay(item, u, await res.json())
        if (!grant) selected = null
        else if (pendingInfo) consider(pendingInfo)
      } else if (u.hostname.endsWith('.l.qq.com') && u.pathname === '/proxyhttp') {
        const body = await res.json()
        if (!body.vinfo) return
        const info = JSON.parse(body.vinfo)
        const video = info?.vl?.vi?.find(v => v.vid === item.vid)
        if (!video) return
        nonHls = !video.ul?.m3u8
        pendingInfo = info
        consider(info)
      }
    } catch { /* Closed page or unrelated response. */ }
  })
  await page.goto(playerUrl(item), { referer: game(item.mid), waitUntil: 'domcontentloaded', timeout: 10000 })
  for (let i = 0; i < (upgrading ? 45 : 106) && !selected && grant !== false; i++) {
    if (upgrading && pendingInfo) return null
    if (i >= 16 && grant && nonHls) return null
    await delay(80)
  }
  if (upgrading && !selected) return null
  if (!selected) throw Error('没有取得完整回放授权或可用清单')
  if (!upgrading && selected.video.vh < 720 && selected.canSwitch && await switchQuality(page, 'shd')) {
    for (let i = 0; i < 40 && selected && selected.video.vh < 720; i++) await delay(80)
  }
  if (!selected) throw Error('没有取得完整回放授权')
  if (selected.mp4Url) return { mp4Url: selected.mp4Url }
  const { m3u8, ui } = selected.video.ul
  return { m3u8, ui, renditionSeconds: selected.renditionSeconds }
}

function replayManifest(item, media) {
  // A separately packaged shd encode can have slightly different cut points.
  const recording = media.renditionSeconds ? { ...item, seconds: media.renditionSeconds } : item
  // Keep a single copy of the long signed CDN prefix in cache. The shared
  // relay expands relative paths when sending the playlist to the player.
  const manifestUrl = media.ui[0].url
  if (!replayCdn(new URL(manifestUrl))) throw Error('回放清单来源异常')
  return { manifestUrl, manifestText: vodManifest(recording, media, true) }
}

// Preserve VOD timing for seeking.
export function vodManifest(item, ul, relative = false) {
  const raw = ul?.m3u8
  if (typeof raw !== 'string' || raw.length > 2 * 1024 * 1024 || !raw.startsWith('#EXTM3U') ||
      !raw.trimEnd().endsWith('#EXT-X-ENDLIST')) throw Error('缺少完整回放清单')
  const lines = raw.trim().split(/\r?\n/)
  if (lines.shift() !== '#EXTM3U' || lines.pop() !== '#EXT-X-ENDLIST') throw Error('回放格式错误')
  const out = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD']
  let seconds = 0, expecting = false, extra = 0
  for (const line of lines) {
    if (!line || line === '#EXT-X-PLAYLIST-TYPE:VOD') continue
    if (/^#EXT-X-(VERSION|MEDIA-SEQUENCE|TARGETDURATION):\d+$/.test(line)) {
      out.push(line)
      continue
    }
    const duration = line.match(/^#EXTINF:(\d+(?:\.\d+)?)(?:,.*)?$/)
    if (duration && !expecting && Number(duration[1]) > 0) {
      seconds += Number(duration[1])
      out.push('#EXTINF:' + duration[1] + ',')
      expecting = true
      continue
    }
    if (!expecting || line.startsWith('#') || line.trim() !== line || line.includes('\r')) throw Error('不支持的回放标签或分片')
    const url = new URL(line, ul.ui[0].url)
    if (!replayCdn(url) || !url.pathname.endsWith('.ts')) throw Error('回放分片来源异常')
    extra += url.href.length - line.length
    out.push(relative ? line : url.href)
    expecting = false
  }
  if (expecting || !seconds || Math.abs(seconds - item.seconds) > 3) throw Error('回放时长不完整')
  out.push('#EXT-X-ENDLIST', '')
  const body = out.join('\n')
  if (body.length > 2 * 1024 * 1024 || body.length + extra > 4 * 1024 * 1024) throw Error('回放清单过大')
  return body
}

export function createReplayProvider({ fetchImpl = fetch, load = captureReplay, now = Date.now,
  loggedIn = hasLogin, version = accountVersion } = {}) {
  const cache = new Map(), pending = new Map()
  let generation = 0, tail = Promise.resolve()
  const unavailable = { url: '', status: 503, desc: '腾讯体育回放暂不可用，请检查网络或稍后重试' }
  async function resolve(ref, config = {}) {
    const match = replayRef.exec(ref)
    const missing = { url: '', status: 404, desc: '当前目录没有这场回放' }
    if (!match || (config.replayToday === false && config.replayYesterday === false)) return missing
    const mid = match[1] + ':' + match[2]
    const member = includeMembers(config, loggedIn)
    const revision = version()
    const key = [ref, member, revision, config.column, config.replayToday, config.replayYesterday, config.replayOriginal,
      Math.floor((now() + 8 * 3600000) / 86400000)].join('/')
    const hit = cache.get(key)
    if (hit?.expires > now()) return hit.result
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= 2) return { ...unavailable, desc: '腾讯体育回放正在解析，请稍后再试' }
    const epoch = generation
    const changed = () => epoch !== generation || version() !== revision || member !== includeMembers(config, loggedIn)
    const job = tail.then(async () => {
      if (changed()) return missing
      // Never trust a bookmarked vid alone. Re-check the date, source and access before launching.
      const schedule = await scheduleData(config, fetchImpl, now())
      if (!replayEvents(schedule, now(), config).some(e => e.mid === mid)) return missing
      const items = await fetchRecordings(mid, fetchImpl, AbortSignal.timeout(6000), member)
      const item = choose(items, config).find(v => v.vid === match[3])
      if (!item || changed()) return missing
      const media = await load(item)
      if (changed()) return missing
      const url = playerUrl(item)
      const result = !item.member && media.mp4Url
        ? { url: media.mp4Url, directRedirect: 'not-hls', desc: item.title }
        : { url, relayHls: true, ...(media.manifestText ? media : replayManifest(item, media)), desc: item.title }
      if (cache.size >= 2) {
        const oldest = cache.keys().next().value
        clearTimeout(cache.get(oldest).timer)
        cache.delete(oldest)
      }
      clearTimeout(cache.get(key)?.timer)
      const timer = setTimeout(() => cache.delete(key), 60000).unref()
      cache.set(key, { result, expires: now() + 60000, timer })
      return result
    }).catch(() => unavailable).finally(() => pending.delete(key))
    pending.set(key, job)
    tail = job.then(() => {})
    return job
  }
  return { resolve, clear() {
    generation++
    for (const entry of cache.values()) clearTimeout(entry.timer)
    cache.clear()
  } }
}
