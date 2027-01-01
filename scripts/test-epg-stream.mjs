#!/usr/bin/env node
// 用小块反复生成超过旧 150 MiB 限制的 XMLTV，不在测试中拼整表或访问公网。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { createGzip, gzipSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'

const dir = mkdtempSync(join(tmpdir(), 'iptv-epg-stream-'))
Object.assign(process.env, { mdataDir: dir, mblank: 'true' })
const { aggregateExternalEpg, loadOverrideKeys, loadEpgConfig } = await import('../utils/epgAggregator.js')
const { appendSelectedEpg } = await import('../utils/epgStream.js')
const { normalizeKey } = await import('../utils/channelNormalize.js')
const now = Date.parse('2027-01-01T00:00:00Z')
const bak = join(dir, 'playback.xml.bak')
const cache = join(dir, 'epg-cache', '全球_0.xml')
const source = join(dir, 'epg-sources.json')
const prog = (id, title, year = 2027) =>
  `<programme channel="${id}" start="${year}0101000000 +0000" stop="${year}0101010000 +0000"><title>${title}</title></programme>`
const channel = id => `<channel id="${id}"><display-name>测试&amp;频道</display-name></channel>`
const xmlStart = '<tv>' + channel(1) + prog(1, '已过期', 2026)
const xmlEnd = prog(3, '同名另一地区') + prog(2, '正确节目📺') + channel(2) + channel(3) + '</tv>'
const filler = Buffer.from(prog(4, 'x'.repeat(65536)))
const large = async function* () {
  yield xmlStart
  for (let i = 0; i < 2410; ++i) yield filler
  yield xmlEnd
}
let mode = 'large'
let hits = 0
const server = createServer(async (req, res) => {
  hits++
  if (mode === 'large') return pipeline(large(), createGzip({ level: 1 }), res)
  if (mode === 'truncated') return res.end(gzipSync(xmlStart + xmlEnd).subarray(0, -5))
  if (mode === 'html') return res.end('<html>临时错误</html>')
  if (mode === 'incomplete') return res.end(xmlStart)
  // gzip 文件头拆在两次发送中。明文路径也使用同一无后缀地址。
  const data = Buffer.from(xmlStart + xmlEnd.replace('正确节目', '已刷新'))
  const body = mode === 'gzip' ? gzipSync(data) : data
  res.write(body.subarray(0, 1))
  await delay(5)
  res.end(body.subarray(1))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/epg`
const configure = overrideOfficial => writeFileSync(source, JSON.stringify({
  enabled: true, sources: [{ name: '全球', url, overrideOfficial }]
}))
async function check(title, opts = {}) {
  writeFileSync(bak, '<tv>')
  const result = await aggregateExternalEpg(bak, ['测试&频道', '无匹配'], new Set(), { now, ...opts })
  assert.deepEqual(result, { appended: 1, unmatched: 1 })
  const xml = readFileSync(bak, 'utf8')
  assert.equal(xml.match(/<programme /g)?.length, 1)
  assert.ok(xml.includes(prog('测试&amp;频道', title + '📺')))
  const state = loadEpgConfig().sources[0]
  assert.equal(state.channelCount, 3)
  assert.equal(state.matchedCount, 1)
  return state
}

try {
  configure(true)
  const runStartedAt = Date.now()
  const overrideKeys = await loadOverrideKeys({ now, runStartedAt })
  assert.ok(overrideKeys.has(normalizeKey('测试&频道')))
  await check('正确节目', { runStartedAt, overrideKeys })
  assert.equal(hits, 1)
  console.log('✅ 超过 150 MiB 的 XMLTV 预取、跨块配对、同名排期选择与缓存复用')

  for (mode of ['plain', 'gzip']) {
    configure(false)
    assert.equal((await check('已刷新')).lastStatus, 'ok')
    assert.deepEqual([...readFileSync(cache).subarray(0, 2)], [31, 139])
  }
  const previous = readFileSync(cache)
  for (mode of ['truncated', 'html', 'incomplete']) {
    configure(false)
    assert.match((await check('已刷新')).lastStatus, /失败/)
    assert.deepEqual(readFileSync(cache), previous)
    assert.deepEqual(readdirSync(join(dir, 'epg-cache')), ['全球_0.xml'])
  }
  console.log('✅ 明文与分段 gzip 文件头、损坏下载回退、临时文件清理')

  writeFileSync(cache, '<tv>' + prog(2, '部分数据') + filler.toString().repeat(4))
  writeFileSync(bak, '<tv>原有节目')
  await assert.rejects(appendSelectedEpg(cache, bak, new Map([['2', '测试']])), /不完整/)
  assert.equal(readFileSync(bak, 'utf8'), '<tv>原有节目')
  console.log('✅ 输出中途失败时回滚部分节目')
} finally {
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
