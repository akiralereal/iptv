#!/usr/bin/env node
// 在独立临时数据目录启动真实 HTTP 服务，不读取开发或线上业务配置。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, renameSync, unlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { gunzipSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'

const dir = mkdtempSync(join(tmpdir(), 'iptv-epg-gzip-'))
const cwd = fileURLToPath(new URL('..', import.meta.url))
const xmlPath = join(dir, 'playback.xml')
const testToken = 'local_epg_test_token'
const sample = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<tv><channel id="中文&amp;台"><display-name>中文电视</display-name></channel>' +
  Array.from({ length: 500 }, (_, i) => `<programme channel="中文&amp;台" start="20261023120000 +0800" stop="20261023123000 +0800"><title>节目 ${i}</title></programme>`).join('') + '</tv>\n')
let child, origin, output = '', passed = 0

async function check(name, fn) {
  await fn()
  passed++
  console.log(`  ✅ ${name}`)
}

async function start(pass) {
  const listener = net.createServer()
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  origin = `http://127.0.0.1:${port}`
  writeFileSync(join(dir, 'system-config.json'), JSON.stringify({ port, pass }))
  writeFileSync(join(dir, 'users.json'), JSON.stringify({ users: [
    { id: 'local', name: '测试用户', token: testToken, enabled: true },
    { id: 'disabled', name: '停用用户', token: 'disabled_epg_token', enabled: false },
  ] }))
  output = ''
  child = spawn(process.execPath, ['app.js'], {
    cwd,
    env: { ...process.env, mdataDir: dir, mblank: 'true', mport: String(port), mpass: pass,
      mhost: origin, menableUserTokens: 'true', mrefreshToken: 'false', menableLogoCache: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-16000) })
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(`测试服务提前退出：${child.exitCode}`)
    if (output.includes('本地地址:')) {
      writeFileSync(xmlPath, sample)
      return
    }
    await delay(50)
  }
  throw new Error('测试服务启动超时')
}

async function stop() {
  if (!child || child.exitCode !== null) return
  const current = child
  await new Promise(resolve => {
    const timer = setTimeout(() => current.kill('SIGKILL'), 10000)
    current.once('exit', () => { clearTimeout(timer); resolve() })
    current.kill('SIGTERM')
  })
  child = null
}

async function read(path, options) {
  const res = await fetch(origin + path, { ...options, signal: AbortSignal.timeout(10000) })
  return { res, body: Buffer.from(await res.arrayBuffer()) }
}

async function compressed(path, expected = sample, options) {
  const { res, body } = await read(path, options)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/gzip')
  assert.equal(res.headers.get('content-encoding'), null)
  assert.equal(res.headers.get('content-disposition'), 'inline; filename="playback.xml.gz"')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(Number(res.headers.get('content-length')), body.length)
  assert.deepEqual([...body.subarray(0, 2)], [0x1f, 0x8b])
  assert.deepEqual(gunzipSync(body), expected)
  return body
}

try {
  console.log('EPG gzip 真实 HTTP 回归（仅临时数据）')
  await start('')
  await check('原 XML 逐字节保留；上游透明 gzip 与本地 .gz 文件输出并存', async () => {
    const plain = await read('/playback.xml', { headers: { 'Accept-Encoding': 'identity' } })
    assert.equal(plain.res.status, 200)
    assert.match(plain.res.headers.get('content-type'), /^text\/xml/)
    assert.equal(plain.res.headers.get('content-encoding'), null)
    assert.deepEqual(plain.body, sample)
    const zipped = await read('/playback.xml', { headers: { 'Accept-Encoding': 'gzip' } })
    assert.equal(zipped.res.status, 200)
    assert.equal(zipped.res.headers.get('content-encoding'), 'gzip')
    // fetch 会按 Content-Encoding 自动解压，拿到的已是原 XML；.gz 文件端点是另一条路径。
    assert.deepEqual(zipped.body, sample)
  })
  await check('gzip 文件头/响应头/中文与大节目单往返一致，实际缩小体积', async () => {
    const body = await compressed('/playback.xml.gz')
    assert.ok(body.length < sample.length / 2)
  })
  await check('不依赖客户端压缩协商；支持 query 和旧账号前缀', async () => {
    await compressed('/playback.xml.gz?profile=fam01', sample, { headers: { 'Accept-Encoding': 'identity' } })
    await compressed('/legacy-user/legacy-token/playback.xml.gz')
  })
  await check('HEAD 类型正确且无正文；OPTIONS 不返回文件', async () => {
    const { res, body } = await read('/playback.xml.gz', { method: 'HEAD' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/gzip')
    assert.equal(body.length, 0)
    assert.equal((await read('/playback.xml.gz', { method: 'OPTIONS' })).body.length, 0)
  })
  await check('多个并发请求均为完整可解压快照', async () => {
    await Promise.all(Array.from({ length: 12 }, () => compressed('/playback.xml.gz')))
  })
  await check('XML 原子替换后立即输出新内容，不返回旧缓存', async () => {
    const updated = Buffer.from(sample.toString().replace('节目 0', '更新 0'))
    writeFileSync(xmlPath + '.bak', updated)
    renameSync(xmlPath + '.bak', xmlPath)
    await compressed('/playback.xml.gz', updated)
  })
  await check('空节目单也能往返', async () => {
    const empty = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><tv></tv>')
    writeFileSync(xmlPath, empty)
    await compressed('/playback.xml.gz', empty)
  })
  await check('XML 缺失返回 503，不能伪装成有效 gzip 文件', async () => {
    unlinkSync(xmlPath)
    const { res } = await read('/playback.xml.gz')
    assert.equal(res.status, 503)
    assert.match(res.headers.get('content-type'), /^text\/plain/)
  })
  await stop()
  await start('local-epg-password')
  await check('原 XML 与 gzip 都拒绝无密码访问', async () => {
    for (const path of ['/playback.xml', '/playback.xml.gz']) assert.equal((await read(path)).res.status, 403)
  })
  await check('密码前缀与 query 可获取 gzip，XML 保持不变', async () => {
    await compressed('/local-epg-password/playback.xml.gz?profile=default')
    assert.deepEqual((await read('/local-epg-password/playback.xml')).body, sample)
  })
  await check('用户令牌支持 gzip，错误/停用令牌拒绝', async () => {
    await compressed(`/u/${testToken}/playback.xml.gz?profile=default`)
    for (const token of ['invalid_epg_token', 'disabled_epg_token']) {
      assert.equal((await read(`/u/${token}/playback.xml.gz`)).res.status, 403)
    }
  })
  await check('默认 M3U 的 EPG 地址仍使用 playback.xml', async () => {
    const { body } = await read('/local-epg-password/interface.m3u')
    assert.match(body.toString(), /x-tvg-url="[^"]*\/playback\.xml"/)
    assert.ok(!body.toString().includes('playback.xml.gz'))
  })
  console.log(`全部通过：${passed}/12`)
} finally {
  await stop()
  rmSync(dir, { recursive: true, force: true })
}
