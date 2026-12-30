import { acceptsAccess, scheduledTime } from './catalog.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { withBrowser } from './session.js'

const numeric = x => typeof x === 'string' && /^[1-9]\d+$/.test(x)
const game = mid => 'https://sports.qq.com/kbsweb/game.htm?mid=' + mid
const denied = msg => Object.assign(new Error(msg), { status: 403 })

export function liveEvent(mid, result, member = false) {
  const d = result?.data, m = d?.matchInfo
  // NBA 经典赛是官网按固定时段播出的节目。即使 ifHasVideo 为 0，仍有独立的
  // 直播播放器。保留节目原名，后续仍要验证在播状态、会员授权及滚动清单。
  const scheduledShow = member && mid.startsWith('100002:') && d?.iconType === '10' &&
    d.ifHasVideo === '0' && m?.matchDesc === 'NBA经典赛'
  if (result?.code !== 0 || m?.mid !== mid || !numeric(d.programId) || !numeric(d.liveId) ||
      !acceptsAccess(d, member) ||
      (d.ifHasVideo !== '1' && !scheduledShow) ||
      m.livePeriod !== '1' || !['0', '1'].includes(m.matchPeriod) || m.liveType !== '3') {
    throw denied('不符合当前模式的在播视频')
  }
  const title = [m.matchDesc, [m.leftName, m.rightName].filter(Boolean).join(' vs ')].join(' ').replace(/[\r\n]/g, ' ')
  const query = new URLSearchParams({ channelId: d.liveId, pid: d.programId, mid, iconType: d.iconType })
  return { mid, title, member, pid: d.programId, channel: d.liveId.slice(0, -2),
    page: 'https://sports.qq.com/kbsweb/live-player.htm?' + query }
}

export async function current(mid, member, fetchImpl) {
  if (!/^\d{1,12}:\d{1,16}$/.test(mid)) throw new Error('需要比赛 ID')
  const res = await fetchImpl('https://matchweb.sports.qq.com/kbs/matchDetail?mid=' + mid, {
    headers: { referer: game(mid) }, signal: AbortSignal.timeout(8000), redirect: 'error'
  })
  if (!res.ok) throw new Error('官网赛事状态不可用')
  const body = await res.json()
  const paid = body?.data?.isPay === '1'
  if (paid && !member) throw denied('该场需要会员授权')
  const match = body?.data?.matchInfo
  if (body?.code === 0 && match?.mid === mid && match.liveType === '3' &&
      match.livePeriod === '0' && match.matchPeriod === '0') {
    const time = scheduledTime(match.startTime)
    const when = time ? '，预计北京时间 ' + match.startTime.slice(5, 10) + ' ' + time + ' 开播' : ''
    throw Object.assign(new Error('腾讯体育暂未开播' + when + '，请开播后再点此频道'), { notStarted: true })
  }
  return liveEvent(mid, body, paid)
}

function permitted(format, member) {
  if (format?.lmt !== 0) return false
  return (format.vip === 0 || (member && format.vip === 1)) && ['hd', 'shd'].includes(format.defn)
}

function cdn(url) {
  return url.protocol === 'https:' && /^txycdn\d+\.video\.qq\.com$/.test(url.hostname) &&
    !url.port && !url.username && !url.password && url.searchParams.get('drmtype') === '0'
}

export function selectLive(event, data) {
  // Only the matching official player can report a missing login. A network
  // error, paid camera or preview alone says nothing about the saved session.
  if (event.member && data?.retcode === 25 && data.pid === event.pid &&
      data.pay_type === 1 && data.isuserpay === 0) {
    throw Object.assign(denied('腾讯体育提示请先登录，请重新扫码'), { loginRequired: true })
  }
  if (data?.retcode !== 0 || data.pid !== event.pid || data.chid !== event.channel ||
      data.preview_info !== null || !Array.isArray(data.format_list) ||
      (event.member ? data.pay_type !== 1 || data.isuserpay !== 1 : data.pay_type !== 0)) {
    throw denied('没有确认本场完整授权')
  }
  for (const line of data.play_list || []) {
    if (!numeric(line.sid) || line.crypt_param?.drmtype !== 0 ||
        !data.format_list.some(f => f.sid === line.sid && f.defn === line.defn && permitted(f, event.member))) continue
    const urls = (line.urls || []).filter(value => {
      try {
        const u = new URL(value)
        return cdn(u) && u.pathname === '/' + line.sid + '.m3u8'
      } catch { return false }
    })
    if (urls.length) return { urls, sid: line.sid, quality: line.defn,
      upgrade: ['shd', 'hd']
        .find(key => data.format_list.some(f => f.defn === key && permitted(f, event.member))) }
  }
  throw denied('无可用的明文 HLS 档位')
}

