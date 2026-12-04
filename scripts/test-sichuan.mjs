#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import sichuan from '../extractors/sichuan/index.js'
import {
  SICHUAN_AUTH_API,
  SICHUAN_IMAGE_BASE,
  SICHUAN_LIVE_API,
  SICHUAN_LIVE_DETAIL_API,
  SICHUAN_LIVE_MEDIA_HEADERS,
  SICHUAN_MEDIA_HEADERS,
  SICHUAN_PAGE,
  TokenRejectedError,
  applySichuanSecret,
  signedAssetUrl,
  buildChannels,
  buildLiveChannels,
  claimsRef,
  clearCache,
  fetchChannelList,
  fetchProxyMedia,
  officialAssetUrl,
  officialLogoUrl,
  parseChannelList,
  parseCredential,
  parseLiveList,
  resolveChannel,
  upstreamHeadersFor,
} from '../extractors/sichuan/api.js'
import { getModule, resolverFor } from '../extractors/registry.js'
import { rewriteManifest } from '../utils/appUtils.js'
import { redactConfig, resolveConfig, validateConfig } from '../utils/extractorManager.js'
import { lookup, toProxyManifest } from '../utils/hlsProxy.js'

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }
const response = (body, status = 200) => new Response(
  typeof body === 'string' ? body : JSON.stringify(body),
  { status, headers: { 'content-type': 'application/json' } },
)

const rows = [
  {
    id: '1016553',
    name: '四川卫视',
    rawUrl: 'https://sub-tvshowf.scgczm.com/live/sctv1.m3u8',
    logo: 'https://kscgc.scgchc.com/sctv/1/image/public/202107/sctv1.png',
  },
  {
    id: '1970689144638746626',
    name: '四川卫视4K超高清SDR',
    rawUrl: 'https://sub-hmmslivef.scgczm.com/live/4ksctv1.m3u8',
    logo: 'https://kscgc.scgchc.com/layout/image/2025/09/24/4k.png',
  },
]
// 与官网目录同形：老频道 squareImg 是相对路径，新频道是完整地址；对象里还嵌着 dept 等子对象。
const catalogObject = (row, extra = {}) => ({
  id: row.id,
  name: row.name,
  playAddress: row.rawUrl,
  createTime: '2024-06-18 10:46:37',
  ...extra,
  allowPlay: 1,
  dept: [{ id: '2100187697667940353', itemId: row.id, itemType: 4, deptName: row.name }],
  itemType: 4,
})
const fixtureHtml = `before${JSON.stringify([
  catalogObject(rows[0], {
    squareImg: '/sctv/1/image/public/202107/sctv1.png',
    pcover: '/sctv/1/image/public/201801/sctv1-cover.jpg',
  }),
  catalogObject(rows[1], {
    squareImg: rows[1].logo,
    pcover: 'https://kscgc.scgchc.com/layout/image/2025/09/24/4k-cover.png',
  }),
])}after`
const liveEvent = {
  id: '2096229462308356097',
  title: '跟着赛事去旅行',
  cover: 'https://kscgc.scgchc.com/live/event.jpg',
}
const liveUrl = 'https://mmslivef.scgchc.com/live/18287.m3u8?auth_key=signed'

console.log('四川广电模块测试')

check('模块注册为需账号的四川全代理模块', () => {
  assert.equal(getModule('sichuan'), sichuan)
  assert.equal(sichuan.category, 'account')
  assert.equal(sichuan.channelHlsMode, 'proxy')
  assert.equal(sichuan.capabilities.catchup, false)
  assert.equal(sichuan.helper, 'sichuan-token')
  assert.equal(sichuan.helperSection, '四川官网登录')
  assert.equal(resolverFor('sichuan-1016553'), sichuan)
  assert.equal(resolverFor('sichuan-1016553/extra'), null)
})

