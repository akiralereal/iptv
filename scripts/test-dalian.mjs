#!/usr/bin/env node
import assert from 'node:assert/strict'
import { fakeDalian, json } from './helpers/dalian-server.mjs'
import { dalianRadioCatalog } from '../extractors/radio/dalian.js'
import { createMediaSession } from '../extractors/dalian/auth.js'
import dalian from '../extractors/dalian/index.js'
import {
  buildChannelGroups,
  clearCache,
  fetchChannelRows,
  normalizeChannels,
  officialStreamUrl,
  probeLive,
} from '../extractors/dalian/api.js'
import { generateSm2KeyPair, sm2Decrypt, sm2Encrypt } from '../extractors/dalian/sm2.js'

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }
const fixedScalar = value => () => Buffer.from(value.toString(16).padStart(64, '0'), 'hex')

console.log('大连云模块测试')

await check('SM2 使用客户端所需 C1C2C3 格式并通过完整性校验', () => {
  const pair = generateSm2KeyPair({ randomBytesImpl: fixedScalar(1n) })
  const cipher = sm2Encrypt(pair.publicKey, '大连云', { randomBytesImpl: fixedScalar(2n) })
  assert.match(pair.publicKey, /^04[0-9a-f]{128}$/)
  assert.match(cipher, /^[0-9a-f]+$/)
  assert.equal(sm2Decrypt(pair.privateKey, cipher).toString('utf8'), '大连云')
  assert.throws(() => sm2Decrypt(pair.privateKey, `${cipher.slice(0, -1)}0`), /integrity check/)
  // 服务端下发的密文带 04 前缀；C1.x 恰好也以 04 开头（1/256）时不能被再剥一次
  const tricky = sm2Encrypt(pair.publicKey, '大连云', { randomBytesImpl: fixedScalar(11n) })
  assert.ok(tricky.startsWith('04'))
  assert.equal(sm2Decrypt(pair.privateKey, `04${tricky}`).toString('utf8'), '大连云')
})

await check('电视目录使用动态参数与服务器时间，401 后仅换一次票，仍可解析原频道', async () => {
  clearCache()
  const now = 1_700_000_000_000
  const serverTime = now - 720_000
  const uuid = '2e80d3a1-b700-48de-8186-5f704308709f'
  const liveUrl = `https://livepull.dlrm.cn/dlrm/${uuid}.m3u8?txSecret=${'a'.repeat(64)}&txTime=8FA8000E`
  const fake = fakeDalian({ now: serverTime, channelsFn: ({ url, ticket }) => {
    assert.equal(url.searchParams.get('type'), '1')
    assert.equal(ticket.timestamp, serverTime)
    if (ticket.token === 'app.test.1') return json({ status: 401 })
    return json({ status: 0, data: { channels: [{ id: 7, siteID: 1, type: 1, name: '新闻综合频道', liveUrl }] } })
  } })
  const fetchImpl = async (url, init) => url === liveUrl
    ? { ok: true, url, text: async () => `#EXTM3U\n#EXTINF:2.4,\n${uuid}-123.ts\n` }
    : fake.fetchImpl(url, init)
  const { groups } = await dalian.fetch({}, { fetchImpl, now })
  assert.equal(groups[0].dataList[0].deferredRef, 'dalian-7')
  assert.equal((await dalian.resolve('dalian-7', { fetchImpl, now })).url, liveUrl)
  assert.equal(fake.tokenCalls().length, 2)
  clearCache()
})

await check('签发失败时保留上游原因，不缓存失败结果', async () => {
  const now = 1_700_000_000_000
  const fake = fakeDalian({ now, channelsFn: () => json({ status: 0 }) })
  const session = createMediaSession()
  const fetchImpl = (url, init) => new URL(url).pathname === '/app/security/token'
    ? json({ status: 400, message: '非法请求token签发失败' })
    : fake.fetchImpl(url, init)
  await assert.rejects(session.get('channels', { type: '1' }, { now, fetchImpl }), /非法请求token签发失败/)
  const result = await session.get('channels', { type: '1' }, { now, fetchImpl: fake.fetchImpl })
  assert.equal(result.status, 0)
})

await check('动态参数先于令牌到期时提前换票', async () => {
  const now = 1_700_000_000_000
  const fake = fakeDalian({ now, expire: 60, channelsFn: () => json({ status: 0 }) })
  const session = createMediaSession()
  for (const elapsed of [0, 20_000, 35_000]) {
    await session.get('channels', { type: '1' }, { now: now + elapsed, fetchImpl: fake.fetchImpl })
  }
  assert.equal(fake.tokenCalls().length, 2)
})

await check('广播通过同一套动态票据取二类频道', async () => {
  const liveUrl = 'https://livepull.dlrm.cn/dlrm/example.m3u8'
  const fake = fakeDalian({ now: Date.now(), channelsFn: ({ url }) => {
    assert.equal(url.searchParams.get('type'), '2')
    return json({ status: 0, data: { channels: [{ id: 11, siteID: 1, type: 2, liveUrl }] } })
  } })
  assert.equal((await dalianRadioCatalog(fake.fetchImpl)).get('11'), liveUrl)
})

