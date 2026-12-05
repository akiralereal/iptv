#!/usr/bin/env node
// Exercise the real modules with controlled subprocess/network failures. No personal
// configuration, live upstream requests, or installed Python packages are changed.
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import * as crypto from 'node:crypto'
import * as util from 'node:util'
import * as path from 'node:path'
import * as url from 'node:url'
import { fetchUpstreamResponse } from '../utils/hlsProxy.js'
import { topVariantFirst } from '../utils/hlsTopFirst.js'
import { hasReplaceToken } from '../utils/replaceToken.js'

// SourceTextModule is available on the project's Node 20 baseline behind this flag.
if (!vm.SourceTextModule) {
  try { execFileSync(process.execPath, ['--experimental-vm-modules', url.fileURLToPath(import.meta.url)], { stdio: 'inherit' }) }
  catch (err) { process.exit(err.status || 1) }
  process.exit(0)
}

const root = new URL('../', import.meta.url)
async function load(relative, dependencies) {
  const file = new URL(relative, root)
  const context = vm.createContext({ URL, Response, Buffer, Date, AbortSignal, process: { ...process, env: {} } })
  const module = new vm.SourceTextModule(readFileSync(file, 'utf8'), {
    context, identifier: file.href, initializeImportMeta(meta) { meta.url = file.href },
  })
  await module.link(spec => {
    const exports = dependencies[spec]
    assert.ok(exports, `missing dependency: ${spec}`)
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value)
    }, { context })
  })
  await module.evaluate()
  return module.namespace
}
function subprocess(run) {
  const execFile = () => { throw new Error('expected promisified execFile') }
  execFile[util.promisify.custom] = run
  return { execFile }
}
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
let passed = 0
async function check(name, fn) { await fn(); passed++; console.log('  ✅ ' + name) }

const video = 'abcdefghijk', channelId = 'UC' + 'a'.repeat(22)
const expiry = Math.floor(Date.now() / 1000) + 3600
const master = sig => `https://manifest.googlevideo.com/api/manifest/hls_variant/expire/${expiry}/sig/${sig}/index.m3u8`
const track = (sig, { itag = '232', language = 'en', id = video, expire = expiry } = {}) =>
  `https://manifest.googlevideo.com/api/manifest/hls_playlist/expire/${expire}/id/${id}.1/itag/${itag}/xtags/${language}/sig/${sig}/index.m3u8`
const segment = (sig, { itag = '232', language = 'en', sq = '42', id = video } = {}) =>
  `https://rr3---sn-test.googlevideo.com/videoplayback/expire/${expiry}/id/${id}.1/itag/${itag}/xtags/${language}/sq/${sq}/sig/${sig}/seg.ts`
const field = (raw, name) => new URL(raw).pathname.split('/' + name + '/')[1]?.split('/')[0]
async function playback({ cookieHeader = '' } = {}) {
  const state = { parses: 0, args: [], requests: [], revoked: false, status: 403, failAt: 'media', newVideo: video, missingSq: false, gate: null }
  state.accountVersion = 0
  state.loginNotes = []
  const api = await load('extractors/youtube-live/api.js', {
    'node:child_process': subprocess(async (_binary, args) => {
      state.parses++
      state.args.push(args.join(' '))
      if (state.stderr) throw { stderr: state.stderr }
      assert.equal(args.at(-1), 'https://www.youtube.com/watch?v=' + video, 'renew the original programme')
      return { stdout: JSON.stringify({ id: video, channel_id: channelId, live_status: state.liveStatus || 'is_live',
        formats: [{ protocol: 'm3u8_native', vcodec: 'avc1', manifest_url: master(state.parses === 1 ? 'A' : 'B') }] }) }
    }),
    'node:crypto': crypto, 'node:util': util,
    './cookies.js': {
      hasCookies: () => Boolean(cookieHeader), cookieVersion: 0,
      checkCookieVersion(version) { if (version !== state.accountVersion) throw new Error('YouTube 账号已变更') },
      hasLogin: () => /LOGIN_INFO=/.test(cookieHeader), noteLogin: (_version, valid) => { state.loginNotes.push(valid) },
      watchCookieHeader: () => cookieHeader, withCookieFile: run => run(cookieHeader ? ['--cookies','/mock/private-jar'] : []),
    },
    './runtime.js': { ytDlpCommand: () => ({ file: '/mock/yt-dlp', args: [] }) },
    '../../utils/replaceToken.js': { hasReplaceToken }, '../../utils/hlsTopFirst.js': { topVariantFirst },
    '../../utils/hlsProxy.js': { fetchUpstreamResponse },
    '../../utils/outboundProxy.js': {
      outboundProxyKey: () => 'direct', outboundProxyUrl: () => '', ytDlpProxyArg: () => '',
      outboundFetch: async (raw, options) => {
        state.requests.push({ raw, options })
        if (state.networkError) throw Object.assign(new Error('fetch failed'), { cause: { code:state.networkError === true ? 'ECONNREFUSED' : state.networkError } })
        if (raw.startsWith('https://www.youtube.com/') && state.watchPage) return new Response(state.watchPage.html, { headers:state.watchPage.headers })
        if (raw.startsWith('https://www.youtube.com/')) return new Response('upstream error', { status:state.watchStatus || 403 })
        const sig = field(raw, 'sig')
        const isMaster = raw.includes('/hls_variant/')
        if (state.gate && sig === 'A' && isMaster) {
          const gate = state.gate; state.gate = null; gate.entered.resolve(); await gate.release.promise
        }
        if (state.revoked && (sig === 'A' || state.failAt === 'all') &&
            (state.failAt !== 'master' || isMaster)) return new Response('expired', { status: state.status })
        if (isMaster) return new Response('#EXTM3U\n' + [
          `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="${track(sig, { itag:'234' })}"`,
          `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="fr",URI="${track(sig, { itag:'387',language:'fr' })}"`,
          `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="s",NAME="en",URI="${track(sig, { itag:'387' })}"`,
          '#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=1280x720,AUDIO="a",SUBTITLES="s"',
          track(sig, { id:state.newVideo }),
        ].join('\n'))
        if (raw.includes('/hls_playlist/')) return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:42\n#EXTINF:5,\n' +
          segment(sig, { itag:field(raw,'itag'), language:field(raw,'xtags'), sq:state.missingSq ? '43' : '42' }))
        return new Response(`media:${sig}:${field(raw,'itag')}:${field(raw,'xtags')}:${field(raw,'sq')}`, { status:options.headers.range ? 206 : 200 })
      },
    },
  })
  const item = api.record(channelId, video, 'Test live')
  const config = { subscriptions: JSON.stringify([item]) }
  const fetch = (raw, options = {}) => api.fetchProxyMedia(api.refOf(item), config, raw, options)
  await fetch(track('old', { expire:1 })) // cache exact-video session A
  state.requests.length = 0
  return { api, state, fetch, item, config }
}