check('输入支持裸 Token、Bearer、当前键名与完整账号 JSON', () => {
  assert.equal(parseCredential('plain-token'), 'plain-token')
  assert.equal(parseCredential('Bearer bearer-token'), 'bearer-token')
  assert.equal(parseCredential('{"access_token":"json-token"}'), 'json-token')
  assert.equal(
    parseCredential('scgc_userAccountInfo=%7B%22access_token%22%3A%22encoded-token%22%7D'),
    'encoded-token',
  )
  assert.throws(() => parseCredential('{"nickname":"tester"}'), /没有 access_token/)
  const stored = validateConfig(sichuan, { accessToken: 'secret-token' }).config
  const redacted = redactConfig(sichuan, resolveConfig(sichuan, stored))
  assert.equal(redacted.config.accessToken, '')
  assert.equal(redacted.secretsSet.accessToken, true)
  assert.equal(JSON.stringify(redacted).includes('secret-token'), false)
})

check('频道目录排除购物并生成稳定的延迟引用', () => {
  const html = fixtureHtml + JSON.stringify({
    id: '9', name: '星空购物', playAddress: 'https://tvshowf.scgczm.com/live/shop.m3u8',
  })
  const parsed = parseChannelList(html)
  assert.deepEqual(parsed, rows)
  assert.deepEqual(buildChannels(parsed).map(channel => channel.deferredRef), [
    'sichuan-1016553',
    'sichuan-1970689144638746626',
  ])
  assert.deepEqual(buildChannels(parsed).map(channel => channel.logo), rows.map(row => row.logo))
  assert.equal(claimsRef('sichuan-text'), false)
})

check('省级通用台名补上「四川」，卫视、乡村照官网原名', () => {
  const names = ['四川卫视', '新闻频道', '经济频道', '文化旅游', '影视文艺', '妇女儿童', '四川乡村', '康巴卫视', '四川卫视4K超高清SDR']
  assert.deepEqual(buildChannels(names.map((name, index) => ({ id: String(index + 1), name }))).map(channel => channel.name), [
    '四川卫视', '四川新闻', '四川经济', '四川文化旅游', '四川影视文艺', '四川妇女儿童', '四川乡村', '康巴卫视', '四川卫视4K超高清SDR',
  ])
})

check('频道图标取官网目录 squareImg，相对路径按官网图床补全，缺字段不借下一台', () => {
  assert.equal(SICHUAN_IMAGE_BASE, 'https://kscgc.scgchc.com/')
  assert.equal(officialLogoUrl('/sctv/1/image/a.png'), 'https://kscgc.scgchc.com/sctv/1/image/a.png')
  assert.equal(officialLogoUrl('https://kscgc.sctv-tf.com/sctv/b.png'), 'https://kscgc.sctv-tf.com/sctv/b.png')
  assert.equal(officialLogoUrl(''), '')
  assert.equal(officialLogoUrl('javascript:alert(1)'), '')
  const noSquare = { id: '1016554', name: '经济频道', rawUrl: 'https://tvshowf.scgczm.com/live/sctv2.m3u8' }
  const bare = { id: '1016555', name: '文化旅游', rawUrl: 'https://tvshowf.scgczm.com/live/sctv3.m3u8' }
  const html = JSON.stringify({
    tv: [
      catalogObject(noSquare, { pcover: '/sctv/1/image/public/201809/economy.png' }),
      catalogObject(bare),
      catalogObject(rows[0], { squareImg: '/sctv/1/image/public/202107/sctv1.png' }),
    ],
  })
  assert.deepEqual(parseChannelList(html).map(row => row.logo), [
    'https://kscgc.scgchc.com/sctv/1/image/public/201809/economy.png',
    '',
    rows[0].logo,
  ])
  // 官网 RSC 负载里的 JSON 是转义过的，解析前会还原。
  const escaped = JSON.stringify(JSON.stringify([catalogObject(rows[0], { squareImg: '/sctv/1/image/public/202107/sctv1.png' })]))
  assert.equal(parseChannelList(escaped)[0].logo, rows[0].logo)
})

