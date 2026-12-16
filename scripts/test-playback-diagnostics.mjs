import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { createServer } from 'node:http'
import { playbackRef, playbackSnapshot, recordFailure, recordRoute } from '../utils/playbackDiagnostics.js'

const pid = '641886683'
const secret = 'private-test-token'
for (const raw of [null, '', '/secret/123', 'http://example.org', 'ref?token=123', 'a'.repeat(97)]) assert.equal(playbackRef(raw), '')
assert.equal(playbackRef(pid + '.m3u8'), pid)
assert.equal(playbackRef('radio-test.mp3'), 'radio-test')
recordFailure('fengshows-chinese.flv', '取流', '凤凰秀直播取址接口 HTTP 418 ' + secret)
assert.equal(playbackSnapshot('fengshows-chinese.flv').failure.stage, '直播取址')
const now = Date.now
try {
  Date.now = () => now() - 86400001
  recordRoute(pid, '旧记录')
  recordFailure(pid, '取流', '错误')
} finally { Date.now = now }
assert.equal(playbackSnapshot(pid).route, null)
assert.equal(playbackSnapshot(pid).failure, null)
for (let n = 0; n <= 1000; n++) recordRoute('test-' + n, '测试')
assert.equal(playbackSnapshot('test-0').route, null)
recordFailure(pid, '取流', 'HTTP 418 https://example.org/?token=' + secret)
assert.equal(playbackSnapshot(pid).failure.reason, 'HTTP 418')
for (const [message, reason] of [
  ['上游中途断开，连接超时（已播 5 秒、700 KB，qctv.fengshows.cn）', '播放中途中断'],
  ['上游 20 秒没有新数据（已播 3 秒、1.2 MB，qctv.fengshows.cn）', '播放中途中断'],
  ['上游结束了直播（已播 8 秒、1.1 MB，qctv.fengshows.cn）', '播放中途中断'],
  ['上游 20 秒没有新数据（已播 36 秒、1.6 MB，qctv.fengshows.cn；服务器曾卡住 21 秒）', '播放中途中断'],
  ['播放器 20 秒没有读取，停止转发（已播 31 秒、872 KB，qctv.fengshows.cn）', '播放器停止读取'],
  ['连接上游超时（20 秒没有响应），上游 dispatch.fengshows.cn:8484', '连接超时'],
  ['连不上上游（域名解析失败），上游 dispatch.fengshows.cn:8484', '域名解析异常'],
  ['连不上上游（拒绝连接），上游 dispatch.fengshows.cn:8484', '网络连接异常'],
  ['直播媒体 HTTP 403，上游 qctv.fengshows.cn', 'HTTP 403'],
]) {
  recordFailure('fengshows-info.flv', 'FLV 媒体', message)
  assert.equal(playbackSnapshot('fengshows-info.flv').failure.reason, reason, message)
}

const html = readFileSync(new URL('../web/admin.html', import.meta.url), 'utf8')
const functions = ['diagnosticRef', 'diagnosticReport', 'previewFailure', 'loadPlaybackDiagnostics'].map(name =>
  html.match(new RegExp('^ {8}(?:async )?function ' + name + '\\([^]*?^ {8}\\}', 'm'))[0]).join('\n')
const channel = { url: '$' + '{replace}/proxy/' + pid + '.m3u8?token=' + secret, name: secret }
const requests = []
const report = {}, copy = {}
const panel = { isConnected: true, querySelector: selector => selector === '.diagnostic-report' ? report : copy }
const dialog = { dataset: { url: channel.url.replace('$' + '{replace}', 'http://localhost') }, preview: { size: '960 × 540', time: now() } }
const ui = runInNewContext(functions + '\n({diagnosticRef, previewFailure, loadPlaybackDiagnostics})', {
  API_PREFIX: '', currentChannelDetail: channel, inlinePlayerBaseUrl: () => 'http://localhost', browserPlaybackUrl: url => url,
  document: { getElementById: id => id === 'inlinePlayer' ? dialog : { textContent: 'v5.14.0' } },
  fetch: async url => { requests.push(url); return { json: async () => ({ success: true, data: playbackSnapshot(pid) }) } },
})
assert.equal(ui.diagnosticRef('$' + '{replace}/fengshows-chinese.flv?live=1'), 'fengshows-chinese.flv')
assert.equal(ui.diagnosticRef('$' + '{replace}/user/token/123'), '')
assert.equal(ui.previewFailure('HTTP 403 ' + secret), 'HTTP 403')
await ui.loadPlaybackDiagnostics(panel)
assert.deepEqual(requests, ['/api/playback-diagnostics?ref=' + pid + '.m3u8'])
assert.match(report.textContent, /960 × 540/)
assert.match(report.textContent, /HTTP 418/)
assert.doesNotMatch(report.textContent, /private-test|example.org|641886683/)
assert.equal(copy.disabled, false)
channel.url = 'https://example.org/' + secret
await ui.loadPlaybackDiagnostics(panel)
assert.equal(requests.length, 1)
assert.doesNotMatch(report.textContent, /private-test|960 × 540/)

