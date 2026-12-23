#!/usr/bin/env node
/**
 * 订阅自带的节目单地址（#EXTM3U 行的 x-tvg-url）。
 *
 * 背景：第三方订阅常在文件头写一个节目单地址，以前导入时整行跳过，用户得自己把地址
 * 抄到「EPG 聚合」。现在导入时认出来记在源上（source.epgUrls），后台订阅卡片上提示，
 * 用户点「加到 EPG 聚合」才成为节目单来源。
 *
 * 不变量：
 *  - 只认 #EXTM3U 行上的 x-tvg-url / url-tvg，逗号连写的几个都收；只收 http(s)，去重、限个数和长度；
 *  - 只是记下来：不下载，不自动进 EPG 聚合；
 *  - 每次导入都重认一遍，订阅头里没有了就把上次记的清掉；
 *  - 原有只要频道的调用方（fetchAndParseM3u）返回值不变；
 *  - 后台提示里地址一律转义，按钮只传下标，不把第三方写的地址拼进 onclick。
 *
 * 运行： node scripts/test-subscription-epg-url.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import vm from 'node:vm'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(tmpdir(), 'iptv-sub-epg-test-'))
process.env.mdataDir = TMP

const {
  ExternalSourceManager, fetchAndParseM3u, fetchSubscriptionPlaylist, playlistEpgUrls, applySubscriptionContent,
} = await import('../utils/externalSources.js')

const CHANNEL = '#EXTINF:-1 tvg-name="CCTV1" group-title="央视频道",CCTV-1综合\nhttp://HOST/live/cctv1.m3u8'
// 两份真实订阅的文件头原样照抄（2026-12-23 取）
const FMM_HEADER = '#EXTM3U x-tvg-url="https://live.fanmingming.cn/e.xml" catchup="append" catchup-source="?playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}"'
const GUOVIN_HEADER = '#EXTM3U x-tvg-url="https://gh-proxy.com/https://raw.githubusercontent.com/Guovin/iptv-api/refs/heads/master/output/epg/epg.gz"'

// 订阅内容可以随时换的小服务：用来验证「这次导入没有了就清掉」
let served = `${FMM_HEADER}\n${CHANNEL}`
const requested = []
const server = http.createServer((req, res) => {
  requested.push(req.url)
  if (req.url !== '/sub.m3u') { res.writeHead(404); res.end('not found'); return }
  res.writeHead(200, { 'Content-Type': 'audio/x-mpegurl' })
  res.end(served.replaceAll('HOST', `127.0.0.1:${server.address().port}`))
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const BASE = `http://127.0.0.1:${server.address().port}`

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }

console.log('订阅自带节目单地址测试')

try {
  await check('认文件头：x-tvg-url、url-tvg、单引号、BOM 开头都认', () => {
    assert.deepEqual(playlistEpgUrls(`${FMM_HEADER}\n${CHANNEL}`), ['https://live.fanmingming.cn/e.xml'])
    assert.deepEqual(playlistEpgUrls(`${GUOVIN_HEADER}\n${CHANNEL}`),
      ['https://gh-proxy.com/https://raw.githubusercontent.com/Guovin/iptv-api/refs/heads/master/output/epg/epg.gz'])
    assert.deepEqual(playlistEpgUrls(`#EXTM3U url-tvg="http://epg.example/a.xml.gz"\n${CHANNEL}`), ['http://epg.example/a.xml.gz'])
    assert.deepEqual(playlistEpgUrls(`#EXTM3U X-TVG-URL='http://epg.example/b.xml'\n${CHANNEL}`), ['http://epg.example/b.xml'])
    assert.deepEqual(playlistEpgUrls(`\uFEFF#EXTM3U x-tvg-url="http://epg.example/c.xml"\r\n${CHANNEL}`), ['http://epg.example/c.xml'])
  })

  await check('一个属性里逗号连写几个都收；地址自己带的逗号不切开；重复的只记一次', () => {
    assert.deepEqual(
      playlistEpgUrls('#EXTM3U x-tvg-url="http://a.example/e.xml, https://b.example/e.xml.gz,http://a.example/e.xml"'),
      ['http://a.example/e.xml', 'https://b.example/e.xml.gz'])
    assert.deepEqual(
      playlistEpgUrls('#EXTM3U x-tvg-url="http://a.example/epg?ids=1,2,3&fmt=xml,https://b.example/e.xml"'),
      ['http://a.example/epg?ids=1,2,3&fmt=xml', 'https://b.example/e.xml'])
  })

  await check('拼接的多段列表：每段文件头里的都收', () => {
    const m3u = `#EXTM3U x-tvg-url="http://a.example/e.xml"\n${CHANNEL}\n#EXTM3U x-tvg-url="http://b.example/e.xml"\n${CHANNEL}`
    assert.deepEqual(playlistEpgUrls(m3u), ['http://a.example/e.xml', 'http://b.example/e.xml'])
  })

  await check('不该认的：没写、TXT 格式、非 http(s)、空值、写在频道行或频道名里的', () => {
    assert.deepEqual(playlistEpgUrls(`#EXTM3U\n${CHANNEL}`), [])
    assert.deepEqual(playlistEpgUrls('央视,#genre#\nCCTV1,http://h/1.m3u8'), [])
    assert.deepEqual(playlistEpgUrls('#EXTM3U x-tvg-url=""'), [])
    assert.deepEqual(playlistEpgUrls('#EXTM3U x-tvg-url="file:///etc/passwd,javascript:alert(1),ftp://h/e.xml,/playback.xml"'), [])
    assert.deepEqual(playlistEpgUrls('#EXTM3U\n#EXTINF:-1 x-tvg-url="http://evil.example/e.xml",频道 x-tvg-url="http://evil.example/2.xml"\nhttp://h/1.m3u8'), [])
    assert.deepEqual(playlistEpgUrls(''), [])
    assert.deepEqual(playlistEpgUrls(undefined), [])
    // 别的属性名里带同样的字不算
    assert.deepEqual(playlistEpgUrls('#EXTM3U my-x-tvg-url="http://a.example/e.xml"'), [])
  })

  await check('限量：最多记 5 个，超过 2000 字符的地址不要', () => {
    const many = Array.from({ length: 9 }, (_, i) => `http://e${i}.example/e.xml`).join(',')
    assert.deepEqual(playlistEpgUrls(`#EXTM3U x-tvg-url="${many}"`), Array.from({ length: 5 }, (_, i) => `http://e${i}.example/e.xml`))
    const long = `http://a.example/${'x'.repeat(2000)}`
    assert.deepEqual(playlistEpgUrls(`#EXTM3U x-tvg-url="${long},http://b.example/e.xml"`), ['http://b.example/e.xml'])
  })

  await check('拉取：新入口带回节目单地址；只要频道的老入口返回值不变', async () => {
    const full = await fetchSubscriptionPlaylist(`${BASE}/sub.m3u`)
    assert.equal(full.channels.length, 1)
    assert.equal(full.channels[0].name, 'CCTV-1综合')
    assert.deepEqual(full.epgUrls, ['https://live.fanmingming.cn/e.xml'])
    const channels = await fetchAndParseM3u(`${BASE}/sub.m3u`)
    assert.ok(Array.isArray(channels))
    assert.deepEqual(channels, full.channels)
  })

  // ---- 走管理器：导入 → 记到源上 → 落盘 ----
  writeFileSync(join(TMP, 'external-sources.json'), JSON.stringify({
    enabled: true, includeInPlaylists: true, updateOnStartup: true,
    sources: [
      { id: 'epg00001', name: '在线订阅', mode: 'subscription', enabled: true, subscriptionUrl: `${BASE}/sub.m3u` },
      { id: 'epg00002', name: '本地导入', mode: 'subscription', enabled: true, localImport: true,
        subscriptionContent: `#EXTM3U url-tvg="http://local.example/e.xml.gz"\n${CHANNEL}` },
    ],
  }))
  const mgr = new ExternalSourceManager()
  const byId = id => mgr.sources.sources.find(s => s.id === id)
  const onDisk = id => JSON.parse(readFileSync(join(TMP, 'external-sources.json'), 'utf8')).sources.find(s => s.id === id)

  await check('本地导入源：重启载入时就按保存的原文认出来，不用联网', () => {
    assert.deepEqual(byId('epg00002').epgUrls, ['http://local.example/e.xml.gz'])
    assert.equal(byId('epg00001').epgUrls, undefined)   // 在线订阅要等拉取
  })

  await check('在线订阅：导入后记到源上并落盘；频道照常解析', async () => {
    const before = requested.length
    const r = await mgr.updateSubscriptionSource(mgr.sources.sources.indexOf(byId('epg00001')))
    assert.equal(r.success, true, r.message)
    assert.equal(r.channelCount, 1)
    assert.deepEqual(byId('epg00001').epgUrls, ['https://live.fanmingming.cn/e.xml'])
    assert.deepEqual(onDisk('epg00001').epgUrls, ['https://live.fanmingming.cn/e.xml'])
    // 只拉了订阅本身，没有去碰节目单地址
    assert.deepEqual(requested.slice(before), ['/sub.m3u'])
  })

  await check('只是记下来：不会自己进 EPG 聚合', () => {
    assert.equal(existsSync(join(TMP, 'epg-sources.json')), false)
  })

  await check('节目单地址不进播放列表：频道输出里没有它', () => {
    const channels = mgr.getValidChannels().flatMap(g => g.dataList)
    assert.ok(channels.length >= 2)
    assert.ok(!JSON.stringify(channels).includes('e.xml'))
  })

  await check('订阅头换了地址就跟着换；不写了就把上次记的清掉', async () => {
    const index = mgr.sources.sources.indexOf(byId('epg00001'))
    served = `#EXTM3U x-tvg-url="http://new.example/e.xml"\n${CHANNEL}`
    assert.equal((await mgr.updateSubscriptionSource(index)).success, true)
    assert.deepEqual(byId('epg00001').epgUrls, ['http://new.example/e.xml'])
    served = `#EXTM3U\n${CHANNEL}`
    assert.equal((await mgr.updateSubscriptionSource(index)).success, true)
    assert.equal('epgUrls' in byId('epg00001'), false)
    assert.equal('epgUrls' in onDisk('epg00001'), false)
  })

  await check('拉取失败：保留上次的频道，上次记的节目单地址也不动', async () => {
    const index = mgr.sources.sources.indexOf(byId('epg00001'))
    served = `${FMM_HEADER}\n${CHANNEL}`
    assert.equal((await mgr.updateSubscriptionSource(index)).success, true)
    byId('epg00001').subscriptionUrl = `${BASE}/missing.m3u`
    const r = await mgr.updateSubscriptionSource(index)
    assert.equal(r.success, false)
    assert.equal(byId('epg00001').parsedChannels.length, 1)
    assert.deepEqual(byId('epg00001').epgUrls, ['https://live.fanmingming.cn/e.xml'])
  })

  await check('本地导入源：内容改了重新解析，节目单地址跟着变', async () => {
    const source = byId('epg00002')
    source.subscriptionContent = `#EXTM3U\n${CHANNEL}\n${CHANNEL.replace('CCTV-1综合', 'CCTV-2财经')}`
    const channels = applySubscriptionContent(source)   // 后台保存走的就是它
    assert.equal(channels.length, 2)
    assert.equal(source.parsedChannels, channels)
    assert.equal('epgUrls' in source, false)
    source.subscriptionContent = `${GUOVIN_HEADER}\n${CHANNEL}`
    const r = await mgr.updateSubscriptionSource(mgr.sources.sources.indexOf(source))   // 「导入并保存」走的是它
    assert.equal(r.success, true)
    assert.deepEqual(onDisk('epg00002').epgUrls, [GUOVIN_HEADER.match(/"([^"]+)"/)[1]])
  })

  // ---- 后台页面：从 admin.html 取出真实函数来跑 ----
  const admin = readFileSync(new URL('../web/admin.html', import.meta.url), 'utf8')
  const functionSource = name => {
    const source = admin.match(new RegExp(`^ {8}(?:async )?function ${name}\\([^]*?^ {8}\\}`, 'm'))
    assert.ok(source, `admin.html 中找不到 ${name}`)
    return source[0]
  }
  const pageHarness = ({ epgSources = [], enabled = true, confirmAnswer = false, addResult } = {}) => {
    const context = {
      epgConfig: { enabled, sources: epgSources },
      externalConfig: { sources: [] },
      posted: [], statuses: [], confirms: [], refreshed: 0, reloaded: 0, rendered: 0,
    }
    Object.assign(context, {
      epgPost: async body => {
        context.posted.push(body)
        return addResult || { success: true, data: { enabled, sources: [...context.epgConfig.sources, { ...body.source }] } }
      },
      showStatus: (...args) => context.statuses.push(args),
      showConfirm: async (...args) => { context.confirms.push(args); return confirmAnswer },
      refreshEpgNow: () => { context.refreshed++ },
      loadEpgSources: () => { context.reloaded++ },
      renderEpgSources: () => { context.rendered++ },
    })
    vm.createContext(context)
    vm.runInContext(['escapeHtml', 'subscriptionEpgUrls', 'subscriptionEpgHint', 'addSubscriptionEpg'].map(functionSource).join('\n'), context)
    return context
  }

  await check('卡片提示：没有自带地址不显示；有就列出地址和「加到 EPG 聚合」按钮', () => {
    const page = pageHarness()
    assert.equal(page.subscriptionEpgHint(0, { name: 'A' }), '')
    assert.equal(page.subscriptionEpgHint(0, { name: 'A', epgUrls: [] }), '')
    const html = page.subscriptionEpgHint(3, { name: 'A', epgUrls: ['http://a.example/e.xml', 'http://b.example/e.xml'] })
    assert.match(html, /这个订阅自带节目单/)
    assert.ok(html.includes('http://a.example/e.xml') && html.includes('http://b.example/e.xml'))
    assert.ok(html.includes('onclick="addSubscriptionEpg(3, 0)"') && html.includes('onclick="addSubscriptionEpg(3, 1)"'))
    assert.ok(html.includes('data-src-index="3"'))
  })

  await check('卡片提示：已经在 EPG 聚合里的地址不再给按钮', () => {
    const page = pageHarness({ epgSources: [{ name: '手动加的', url: ' http://a.example/e.xml ' }] })
    const html = page.subscriptionEpgHint(0, { name: 'A', epgUrls: ['http://a.example/e.xml', 'http://b.example/e.xml'] })
    assert.equal((html.match(/已在 EPG 聚合/g) || []).length, 1)
    assert.ok(!html.includes('addSubscriptionEpg(0, 0)'))
    assert.ok(html.includes('addSubscriptionEpg(0, 1)'))
  })

  await check('卡片提示：第三方写的地址只当文字显示，进不了标签和 onclick', () => {
    const page = pageHarness()
    const evil = `http://x.example/e.xml?a="><img src=x onerror=alert(1)>&b='+alert(2)+'`
    const html = page.subscriptionEpgHint(0, { name: 'A', epgUrls: [evil, 'javascript:alert(3)', 42, null] })
    assert.ok(!html.includes('<img'))
    assert.ok(!html.includes('alert(3)'))                       // 非 http(s) 的直接不显示
    assert.equal((html.match(/onclick="/g) || []).length, 1)
    assert.ok(html.includes('onclick="addSubscriptionEpg(0, 0)"'))   // 只有下标
    assert.ok(html.includes('&lt;img'))
  })

  await check('点「加到 EPG 聚合」：按订阅名起名、地址原样提交，再问要不要马上刷新', async () => {
    const page = pageHarness({ confirmAnswer: true })
    page.externalConfig.sources[0] = { name: ' 我的订阅 ', epgUrls: ['http://a.example/e.xml'] }
    await page.addSubscriptionEpg(0, 0)
    assert.deepEqual(JSON.parse(JSON.stringify(page.posted)), [{ action: 'add', source: { name: '我的订阅 节目单', url: 'http://a.example/e.xml' } }])
    assert.equal(page.epgConfig.sources.length, 1)
    assert.equal(page.rendered, 1)
    assert.equal(page.confirms.length, 1)
    assert.equal(page.refreshed, 1)
  })

  await check('不马上刷新：只提示下次更新生效；源名重了自动加序号', async () => {
    const page = pageHarness({ epgSources: [{ name: '我的订阅 节目单', url: 'http://old.example/e.xml' }] })
    page.externalConfig.sources[0] = { name: '我的订阅', epgUrls: ['http://a.example/e.xml'] }
    await page.addSubscriptionEpg(0, 0)
    assert.equal(page.posted[0].source.name, '我的订阅 节目单 2')
    assert.equal(page.refreshed, 0)
    assert.match(page.statuses.at(-1)[0], /下次更新生效/)
  })

  await check('外部 EPG 聚合关着：加是加了，但明说要去打开，不问刷新', async () => {
    const page = pageHarness({ enabled: false })
    page.externalConfig.sources[0] = { name: 'A', epgUrls: ['http://a.example/e.xml'] }
    await page.addSubscriptionEpg(0, 0)
    assert.equal(page.confirms.length, 0)
    assert.match(page.statuses.at(-1)[0], /关着/)
  })

  await check('服务端说已存在（页面清单旧了）：说清楚并重新拉清单；下标不对什么也不做', async () => {
    const page = pageHarness({ addResult: { success: false, message: '该地址已存在' } })
    page.externalConfig.sources[0] = { name: 'A', epgUrls: ['http://a.example/e.xml'] }
    await page.addSubscriptionEpg(0, 0)
    assert.match(page.statuses.at(-1)[0], /已经在 EPG 聚合里了/)
    assert.equal(page.reloaded, 1)
    assert.equal(page.confirms.length, 0)
    await page.addSubscriptionEpg(0, 7)
    await page.addSubscriptionEpg(5, 0)
    assert.equal(page.posted.length, 1)
  })

  console.log(`\n全部通过：${passed} 项`)
} finally {
  server.close()
  rmSync(TMP, { recursive: true, force: true })
}