check('活动目录生成同一四川分组使用的动态引用', () => {
  const parsed = parseLiveList({ rs: 200, data: [liveEvent, liveEvent, { id: 'bad', title: '' }] })
  assert.deepEqual(parsed, [{ id: liveEvent.id, name: liveEvent.title, cover: liveEvent.cover }])
  assert.equal(buildLiveChannels(parsed)[0].deferredRef, `sichuan-live-${liveEvent.id}`)
  assert.equal(claimsRef(`sichuan-live-${liveEvent.id}`), true)
  assert.equal(claimsRef(`sichuan-live-${liveEvent.id}/extra`), false)
})

check('媒体白名单覆盖清单、密钥和分片，并固定携带官网来源头', () => {
  // 2026-09-16 起官网目录换到 sub- 域名，旧域名留着
  assert.match(officialAssetUrl('https://sub-tvshowf.scgczm.com/live/a.ts'), /a\.ts$/)
  assert.match(officialAssetUrl('https://sub-hmmslivef.scgczm.com/live/4ksctv1.m3u8'), /4ksctv1/)
  assert.match(officialAssetUrl('https://tvshowf.scgczm.com/live/a.ts?auth_key=x'), /a\.ts/)
  assert.match(officialAssetUrl('https://hmmslivef.scgczm.com/live/a.key'), /a\.key$/)
  assert.match(officialAssetUrl(liveUrl), /18287\.m3u8/)
  assert.deepEqual(upstreamHeadersFor('https://tvshowf.scgczm.com/live/a.ts'), SICHUAN_MEDIA_HEADERS)
  assert.deepEqual(upstreamHeadersFor(liveUrl), SICHUAN_LIVE_MEDIA_HEADERS)
  for (const bad of [
    'http://tvshowf.scgczm.com/live/a.ts',
    'https://tvshowf.scgczm.com.evil.test/live/a.ts',
    'https://sub-tvshowf.scgczm.com.evil.test/live/a.ts',
    'https://127.0.0.1/private.ts',
  ]) assert.throws(() => officialAssetUrl(bad), /非官方媒体地址/)
  assert.throws(() => upstreamHeadersFor('https://example.com/redirected.ts'), /非官方媒体地址/)
})

check('同一域名下的子清单、分片、密钥都挂 auth_key，别的官方域名只校验不加签', () => {
  const host = 'sub-tvshowf.scgczm.com'
  assert.equal(signedAssetUrl('https://sub-tvshowf.scgczm.com/live/a.ts', host, 'k1'), 'https://sub-tvshowf.scgczm.com/live/a.ts?auth_key=k1')
  assert.equal(signedAssetUrl('https://sub-tvshowf.scgczm.com/live/a.ts?auth_key=old', host, 'k2'), 'https://sub-tvshowf.scgczm.com/live/a.ts?auth_key=k2')
  assert.equal(signedAssetUrl('https://mmslivef.scgchc.com/live/a.ts', host, 'k1'), 'https://mmslivef.scgchc.com/live/a.ts')
  assert.throws(() => signedAssetUrl('https://example.com/a.ts', host, 'k1'), /非官方媒体地址/)
})