await check('只接受官方 CDN、固定 UUID HLS 路径和未过期腾讯签名', () => {
  const now = 1_700_000_000_000
  const good = 'https://livepull.dlrm.cn/dlrm/2e80d3a1-b700-48de-8186-5f704308709f.m3u8?txSecret=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&txTime=8FA8000E'
  assert.equal(officialStreamUrl(good, now), good)
  assert.equal(officialStreamUrl(good.replace('livepull.dlrm.cn', 'evil.example'), now), '')
  assert.equal(officialStreamUrl(`${good}&redirect=https://evil.example`, now), '')
  assert.equal(officialStreamUrl(good.replace('8FA8000E', '00000001'), now), '')
})

await check('目录固定过滤测试、研发、购物、改名及非官方地址', () => {
  const base = id => `https://livepull.dlrm.cn/dlrm/00000000-0000-0000-0000-${String(id).padStart(12, '0')}.m3u8?txSecret=${'a'.repeat(64)}&txTime=8FA8000E`
  const payload = { status: 0, data: { channels: [
    { id: 9, siteID: 1, type: 1, name: '文体频道', liveUrl: base(9), icon: 'https://nginx-dlrm.dlrm.cn/dlrm/site1/resource/tv/dlrm/logo.jpg' },
    { id: 7, siteID: 1, type: 1, name: '新闻综合频道', liveUrl: base(7) },
    { id: 8, siteID: 1, type: 1, name: '生活购物频道', liveUrl: base(8) },
    { id: 10, siteID: 1, type: 1, name: '测试电视频道', liveUrl: base(10) },
    { id: 19, siteID: 1, type: 1, name: '研发推流频道', liveUrl: base(19) },
    { id: 7, siteID: 1, type: 1, name: '新闻综合频道', liveUrl: base(7).replace('livepull.dlrm.cn', 'third.example') },
  ] } }
  assert.deepEqual(normalizeChannels(payload, 1_700_000_000_000).map(row => [row.id, row.name]), [
    [7, '大连新闻综合'], [9, '大连文体'],
  ])
})

await check('HLS 探测要求真实媒体分片且分片仍在官方域名', async () => {
  const row = { url: `https://livepull.dlrm.cn/dlrm/${'1'.repeat(8)}-${'1'.repeat(4)}-${'1'.repeat(4)}-${'1'.repeat(4)}-${'1'.repeat(12)}.m3u8?txSecret=${'a'.repeat(64)}&txTime=8FA8000E` }
  const goodFetch = async url => ({
    ok: true, status: 200, url: String(url),
    text: async () => '#EXTM3U\n#EXTINF:2.4,\n11111111-1111-1111-1111-111111111111-123.ts?txspiseq=1\n',
  })
  assert.equal(await probeLive(row, { fetchImpl: goodFetch, timeoutMs: 1000 }), true)
  const badFetch = async url => ({
    ok: true, status: 200, url: String(url),
    text: async () => '#EXTM3U\n#EXTINF:2.4,\nhttps://evil.example/segment.ts\n',
  })
  await assert.rejects(() => probeLive(row, { fetchImpl: badFetch, timeoutMs: 1000 }), /正在产出/)
})

await check('大连频道追加到辽宁频道并固定走完整 HLS 代理', () => {
  const groups = buildChannelGroups([
    { id: 7, name: '大连新闻综合', logo: '', url: 'x' },
    { id: 8, name: '大连生活', logo: '', url: 'y' },
  ])
  assert.deepEqual(groups.map(group => group.name), ['辽宁'])
  assert.deepEqual(groups[0].dataList.map(channel => channel.deferredRef), ['dalian-7', 'dalian-8'])
  assert.ok(groups[0].dataList.every(channel => channel.proxyHls === true))
  assert.equal(dalian.capabilities.catchup, false)
  assert.ok(groups[0].dataList.every(channel => channel.catchup === 'none'), '纯直播：逐条关掉订阅头的回看声明')
})

await check('模块不暴露配置且引用范围拒绝路径注入与内部频道', () => {
  assert.deepEqual(dalian.configSchema, [])
  assert.equal(dalian.claimsRef('dalian-7'), true)
  assert.equal(dalian.claimsRef('dalian-10'), false)
  assert.equal(dalian.claimsRef('dalian-../../secret'), false)
})

await check('境外出口被官网 404 拦截时报错说明要部署在大陆网络', async () => {
  clearCache()
  const fetchImpl = async rawUrl => ({
    ok: false, status: 404, url: String(rawUrl), json: async () => { throw new Error('html') },
  })
  await assert.rejects(fetchChannelRows({ fetchImpl, timeoutMs: 1000 }), /HTTP 404.*中国大陆网络/)
  clearCache()
})

console.log(`\n${passed} 项测试全部通过`)