const dir = mkdtempSync(join(tmpdir(), 'iptv-playback-diagnostics-'))
try {
  const probe = createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  Object.assign(process.env, { mdataDir: dir, mport: String(port), mpass: 'diagpass', mblank: 'true',
    mbuiltInSourcesUrl: '', mexternalLogoIndex: '', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' })
  writeFileSync(join(dir, 'external-sources.json'), JSON.stringify({ enabled: false, updateOnStartup: false, sources: [] }))
  await import('../app.js')
  const { resolve, clearCache } = await import('../extractors/migu/resolve.js')
  const get = path => fetch('http://127.0.0.1:' + port + path, { redirect: 'manual' })
  const endpoint = '/api/playback-diagnostics?ref='
  const admin = '/diagpass' + endpoint
  for (let i = 0; i < 100; i++) {
    try { await get('/favicon.ico'); break } catch { await new Promise(done => setTimeout(done, 20)) }
  }
  assert.equal((await get(endpoint + pid)).status, 403)
  assert.equal((await get(admin + 'bad%2Fpath')).status, 400)
  // 直接注入清单，覆盖两条 HLS 路由和模块强制全代理，整个测试不访问外部服务器。
  const { registerRefResolver } = await import('../extractors/registry.js')
  registerRefResolver({
    id: 'diagnostic-fixture', name: '测试模块', claimsRef: ref => ref === 'diag-test',
    resolve: async (ref, { query }) => query.fail
      ? { url: '', desc: '直播取址：上游 HTTP 418 ' + secret, status: 502, silent: true }
      : { url: 'https://example.org/index.m3u8?token=' + secret, proxyHls: !!query.force,
          manifestText: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg.ts\n' },
  })
  for (const [path, expected] of [['relay/diag-test.m3u8', /清单直出/], ['proxy/diag-test.m3u8', /全代理/],
    ['relay/diag-test.m3u8?force=1', /全代理/]]) {
    assert.equal((await get('/diagpass/' + path)).status, 200)
    const { data } = await (await get(admin + 'diag-test')).json()
    assert.match(data.route.mode, expected)
    assert.doesNotMatch(JSON.stringify(data), /example.org|private-test/)
  }
  assert.equal((await get('/diagpass/diag-test?fail=1')).status, 502)
  const { failure } = (await (await get(admin + 'diag-test')).json()).data
  assert.equal(failure.stage, '直播取址')
  assert.equal(failure.reason, 'HTTP 418')

  const cached = await resolve(pid, { config: { rateType: 2, enableClientDispatch: true },
    fetchUrl: async () => ({ code: 200, message: 'SUCCESS', body: { urlInfo: { url: 'http://x/y.m3u8', rateType: '2', rateDesc: secret }, auth: { logined: false } } }) })
  assert.ok(cached.url)
  assert.equal((await get('/diagpass/' + pid)).status, 302)
  const response = await get(admin + pid + '.m3u8')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const { data } = await response.json()
  assert.equal(data.source, '咪咕视频')
  assert.equal(data.login, '游客')
  assert.match(data.quality, /540P/)
  assert.match(data.route.mode, /302/)
  assert.equal(data.failure.reason, 'HTTP 418')
  assert.doesNotMatch(JSON.stringify(data), /private-test|http:|example.org|diagpass|641886683/)
  clearCache()
  assert.equal((await (await get(admin + pid)).json()).data.quality, '')
  console.log('播放诊断通过：访问权限、实际路由、缓存档位、网页试播、记录过期和脱敏')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  rmSync(dir, { recursive: true, force: true })
  process.exit(process.exitCode || 0)
}