await check('watch pages use the account; old proxy URLs stop before any upstream request on account change', async () => {
  const h = await playback({ cookieHeader:'SID=fixture' })
  await assert.rejects(h.api.inspectEvent('https://youtu.be/' + video))
  const watch = h.state.requests.at(-1)
  assert.equal(watch.options.headers.Cookie, 'SID=fixture')
  assert.equal(watch.options.redirect, 'error')
  const resolved = await h.api.resolve(h.api.refOf(h.item), { config:h.config })
  assert.ok(resolved.url)
  assert.ok(h.state.args.every(args => args.includes('--cookies /mock/private-jar') && !args.includes('SID=')))
  assert.ok(!Object.keys(resolved.upstreamHeaders(track('A'))).some(key => key.toLowerCase() === 'cookie'))
  h.state.accountVersion++
  const before = h.state.requests.length
  for (const expire of [1,expiry]) {
    await assert.rejects(h.fetch(track('A', {expire}), { upstreamHeaders:resolved.upstreamHeaders }), /账号已变更/)
  }
  assert.equal(h.state.requests.length, before)
})

await check('a watch page tells whether YouTube still accepts the login; failures and anonymous jars say nothing', async () => {
  // 官网不认登录状态时照常回 200，用 Set-Cookie 把 LOGIN_INFO 清掉（2026-12-04 用乱填的 Cookie 实测的回应）
  const cleared = new Headers()
  for (const cookie of ['YSC=x; Domain=.youtube.com; Path=/', 'LOGIN_INFO=; Domain=.youtube.com; Expires=Sat, 09-Mar-2024 15:16:14 GMT; Path=/',
    'SID=; Domain=.youtube.com; Expires=Sat, 09-Mar-2024 15:16:14 GMT; Path=/']) cleared.append('set-cookie', cookie)
  const page = loggedIn => `<html><script>ytcfg.set({"LOGGED_IN":${loggedIn}});</script></html>`
  const read = async (h, watchPage) => { h.state.watchPage = watchPage; await h.api.inspectEvent('https://youtu.be/' + video).catch(() => {}) }

  const signed = await playback({ cookieHeader:'SID=fixture; LOGIN_INFO=fixture' })
  assert.deepEqual(signed.state.loginNotes, [true], '准备阶段那次 yt-dlp 解析成功、没报 Cookie 失效 = 还认')
  signed.state.loginNotes.length = 0
  await read(signed, null)
  assert.deepEqual(signed.state.loginNotes, [], 'HTTP 403 说明不了账号的事')
  signed.state.networkError = true
  await read(signed, null)
  assert.deepEqual(signed.state.loginNotes, [], '连不上同样不下结论')
  signed.state.networkError = false
  await read(signed, { html:page(false), headers:cleared })
  assert.deepEqual(signed.state.loginNotes, [false], '清掉 LOGIN_INFO = 不认了')
  await read(signed, { html:page(true), headers:{ 'set-cookie':'YSC=x; Domain=.youtube.com; Path=/' } })
  assert.deepEqual(signed.state.loginNotes, [false, true], '页面写着已登录 = 还认')
  await read(signed, { html:page(false), headers:{} })
  assert.deepEqual(signed.state.loginNotes, [false, true], '两样都没看到，不下结论')

  const anonymous = await playback({ cookieHeader:'SID=fixture' })
  await read(anonymous, { html:page(false), headers:cleared })
  assert.deepEqual(anonymous.state.loginNotes, [], '没带登录 Cookie 的请求不评判账号')
})