export async function limitPlayerRequests(page, member) {
  let media = 0
  await page.setRequestInterception(true)
  page.on('request', req => {
    const type = req.resourceType()
    if (member) {
      const url = new URL(req.url())
      if (/ticket|coupon|exchange|redeem|consume|usecard|order|buy|purchase|payorder/i.test(url.pathname) ||
          /(^|\.)pay\./i.test(url.host) || (url.host === 'vipapi.sports.qq.com' && req.method() !== 'GET')) {
        return void req.abort().catch(() => {})
      }
    }
    if (['image','font'].includes(type)) return void req.abort().catch(() => {})
    // The quality menu needs a first frame. Hold extra downloads until the page closes.
    if ((type === 'media' || /\.(?:ts|mp4|m4s|flv)$/i.test(new URL(req.url()).pathname)) && ++media > 2) return
    req.continue().catch(() => {})
  })
}

export function switchQuality(page, target) {
  return page.waitForFunction(key => {
    const button = document.querySelector('.txp_menuitem[data-value="' + key + '"]')
    if (!button || ![...document.querySelectorAll('video')].some(v => v.videoWidth)) return false
    button.click()
    return true
  }, { timeout: 4000, polling: 100 }, target).catch(() => false)
}

export function authorize(event, useBrowser = withBrowser) {
  return useBrowser(event.member, async browser => {
    const page = (await browser.pages())[0] || await browser.newPage()
    let selected, failure
    await limitPlayerRequests(page, event.member)
    page.on('response', async res => {
      const u = new URL(res.url())
      if (!/^infozb\d*\.video\.qq\.com$/.test(u.hostname) || u.protocol !== 'https:' ||
          u.pathname !== '/cgi-bin/getliveinfo' || u.searchParams.get('pid') !== event.pid ||
          u.searchParams.get('cnlid') !== event.channel + '00') return
      try { selected = selectLive(event, await res.json()) }
      catch (error) { failure = error }
    })
    await page.goto(event.page, { referer: game(event.mid), waitUntil: 'domcontentloaded', timeout: 10000 })
    for (let n = 0; n < 100 && !selected && !failure; n++) await sleep(75)
    if (failure) throw failure
    if (!selected) throw new Error('未返回直播信息')
    const target = selected.upgrade
    if (target && selected.quality !== target) {
      const switched = await switchQuality(page, target)
      for (let n = 0; switched && n < 40 && !failure && selected.quality !== target; n++) await sleep(75)
    }
    if (failure) throw failure
    return selected
  })
}

// Keep the moving window only. Never pass foreign URI tags or key tags to the client.
export function normalize(text, url, sid) {
  if (!text.startsWith('#EXTM3U') || !/^#EXT-X-MEDIA-SEQUENCE:\d+/m.test(text) ||
      !/^#EXT-X-TARGETDURATION:\d+/m.test(text) || /#EXT-X-(?:ENDLIST|KEY|SESSION-KEY|MAP|STREAM-INF)|URI=/i.test(text)) {
    throw denied('清单不符合明文直播格式')
  }
  const output = []
  let parts = 0, expecting = false
  for (const line of text.trim().split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('#')) {
      if (/^#EXTINF:\d+(?:\.\d+)?,/.test(line)) {
        if (expecting) throw new Error('分片缺失')
        expecting = true
      } else if (!/^#(?:EXTM3U$|EXT-X-(?:VERSION|MEDIA-SEQUENCE|TARGETDURATION|DISCONTINUITY|PROGRAM-DATE-TIME)\b)/.test(line)) continue
      output.push(line)
      continue
    }
    const u = new URL(line, url)
    if (!expecting || !cdn(u) || !u.pathname.startsWith('/' + sid + '-') || !/^\/\d+-\d+\.ts$/.test(u.pathname)) {
      throw denied('未确认分片来源')
    }
    output.push(u.href)
    expecting = false
    parts++
  }
  if (parts < 2 || expecting) throw new Error('清单不完整')
  return output.join('\n') + '\n'
}

export async function manifest(session, fetchImpl) {
  // A single CDN can time out even after the player has granted access. Retry
  // the same grant once on transport/5xx errors only, without relaunching Chrome.
  const urls = session.urls
  const attempts = urls.length === 1 ? 2 : urls.length
  for (let i = 0; i < attempts; i++) {
    const url = urls[i] ?? urls[0]
    if (i && urls.length === 1) await sleep(150)
    let text
    try {
      const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(4500) })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        if (res.status === 401 || res.status === 403) throw denied('清单访问未获授权')
        if (res.status < 500 && urls.length === 1) break
        continue
      }
      text = await res.text()
    } catch (err) {
      if (err.status === 403) throw err
      continue
    }
    return { url, manifestUrl: url, manifestText: normalize(text, url, session.sid) }
  }
  throw new Error('官方清单不可用')
}