await checkAsync('配置 Token 后抓取频道，并在播放时动态换签', async () => {
  clearCache()
  const accessToken = 'account-token'
  const secret = '1788667000-1-0-testsecret'
  const signedMaster = `https://sub-tvshowf.scgczm.com/live/sctv1.m3u8?auth_key=${secret}`
  const calls = []
  const fetchImpl = async (raw, options = {}) => {
    const url = new URL(String(raw))
    calls.push({ url, headers: options.headers || {} })
    // 官网的主清单是多码率的，子清单同样要带 auth_key，否则 403
    if (url.href === signedMaster) return response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\nhd/index.m3u8\n')
    if (url.origin + url.pathname === 'https://sub-tvshowf.scgczm.com/live/hd/index.m3u8') {
      if (url.searchParams.get('auth_key') !== secret) return response('forbidden', 403)
      return response('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:6,\nseg1.ts\n')
    }
    if (url.href === SICHUAN_PAGE) {
      // 真实页面至少 8 个频道；测试补齐 8 条以覆盖结构保护。
      const eight = Array.from({ length: 8 }, (_, index) => ({
        id: String(1016553 + index),
        name: `四川频道${index + 1}`,
        playAddress: `https://sub-tvshowf.scgczm.com/live/sctv${index + 1}.m3u8`,
        squareImg: `/sctv/1/image/public/202107/sctv${index + 1}.png`,
      })).map(JSON.stringify).join('')
      return response(eight)
    }
    if (url.href === SICHUAN_LIVE_API) return response({ rs: 200, data: [liveEvent] })
    if (url.href === `${SICHUAN_LIVE_DETAIL_API}/${liveEvent.id}`) {
      return response({ rs: 200, data: { ...liveEvent, status: 1, stream: [{ address: liveUrl }] } })
    }
    if (url.href === liveUrl) return response('#EXTM3U\n#EXTINF:6,\nsegment.ts\n')
    if (url.origin + url.pathname === SICHUAN_AUTH_API) {
      assert.equal(url.searchParams.get('streamName'), '/live/sctv1.m3u8')
      assert.equal(url.searchParams.get('host'), 'sub-tvshowf.scgczm.com')
      assert.equal(options.headers.authorization, `bearer ${accessToken}`)
      return response({ rs: 200, data: { auth_key: secret, expiresIn: 1800 } })
    }
    throw new Error(`unexpected URL: ${url.href}`)
  }
  const fetched = await sichuan.fetch({ accessToken }, { fetchImpl, now: 1788666000000 })
  assert.equal(fetched.groups[0].name, '四川')
  assert.equal(fetched.groups[0].dataList.length, 9)
  assert.equal(fetched.groups[0].dataList[0].logo, 'https://kscgc.scgchc.com/sctv/1/image/public/202107/sctv1.png')
  assert.equal(fetched.groups[0].dataList.at(-1).deferredRef, `sichuan-live-${liveEvent.id}`)
  assert.equal(fetched.groups[0].dataList.at(-1).logo, liveEvent.cover)
  const resolved = await resolveChannel('sichuan-1016553', {
    config: { accessToken }, fetchImpl, now: 1788666001000,
  })
  assert.equal(resolved.url, applySichuanSecret(rows[0].rawUrl, secret))
  assert.equal(resolved.url, signedMaster)
  assert.deepEqual(resolved.upstreamHeaders(resolved.url), SICHUAN_MEDIA_HEADERS)
  // 模块自己拍平主清单：交回的是带分片的媒体清单，分片按子清单地址解析、同域加签
  assert.match(resolved.manifestText, /seg1\.ts/)
  assert.equal(resolved.manifestUrl.split('?')[0], 'https://sub-tvshowf.scgczm.com/live/hd/index.m3u8')
  assert.equal(resolved.upstreamUrlTransform('https://sub-tvshowf.scgczm.com/live/hd/seg1.ts'), `https://sub-tvshowf.scgczm.com/live/hd/seg1.ts?auth_key=${secret}`)
  assert.equal(resolved.upstreamUrlTransform('https://sub-tvshowf.scgczm.com/live/hd/k.key'), `https://sub-tvshowf.scgczm.com/live/hd/k.key?auth_key=${secret}`)
  // 有效期 30 分钟：一分钟内再解析不重签
  await resolveChannel('sichuan-1016553', { config: { accessToken }, fetchImpl, now: 1788666061000 })
  const liveResolved = await resolveChannel(`sichuan-live-${liveEvent.id}`, { fetchImpl })
  assert.equal(liveResolved.url, liveUrl)
  assert.deepEqual(liveResolved.upstreamHeaders(liveResolved.url), SICHUAN_LIVE_MEDIA_HEADERS)
  assert.equal(calls.filter(call => call.url.origin + call.url.pathname === SICHUAN_AUTH_API).length, 1)
})