for (const status of [401, 403, 410]) await check(`${status} on a cached rendition renews its session and returns media`, async () => {
  const h = await playback(); h.state.revoked = true; h.state.status = status
  const res = await h.fetch(track('A'))
  assert.equal(res.status, 200)
  assert.match(await res.text(), /\/sig\/B\//)
  assert.equal(h.state.parses, 2)
})
await check('expired URL renews without requesting the expired address', async () => {
  const h = await playback(); const expired = track('old', {expire:1})
  assert.equal((await h.fetch(expired)).status, 200)
  assert.ok(!h.state.requests.some(r => r.raw === expired))
  assert.equal(h.state.parses, 1, 'a valid renewed session is reusable')
})
await check('a rejected renewal master is also replaced', async () => {
  const h = await playback(); h.state.revoked = true; h.state.failAt = 'master'
  assert.equal((await h.fetch(track('old', {expire:1}))).status, 200)
  assert.equal(h.state.parses, 2)
})
await check('video, audio and subtitle retries preserve track, language, sequence and Range', async () => {
  for (const [itag, language] of [['232','en'],['234','en'],['387','fr']]) {
    const h = await playback(); h.state.revoked = true
    const res = await h.fetch(segment('A', {itag,language}), {headers:{range:'bytes=0-10'}})
    assert.equal(res.status, 206)
    assert.equal(await res.text(), `media:B:${itag}:${language}:42`)
    assert.equal(h.state.parses, 2)
  }
})
await check('concurrent and late 403 responses share the replacement instead of evicting it', async () => {
  const h = await playback()
  const gate = { entered:deferred(), release:deferred() }; h.state.gate = gate
  const late = h.fetch(track('old', {expire:1})); await gate.entered.promise
  h.state.revoked = true
  const others = await Promise.all(Array.from({length:8}, () => h.fetch(track('A'))))
  assert.ok(others.every(r => r.status === 200))
  gate.release.resolve()
  assert.equal((await late).status, 200)
  assert.equal(h.state.parses, 2, 'one initial extraction and one shared refresh')
})
await check('permanent rejection stops after one refresh', async () => {
  const h = await playback(); h.state.revoked = true; h.state.failAt = 'all'
  await assert.rejects(h.fetch(track('A')), /HTTP 403/)
  assert.equal(h.state.parses, 2)
})
await check('a changed broadcast or missing segment never switches programme or sequence', async () => {
  for (const changed of ['newVideo','missingSq']) {
    const h = await playback()
    if (changed === 'newVideo') h.state.newVideo = 'ZYXWVUTSRQP'; else h.state.missingSq = true
    await assert.rejects(h.fetch(changed === 'newVideo' ? track('old',{expire:1}) : segment('old').replace('/expire/' + expiry + '/', '/expire/1/')), /退出窗口/)
    assert.equal(h.state.parses, 1)
  }
})

await check('the muxed-audio setting reaches yt-dlp on open and on renewal; default stays on the default clients', async () => {
  const h = await playback()
  assert.ok(!h.state.args.some(a => a.includes('player_client')), 'default: no mweb')
  const muxedConfig = { ...h.config, muxedAudio: true }
  const ref = h.api.refOf(h.item)
  const opened = await h.api.resolve(ref, { config: muxedConfig })
  assert.ok(opened.url, opened.desc)
  assert.match(h.state.args.at(-1), /player_client=mweb/)
  const parses = h.state.parses
  h.state.revoked = true
  const res = await h.api.fetchProxyMedia(ref, muxedConfig, track('A'), {})
  assert.equal(res.status, 200)
  assert.ok(h.state.parses > parses)
  assert.match(h.state.args.at(-1), /player_client=mweb/, 'renewal keeps the muxed client')
})

await check('manual playback checks surface the cause and never return signed media URLs', async () => {
  for (const [changes, code, hint] of [
    [{ stderr:'ERROR: Connection refused' }, 'NETWORK_UNREACHABLE', /网络不通/],
    [{ stderr:"ERROR: Sign in to confirm you're not a bot" }, 'BOT_CHECK', /出口被拦/],
    [{ stderr:'ERROR: HTTP Error 429: Too Many Requests' }, 'RATE_LIMITED', /请求受限/],
    [{ stderr:'ERROR: Sign in to confirm your age' }, 'LOGIN_REQUIRED', /需要登录/],
    [{ stderr:'ERROR: members-only content' }, 'MEMBERS_ONLY', /会员权限/],
    [{ liveStatus:'is_upcoming' }, 'NOT_LIVE', /未开播/],
    [{ liveStatus:'was_live' }, 'LIVE_ENDED', /已结束/],
    [{ networkError:true }, 'NETWORK_UNREACHABLE', /Google Video 视频服务器/],
    [{ networkError:'UND_ERR_HEADERS_OVERFLOW' }, 'UPSTREAM_UNREADABLE', /Google Video 视频服务器有响应.*不是网络问题/],
    [{ revoked:true, failAt:'all' }, 'UPSTREAM_REJECTED', /HTTP 403.*不能仅凭此错误判断需要登录/],
  ]) {
    const h = await playback()
    Object.assign(h.state, changes)
    const result = await h.api.checkPlayback(h.api.refOf(h.item), h.config)
    assert.equal(result.success, false)
    assert.equal(result.reasonCode, code)
    assert.match(result.message, hint)
    assert.doesNotMatch(JSON.stringify(result), /https:|\/sig\/|manifestUrl/)
    const resolved = await h.api.resolve(h.api.refOf(h.item), { config:h.config })
    assert.equal(resolved.status, ['NOT_LIVE','LIVE_ENDED'].includes(code) ? 503 : 502)
    assert.match(resolved.desc, hint, '网页播放入口收到相同中文原因')
  }
  const h = await playback()
  const success = await h.api.checkPlayback(h.api.refOf(h.item), h.config)
  assert.equal(success.success, true)
  assert.match(success.message, /入口可访问.*不包含音视频分片/)
  assert.doesNotMatch(JSON.stringify(success), /https:|\/sig\/|manifestUrl/)
})

await check('watch-page network and HTTP failures use the same classifications', async () => {
  for (const [changes, code] of [[{networkError:true},'NETWORK_UNREACHABLE'], [{watchStatus:429},'RATE_LIMITED'], [{watchStatus:403},'UPSTREAM_REJECTED'],
    [{networkError:'UND_ERR_HEADERS_OVERFLOW'},'UPSTREAM_UNREADABLE'], [{networkError:'HPE_INVALID_HEADER_TOKEN'},'UPSTREAM_UNREADABLE']]) {
    const h = await playback()
    Object.assign(h.state, changes)
    await assert.rejects(h.api.inspectEvent('https://www.youtube.com/watch?v=' + video), error => error.reasonCode === code)
  }
  // issue #257：答复读不了不是网络不通，不能叫用户去查代理
  const h = await playback()
  h.state.networkError = 'UND_ERR_HEADERS_OVERFLOW'
  await assert.rejects(h.api.inspectEvent('https://www.youtube.com/watch?v=' + video), error => {
    assert.match(error.message, /YouTube有响应.*UND_ERR_HEADERS_OVERFLOW.*不是网络问题/)
    assert.doesNotMatch(error.message, /网络不通|网络代理/)
    return true
  })
})

const harnesses = []
async function runtime(state = {}) {
  harnesses.push(state)
  Object.assign(state, { version: state.version || '2026.10.21', ejs: state.ejs ?? '0.8.0', installs: [], installArgs: [], fail: state.fail || '', updated:0 })
  const required = () => state.version === '2026.10.21' ? '0.8.0' : '0.9.0'
  const api = await load('extractors/youtube-live/runtime.js', {
    'node:child_process': subprocess(async (binary, args) => {
      if (args.includes('--version')) {
        // 本项目的虚拟环境不走 bin/yt-dlp 启动脚本（挪过目录就失效），用其中的 python -m yt_dlp
        // 状态读取会吞掉这里的异常（当成读不到版本），断言失败记下来，由各用例结尾统一检查
        if (!/\/\.runtime\/youtube\/bin\/python$/.test(binary) || args.slice(0, 2).join(' ') !== '-m yt_dlp') state.wrongCommand = `${binary} ${args.join(' ')}`
        if (state.slow) throw Object.assign(new Error('killed'), {killed:true, signal:'SIGTERM'})
        if (state.broken) throw Object.assign(new Error('exit 1'), {code:1, stderr:'No module named yt_dlp'})
        return {stdout:state.version}
      }
      if (args.includes('-c')) return {stdout:JSON.stringify({requirement:'yt-dlp-ejs==' + required(), version:state.ejs, healthy:state.ejs === required()})}
      assert.ok(args.includes('install'))
      const name = args.at(-1); state.installs.push(name); state.installArgs.push(args)
      if (name.startsWith('yt-dlp==') && !state.fail) state.broken = false
      if (state.gate) { const gate=state.gate; state.gate=null; gate.entered.resolve(); await gate.release.promise }
      if (state.fail === 'core' || (state.fail === 'ejs' && name.startsWith('yt-dlp-ejs'))) {
        throw Object.assign(new Error('install failed'), {stderr:'ConnectionError: timed out'})
      }
      if (name.startsWith('yt-dlp==')) state.version = name.split('==')[1]
      else if (!state.badInstall) state.ejs = name.split('==')[1]
      return {stdout:''}
    }),
    'node:fs': {existsSync:()=>true,realpathSync:p=>p,readFileSync:()=> 'version = 3.12.8\n'},
    'node:path':path, 'node:url':url, 'node:util':util,
    '../../utils/outboundProxy.js': {outboundProxyUrl:()=>'',outboundFetch:async()=>new Response(JSON.stringify({
      info:{version:'2026.10.26'},releases:{'2026.10.26':[{requires_python:'>=3.11',yanked:false}]},
    }))},
  })
  return {api,state,update:()=>api.updateRuntime({onUpdated:()=>state.updated++})}
}
await check('EJS failure after a successful core upgrade remains repairable at the same version', async () => {
  const h = await runtime({fail:'ejs'})
  await assert.rejects(h.update(), /更新没完成/)
  const status = await h.api.runtimeStatus({checkLatest:true})
  assert.equal(status.version, '2026.10.26'); assert.equal(status.outdated, false)
  assert.equal(status.repairNeeded, true); assert.equal(status.updating, false)
  assert.equal(h.state.updated, 0)
  h.state.fail = ''
  const result = await h.update()
  assert.equal(result.updated, false); assert.equal(result.repaired, true)
  assert.equal((await h.api.runtimeStatus()).repairNeeded, false)
  assert.equal(h.state.updated, 1)
  assert.deepEqual(h.state.installs, ['yt-dlp==2026.10.26','yt-dlp-ejs==0.9.0','yt-dlp-ejs==0.9.0'])
})
await check('missing dependencies are detected after process restart and repaired without downgrade', async () => {
  const h = await runtime({version:'2026.10.27',ejs:''})
  assert.equal((await h.api.runtimeStatus()).repairNeeded, true)
  const result = await h.update()
  assert.equal(result.version, '2026.10.27'); assert.equal(result.repaired, true)
  assert.deepEqual(h.state.installs, ['yt-dlp-ejs==0.9.0'])
})
await check('failed core install can be retried; concurrent retries run only one installer', async () => {
  const h = await runtime({fail:'core'})
  await assert.rejects(h.update(), /更新没完成/)
  h.state.fail = ''
  const gate = {entered:deferred(),release:deferred()}; h.state.gate = gate
  const first = h.update(); await gate.entered.promise
  const second = h.update(); assert.equal(first, second)
  gate.release.resolve()
  const result = await first
  assert.equal(result.updated, true)
  assert.equal(h.state.updated, 1)
})
await check('successful installer exit alone is insufficient; verify dependencies before clearing caches', async () => {
  const h = await runtime({version:'2026.10.26',ejs:'',badInstall:true})
  await assert.rejects(h.update(), /校验失败/)
  assert.equal(h.state.updated, 0)
  assert.equal((await h.api.runtimeStatus()).repairNeeded, true)
  h.state.badInstall = false
  assert.equal((await h.update()).repaired, true)
  const count = h.state.installs.length
  assert.equal((await h.update()).updated, false)
  assert.equal(h.state.installs.length, count, 'healthy current versions need no installation')
})
await check('unrunnable yt-dlp in our own environment is offered as a repair and force-reinstalled', async () => {
  const h = await runtime({version:'2026.10.26',ejs:'0.9.0',broken:true})
  const status = await h.api.runtimeStatus({checkLatest:true})
  assert.equal(status.version, ''); assert.equal(status.managed, true)
  assert.equal(status.repairNeeded, true); assert.equal(status.outdated, false)
  const result = await h.update()
  assert.equal(result.version, '2026.10.26'); assert.equal(result.repaired, true); assert.equal(result.updated, false)
  assert.deepEqual(h.state.installs, ['yt-dlp==2026.10.26'])
  assert.ok(h.state.installArgs[0].includes('--force-reinstall'), 'same version: plain --upgrade would be a no-op')
  assert.equal((await h.api.runtimeStatus()).repairNeeded, false)
  assert.equal(h.state.updated, 1)
})
await check('a version read that times out is reported, not offered as a reinstall', async () => {
  const h = await runtime({version:'2026.10.26',ejs:'0.9.0',slow:true})
  await assert.rejects(h.api.runtimeStatus(), /超时/)
  h.state.slow = false
  assert.equal((await h.api.runtimeStatus()).version, '2026.10.26')
})
await check('our own environment always runs yt-dlp as python -m yt_dlp, never the launcher script', async () => {
  assert.ok(harnesses.length >= 5)
  for (const state of harnesses) assert.equal(state.wrongCommand, undefined)
})
async function adminRuntime(extractorPost) {
  const admin = readFileSync(new URL('web/admin.html', root), 'utf8')
  const source = admin.match(/^ {8}function initYouTubeSubscriptions\([^]*?^ {8}\}/m)[0]
  const elements = Object.fromEntries(['youtubeInput','youtubeEvents','youtubeInspect','youtubeAdd',
    'youtubeCookieFile','youtubeCookieImport','youtubeCookieClear','youtubeCookieState','youtubeCookieFeedback','youtubeEnded',
    'youtubeRuntimeText','youtubeRuntimeCheck','youtubeRuntimeUpdate'].map(id => [id, {isConnected:true,hidden:true}]))
  const context = vm.createContext({ document: {getElementById:id=>elements[id],querySelectorAll:()=>[]}, extractorPost })
  vm.runInContext(source + '\ninitYouTubeSubscriptions()', context)
  await new Promise(setImmediate)
  return elements
}
await check('admin never calls an unreadable yt-dlp up to date', async () => {
  const broken = await adminRuntime(async () => ({success:true,version:'',managed:true,repairNeeded:true,latest:'2026.10.26',outdated:false}))
  await broken.youtubeRuntimeCheck.onclick()
  assert.equal(broken.youtubeRuntimeText.textContent, '解析组件 yt-dlp 无法运行，请点「修复」重新安装')
  assert.equal(broken.youtubeRuntimeUpdate.hidden, false); assert.equal(broken.youtubeRuntimeUpdate.textContent, '修复')
  const missing = await adminRuntime(async () => ({success:true,version:'',managed:false,reason:'没装 yt-dlp',latest:'2026.10.26',outdated:false}))
  await missing.youtubeRuntimeCheck.onclick()
  assert.equal(missing.youtubeRuntimeText.textContent, '解析组件 yt-dlp：未安装。没装 yt-dlp')
  assert.equal(missing.youtubeRuntimeUpdate.hidden, true)
})
await check('admin offers repair after reopening and keeps retry available after failure', async () => {
  let fail = true
  const elements = await adminRuntime(async ({op}) => op === 'update'
    ? fail ? {success:false,message:'下载超时'} : {success:true,version:'2026.10.26',updated:false,repaired:true}
    : {success:true,version:'2026.10.26',managed:true,repairNeeded:true,latest:'2026.10.26',outdated:false})
  const button = elements.youtubeRuntimeUpdate
  assert.equal(button.hidden, false); assert.equal(button.textContent, '修复依赖')
  await elements.youtubeRuntimeCheck.onclick()
  assert.equal(button.hidden, false, 'checking the same version must not hide repair')
  assert.doesNotMatch(elements.youtubeRuntimeText.textContent, /已是最新版/)
  await button.onclick()
  assert.equal(button.hidden, false); assert.equal(button.disabled, false)
  assert.match(button.textContent, /重试/)
  fail = false
  await button.onclick()
  assert.equal(button.hidden, true)
  assert.match(elements.youtubeRuntimeText.textContent, /已修复/)
})
await check('admin lists every event with its own 订阅此场 that pins that event, not the channel', async () => {
  const admin = readFileSync(new URL('web/admin.html', root), 'utf8')
  const source = admin.match(/^ {8}function initYouTubeSubscriptions\([^]*?^ {8}\}/m)[0]
  const node = () => ({ children: [], textContent: '', isConnected: true, hidden: true,
    append(...items) { for (const item of items) typeof item === 'string' ? this.textContent += item : this.children.push(item) },
    replaceChildren() { this.children = []; this.textContent = '' } })
  const elements = Object.fromEntries(['youtubeInput','youtubeEvents','youtubeInspect','youtubeAdd',
    'youtubeCookieFile','youtubeCookieImport','youtubeCookieClear','youtubeCookieState','youtubeCookieFeedback','youtubeEnded',
    'youtubeRuntimeText','youtubeRuntimeCheck','youtubeRuntimeUpdate'].map(id => [id, node()]))
  elements.youtubeInput.value = 'https://www.youtube.com/@SkyNews'
  elements.youtubeInput.closest = () => ({ querySelectorAll: () => [] })
  const posts = [], applied = []
  const checkButton = { ...node(), dataset:{youtubeCheck:channelId} }
  const feedback = node()
  checkButton.parentElement = { querySelector: () => feedback }
  const checking = deferred()
  let checkResult = { success:false, reasonCode:'BOT_CHECK', message:'出口被拦：请检查网络出口' }
  let cookieRejected = ''
  elements.youtubeInput.closest = () => ({ querySelectorAll: () => [checkButton] })
  const live = (videoId, name, status = 'is_live') => ({ channelId: 'UCoMdktPbSTixAyNGwb-UYkQ', videoId, name, status, url: 'https://www.youtube.com/watch?v=' + videoId })
  const extractorPost = async body => {
    posts.push(body)
    if (body.action === 'youtubeRuntime') return { success: true, version: '2026.10.26', managed: true }
    if (body.action === 'youtubeCheck') { await checking.promise; return checkResult }
    if (body.action === 'youtubeCookies') return { success: true, configured: true, rejected: cookieRejected }
    if (body.action === 'youtubeInspect') return { success: true, item: { channelId: 'UCoMdktPbSTixAyNGwb-UYkQ', name: 'Sky News' },
      events: [live('aaaaaaaaaaa', 'Sky News Live'), live('bbbbbbbbbbb', 'Sky News Ukraine'), live('ccccccccccc', 'Press conference', 'is_upcoming')] }
    return { success: true }
  }
  const context = vm.createContext({ document: { getElementById: id => elements[id], querySelectorAll: selector => selector === '[data-youtube-check]' ? [checkButton] : [], createElement: node },
    extractorPost, applyExtractorResult: (result, message) => applied.push(message) })
  vm.runInContext(source + '\ninitYouTubeSubscriptions()', context)
  await new Promise(setImmediate)
  await elements.youtubeInspect.onclick()
  // 能订的不止一场：每场前面有勾选框，后面照旧有自己的「订阅此场」
  const [heading, ...rest] = elements.youtubeEvents.children
  const rows = rest.slice(0, 3)
  assert.equal(heading.children[0].textContent, '关注此频道')
  assert.deepEqual(rows.map(row => row.children[0].textContent), [' 直播中 · Sky News Live ', ' 直播中 · Sky News Ukraine ', ' 已预约 · Press conference '])
  assert.ok(rows.every(row => row.children[1].textContent === '订阅此场'))
  await rows[1].children[1].onclick()
  assert.deepEqual({ ...posts.at(-1) }, { action: 'youtubeAdd', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', pin: true })
  assert.match(applied.at(-1), /已订阅这一场/)
  await heading.children[0].onclick()
  assert.deepEqual({ ...posts.at(-1) }, { action: 'youtubeAdd', url: 'https://www.youtube.com/channel/UCoMdktPbSTixAyNGwb-UYkQ' })
  assert.match(applied.at(-1), /已关注频道/)
  await elements.youtubeAdd.onclick()
  assert.deepEqual({ ...posts.at(-1) }, { action: 'youtubeAdd', url: 'https://www.youtube.com/@SkyNews' }, '主按钮照旧关注频道')
  const before = applied.length
  const pending = checkButton.onclick()
  assert.equal(checkButton.disabled, true)
  assert.match(feedback.textContent, /从部署机器检查/)
  await checkButton.onclick()
  assert.equal(posts.filter(p => p.action === 'youtubeCheck').length, 1, '重复点击不发起并发检查')
  checking.resolve(); await pending
  assert.deepEqual({ ...posts.findLast(p => p.action === 'youtubeCheck') }, { action:'youtubeCheck', ref:channelId })
  assert.deepEqual({ ...posts.at(-1) }, { action:'youtubeCookies', op:'status' }, '带账号的检查做完，再读一次账号状态')
  await new Promise(setImmediate)
  assert.equal(elements.youtubeCookieState.textContent, '已配置')
  assert.equal(feedback.textContent, checkResult.message, '失败原因就地显示在对应频道下方')
  assert.equal(checkButton.disabled, false)
  checkResult = { success:true, message:'当前直播的播放入口可访问' }
  cookieRejected = 'YouTube 账号 Cookie 已失效'
  await checkButton.onclick()
  assert.equal(feedback.textContent, checkResult.message)
  await new Promise(setImmediate)
  assert.match(elements.youtubeCookieState.textContent, /Cookie 已失效/, '这次检查发现 Cookie 失效，徽标马上跟着变')
  assert.equal(applied.length, before, '只读检查不刷新或覆盖订阅配置')
})

// 后台 YouTube 面板：真实的 initYouTubeSubscriptions + 假页面。订阅成功会整块重绘（applyExtractorResult），
// 这里照样换一套新元素再跑一遍初始化，才测得到「重绘之后结果还在不在」。
function adminPanel(respond, { pinned = [], redraws = true } = {}) {
  const admin = readFileSync(new URL('web/admin.html', root), 'utf8')
  const source = admin.match(/^ {8}function initYouTubeSubscriptions\([^]*?^ {8}\}/m)[0]
  const node = () => ({ children: [], textContent: '', isConnected: true, hidden: true,
    append(...items) { for (const item of items) typeof item === 'string' ? this.textContent += item : this.children.push(item) },
    replaceChildren() { this.children = []; this.textContent = '' } })
  const ids = ['youtubeInput','youtubeEvents','youtubeInspect','youtubeAdd',
    'youtubeCookieFile','youtubeCookieImport','youtubeCookieClear','youtubeCookieState','youtubeCookieFeedback','youtubeEnded',
    'youtubeRuntimeText','youtubeRuntimeCheck','youtubeRuntimeUpdate']
  const panel = { posts: [], applied: [], fitted: 0, progress: [] }
  const draw = () => {
    if (panel.elements) panel.elements.youtubeInput.isConnected = false
    const elements = panel.elements = Object.fromEntries(ids.map(id => [id, node()]))
    elements.youtubeInput.value = ''
    elements.youtubeInput.closest = () => ({ querySelectorAll: () => [elements.youtubeInput, elements.youtubeInspect, elements.youtubeAdd] })
  }
  const context = vm.createContext({
    document: { getElementById: id => panel.elements[id], createElement: node,
      querySelectorAll: selector => selector === '[data-youtube-status]' ? pinned.map(videoId => ({ dataset: { youtubeStatus: videoId } })) : [] },
    extractorPost: async body => {
      panel.posts.push(body)
      if (body.action === 'youtubeRuntime') return { success: true, version: '2026.10.26', managed: true }
      if (body.action === 'youtubeCookies') return { success: true, configured: false }
      if (body.action === 'youtubeStatus') return { success: true, statuses: {} }
      if (body.action === 'youtubeAdd') panel.progress.push(panel.elements.youtubeEvents.textContent)
      return respond(body)
    },
    applyExtractorResult: (result, message) => { panel.applied.push(message); if (redraws) panel.redraw() },
    fitRuleListInput: () => { panel.fitted++ } })
  panel.redraw = () => { draw(); vm.runInContext('initYouTubeSubscriptions()', context) }
  // 请求体是在 vm 里建的，数组原型不是这边的：过一遍 JSON 再比
  panel.adds = () => JSON.parse(JSON.stringify(panel.posts.filter(post => post.action === 'youtubeAdd')))
  draw(); vm.runInContext(source + '\ninitYouTubeSubscriptions()', context)
  return panel
}
const watchLink = videoId => 'https://www.youtube.com/watch?v=' + videoId
const skyEvents = { success: true, item: { channelId: 'UCoMdktPbSTixAyNGwb-UYkQ', name: 'Sky News' }, events: [
  ['aaaaaaaaaaa', 'Sky News Live', 'is_live'], ['bbbbbbbbbbb', 'Sky News Ukraine', 'is_live'], ['ccccccccccc', 'Press conference', 'is_upcoming'],
].map(([videoId, name, status]) => ({ channelId: 'UCoMdktPbSTixAyNGwb-UYkQ', videoId, name, status, url: watchLink(videoId) })) }

await check('admin subscribes the ticked events in one request; already pinned events offer nothing; failures survive the redraw', async () => {
  let results = [{ url: watchLink('bbbbbbbbbbb'), name: 'Sky News Ukraine', status: 'added' },
    { url: watchLink('ccccccccccc'), status: 'failed', message: '只能订阅正在直播或已预约的场次' }]
  const panel = adminPanel(body => body.action === 'youtubeInspect' ? skyEvents : { success: true, data: {}, results }, { pinned: ['aaaaaaaaaaa'] })
  panel.elements.youtubeInput.value = '@SkyNews'
  await panel.elements.youtubeInspect.onclick()
  const [, done, second, third, bar, note] = panel.elements.youtubeEvents.children
  assert.equal(done.textContent, '直播中 · Sky News Live · 已订阅')
  assert.equal(done.children.length, 0, '已经固定的场次不再给勾选框和按钮')
  const [all, many] = bar.children
  const boxes = [second, third].map(row => row.children[0].children[0])
  assert.equal(many.textContent, '订阅选中的 0 场'); assert.equal(many.disabled, true)
  boxes[0].checked = true; boxes[0].onchange()
  assert.equal(many.textContent, '订阅选中的 1 场'); assert.equal(many.disabled, false); assert.equal(all.textContent, '全选')
  all.onclick()
  assert.ok(boxes.every(box => box.checked)); assert.equal(many.textContent, '订阅选中的 2 场'); assert.equal(all.textContent, '取消全选')
  await many.onclick()
  assert.deepEqual(panel.adds(), [{ action: 'youtubeAdd', urls: ['bbbbbbbbbbb', 'ccccccccccc'].map(watchLink), pin: true }])
  assert.match(panel.applied.at(-1), /^已订阅 1 场/)
  assert.deepEqual(panel.elements.youtubeEvents.children.map(row => row.textContent),
    ['已订阅 1 场；1 场没订上，原因见下。', 'Press conference：只能订阅正在直播或已预约的场次'], '重绘之后结果还在')
  panel.redraw()
  assert.equal(panel.elements.youtubeEvents.children.length, 0, '结果只显示一次')

  // 一场都没订上：不重绘，场次列表留着，原因写在列表下面
  results = [{ url: watchLink('bbbbbbbbbbb'), status: 'failed', message: '出口被拦', reasonCode: 'BOT_CHECK' }, { url: watchLink('ccccccccccc'), status: 'skipped' }]
  panel.elements.youtubeInput.value = '@SkyNews'
  await panel.elements.youtubeInspect.onclick()
  const list = panel.elements.youtubeEvents.children
  const applied = panel.applied.length
  list[4].children[0].onclick()
  await list[4].children[1].onclick()
  assert.equal(panel.applied.length, applied)
  assert.equal(panel.elements.youtubeEvents.children, list)
  assert.deepEqual(list[5].children.map(row => row.textContent), ['1 场没订上，原因见下；后面 1 场没有再试。', 'Sky News Ukraine：出口被拦'])
})

await check('admin keeps the single-event layout when only one event can be subscribed', async () => {
  const panel = adminPanel(() => ({ ...skyEvents, events: skyEvents.events.slice(0, 2) }), { pinned: ['aaaaaaaaaaa'] })
  panel.elements.youtubeInput.value = '@SkyNews'
  await panel.elements.youtubeInspect.onclick()
  const [, done, only, ...extra] = panel.elements.youtubeEvents.children
  assert.equal(done.textContent, '直播中 · Sky News Live · 已订阅')
  assert.equal(only.textContent, '直播中 · Sky News Ukraine '); assert.equal(only.children[0].textContent, '订阅此场')
  assert.equal(extra.length, 0, '只有一场可订时不出勾选框和「订阅选中」')
})

await check('admin follows several pasted channels one request at a time and leaves the failed lines in the box', async () => {
  const panel = adminPanel(body => body.url === '@b' ? { success: false, message: 'YouTube 解析失败', reasonCode: 'EXTRACTION_FAILED' }
    : body.url === '@c' ? { success: true, existed: true, data: {} } : { success: true, data: {} })
  panel.elements.youtubeInput.value = '@a\n\n  @b  \r\n@a\n@c'
  await panel.elements.youtubeAdd.onclick()
  assert.deepEqual(panel.adds(), ['@a', '@b', '@c'].map(url => ({ action: 'youtubeAdd', url })), '空行、首尾空格和重复的行去掉，逐个发')
  assert.deepEqual(panel.progress, ['正在关注第 1/3 个：@a', '正在关注第 2/3 个：@b', '正在关注第 3/3 个：@c'])
  assert.match(panel.applied.at(-1), /^已关注 1 个频道/)
  assert.equal(panel.elements.youtubeInput.value, '@b')
  assert.equal(panel.fitted, 1)
  assert.deepEqual(panel.elements.youtubeEvents.children.map(row => row.textContent),
    ['已关注 1 个频道；1 个本来就在列表里；1 个没加成，原因见下。没加成和没处理的留在输入框里，再点「关注频道」继续。', '@b：YouTube 解析失败'])

  // 「查看场次」只认一行；只有一行时照旧走原来的单个关注
  const before = panel.posts.length
  panel.elements.youtubeInput.value = '@a\n@b'
  await panel.elements.youtubeInspect.onclick()
  assert.equal(panel.posts.length, before)
  assert.match(panel.elements.youtubeEvents.textContent, /一次只能查一个/)
  panel.elements.youtubeInput.value = ' @a \n'
  await panel.elements.youtubeAdd.onclick()
  assert.deepEqual(panel.adds().at(-1), { action: 'youtubeAdd', url: '@a' })
  assert.match(panel.applied.at(-1), /^已关注频道/)
})

await check('admin stops a batch when the exit is blocked, takes ten at a time, and shows a batch that failed outright', async () => {
  const twelve = Array.from({ length: 12 }, (_, i) => '@n' + (i + 1))
  const blocked = adminPanel(body => body.url === '@n2' ? { success: false, message: '出口被拦', reasonCode: 'BOT_CHECK' } : { success: true, data: {} })
  blocked.elements.youtubeInput.value = twelve.join('\n')
  await blocked.elements.youtubeAdd.onclick()
  assert.deepEqual(blocked.adds().map(post => post.url), ['@n1', '@n2'], '被拦之后不再接着试')
  assert.equal(blocked.elements.youtubeInput.value, twelve.slice(1).join('\n'), '被拦的那个和后面没试的都留着')
  assert.match(blocked.elements.youtubeEvents.children[0].textContent, /^已关注 1 个频道；1 个没加成，原因见下；后面 10 个没有再试。/)

  const capped = adminPanel(() => ({ success: true, data: {} }))
  capped.elements.youtubeInput.value = twelve.join('\n')
  await capped.elements.youtubeAdd.onclick()
  assert.equal(capped.adds().length, 10)
  assert.equal(capped.elements.youtubeInput.value, '@n11\n@n12')
  assert.match(capped.elements.youtubeEvents.children[0].textContent, /^已关注 10 个频道；一次最多 10 个，还剩 2 个。/)
  await capped.elements.youtubeAdd.onclick()
  assert.equal(capped.adds().length, 12, '再点一次接着加剩下的')
  assert.equal(capped.elements.youtubeInput.value, '')
  assert.equal(capped.elements.youtubeEvents.children[0].textContent, '已关注 2 个频道。')

  // 模块配置有没保存的改动时，订阅成功也不重绘这一块：结果就地显示，不留到以后才冒出来
  const dirty = adminPanel(body => body.action === 'youtubeInspect' ? skyEvents : body.urls
    ? { success: true, data: {}, results: body.urls.map(url => ({ url, status: 'added' })) }
    : body.url === '@b' ? { success: false, message: 'YouTube 解析失败' } : { success: true, data: {} }, { redraws: false })
  dirty.elements.youtubeInput.value = '@a\n@b'
  await dirty.elements.youtubeAdd.onclick()
  assert.equal(dirty.applied.length, 1)
  assert.equal(dirty.elements.youtubeInput.value, '@b')
  assert.match(dirty.elements.youtubeEvents.children[0].textContent, /^已关注 1 个频道；1 个没加成/)
  dirty.elements.youtubeInput.value = '@SkyNews'
  await dirty.elements.youtubeInspect.onclick()
  const [, , , , dirtyBar, dirtyNote] = dirty.elements.youtubeEvents.children
  dirtyBar.children[0].onclick()
  await dirtyBar.children[1].onclick()
  assert.deepEqual(dirtyNote.children.map(row => row.textContent), ['已订阅 3 场。'])
  dirty.redraw()
  assert.equal(dirty.elements.youtubeEvents.children.length, 0, '就地显示过的结果，下次重绘不再出现')

  // 后台接口都连不上：一个都没加成，不重绘，输入原样留着
  const down = adminPanel(() => { throw new TypeError('Failed to fetch') })
  down.elements.youtubeInput.value = '@a\n@b'
  const input = down.elements.youtubeInput
  await down.elements.youtubeAdd.onclick()
  assert.equal(down.adds().length, 1)
  assert.equal(down.applied.length, 0)
  assert.equal(down.elements.youtubeInput, input)
  assert.equal(input.value, '@a\n@b')
  assert.deepEqual(down.elements.youtubeEvents.children.map(row => row.textContent),
    ['1 个没加成，原因见下；后面 1 个没有再试。没加成和没处理的留在输入框里，再点「关注频道」继续。', '@a：无法连接源管理接口'])
  assert.equal(down.elements.youtubeAdd.disabled, false, '结束后按钮放开')
})
console.log(`YouTube recovery: ${passed} checks passed`)
