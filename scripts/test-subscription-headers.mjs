#!/usr/bin/env node
/**
 * 订阅地址响应头回归测试（issue #30 / #201）。
 *
 * 不变量（向 GitHub raw 的 .m3u 看齐，飞牛影视能导入的就是它）：
 * 1. 订阅正文按 text/plain + nosniff 返回（节目单为 text/xml），/interface.m3u 与 /m3u 带同名 inline 文件名；
 * 2. 订阅正文带 Access-Control-Allow-Origin: *，网页端从浏览器里取订阅不会被跨域拦下；
 * 3. 跨域头不放宽访问控制：设了密码时缺密码前缀仍 403，拒绝响应不带跨域头。
 * 经真实 HTTP 入口验证。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { format } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PASS = 'subpass'
const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-subscription-headers-'))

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
process.env.mexternalLogoIndex = ''
process.env.menableLogoCache = 'false'
process.env.menableEpgAggregation = 'false'
process.env.NO_PROXY = process.env.no_proxy = '127.0.0.1,localhost'

writeFileSync(join(DATA_DIR, 'external-sources.json'), JSON.stringify({
  enabled: true, updateOnStartup: true, sources: [{
    id: 'test', enabled: true, mode: 'subscription', group: '测试',
    parsedChannels: [{ name: '测试台', url: 'http://example.com/1.m3u8' }],
  }],
}))

async function captureLogs(fn) {
  const log = console.log
  const lines = []
  console.log = (...args) => lines.push(format(...args))
  try {
    await fn()
    return lines.join('\n')
  } finally {
    console.log = log
  }
}

function request(path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method,
      headers: { Host: `127.0.0.1:${PORT}`, Connection: 'close', ...headers },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.once('error', reject)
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

const PLAYLISTS = ['/', '/interface.m3u', '/m3u', '/txt', '/interface.txt']
// 网页端取订阅时浏览器会带上来源页
const FROM_WEB = { Origin: 'http://192.168.31.144:5666' }

console.log('订阅地址响应头回归测试')

try {
  // 暂停首轮源刷新，稳定复现文件还没生成时播放器连续拉取订阅的场景。
  const { externalSourceManager } = await import('../utils/channelMerger.js')
  let resume
  const pending = new Promise(resolve => { resume = resolve })
  externalSourceManager.updateAllSources = () => pending
  await import('../app.js')
  await waitForApp()

  await check('首次生成期间只提示一次，订阅和 gzip 节目单均可稍后重试', async () => {
    const logs = await captureLogs(async () => {
      for (const path of [...PLAYLISTS, '/txt?relay=2', '/playback.xml', '/interface.m3u']) {
        const response = await request(`/${PASS}${path}`, { headers: { 'Accept-Encoding': 'gzip' } })
        assert.equal(response.status, 503, path)
        assert.equal(response.headers['retry-after'], '30')
        assert.equal(response.headers['cache-control'], 'no-store')
        assert.equal(response.headers['content-type'], 'text/plain;charset=UTF-8')
        assert.equal(response.headers['access-control-allow-origin'], '*')
        assert.match(response.body.toString(), /正在初始化/)
      }
    })
    assert.equal(logs.match(/正在初始化/g)?.length, 1)
    assert.doesNotMatch(logs, /文件获取失败|ENOENT|\x1b\[31m/)
  })

  await check('初始化时仍可读已有文件，其他读取错误照常报告', async () => {
    const file = join(DATA_DIR, 'playback.xml')
    writeFileSync(file, '<tv></tv>')
    assert.equal((await request(`/${PASS}/playback.xml`)).body.toString(), '<tv></tv>')
    rmSync(file)
    mkdirSync(file)
    const logs = await captureLogs(() => request(`/${PASS}/playback.xml`))
    assert.match(logs, /文件获取失败/)
    assert.match(logs, /EISDIR/)
    rmSync(file, { recursive: true })
  })

  await check('首轮生成后立即返回正常订阅', async () => {
    resume([])
    for (let i = 0; i < 100 && !existsSync(join(DATA_DIR, 'interface.txt')); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const response = await request(`/${PASS}/interface.m3u`)
    assert.equal(response.status, 200)
    assert.match(response.body.toString(), /测试台/)
  })

  await check('★ 订阅与节目单正文带 Access-Control-Allow-Origin: *（issue #201）', async () => {
    for (const path of [...PLAYLISTS, '/playback.xml']) {
      const response = await request(`/${PASS}${path}`, { headers: FROM_WEB })
      assert.equal(response.status, 200, path)
      assert.equal(response.headers['access-control-allow-origin'], '*', path)
    }
  })

  await check('订阅按 text/plain + nosniff 返回，节目单为 text/xml', async () => {
    for (const path of PLAYLISTS) {
      const response = await request(`/${PASS}${path}`)
      assert.equal(response.headers['content-type'], 'text/plain;charset=UTF-8', path)
      assert.equal(response.headers['x-content-type-options'], 'nosniff', path)
    }
    const epg = await request(`/${PASS}/playback.xml`)
    assert.equal(epg.headers['content-type'], 'text/xml;charset=UTF-8')
  })

  await check('/interface.m3u 与 /m3u 带同名 inline 文件名，内容一致', async () => {
    const alias = await request(`/${PASS}/interface.m3u`)
    const plain = await request(`/${PASS}/m3u`)
    for (const response of [alias, plain]) {
      assert.equal(response.headers['content-disposition'], 'inline; filename="interface.m3u"')
    }
    assert.ok(alias.body.equals(plain.body))
  })

  await check('HEAD 探测同样带跨域头', async () => {
    const head = await request(`/${PASS}/interface.m3u`, { method: 'HEAD', headers: FROM_WEB })
    assert.equal(head.status, 200)
    assert.equal(head.headers['access-control-allow-origin'], '*')
    assert.equal(head.body.length, 0)
  })

  await check('跨域头不放宽访问控制：缺密码前缀仍 403，且不带跨域头', async () => {
    for (const path of ['/interface.m3u', '/m3u', '/txt', '/playback.xml']) {
      const response = await request(path, { headers: FROM_WEB })
      assert.equal(response.status, 403, path)
      assert.equal(response.headers['access-control-allow-origin'], undefined, path)
    }
  })

  await check('初始化结束后文件丢失仍报告错误', async () => {
    rmSync(join(DATA_DIR, 'interfaceTXT.txt'))
    const logs = await captureLogs(() => request(`/${PASS}/txt`))
    assert.match(logs, /文件获取失败/)
    assert.match(logs, /ENOENT/)
  })

  console.log(`\n全部通过 (${passed} 项)`)
  rmSync(DATA_DIR, { recursive: true, force: true })
  process.exit(0)
} catch (error) {
  console.error(error)
  rmSync(DATA_DIR, { recursive: true, force: true })
  process.exit(1)
}