await checkAsync('签名被提前作废时重签一次；官网不认 Token 时给出能看懂的提示', async () => {
  clearCache()
  const accessToken = 'account-token'
  const page = Array.from({ length: 8 }, (_, index) => ({
    id: String(1016553 + index),
    name: `四川频道${index + 1}`,
    playAddress: `https://sub-tvshowf.scgczm.com/live/sctv${index + 1}.m3u8`,
  })).map(JSON.stringify).join('')
  let signs = 0
  let expired = false
  const fetchImpl = async raw => {
    const url = new URL(String(raw))
    if (url.href === SICHUAN_PAGE) return response(page)
    if (url.origin + url.pathname === SICHUAN_AUTH_API) {
      if (expired) return response({ rs: 401, error: '请登录后重试', data: {} })
      signs++
      return response({ rs: 200, data: { auth_key: `k${signs}`, expiresIn: 1800 } })
    }
    // 第一把签名一上来就被 CDN 拒掉
    if (url.pathname === '/live/sctv1.m3u8') {
      return url.searchParams.get('auth_key') === 'k1' ? response('forbidden', 403) : response('#EXTM3U\n#EXTINF:6,\na.ts\n')
    }
    throw new Error(`unexpected URL: ${url.href}`)
  }
  const resolved = await resolveChannel('sichuan-1016553', { config: { accessToken }, fetchImpl, now: 1788666000000 })
  assert.equal(signs, 2)
  assert.match(resolved.url, /auth_key=k2/)
  assert.match(resolved.manifestText, /a\.ts/)

  clearCache()
  expired = true
  const before = signs
  const denied = await resolveChannel('sichuan-1016553', { config: { accessToken }, fetchImpl, now: 1788666000000, retryDelayMs: 0 })
  assert.equal(denied.url, '')
  assert.match(denied.desc, /官网不认当前 Token（已过期或已在别处失效）/)
  assert.equal(signs, before, '不认 Token 不重试')
})

await checkAsync('换签偶尔回「服务繁忙」：隔一会儿重试一次；清单失败又换不到新签名时退回旧签名', async () => {
  const accessToken = 'account-token'
  const page = Array.from({ length: 8 }, (_, index) => ({
    id: String(1016553 + index),
    name: `四川频道${index + 1}`,
    playAddress: `https://sub-tvshowf.scgczm.com/live/sctv${index + 1}.m3u8`,
  })).map(JSON.stringify).join('')
  const busy = () => response({ trace_id: 'x', rs: 500, error: '服务繁忙，请稍后重试', message: '服务繁忙，请稍后重试', data: {} })
  let authQueue = []
  let signs = 0
  let cdnFailures = 0
  const fetchImpl = async raw => {
    const url = new URL(String(raw))
    if (url.href === SICHUAN_PAGE) return response(page)
    if (url.origin + url.pathname === SICHUAN_AUTH_API) {
      signs++
      return (authQueue.shift() || (() => response({ rs: 200, data: { auth_key: `k${signs}`, expiresIn: 1800 } })))()
    }
    if (url.pathname === '/live/sctv1.m3u8') {
      if (cdnFailures > 0) { cdnFailures--; return response('busy', 503) }
      return response(`#EXTM3U\n#EXTINF:6,\n${url.searchParams.get('auth_key')}.ts\n`)
    }
    throw new Error(`unexpected URL: ${url.href}`)
  }
  const play = now => resolveChannel('sichuan-1016553', { config: { accessToken }, fetchImpl, now, retryDelayMs: 0 })

  // 第一次播：没有旧签名可退，换签繁忙一次后重试成功
  clearCache()
  authQueue = [busy]
  let resolved = await play(1788666000000)
  assert.equal(signs, 2)
  assert.match(resolved.url, /auth_key=k2/)

  // 连续两次繁忙只重试一次，报官网原话
  clearCache()
  signs = 0
  authQueue = [busy, busy]
  resolved = await play(1788666000000)
  assert.equal(resolved.url, '')
  assert.match(resolved.desc, /四川广电链接请求失败：服务繁忙，请稍后重试/)
  assert.equal(signs, 2)

  // 已在播：清单偶尔失败、重签又碰上繁忙，拿还在有效期内的旧签名再取一次清单
  clearCache()
  signs = 0
  authQueue = []
  resolved = await play(1788666000000)
  assert.match(resolved.url, /auth_key=k1/)
  cdnFailures = 1
  authQueue = [busy, busy]
  resolved = await play(1788666060000)
  assert.match(resolved.url, /auth_key=k1/)
  assert.match(resolved.manifestText, /k1\.ts/)
  assert.equal(signs, 3)
  // 旧签名留在缓存里，下一次轮询照常用，不额外换签
  resolved = await play(1788666066000)
  assert.match(resolved.url, /auth_key=k1/)
  assert.equal(signs, 3)

  // 旧签名也取不到清单时，报换签的错，比清单 503 更能说明问题
  cdnFailures = 2
  authQueue = [busy, busy]
  resolved = await play(1788666072000)
  assert.equal(resolved.url, '')
  assert.match(resolved.desc, /服务繁忙/)
})

