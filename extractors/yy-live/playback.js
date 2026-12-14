import { launchBrowser, closeBrowser } from '../../utils/browserLauncher.js'
import { roomList, roomUrl, parsePage, refFor } from './catalog.js'

// 只接受官网播放器给本房间请求的 HTTPS FLV，转发时对每次跳转重复校验。
export function mediaUrl(raw, room) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !/^[a-z0-9-]+-flv-web\.yy\.com$/.test(url.hostname) ||
      !url.pathname.startsWith('/live/15013_xv_' + room.sid + '_' + room.ssid + '_') ||
      !url.pathname.endsWith('.flv')) throw Error('无效的 YY 直播地址')
  return url.href
}

async function publicStream(entry) {
  const label = 'YY 直播'
  // 房间信息和 FLV 都由 Node 直连。临时浏览器沿用同一出口，不影响系统或其他模块。
  const browser = await launchBrowser({
    label, waitMs: 5000,
    launchOptions: { args: ['--no-proxy-server'], timeout: 10000, protocolTimeout: 15000 },
  })
  try {
    const page = await browser.newPage()
    // 让官网游客播放器自行选线，拦下视频请求后立即关闭浏览器。服务器只建一条媒体连接。
    await page.setRequestInterception(true)
    let resolveMedia
    const found = new Promise(resolve => { resolveMedia = resolve })
    const candidates = []
    let room
    function consider(raw) {
      if (!room) { candidates.push(raw); return }
      try { resolveMedia(mediaUrl(raw, room)) } catch { /* 跳过广告、其他房间或非官网线路 */ }
    }
    page.on('request', req => {
      const video = /\.flv(?:\?|$)/i.test(req.url())
      if (video) consider(req.url())
      const target = new URL(req.url())
      const skip = video || ['image', 'font', 'media'].includes(req.resourceType()) ||
        target.protocol !== 'https:' || !/[.](yy|yystatic)[.]com$/.test(target.host)
      void (skip ? req.abort() : req.continue()).catch(() => {})
    })
    const response = await page.goto(roomUrl(entry), { waitUntil: 'domcontentloaded', timeout: 12000 })
    if (!response?.ok() || new URL(response.url()).origin !== 'https://www.yy.com') throw Error('房间无法打开')
    room = parsePage(await response.text(), entry)
    if (!room) return { url: '', status: 404, desc: 'YY 房间已更换节目，请刷新频道列表' }
    for (const candidate of candidates) consider(candidate)
    let timer
    try {
      const url = await Promise.race([found, new Promise(resolve => { timer = setTimeout(resolve, 12000) })])
      if (!url) return { url: '', status: 503, desc: 'YY 房间未开播或暂无公开画面' }
      return { url, streamType: 'flv', validateMediaUrl: value => mediaUrl(value, room) }
    } finally { clearTimeout(timer) }
  } finally { await closeBrowser(browser, { label }) }
}

// 合并同一房间同时到达的请求。重连重新取址，不把临时播放地址写进频道缓存。
const pending = new Map()
export async function resolveRoom(ref, { config = {}, open = publicStream } = {}) {
  const entry = roomList(config).find(item => refFor(item) === ref)
  if (!entry) return { url: '', status: 404, desc: '未配置此 YY 房间' }
  const key = ref + ':' + (entry.title || '')
  if (!pending.has(key)) {
    const job = Promise.resolve().then(() => open(entry))
      .catch(() => ({ url: '', status: 502, desc: 'YY 游客播放页加载失败，请检查 Chromium 和网络连接' }))
      .finally(() => pending.delete(key))
    pending.set(key, job)
  }
  return pending.get(key)
}
