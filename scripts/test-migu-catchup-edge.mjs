#!/usr/bin/env node
/**
 * 咪咕 >24h 历史回看适配回归测试（extractors/migu/catchup.js）。
 *
 * 覆盖：
 *  1. `?catchup=shift` 缺 `utcend` 时从本地 `epg-cache/migu-history` 补全精确节目结束时间
 *  2. `utcend` 显式存在时优先于 EPG 补全；查不到或文件缺失时回退到 `lutc` / 当前时间
 *  3. <=24h 回看与无 `playbackbegin` 请求零额外探测、原样返回
 *  4. >24h 回看遇无缓存边缘节点（`01.m3u8` 404 或首片 `.ts` 404）自动换 GSLB 节点重试，
 *     命中可播节点后短缓存 10 分钟并直接返回
 *  5. 客户端就近取流模式：普通频道首跳即通时保留 GSLB 地址；CHC影迷电影（952383261）及
 *     发生过边缘 404 的频道直接返回已验证可播边缘节点
 *  6. 全网无缓存时安全回退原地址、绝不抛错
 *
 * 运行：node scripts/test-migu-catchup-edge.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(tmpdir(), 'iptv-migu-catchup-edge-'))
process.env.mdataDir = TMP

const { normalizeCatchupParams } = await import('../utils/channelCatchup.js')
const { channel } = await import('../utils/appUtils.js')
const { registerRefResolver } = await import('../extractors/registry.js')
const {
  clearCatchupCache,
  parseBeijingStampMs,
  resetPartialEdgeCachePids,
  resolveCatchupEnd,
  resolveCatchupUrl,
} = await import('../extractors/migu/catchup.js')

let passed = 0
async function test(name, fn) {
  clearCatchupCache()
  resetPartialEdgeCachePids()
  await fn()
  passed++
  console.log(`  ✓ ${name}`)
}

// 2026-12-16 14:38:00..17:06:00 北京时间
const START_MS = Date.UTC(2026, 11, 16, 6, 38, 0)
const STOP_MS = Date.UTC(2026, 11, 16, 9, 6, 0)
const START_S = START_MS / 1000
const STOP_S = STOP_MS / 1000
const NOW_MS = Date.UTC(2026, 11, 20, 4, 30, 0) // 2026-12-20 12:30:00 北京时间（4 天后）

const historyDir = join(TMP, 'epg-cache', 'migu-history')
mkdirSync(historyDir, { recursive: true })
writeFileSync(
  join(historyDir, '20261216.json'),
  JSON.stringify({
    'migu:952383261': [
      ['乌伯林根之殇', Date.UTC(2026, 11, 15, 22, 0, 0), Date.UTC(2026, 11, 15, 23, 45, 0)],
      ['封神第一部：朝歌风云', START_MS, STOP_MS],
    ],
  }),
)

function fakeResponse(status, body = '', headers = {}, url = '') {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return {
    status,
    url,
    headers: { get: k => map.get(String(k).toLowerCase()) ?? null },
    text: async () => body,
    body: { cancel: async () => {} },
  }
}

await test('parseBeijingStampMs 正确解析 14 位北京时间并拒绝非法串', () => {
  assert.equal(parseBeijingStampMs('20261216143800'), START_MS)
  assert.equal(parseBeijingStampMs('20261216170600'), STOP_MS)
  assert.equal(parseBeijingStampMs('20261216'), null)
  assert.equal(parseBeijingStampMs('20261316143800'), null)
})

await test('shift 模式缺 utcend 时从本地历史节目单补全精确 playbackend', () => {
  assert.equal(resolveCatchupEnd('952383261', START_S), STOP_S)
  // 容忍 ±60 秒误差
  assert.equal(resolveCatchupEnd('952383261', START_S + 30), STOP_S)
  // 超过 60 秒或未命中返回 undefined
  assert.equal(resolveCatchupEnd('952383261', START_S + 120), undefined)
  assert.equal(resolveCatchupEnd('999999999', START_S), undefined)

  // normalizeCatchupParams 接入 resolveEnd：不再填成 lutc（NOW）
  const r = normalizeCatchupParams(`utc=${START_S}&lutc=${Math.floor(NOW_MS / 1000)}`, NOW_MS, {
    resolveEnd: s => resolveCatchupEnd('952383261', s),
  })
  assert.deepEqual(r.entries, [
    ['playbackbegin', '20261216143800'],
    ['playbackend', '20261216170600'],
  ])

  // 显式传了 utcend 时不覆盖；查不到节目单时回退 lutc
  const explicit = normalizeCatchupParams(`utc=${START_S}&utcend=${START_S + 1800}&lutc=${Math.floor(NOW_MS / 1000)}`, NOW_MS, {
    resolveEnd: s => resolveCatchupEnd('952383261', s),
  })
  assert.deepEqual(explicit.entries, [
    ['playbackbegin', '20261216143800'],
    ['playbackend', '20261216150800'],
  ])
  const fallback = normalizeCatchupParams(`utc=${START_S + 300}&lutc=${START_S + 7200}`, NOW_MS, {
    resolveEnd: s => resolveCatchupEnd('952383261', s),
  })
  assert.deepEqual(fallback.entries, [
    ['playbackbegin', '20261216144300'],
    ['playbackend', '20261216163800'],
  ])
})

await test('24 小时内回看与直播参数零额外请求、原样返回', async () => {
  let called = 0
  const fakeFetch = async () => { called++; throw new Error('should not fetch') }
  const gslb = 'http://gslbmgsplive.miguvideo.com/migu/kailu/chcymdy/57/index.m3u8?puData=abc&ddCalcu=xyz'
  const recentEntries = [['playbackbegin', '20261220003000'], ['playbackend', '20261220023000']]
  const playURL = `${gslb}&playbackbegin=20261220003000&playbackend=20261220023000`

  const out = await resolveCatchupUrl('952383261', playURL, recentEntries, { gslbUrl: gslb }, { nowMs: NOW_MS, fetch: fakeFetch })
  assert.equal(out, playURL)
  assert.equal(called, 0)
})

await test('>24h 回看自动跳过 01.m3u8 404 和首片 .ts 404 的边缘节点，命中可播节点并短缓存', async () => {
  const gslb = 'http://gslbmgsplive.miguvideo.com/migu/kailu/chcymdy/57/index.m3u8?puData=abc&ddCalcu=xyz'
  const suffix = '&playbackbegin=20261216143800&playbackend=20261216170600'
  const entries = [['playbackbegin', '20261216143800'], ['playbackend', '20261216170600']]
  const deadEdge1 = `http://dead-sub.example:8088/migu/kailu/chcymdy/57/index.m3u8?puData=abc&ddCalcu=xyz${suffix}`
  const deadEdge2 = `http://dead-ts.example:8088/migu/kailu/chcymdy/57/index.m3u8?puData=abc&ddCalcu=xyz${suffix}`
  const goodEdge = `http://hlszte.example:8080/migu/kailu/chcymdy/57/index.m3u8?puData=abc&ddCalcu=xyz${suffix}`

  // GSLB 依次给：已试过的 dead-sub（应去重不重测）、dead-ts（子清单 200 但首片 404）、goodEdge（全通）
  const gslbQueue = [deadEdge1, deadEdge2, goodEdge]
  const probedHosts = []
  const fakeFetch = async (url, init = {}) => {
    if (url === gslb + suffix) {
      assert.equal(init.redirect, 'manual')
      const next = gslbQueue.shift() || goodEdge
      return fakeResponse(302, '', { Location: next }, url)
    }
    const u = new URL(url)
    if (u.pathname.endsWith('/index.m3u8')) {
      probedHosts.push(u.host)
      return fakeResponse(200, '#EXTM3U\n01.m3u8?t=1\n', {}, url)
    }
    if (u.pathname.endsWith('/01.m3u8')) {
      if (u.host === 'dead-sub.example:8088') return fakeResponse(404, 'not found', {}, url)
      return fakeResponse(200, '#EXTM3U\n#EXTINF:10,\nseg0.ts\n', {}, url)
    }
    if (u.pathname.endsWith('/seg0.ts')) {
      assert.equal(init.headers?.Range, 'bytes=0-15')
      if (u.host === 'dead-ts.example:8088') return fakeResponse(404, '', {}, url)
      return fakeResponse(206, 'ts-bytes', {}, url)
    }
    throw new Error(`unexpected url: ${url}`)
  }

  // 非就近模式：当前 playURL 是 deadEdge1，应自动改走 GSLB 找到 goodEdge
  const out1 = await resolveCatchupUrl('952383261', deadEdge1, entries, { gslbUrl: gslb }, { nowMs: NOW_MS, fetch: fakeFetch })
  assert.equal(out1, goodEdge)
  assert.deepEqual(probedHosts, ['dead-sub.example:8088', 'dead-ts.example:8088', 'hlszte.example:8080'])

  // 10 分钟内再次请求同一节目：直接命中短缓存，不再发网络请求
  const before = probedHosts.length
  const out2 = await resolveCatchupUrl('952383261', deadEdge1, entries, { gslbUrl: gslb }, { nowMs: NOW_MS + 60_000, fetch: fakeFetch })
  assert.equal(out2, goodEdge)
  assert.equal(probedHosts.length, before)
})

await test('客户端就近取流：普通频道首跳即通时保留 GSLB，952383261 直接返回已验证边缘节点', async () => {
  const gslb = 'http://gslbmgsplive.miguvideo.com/ch/index.m3u8?puData=abc&ddCalcu=xyz'
  const suffix = '&playbackbegin=20261216143800&playbackend=20261216170600'
  const entries = [['playbackbegin', '20261216143800'], ['playbackend', '20261216170600']]
  const goodEdge = `http://hlszte.example:8080/ch/index.m3u8?puData=abc&ddCalcu=xyz${suffix}`
  const fakeFetch = async (url) => {
    if (url === gslb + suffix) return fakeResponse(302, '', { Location: goodEdge }, url)
    if (url.includes('/index.m3u8')) return fakeResponse(200, '#EXTM3U\n01.m3u8\n', {}, url)
    if (url.includes('/01.m3u8')) return fakeResponse(200, '#EXTM3U\nseg0.ts\n', {}, url)
    return fakeResponse(206, 'ok', {}, url)
  }

  // 普通频道 644368714（CHC动作电影）：首跳即通，保留 GSLB 地址
  const normal = await resolveCatchupUrl('644368714', gslb + suffix, entries, { gslbUrl: gslb }, { nowMs: NOW_MS, fetch: fakeFetch })
  assert.equal(normal, gslb + suffix)

  // 已知部分边缘缓存频道 952383261（CHC影迷电影）：直接锁定已验证可播边缘节点
  const chc = await resolveCatchupUrl('952383261', gslb + suffix, entries, { gslbUrl: gslb }, { nowMs: NOW_MS, fetch: fakeFetch })
  assert.equal(chc, goodEdge)
})

await test('所有边缘节点均 404 时安全回退原地址，绝不抛错', async () => {
  const gslb = 'http://gslbmgsplive.miguvideo.com/migu/kailu/chcymdy/57/index.m3u8?puData=abc&ddCalcu=xyz'
  const suffix = '&playbackbegin=20261216060000&playbackend=20261216074500'
  const entries = [['playbackbegin', '20261216060000'], ['playbackend', '20261216074500']]
  let n = 0
  const fakeFetch = async (url) => {
    if (url === gslb + suffix) return fakeResponse(302, '', { Location: `http://node${++n}.example:8088/index.m3u8?a=1${suffix}` }, url)
    if (url.includes('/index.m3u8')) return fakeResponse(200, '#EXTM3U\n01.m3u8\n', {}, url)
    return fakeResponse(404, 'not found', {}, url)
  }

  const out = await resolveCatchupUrl('952383261', gslb + suffix, entries, { gslbUrl: gslb }, { nowMs: NOW_MS, fetch: fakeFetch, maxAttempts: 4 })
  assert.equal(out, gslb + suffix)
})

await test('channel() 外壳：串起 resolveCatchupEnd 与 resolveCatchupUrl', async () => {
  const gslb = 'http://gslbmgsplive.example/live.m3u8?sig=a%2Bb'
  const goodEdge = 'http://hlszte.example:8080/live.m3u8?sig=a%2Bb&playbackbegin=20261216143800&playbackend=20261216170600'
  registerRefResolver({
    id: 'migu-catchup-edge-test',
    name: '回看边缘探测测试',
    capabilities: { resolve: true },
    claimsRef: ref => ref === 'migu-catchup-edge-test',
    resolve: async () => ({ url: gslb, gslbUrl: gslb }),
    resolveCatchupEnd: (_pid, start) => resolveCatchupEnd('952383261', start),
    resolveCatchupUrl: (_pid, playURL, entries, resolved) => resolveCatchupUrl('952383261', playURL, entries, resolved, {
      nowMs: NOW_MS,
      fetch: async (url) => {
        if (url.startsWith(gslb)) return fakeResponse(302, '', { Location: goodEdge }, url)
        if (url.includes('/live.m3u8')) return fakeResponse(200, '#EXTM3U\n01.m3u8\n', {}, url)
        if (url.includes('/01.m3u8')) return fakeResponse(200, '#EXTM3U\nseg0.ts\n', {}, url)
        return fakeResponse(206, 'ok', {}, url)
      },
    }),
  })
  const res = await channel(`/migu-catchup-edge-test?utc=${START_S}&lutc=${Math.floor(NOW_MS / 1000)}`, '', '', { key: 't', tag: 't' }, {})
  assert.equal(res.code, 302)
  assert.equal(res.playURL, goodEdge)
})

console.log(`\n全部通过：${passed} ✓`)
