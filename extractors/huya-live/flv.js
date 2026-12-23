// 仅收集官网播放器为本次点播生成的原始请求。每个 CDN 的 URL 和请求头成对使用。
import { launchBrowser, closeBrowser } from '../../utils/browserLauncher.js'
import { directFetch } from '../../utils/systemProxy.js'
import { printYellow } from '../../utils/colorOut.js'
import { normalizeRoom, resolveRoomNumber } from './catalog.js'

const mobileUA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36'
const allowedHeaders = new Set(['user-agent', 'referer', 'origin', 'accept'])
const hs = 'hs.flv.huya.com'

export function validateFlvUrl(value, previous) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !url.pathname.endsWith('.flv')) throw new Error('虎牙 FLV 地址无效')
  if (/^[a-z0-9-]+\.flv\.huya\.com$/.test(url.hostname)) return value
  // 外部 CDN 只能由对应虎牙线路调度，不能直接作为入口或更换视频文件。
  if (previous) {
    const from = new URL(previous)
    if (from.pathname.startsWith('/src/')) {
      if (from.origin === 'https://tx.flv.huya.com' && /^[a-f0-9_]+\.bytefcdnrd\.com$/.test(url.hostname)
          && from.pathname === url.pathname) return value
      if (from.origin === 'https://al.flv.huya.com' && /^[a-z0-9-]+\.mobgslb\.tbcache\.com$/.test(url.hostname)
          && url.pathname.replace(/^\/[^/]+\//, '/') === from.pathname) return value
    }
  }
  throw new Error('非虎牙 FLV 线路')
}

export async function playerLines(page, room, timeoutMs) {
  const cdp = await page.createCDPSession()
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 412, height: 890, deviceScaleFactor: 2, mobile: true,
  })
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: mobileUA, platform: 'Android' })
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: 'https://*.flv.huya.com/*', requestStage: 'Request' }],
  })
  const lines = new Map()
  return new Promise((resolve, reject) => {
    let collectTimer, done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(collectTimer)
      cdp.off('Fetch.requestPaused', paused)
      page.off('close', finish)
      if (!lines.size) return reject(new Error('官网播放器未返回直播地址'))
      const first = lines.get(hs)
      lines.delete(hs)
      resolve([first, ...lines.values()].filter(Boolean).slice(0, 3))
    }
    const paused = ({ requestId, request }) => {
      let host
      if (request.method === 'GET') {
        try { host = new URL(validateFlvUrl(request.url)).hostname } catch { /* 非直播请求 */ }
      }
      if (!host) {
        cdp.send('Fetch.continueRequest', { requestId }).catch(finish)
        return
      }
      const upstreamHeaders = Object.fromEntries(Object.entries(request.headers)
        .filter(([key]) => allowedHeaders.has(key.toLowerCase())))
      lines.set(host, { url: request.url, upstreamHeaders })
      if (lines.has(hs) && lines.size >= 3) return finish()
      // 中止浏览器侧的下载，让官网播放器按原有回退顺序给出备选线路。
      // 一般每约一秒出现下一条。重复地址不得延长等待，单线路房间也能及时返回。
      collectTimer ??= setTimeout(finish, 2600)
      cdp.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }).catch(finish)
    }
    const timer = setTimeout(finish, timeoutMs)
    page.once('close', finish)
    cdp.on('Fetch.requestPaused', paused)
    cdp.send('Page.navigate', { url: 'https://m.huya.com/' + room })
      .then(result => { if (result.errorText) finish() }, finish)
  })
}

async function fromPlayer(room, deadline) {
  const label = '虎牙 ' + room
  const browser = await launchBrowser({
    label, waitMs: 2000, launchOptions: { args: ['--no-proxy-server'], timeout: 5000 },
  })
  try {
    const page = await browser.newPage()
    return await playerLines(page, room, Math.max(1, deadline - Date.now()))
  } finally {
    await closeBrowser(browser, { label, timeoutMs: 1000 })
  }
}

export async function resolveFlv(roomRef, ctx = {}) {
  // Ceau 在约 15 秒内没有收到数据就会放弃。为连 CDN 和换线留出时间。
  const started = Date.now()
  try {
    const room = await resolveRoomNumber(normalizeRoom(roomRef), {
      timeoutMs: Math.min(ctx.timeoutMs || 3000, 3000), fetchImpl: ctx.fetchImpl,
    })
    const [media, ...fallbacks] = await fromPlayer(room, started + 8500)
    return {
      ...media, streamType: 'flv', validateMediaUrl: validateFlvUrl,
      flvOptions: {
        fetchImpl: directFetch, fallbacks, startupDeadline: started + 13500,
        onSwitch: (from, to) => printYellow(`虎牙 ${room}：${from} 起播失败，改走 ${to}`),
      },
    }
  } catch {
    return { url: '', status: 503, desc: '虎牙 FLV 暂不可用，请检查房间是否在播及服务器 Chromium，或切换到 HLS。' }
  }
}
