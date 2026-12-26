#!/usr/bin/env node
/**
 * app.js 央视频本地媒体路由回归测试。
 *
 * 直接经过真实 HTTP 入口，覆盖密码/用户令牌前缀、master/子清单、HEAD、Range、
 * 404，以及远端 Host 对 browserLoginStart 的限制。测试预置内存 fMP4 片段，并把
 * ensureBrowser 换成“调用即失败”的哨兵，所以不会启动真实 Chromium。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PASS = 'routepass'
const USER_TOKEN = 'route_token_1234'
const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-ysp-app-route-'))

async function freePort() {
  const probe = http.createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', resolve)
  })
  const selected = probe.address().port
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return selected
}

const PORT = await freePort()

// 项目模块会在 import 时读取这些值，必须先设置。空白模式让 app 启动回调不抓远端源。
process.env.mdataDir = DATA_DIR
process.env.mport = String(PORT)
process.env.mpass = PASS
process.env.mblank = 'true'
process.env.mbuiltInSourcesUrl = ''
process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1,localhost'

writeFileSync(join(DATA_DIR, 'users.json'), JSON.stringify({
  users: [{
    id: 'u_route_test',
    name: '路由测试用户',
    token: USER_TOKEN,
    enabled: true,
    expiresAt: null,
  }],
}))
writeFileSync(join(DATA_DIR, 'external-sources.json'), JSON.stringify({
  enabled: false,
  updateOnStartup: false,
  sources: [],
}))

const { AUTH_CHANNEL_BY_REF } = await import('../extractors/yangshipin/channels.js')
const { createTrackState } = await import('../extractors/yangshipin/vip-bridge.js')
const { runtime, runLoginKeepalive } = await import('../extractors/yangshipin/runtime.js')

const channel = AUTH_CHANNEL_BY_REF.get('ysp-vip-cctvfyzq')
const mediaBody = Buffer.from('0123456789')
const initBody = Buffer.from('fake-init')

function readyTrack() {
  return {
    ...createTrackState(),
    init: initBody,
    timescale: 90_000,
    lastChunkAt: Date.now(),
    segments: new Map([[
      7,
      { sequence: 7, sourceSequence: 7, duration: 4, epoch: 0, discontinuity: false, body: mediaBody },
    ]]),
    segmentBytes: mediaBody.length,
  }
}

let chromiumStarts = 0
runtime.browserSession.ensureBrowser = async () => {
  chromiumStarts++
  throw new Error('回归测试禁止启动 Chromium')
}
runtime.vipBridge.streams.set(channel.id, {
  channel,
  streamId: 23,
  touched: Date.now(),
  draining: null,
  ready: null,
  page: {
    isClosed: () => false,
    evaluate: async () => [],
    close: async () => {},
  },
  audio: readyTrack(),
  video: readyTrack(),
})

function request(path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method,
      headers: {
        Host: `127.0.0.1:${PORT}`,
        Connection: 'close',
        ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        ...headers,
      },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }))
    })
    req.once('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

async function waitForApp() {
  let lastError
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await request('/favicon.ico')
      if (response.status === 200) return
    } catch (error) {
      lastError = error
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw lastError || new Error('app.js 未开始监听')
}

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log(`  ✅ ${name}`)
}

console.log('app.js 央视频本地媒体路由回归测试')

try {
  await import('../app.js')
  await waitForApp()

  await check('三台超高清沿用鉴权和订阅入口，切换配置后只改变新主清单', async () => {
    const { getExtractorManager } = await import('../utils/extractorManager.js')
    const manager = getExtractorManager()
    // 没存过这项设置：默认 CCTV、CGTN 共 26 台走投屏，普通台的订阅地址也给投屏主清单
    assert.equal(manager.effectiveConfig((await import('../extractors/yangshipin/index.js')).default).uhdSource, 'all')
    const byDefault = await request('/' + PASS + '/relay/ysp-cctv1.m3u8')
    assert(byDefault.body.toString().includes('/' + PASS + '/ysp-cast/cast/ysp-cctv1.m3u8'))
    for (const ref of ['ysp-cctv4k', 'ysp-cctv164k', 'ysp-cctv8k']) {
      const head = await request('/' + PASS + '/relay/' + ref + '.m3u8', { method: 'HEAD' })
      assert.equal(head.status, 200)
      const cast = await request('/' + PASS + '/relay/' + ref + '.m3u8')
      assert.match(cast.body.toString(), new RegExp('/' + PASS + '/ysp-cast/cast/' + ref + '\\.m3u8'))
      const user = await request('/u/' + USER_TOKEN + '/proxy/' + ref + '.m3u8')
      assert(user.body.toString().includes('/u/' + USER_TOKEN + '/ysp-cast/cast/' + ref + '.m3u8'))
    }
    manager.updateModuleConfig('yangshipin', { uhdSource: 'main' })
    const main = await request('/' + PASS + '/relay/ysp-cctv8k.m3u8')
    assert(main.body.toString().includes('/' + PASS + '/ysp-cast/main/ysp-cctv8k.m3u8'))
    assert.throws(() => manager.updateModuleConfig('yangshipin', { uhdSource: 'invalid' }))
    assert.equal(manager.effectiveConfig((await import('../extractors/yangshipin/index.js')).default).uhdSource, 'main')
    // 「CCTV、CGTN 共 26 台」：普通台的同一个订阅地址改给投屏主清单（issue #240）；默认档的普通台见下面清单直出那条
    manager.updateModuleConfig('yangshipin', { uhdSource: 'all' })
    for (const ref of ['ysp-cctv1', 'ysp-cgtnfy', 'ysp-cctv8k']) {
      const all = await request('/' + PASS + '/relay/' + ref + '.m3u8')
      assert.equal(all.status, 200)
      assert(all.body.toString().includes('/' + PASS + '/ysp-cast/cast/' + ref + '.m3u8'), ref)
    }
    const allUser = await request('/u/' + USER_TOKEN + '/proxy/ysp-cctv13.m3u8')
    assert(allUser.body.toString().includes('/u/' + USER_TOKEN + '/ysp-cast/cast/ysp-cctv13.m3u8'))
    manager.updateModuleConfig('yangshipin', { uhdSource: 'cast' })
    assert.equal(existsSync(join(DATA_DIR, 'yangshipin/cast-device')), false, '主清单、HEAD和设置不启动取票服务')
    assert.notEqual((await request('/ysp-cast/cast/ysp-cctv8k.m3u8')).status, 200, '固定来源路径也要鉴权')
    assert.equal(chromiumStarts, 0)
  })

  await check('后台直播模式可保存，旧客户端保持实时，新客户端使用时移，手动改回不打断时移', async () => {
    const { getExtractorManager } = await import('../utils/extractorManager.js')
    const manager = getExtractorManager()
    const ysp = (await import('../extractors/yangshipin/index.js')).default
    const get = ua => request(`/${PASS}/relay/ysp-gxws.m3u8`, { headers: { 'User-Agent': ua } })
    const save = liveMode => manager.updateModuleConfig('yangshipin', { liveMode })
    const realFetch = globalThis.fetch
    const times = []
    globalThis.fetch = async url => {
      const u = new URL(url)
      if (u.hostname === 'bkliveinfo.ysp.cctv.cn') {
        const time = Number(u.searchParams.get('playbacktime'))
        times.push(time)
        const host = time ? 'tlivecloud-playback-cdn' : 'live'
        return Response.json({ iretcode: 0, playurl: `https://${host}.ysp.cctv.cn/index.m3u8` })
      }
      return new Response('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\n10.ts\n')
    }
    try {
      assert.equal(manager.effectiveConfig(ysp).liveMode, 'live')
      assert.match((await get('old')).body.toString(), /live\.ysp\.cctv\.cn/)
      save('timeshift')
      assert.equal(JSON.parse(readFileSync(join(DATA_DIR, 'extractors.json'))).modules.yangshipin.config.liveMode, 'timeshift')
      assert.equal(manager.effectiveConfig(ysp).uhdSource, 'cast')
      assert.throws(() => save('auto'))
      assert.match((await get('old')).body.toString(), /live\.ysp\.cctv\.cn/)
      const before = Math.floor(Date.now() / 1000)
      assert.match((await get('new')).body.toString(), /tlivecloud-playback-cdn/)
      assert.equal(times[0], 0)
      assert.ok(times[1] >= before - 20 && times[1] <= Math.floor(Date.now() / 1000) - 20)
      save('live')
      assert.match((await get('new')).body.toString(), /tlivecloud-playback-cdn/)
      assert.match((await get('third')).body.toString(), /live\.ysp\.cctv\.cn/)
      assert.equal(times.length, 2, '各模式只取一次票')
    } finally {
      globalThis.fetch = realFetch
      ysp.clearResolveCache()
    }
  })

  await check('mpass + relay/proxy master 保留密码前缀，并指向本机音视频子清单', async () => {
    const response = await request(`/${PASS}/relay/ysp-vip-cctvfyzq.m3u8?session=pass`)
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^application\/vnd\.apple\.mpegurl/)
    const text = response.body.toString()
    assert.match(text, new RegExp(`/${PASS}/ysp-vip/${channel.id}/audio\\.m3u8`))
    assert.match(text, new RegExp(`/${PASS}/ysp-vip/${channel.id}/video\\.m3u8`))

    // 全代理版订阅会套 /proxy/<ref>.m3u8；VIP 本身已是本机媒体，入口必须仍
    // 由模块接管，不能误落到通用上游代理或账号段解析。
    const proxied = await request(`/${PASS}/proxy/ysp-vip-cctvfyzq.m3u8?session=pass`)
    assert.equal(proxied.status, 200)
    assert.match(proxied.body.toString(), new RegExp(`/${PASS}/ysp-vip/${channel.id}/video\\.m3u8`))
  })

  await check('公开频道清单直出：libVLC 拿到带垫片的清单，垫片地址带访问前缀且取得到；其他播放器和全代理照旧', async () => {
    const realFetch = globalThis.fetch
    const upstream = [
      '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:500', '#EXT-X-TARGETDURATION:9',
      '#EXTINF:8.880,', 'https://hlslive-tx-cdn.ysp.cctv.cn/TOKEN/2024078203-500.ts',
      '#EXTINF:4.200,', 'https://hlslive-tx-cdn.ysp.cctv.cn/TOKEN/2024078203-501.ts',
      '#EXTINF:5.000,', 'https://hlslive-tx-cdn.ysp.cctv.cn/TOKEN/2024078203-502.ts',
    ].join('\n') + '\n'
    globalThis.fetch = async url => String(url).startsWith('https://bkliveinfo.ysp.cctv.cn/')
      ? Response.json({ iretcode: 0, playurl: 'https://hlslive-tx-cdn.ysp.cctv.cn/TOKEN/2024078203.m3u8' })
      : new Response(upstream, { status: 200 })
    try {
      const vlc = { 'User-Agent': 'VLC/4.0.0-dev LibVLC/4.0.0-dev' }
      const viaPass = await request(`/${PASS}/relay/ysp-cctv2.m3u8`, { headers: vlc })
      assert.equal(viaPass.status, 200)
      const text = viaPass.body.toString()
      const filler = `http://127.0.0.1:${PORT}/${PASS}/ysp-pad.ts`
      assert.equal(text.split('\n').filter(line => line === filler).length, 5, '头上两个 + 每片后面一个')
      assert.ok(text.trimEnd().endsWith(filler), '清单最后一项是垫片')
      assert.match(text, /#EXT-X-MEDIA-SEQUENCE:998\n/)
      assert.match(text, /#EXT-X-TARGETDURATION:5\n/)
      assert.match(text, /#EXTINF:8\.870,\nhttps:\/\/hlslive-tx-cdn\.ysp\.cctv\.cn\/TOKEN\/2024078203-500\.ts\n/)

      const viaToken = await request(`/u/${USER_TOKEN}/relay/ysp-cctv2.m3u8`, { headers: vlc })
      assert.ok(viaToken.body.toString().includes(`http://127.0.0.1:${PORT}/u/${USER_TOKEN}/ysp-pad.ts`))
      const behindProxy = await request(`/${PASS}/relay/ysp-cctv2.m3u8`, {
        headers: { ...vlc, 'X-Forwarded-Host': 'tv.example.com', 'X-Forwarded-Proto': 'https' },
      })
      assert.ok(behindProxy.body.toString().includes(`https://tv.example.com/${PASS}/ysp-pad.ts`))

      for (const path of [`/${PASS}/ysp-pad.ts`, `/u/${USER_TOKEN}/ysp-pad.ts`]) {
        const pad = await request(path, { headers: vlc })
        assert.equal(pad.status, 200)
        assert.equal(pad.headers['content-type'], 'video/mp2t')
        assert.equal(pad.body.length, 188 * 200)
      }
      const head = await request(`/${PASS}/ysp-pad.ts`, { method: 'HEAD', headers: vlc })
      assert.equal(head.status, 200)
      assert.equal(head.body.length, 0)
      const noPass = await request('/ysp-pad.ts', { headers: vlc })
      assert.notEqual(noPass.status, 200, '没带访问前缀不给')

      const other = await request(`/${PASS}/relay/ysp-cctv2.m3u8`, { headers: { 'User-Agent': 'AppleCoreMedia/1.0.0' } })
      assert.equal(other.body.toString().includes('ysp-pad'), false, '其他播放器拿原样清单')
      assert.match(other.body.toString(), /#EXT-X-TARGETDURATION:9\n/)
      const proxied = await request(`/${PASS}/proxy/ysp-cctv2.m3u8`, { headers: vlc })
      assert.equal(proxied.status, 200)
      assert.equal(proxied.body.toString().includes('ysp-pad'), false, '全代理不换视图')
      const { getExtractorManager } = await import('../utils/extractorManager.js')
      const manager = getExtractorManager()
      const fetchBeforeSave = globalThis.fetch
      let newRequests = 0
      globalThis.fetch = (...args) => { newRequests++; return fetchBeforeSave(...args) }
      manager.updateModuleConfig('yangshipin', { uhdSource: 'main' })
      const continued = await request(`/${PASS}/relay/ysp-cctv2.m3u8`, { headers: vlc })
      assert.equal(continued.status, 200)
      assert.equal(newRequests, 0, '仅保存超高清来源不能清空普通频道在播票据/清单缓存')
      manager.updateModuleConfig('yangshipin', { uhdSource: 'cast' })
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await check('/u token + relay master 与子清单都保留用户令牌前缀', async () => {
    const master = await request(`/u/${USER_TOKEN}/relay/ysp-vip-cctvfyzq.m3u8?session=user`)
    assert.equal(master.status, 200)
    assert.match(master.body.toString(), new RegExp(`/u/${USER_TOKEN}/ysp-vip/${channel.id}/video\\.m3u8`))

    const child = await request(`/u/${USER_TOKEN}/ysp-vip/${channel.id}/video.m3u8`)
    assert.equal(child.status, 200)
    const text = child.body.toString()
    assert.match(text, new RegExp(`#EXT-X-MAP:URI="/u/${USER_TOKEN}/ysp-vip/${channel.id}/video/init\\.mp4\\?v=23-0"`))
    assert.match(text, new RegExp(`/u/${USER_TOKEN}/ysp-vip/${channel.id}/video/7\\.m4s\\?v=23-0`))
  })

  await check('mpass 子清单保留密码前缀，HEAD 本地回答且不返回正文', async () => {
    const child = await request(`/${PASS}/ysp-vip/${channel.id}/audio.m3u8`)
    assert.equal(child.status, 200)
    assert.match(child.body.toString(), new RegExp(`/${PASS}/ysp-vip/${channel.id}/audio/7\\.m4s\\?v=23-0`))

    const head = await request(`/${PASS}/relay/ysp-vip-cctvfyzq.m3u8?session=head`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.body.length, 0)
    assert.ok(Number(head.headers['content-length']) > 0)
  })

  await check('分片 GET/HEAD 支持 Range，过期分片明确 404', async () => {
    const path = `/${PASS}/ysp-vip/${channel.id}/video/7.m4s`
    const ranged = await request(path, { headers: { Range: 'bytes=2-5' } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.body.toString(), '2345')
    assert.equal(ranged.headers['content-range'], 'bytes 2-5/10')
    assert.equal(ranged.headers['content-length'], '4')

    const head = await request(path, { method: 'HEAD', headers: { Range: 'bytes=2-5' } })
    assert.equal(head.status, 206)
    assert.equal(head.body.length, 0)
    assert.equal(head.headers['content-range'], 'bytes 2-5/10')
    assert.equal(head.headers['content-length'], '4')

    const missing = await request(`/${PASS}/ysp-vip/${channel.id}/video/8.m4s`)
    assert.equal(missing.status, 404)
    assert.match(missing.body.toString(), /片段已过期/)
  })

  await check('远端 Host 拒绝 browserLoginStart，但允许只读 status', async () => {
    const headers = {
      Host: `nas.example.test:${PORT}`,
      'Content-Type': 'application/json',
    }
    const start = await request(`/${PASS}/api/extractors`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'browserLoginStart', id: 'yangshipin' }),
    })
    assert.equal(start.status, 403)
    assert.equal(JSON.parse(start.body).code, 'LOCAL_BROWSER_LOGIN_ONLY')

    const status = await request(`/${PASS}/api/extractors`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'browserLoginStatus', id: 'yangshipin' }),
    })
    assert.equal(status.status, 200)
    const payload = JSON.parse(status.body)
    assert.equal(payload.success, true)
    assert.equal(payload.data.running, false)
  })

  await check('导入登录态不受「仅本机」限制：远端 Host 可调用；内容不对时在解析阶段就拒绝，不启动 Chromium', async () => {
    const headers = { Host: `nas.example.test:${PORT}`, 'Content-Type': 'application/json' }
    const post = payload => request(`/${PASS}/api/extractors`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'browserLoginImport', id: 'yangshipin', payload }),
    })
    const noIdentity = await post('ysp_pc=1; ysp_uv=2')
    // 动作失败按既有约定回 400 + {success:false}，但绝不能是 403 LOCAL_BROWSER_LOGIN_ONLY
    assert.equal(noIdentity.status, 400, noIdentity.body.toString())
    const denied = JSON.parse(noIdentity.body)
    assert.equal(denied.success, false)
    assert.notEqual(denied.code, 'LOCAL_BROWSER_LOGIN_ONLY')
    assert.match(denied.message, /会话 cookie/)

    const empty = JSON.parse((await post('')).body)
    assert.equal(empty.success, false)
    assert.match(empty.message, /粘贴/)

    const notString = JSON.parse((await request(`/${PASS}/api/extractors`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'browserLoginImport', id: 'yangshipin', payload: { cookies: {} } }),
    })).body)
    assert.equal(notString.success, false)
  })

  await check('关联标记只在官网确认登录后写入、未登录即清除；未关联时保活直接跳过、不碰浏览器', async () => {
    const marker = runtime.loginLink.markerPath
    assert.ok(marker.startsWith(DATA_DIR), '标记必须落在数据目录')
    assert.equal(existsSync(marker), false)
    assert.deepEqual(await runLoginKeepalive(), { skipped: 'unlinked' })

    const t0 = Date.now()
    runtime.loginLink.remember({ authenticated: true, account: { nickname: '测试账号', vip: true } }, t0)
    assert.equal(existsSync(marker), true)
    assert.equal(runtime.loginLink.read().nickname, '测试账号')
    assert.equal(runtime.loginLink.read().vip, true)
    const linkedAt = runtime.loginLink.read().linkedAt
    runtime.loginLink.remember({ authenticated: true, account: { nickname: '测试账号', vip: true } }, t0 + 1_000)
    assert.equal(runtime.loginLink.read().linkedAt, linkedAt, '重复确认不改首次关联时间')

    // 单次读到未登录先不动标记，隔开 20 秒以上再读到才清
    runtime.loginLink.remember({ authenticated: false, account: null }, t0 + 2_000)
    assert.equal(existsSync(marker), true)
    runtime.loginLink.remember({ authenticated: false, account: null }, t0 + 60_000)
    assert.equal(existsSync(marker), false)
    assert.deepEqual(await runLoginKeepalive(), { skipped: 'unlinked' })
  })

  await check('客户端批量探测：同一客户端连续 GET 多个公开频道，第 6 个起本地拒绝、不再打上游；别的客户端不受影响', async () => {
    // 新频道桩成 403；前面测过的 CCTV2 则仍有共享刷新窗口内的有效清单。
    const realFetch = globalThis.fetch
    let upstream = 0
    globalThis.fetch = async () => { upstream++; return new Response('denied', { status: 403 }) }
    try {
      const outcomes = []
      for (const ref of ['cctv1', 'cctv2', 'cctv3', 'cctv4', 'cctv5', 'cctv6', 'cctv7', 'cctv8']) {
        const before = upstream
        const response = await request(`/${PASS}/relay/ysp-${ref}.m3u8`, { headers: { 'User-Agent': 'scan-test/1.0' } })
        outcomes.push({ status: response.status, body: response.body.toString(), hit: upstream > before })
      }
      assert.ok(outcomes.slice(0, 5).filter((_, i) => i !== 1).every(o => o.hit), '前 5 个台中的新频道正常进解析链')
      assert.match(outcomes[1].body, /^#EXTM3U/, '已经在播的 CCTV2 继续拿有效清单')
      assert.equal(outcomes[1].hit, false, '有效共享清单不因扫描重复打上游')
      assert.ok(outcomes.slice(5).every(o => !o.hit), '第 6 个起一枪都不打上游')
      assert.ok(outcomes.slice(5).every(o => o.status === 200 && o.body.includes('批量探测')), '拒绝仍是 code 200 + 中文原因')
      const before = upstream
      const other = await request(`/${PASS}/relay/ysp-cctv1.m3u8`, { headers: { 'User-Agent': 'viewer-test/1.0' } })
      assert.equal(other.body.toString().includes('批量探测'), false, '另一个客户端不受影响')
      assert.ok(upstream > before, '另一个客户端照常进解析链')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  await check('会员频道批量探测：未在跑的台第 6 个起回 429、不启动解扰桥；已在跑的台照常给；别的客户端不受影响', async () => {
    const scanner = { 'User-Agent': 'vip-scan/1.0' }
    const idle = ['cctvsjdl', 'cctvfyyl', 'cctvbqkj', 'cctvgfew', 'cctvnxss', 'cctvwhjp', 'cctvtq', 'cctvdszn', 'cctvwsjk']
    const statuses = []
    for (const id of idle) {
      const response = await request(`/${PASS}/relay/ysp-vip-${id}.m3u8`, { headers: scanner })
      statuses.push(response.status)
      if (response.status === 429) {
        assert.equal(response.headers['retry-after'], '5')
        assert.match(response.body.toString(), /批量探测/)
      } else {
        assert.match(response.body.toString(), /^#EXTM3U/, '入口主清单是本地文本，放行不启动桥')
      }
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429, 429, 429])
    // 扫描中：未在跑的台，子清单也拒——子清单才是真正启动解扰桥的请求
    const idleChild = await request(`/${PASS}/ysp-vip/cctvsjdl/video.m3u8`, { headers: scanner })
    assert.equal(idleChild.status, 429)
    // 扫描中：已在跑的台（测试预置的风云足球）入口和子清单照常给
    const liveMaster = await request(`/${PASS}/relay/ysp-vip-cctvfyzq.m3u8`, { headers: scanner })
    assert.equal(liveMaster.status, 200)
    const liveChild = await request(`/${PASS}/ysp-vip/cctvfyzq/video.m3u8`, { headers: scanner })
    assert.equal(liveChild.status, 200)
    assert.match(liveChild.body.toString(), /#EXT-X-MAP/)
    // 别的客户端照常
    const other = await request(`/${PASS}/relay/ysp-vip-cctvsjdl.m3u8`, { headers: { 'User-Agent': 'vip-viewer/1.0' } })
    assert.equal(other.status, 200)
  })

  await check('公开频道一路扫进会员频道算同一次扫描：5 个公开台之后第一个会员台就被拒', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => new Response('denied', { status: 403 })
    try {
      const mixed = { 'User-Agent': 'mixed-scan/1.0' }
      for (const ref of ['cctv9', 'cctv10', 'cctv11', 'cctv12', 'cctv13']) {
        const response = await request(`/${PASS}/relay/ysp-${ref}.m3u8`, { headers: mixed })
        assert.equal(response.body.toString().includes('批量探测'), false)
      }
      const vip = await request(`/${PASS}/relay/ysp-vip-cctvwsjk.m3u8`, { headers: mixed })
      assert.equal(vip.status, 429)
      assert.match(vip.body.toString(), /6 个不同频道/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  assert.equal(chromiumStarts, 0, '测试不应尝试启动 Chromium')
  assert.equal(runtime.browserSession.running, false)
  console.log(`\n全部通过 (${passed} 项，Chromium 启动 0 次)`)
  rmSync(DATA_DIR, { recursive: true, force: true })
  process.exit(0)
} catch (error) {
  console.error(error)
  rmSync(DATA_DIR, { recursive: true, force: true })
  process.exit(1)
}