await checkAsync('刷新时试换签检验 Token：不认就记为凭证失效但频道照留，网关 HTTP 401 同样处理', async () => {
  const accessToken = 'account-token'
  const page = Array.from({ length: 8 }, (_, index) => ({
    id: String(1016553 + index),
    name: `四川频道${index + 1}`,
    playAddress: `https://sub-tvshowf.scgczm.com/live/sctv${index + 1}.m3u8`,
  })).map(JSON.stringify).join('')
  let auth = () => response({ rs: 200, data: { auth_key: 'k1', expiresIn: 1800 } })
  let signs = 0
  const fetchImpl = async raw => {
    const url = new URL(String(raw))
    if (url.href === SICHUAN_PAGE) return response(page)
    if (url.href === SICHUAN_LIVE_API) return response({ rs: 200, data: [] })
    if (url.origin + url.pathname === SICHUAN_AUTH_API) {
      signs++
      return auth()
    }
    throw new Error(`unexpected URL: ${url.href}`)
  }
  const tokenWarnings = fetched => fetched.meta.warnings.filter(w => /Token/.test(w))

  clearCache()
  let fetched = await sichuan.fetch({ accessToken }, { fetchImpl, now: 1788666000000 })
  assert.equal(fetched.groups[0].dataList.length, 8)
  assert.deepEqual(tokenWarnings(fetched), [])
  assert.equal(fetched.meta.credentialRejected, '')
  // 签名进了缓存，播放时不再换签
  await resolveChannel('sichuan-1016553', {
    config: { accessToken },
    fetchImpl: async raw => new URL(String(raw)).pathname === '/live/sctv1.m3u8'
      ? response('#EXTM3U\n#EXTINF:6,\na.ts\n')
      : fetchImpl(raw),
    now: 1788666001000,
  })
  assert.equal(signs, 1)

  clearCache()
  auth = () => response({ trace_id: 'x', rs: 401, error: '请登录后重试', message: '请登录后重试', data: {} })
  fetched = await sichuan.fetch({ accessToken }, { fetchImpl, now: 1788666000000 })
  assert.equal(fetched.groups[0].dataList.length, 8)
  // 被拒走结构化字段（后台徽标和导航红点读它），不再混在普通警告里
  assert.equal(fetched.meta.credentialRejected, new TokenRejectedError().message)
  assert.deepEqual(tokenWarnings(fetched), [])

  clearCache()
  auth = () => response('<html>401 Authorization Required</html>', 401)
  fetched = await sichuan.fetch({ accessToken }, { fetchImpl, now: 1788666000000 })
  assert.equal(fetched.meta.credentialRejected, new TokenRejectedError().message)

  // 别的失败只说检查没做完，不冤枉 Token
  clearCache()
  auth = () => response('bad gateway', 502)
  fetched = await sichuan.fetch({ accessToken }, { fetchImpl, now: 1788666000000, retryDelayMs: 0 })
  assert.deepEqual(tokenWarnings(fetched), ['四川 Token 检查没有完成：HTTP 502'])
  assert.equal(fetched.meta.credentialRejected, undefined, '没查成不下结论，后台沿用上一轮')
  assert.equal(fetched.groups[0].dataList.length, 8)
})

await checkAsync('缺少凭据时只隐藏固定频道，活动有则显示、无则不显示', async () => {
  clearCache()
  const fetchImpl = async raw => {
    assert.equal(String(raw), SICHUAN_LIVE_API)
    return response({ rs: 200, data: [] })
  }
  const fetched = await sichuan.fetch({}, { fetchImpl })
  assert.deepEqual(fetched.groups, [])
  assert.match(fetched.meta.warnings.join('\n'), /尚未配置/)
  const resolved = await resolveChannel('sichuan-1016553', { config: {} })
  assert.equal(resolved.url, '')
  assert.match(resolved.desc, /需要先在后台关联/)
})

await checkAsync('画面、声音分开的 4K 主清单不拍平，全代理回源时逐跳换上当前签名', async () => {
  clearCache()
  assert.equal(sichuan.fetchProxyMedia, fetchProxyMedia)
  const accessToken = 'account-token'
  const config = { accessToken }
  const ref = 'sichuan-1970689144638746626'
  const host = 'sub-hmmslivef.scgczm.com'
  const keys = ['k-first', 'k-second', 'k-third']
  const rejected = new Set()
  const signCalls = []
  const mediaCalls = []
  // 2026-12-04 官网实录：音轨是单独的一条清单，码率子清单里只有画面
  const masterText = '#EXTM3U\n'
    + '#EXT-X-MEDIA:TYPE=AUDIO,URI="4ksctv1-audio.m3u8?aliyunols=on",GROUP-ID="default-audio-group",NAME="4ksctv1-audio",AUTOSELECT=YES,CHANNELS="1"\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=11084100,AVERAGE-BANDWIDTH=7907158,CODECS="avc1.4d002a,mp4a.40.2",AUDIO="default-audio-group"\n'
    + '4ksctv1-video.m3u8?aliyunols=on\n'
  const fetchImpl = async raw => {
    const url = new URL(String(raw))
    if (url.href === SICHUAN_PAGE) {
      const others = Array.from({ length: 7 }, (_, index) => ({
        id: String(1016600 + index),
        name: `四川频道${index + 1}`,
        rawUrl: `https://sub-tvshowf.scgczm.com/live/x${index}.m3u8`,
      }))
      return response(JSON.stringify([rows[1], ...others].map(row => catalogObject(row))))
    }
    if (url.origin + url.pathname === SICHUAN_AUTH_API) {
      assert.equal(url.searchParams.get('streamName'), '/live/4ksctv1.m3u8')
      signCalls.push(url)
      return response({ rs: 200, data: { auth_key: keys[signCalls.length - 1], expiresIn: 1800 } })
    }
    if (url.hostname === host) {
      mediaCalls.push(url)
      const key = url.searchParams.get('auth_key')
      if (!key || rejected.has(key)) return response('forbidden', 403)
      if (url.pathname === '/live/4ksctv1.m3u8') return new Response(masterText)
      if (url.pathname === '/live/4ksctv1-audio.m3u8') {
        return new Response('#EXTM3U\n#EXT-X-MAP:URI="4ksctv1/audio_init.m4s?aliyunols=on"\n#EXTINF:4.000,\n4ksctv1/1_audio.m4s?aliyunols=on\n')
      }
      if (url.pathname.endsWith('.m4s')) return new Response('media')
    }
    throw new Error(`unexpected URL: ${url.href}`)
  }
  const now = 1788666000000
  await fetchChannelList({ fetchImpl, now })
  const resolved = await resolveChannel(ref, { config, fetchImpl, now })
  // 交回的是主清单本身：音轨那条还在，没被拍平成只有画面的子清单
  assert.equal(resolved.manifestText, masterText)
  assert.equal(resolved.manifestUrl, `https://${host}/live/4ksctv1.m3u8?auth_key=k-first`)

  // 全代理改写后，画面、声音两条子清单都登记成本机地址，登记时挂着当时的签名
  const proxied = toProxyManifest(rewriteManifest(resolved.manifestText, resolved.manifestUrl), ref,
    undefined, resolved.upstreamHeaders, resolved.upstreamUrlTransform)
  const playlistKeys = [...proxied.matchAll(/(s[0-9a-f]{16})\.m3u8/g)].map(match => match[1])
  assert.equal(playlistKeys.length, 2)
  const audioUrl = lookup(playlistKeys[0]).url
  assert.equal(audioUrl, `https://${host}/live/4ksctv1-audio.m3u8?aliyunols=on&auth_key=k-first`)
  assert.equal(lookup(playlistKeys[1]).url, `https://${host}/live/4ksctv1-video.m3u8?aliyunols=on&auth_key=k-first`)

  // 签名被提前作废：子清单 403 就强制换一把再取
  rejected.add('k-first')
  const nested = await fetchProxyMedia(ref, config, audioUrl, { fetchImpl, now: now + 60_000 })
  assert.equal(nested.status, 200)
  assert.equal(signCalls.length, 2)
  // 分片登记时挂的是旧签名，回源时换成新的
  const segment = await fetchProxyMedia(ref, config, `https://${host}/live/4ksctv1/1_audio.m4s?aliyunols=on&auth_key=k-first`, { fetchImpl, now: now + 61_000 })
  assert.equal(segment.status, 200)
  assert.equal(mediaCalls.at(-1).searchParams.get('auth_key'), 'k-second')
  // 30 秒内又被拒：不再打换签接口，原样回 403
  rejected.add('k-second')
  const again = await fetchProxyMedia(ref, config, audioUrl, { fetchImpl, now: now + 70_000 })
  assert.equal(again.status, 403)
  assert.equal(signCalls.length, 2)
  // 签名用到快过期（30 分钟有效、提前一分钟），回源时自己换新，不靠播放器回到频道地址
  const later = await fetchProxyMedia(ref, config, audioUrl, { fetchImpl, now: now + 60_000 + 1_741_000 })
  assert.equal(later.status, 200)
  assert.equal(signCalls.length, 3)
  assert.equal(mediaCalls.at(-1).searchParams.get('auth_key'), 'k-third')
  // 活动直播、非官方地址不走换签
  await assert.rejects(fetchProxyMedia(ref, config, 'https://example.com/a.ts', { fetchImpl }), /非官方媒体地址/)
})

check('后台包含四川官网书签工具且不会把 Token 写入播放地址', () => {
  const admin = readFileSync(new URL('../web/admin.html', import.meta.url), 'utf8')
  assert.match(admin, /sichuanBookmarklet/)
  assert.match(admin, /scgc_useraccountinfo/)
  assert.match(admin, /获取四川 Token/)
  // 徽标读结构化的 health.credentialRejected，不靠匹配警告措辞
  assert.match(admin, /const rejected = loggedIn && !!\(health && health\.credentialRejected\)/)
  assert.doesNotMatch(admin, /includes\('官网不认当前 Token'\)/)
})

console.log(`\n全部通过：${passed} ✅`)
