import assert from 'node:assert/strict'
import test from 'node:test'
import { getModule, resolverFor } from '../extractors/registry.js'
import tx, { createProvider } from '../extractors/tencent-sports/index.js'
import { createReplayCatalog, createReplayProvider, grantedReplay, recordings, selectRecording, vodManifest } from '../extractors/tencent-sports/replay.js'
import { parseInterfaceTxt, generateM3u8 } from '../utils/playlistConfig.js'
import { matchDay, scheduleData, videoCandidates } from '../extractors/tencent-sports/catalog.js'
import { liveEvent, selectLive, normalize } from '../extractors/tencent-sports/playback.js'
import { start, cancel, poll } from '../extractors/tencent-sports/session.js'

const mid = '100000:10022600462'
const ref = 'txsport-100000-10022600462'
const row = { mid, liveType: '3', matchPeriod: '1', livePeriod: '1', programId: '377587',
  leftName: '公牛', rightName: '老鹰', matchDesc: 'NBA', liveId: '1783222600', isPay: '1', iconType: '11' }
const detail = { code: 0, data: { ...row, matchInfo: row, ifHasVideo: '1' } }
const event = liveEvent(mid, detail, true)
const sid = '1783222622'
const url = 'https://txycdn3.video.qq.com/' + sid + '.m3u8?drmtype=0'
const format = { sid, defn: 'shd', lmt: 0, vip: 0 }
const line = { sid, defn: 'shd', crypt_param: { drmtype: 0 }, urls: [url] }
const info = { retcode: 0, pid: row.programId, chid: event.channel, pay_type: 1, isuserpay: 1,
  preview_info: null, format_list: [format], play_list: [line] }
const hls = '#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:1\n' +
  '#EXTINF:4,\n1783222622-1.ts?drmtype=0\n#EXTINF:4,\n1783222622-2.ts?drmtype=0\n'

test('赛程只列在播视频，免费模式不需要登录或浏览器', async () => {
  assert.equal(getModule(tx.id), tx)
  assert.equal(resolverFor(ref), tx)
  assert.equal(tx.defaultEnabled, false)
  for (const key of [ref + '?a', ref + '/extra', 'txsport-1:x', 'txsport-1-2-3']) assert.ok(!tx.claimsRef(key))
  const free = { ...row, mid: '100000:10022600463', isPay: '0', iconType: '0', leftName: '魔术', rightName: '黄蜂' }
  const entries = [row, free, row, ...[{ matchPeriod: '2' }, { livePeriod: '0' }, { liveType: '1' },
    { isPay: '2' }, { iconType: '99' }, { programId: '0' }].map((v, i) => ({ ...free, mid: '1:' + i, ...v }))]
  const body = { code: 0, data: { today: entries } }
  assert.equal(videoCandidates(body).length, 2)
  const result = await tx.fetch({ members: false }, { fetchImpl: async () => Response.json(body) })
  const channels = result.groups[0].dataList
  assert.equal(channels.length, 1)
  assert.equal(channels[0].name, '【直播】NBA 魔术 vs 黄蜂')
  assert.ok(channels[0].relayHls)
  assert.ok(!JSON.stringify(result).includes('http'))
  assert.throws(() => liveEvent(mid, detail))
})

test('会员按比赛、频道、付费权益、试看、画质限制和加密标记检查', () => {
  assert.equal(selectLive(event, info).quality, 'shd')
  for (const diff of [{ retcode: 25 }, { pid: '123' }, { chid: '456' }, { pay_type: 0 }, { isuserpay: 0 },
    { preview_info: {} }, { preview_info: undefined }, { format_list: [{ ...format, lmt: 1 }] },
    { play_list: [{ ...line, crypt_param: { drmtype: 1 } }] },
    { play_list: [{ ...line, urls: [url.replace('video.qq.com', 'example.org')] }] }]) {
    assert.throws(() => selectLive(event, { ...info, ...diff }))
  }
  assert.match(normalize(hls, url, sid), /https:\/\/txycdn3\.video\.qq\.com/)
  for (const value of [hls + '#EXT-X-ENDLIST', hls + '#EXT-X-KEY:METHOD=AES-128',
    hls.replace('1783222622-1', 'https://example.org/1783222622-1'), hls.replace('drmtype=0', 'drmtype=1')]) {
    assert.throws(() => normalize(value, url, sid))
  }
})

test('同场并发只授权一次，清单逐次更新，闲置、换号和停播重新检查', async () => {
  let time = 100000, calls = 0, manifests = 0, revision = 0, ended = false
  const provider = createProvider({ now: () => time, loggedIn: () => true, version: () => revision,
    fetchImpl: async u => {
      if (u === url) { manifests++; return new Response(hls) }
      return Response.json(ended ? { code: 1 } : detail)
    }, grant: async target => { calls++; return selectLive(target, info) } })
  assert.equal((await provider.resolve(ref, { members: false })).url, '')
  assert.equal(calls, 0)
  const results = await Promise.all(Array.from({ length: 5 }, () => provider.resolve(ref)))
  assert.ok(results.every(r => r.manifestText?.startsWith('#EXTM3U')))
  assert.equal(calls, 1)
  assert.equal(manifests, 1)
  time += 20000
  await provider.resolve(ref)
  assert.equal(manifests, 2)
  assert.equal(calls, 1)
  time += 60001
  await provider.resolve(ref)
  assert.equal(calls, 2)
  revision++
  await provider.resolve(ref)
  assert.equal(calls, 3)
  ended = true
  time += 61000
  assert.equal((await provider.resolve(ref)).url, '')
  assert.equal(calls, 3)
})

test('预告覆盖今天和明天，跨日仍能用同一比赛编号，直播置顶且只加入视频场次', async () => {
  const next = Date.parse('2027-01-01T00:00:00+08:00')
  const start = '2027-01-01 09:00:00'
  assert.equal(matchDay(start, next - 1), '明天')
  assert.equal(matchDay(start, next), '今天')
  await scheduleData({ column: '100000' }, async u => {
    assert.equal(u.searchParams.get('startTime'), '2026-12-30')
    assert.equal(u.searchParams.get('endTime'), '2027-01-01')
    return Response.json({ code: 0, data: {} })
  }, next - 1)

  const day = offset => new Date(Date.now() + (8 + offset * 24) * 3600000).toISOString().slice(0, 10)
  const preview = { ...row, isPay: '0', iconType: '0', livePeriod: '0', matchPeriod: '0',
    startTime: day(1) + ' 08:30:00' }
  const earlier = { ...preview, mid: '1:1', startTime: day(1) + ' 08:00:00' }
  const current = { ...preview, mid: '1:2', startTime: day(0) + ' 22:00:00' }
  const live = { ...current, mid: '1:3', livePeriod: '1', startTime: day(0) + ' 23:00:00' }
  const invalid = [{ isPay: '1', iconType: '11' }, { liveType: '1' }, { liveId: '' }, { programId: '' },
    { startTime: day(1) + ' 25:00:00' }, { startTime: day(-1) + ' 08:00:00' }, { startTime: '' }]
  const list = [preview, earlier, current, live, { ...live, livePeriod: '0' },
    ...invalid.map((diff, i) => ({ ...preview, mid: '2:' + i, ...diff }))]
  const get = items => tx.fetch({ members: false, replayToday: false, replayYesterday: false },
    { fetchImpl: async () => Response.json({ code: 0, data: { items } }) })
  const { groups } = await get(list)
  assert.deepEqual(groups.map(g => g.name), ['腾讯体育-今天', '腾讯体育-明天'])
  assert.deepEqual(groups.map(g => g.dataList.map(c => c.deferredRef)), [
    ['txsport-1-3', 'txsport-1-2'], ['txsport-1-1', ref],
  ])
  assert.match(groups[0].dataList[0].name, /【直播】/)
  assert.match(groups[1].dataList[1].name, /【预告】08:30/)
  const onAir = await get([{ ...preview, livePeriod: '1', startTime: day(0) + ' 08:30:00' }])
  assert.equal(onAir.groups[0].dataList[0].deferredRef, groups[1].dataList[1].deferredRef)
})

test('提前点预告只查询官网状态，开播后无需更新订阅也不沿用未开播错误', async () => {
  let onAir = false, grants = 0
  const provider = createProvider({ loggedIn: () => true, now: () => 100000,
    fetchImpl: async u => {
      if (u === url) return new Response(hls)
      if (onAir) return Response.json(detail)
      return Response.json({ code: 0, data: { ...detail.data,
        matchInfo: { ...row, livePeriod: '0', matchPeriod: '0', startTime: '2026-12-31 08:30:00' } } })
    },
    grant: async event => { grants++; return selectLive(event, info) } })
  try {
    const early = await provider.resolve(ref)
    assert.equal(early.status, 503)
    assert.match(early.desc, /暂未开播.*08:30/)
    assert.equal(grants, 0)
    onAir = true
    assert.match((await provider.resolve(ref)).manifestText, /^#EXTM3U/)
    assert.equal(grants, 1)
  } finally { provider.clear() }
})

test('扫码必须明确同意，错误会话不能继续', async () => {
  await assert.rejects(start({ provider: 'qq', accepted: false }))
  await assert.rejects(start({ provider: 'other', accepted: true }))
  assert.equal((await poll('unknown')).status, 'expired')
  assert.equal((await cancel('unknown')).active, false)
})

test('会员官方要求重新登录才提醒，网络错误不误判，换号后清除', async () => {
  let revision = 0, time = 100000, behavior = 'error'
  const provider = createProvider({ now: () => time, loggedIn: () => true, version: () => revision,
    fetchImpl: async u => u === url ? new Response(hls) : Response.json(detail),
    grant: async target => {
      if (behavior === 'error') throw Error('network')
      return selectLive(target, behavior === 'denied' ? { ...info, retcode: 25, isuserpay: 0 } : info)
    } })
  await provider.resolve(ref)
  assert.equal(provider.credentialRejected(), '')
  time += 16000
  behavior = 'denied'
  await provider.resolve(ref)
  assert.match(provider.credentialRejected(), /重新扫码/)
  assert.equal(provider.credentialRejected({ members: false }), '')
  time += 16000
  behavior = 'error'
  await provider.resolve(ref)
  assert.match(provider.credentialRejected(), /重新扫码/)
  revision++
  assert.equal(provider.credentialRejected(), '')
  behavior = 'denied'
  await provider.resolve(ref)
  assert.match(provider.credentialRejected(), /重新扫码/)
  behavior = 'ok'
  time += 16000
  await provider.resolve(ref)
  assert.equal(provider.credentialRejected(), '')
  provider.clear()
})

test('KPL 的 SVIP 标记在目录与播放时一致，登录本身不能代替权益', () => {
  const kpl = { ...row, mid: '100702:132348', iconType: '13', programId: '378492', liveId: '1398802300' }
  const body = { code: 0, data: { today: [kpl] } }
  assert.equal(videoCandidates(body)[0].payFlag, true)
  assert.equal(videoCandidates(body)[0].accessLabel, 'SVIP')
  const result = { code: 0, data: { ...kpl, matchInfo: kpl, ifHasVideo: '1' } }
  assert.throws(() => liveEvent(kpl.mid, result, false))
  const target = liveEvent(kpl.mid, result, true)
  assert.equal(new URL(target.page).searchParams.get('iconType'), '13')
  const message = { ...info, pid: kpl.programId, chid: target.channel, isuserpay: 0 }
  for (const diff of [{ retcode: 30 }, { preview_info: { preview: 1 } }, { preview_info: null }]) {
    assert.throws(() => selectLive(target, { ...message, ...diff }),
      err => err.status === 403 && !err.loginRequired)
  }
})

test('NBA 经典赛保留回顾标题和会员条件，单独核对官网定时直播', async () => {
  const show = { ...row, mid: '100002:30003497', iconType: '10', programId: '378515', liveId: '1398816900',
    leftName: 'NBA常规赛精彩回顾：火箭vs湖人', rightName: '', matchDesc: 'NBA经典赛' }
  const body = { code: 0, data: { today: [show] } }
  const [entry] = videoCandidates(body)
  assert.equal(entry.payFlag, true)
  assert.equal(entry.accessLabel, 'VIP')
  assert.equal(entry.title, show.leftName)
  const detailFor = (change = {}) => ({ code: 0, data: { ...show, ifHasVideo: '0', matchInfo: { ...show, ...change } } })
  const event = liveEvent(show.mid, detailFor(), true)
  assert.equal(event.title, 'NBA经典赛 NBA常规赛精彩回顾：火箭vs湖人')
  assert.equal(new URL(event.page).searchParams.get('iconType'), '10')
  assert.throws(() => liveEvent(show.mid, detailFor(), false))
  for (const patch of [{ matchDesc: 'NBA常规赛' }, { livePeriod: '0' }, { matchPeriod: '2' }, { liveType: '1' }]) {
    assert.throws(() => liveEvent(show.mid, detailFor(patch), true))
  }
  const out = await tx.fetch({ members: false }, { fetchImpl: async () => Response.json(body) })
  assert.deepEqual(out.groups, [])
})

test('单线路清单短暂故障复用授权，拒绝访问或加密清单不重试', async () => {
  for (const mode of ['timeout', 'unavailable', 'denied', 'encrypted']) {
    let requests = 0, grants = 0
    const provider = createProvider({ loggedIn: () => true,
      grant: async target => { grants++; return selectLive(target, info) },
      fetchImpl: async u => {
        if (u !== url) return Response.json(detail)
        if (++requests > 1) return new Response(hls)
        if (mode === 'timeout') throw new DOMException('timeout', 'TimeoutError')
        if (mode === 'encrypted') return new Response(hls + '#EXT-X-KEY:METHOD=AES-128')
        return new Response(null, { status: mode === 'denied' ? 403 : 503 })
      } })
    const result = await provider.resolve(ref)
    const retry = mode === 'timeout' || mode === 'unavailable'
    assert.equal(requests, retry ? 2 : 1)
    assert.equal(grants, 1)
    assert.equal(result.url, retry ? url : '')
    provider.clear()
  }
})

const midnight = Date.parse('2026-12-30T16:00:00Z')
const finished = { ...row, matchPeriod: '2', livePeriod: '2', startTime: '2026-12-30 08:00:00', ifHasPlayback: '1' }
const previous = { ...finished, mid: '100702:123', startTime: '2026-12-29 19:00:00', matchDesc: 'KPL春季赛' }
const days = { code: 0, data: { items: [finished, previous, previous, row,
  { ...finished, mid: '1:5', startTime: '2026-12-28 20:00:00' },
  { ...finished, mid: '1:6', ifHasPlayback: '0' }] } }
const replay = { type: 'video', title: '魔术vs黄蜂中文解说全场回放', vid: 'test123', covers: 'abc',
  isPay: '0', iconType: '0', duration: '00:01:40', isPlayback: '1', language: '普通话' }
const original = { ...replay, vid: 'original', language: '英语', title: '魔术vs黄蜂英文原声全场回放' }
const vodRef = 'txvod-100000-10022600462-test123'
const ul = { ui: [{ url: 'https://omexts.tc.qq.com/v/' }],
  m3u8: '#EXTM3U\n#EXT-X-TARGETDURATION:50\n#EXTINF:50\na.ts\n#EXTINF:50,\nb.ts\n#EXT-X-ENDLIST\n' }
const reply = playbackList => Response.json({ code: 0, data: { playbackList } })

test('腾讯体育按开赛日合并直播和回放，跨午夜直播仍在昨天，关闭回放不隐藏直播', async () => {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const yesterday = new Date(Date.now() - 16 * 3600000).toISOString().slice(0, 10)
  const live = { ...row, mid: '1:111', isPay: '0', iconType: '0', startTime: yesterday + ' 23:50:00' }
  const items = [live, { ...live, mid: '1:112', startTime: today + ' 00:01:00' },
    { ...finished, startTime: yesterday + ' 21:00:00' }, { ...previous, startTime: today + ' 00:00:00' }]
  const ctx = { fetchImpl: async url => String(url).includes('matchUnion')
    ? Response.json({ code: 0, data: { items } }) : reply([replay]) }
  const { groups } = await tx.fetch({ members: false }, ctx)
  assert.deepEqual(groups.map(g => g.name), ['腾讯体育-昨天', '腾讯体育-今天'])
  for (const [i, { dataList }] of groups.entries()) {
    assert.equal(dataList.length, 2)
    assert.equal(dataList[0].deferredRef, 'txsport-1-' + (111 + i))
    assert.match(dataList[0].name, /^【直播】/)
    assert.equal(dataList[1].vodSeconds, 100)
  }
  const liveOnly = await tx.fetch({ members: false, replayYesterday: false, replayToday: false }, ctx)
  assert.deepEqual(liveOnly.groups.map(g => g.dataList.length), [1, 1])
})

test('回放按北京时间跨日，中文优先，可加入原声，分局按局序且目录缓存不含播放地址', async () => {
  const catalog = createReplayCatalog()
  let calls = 0
  const lookup = async u => {
    calls++
    return u.endsWith(previous.mid)
      ? reply([2, 1].map(n => ({ ...replay, vid: 'k' + n, title: 'KPL 第' + n + '局', covers: 'abc+def' })))
      : reply([original, replay, { ...replay, vid: 'part', title: '第一节' }])
  }
  let { groups } = await catalog(days, {}, lookup, midnight - 1)
  assert.equal(calls, 2)
  assert.deepEqual(groups.map(g => g.name), ['腾讯体育-昨天', '腾讯体育-今天'])
  assert.deepEqual(groups[0].dataList.map(v => v.name), ['KPL 第1局', 'KPL 第2局'])
  assert.equal(groups[1].dataList.length, 1)
  assert.equal(groups[1].dataList[0].deferredRef, vodRef)
  assert.equal(groups[1].dataList[0].vodSeconds, 100)
  assert.ok(!JSON.stringify(groups).includes('http'))
  groups = (await catalog(days, { replayOriginal: true }, lookup, midnight)).groups
  assert.equal(groups.length, 1)
  assert.equal(groups[0].name, '腾讯体育-昨天')
  assert.equal(groups[0].dataList.length, 2)
  assert.equal(calls, 2)
  assert.deepEqual((await catalog(days, { replayYesterday: false }, lookup, midnight)).groups, [])
  assert.equal(calls, 2)
  const failed = await catalog(days, {}, async () => { throw Error() }, midnight)
  assert.equal(failed.warnings.length, 1)
  assert.deepEqual(failed.groups, [])
})

test('匿名回放只收录完整公开条目，拒绝注入、试看、加密、清单截断和陌生域名', () => {
  assert.equal(resolverFor(vodRef), tx)
  assert.ok(!tx.claimsRef(vodRef + '?a'))
  for (const change of [{ isPay: '1' }, { iconType: '10' }, { covers: 'abc&a' }, { vid: 'abc/def' },
    { duration: '00:70:00' }, { isPlayback: '0' }, { title: '第一节回放' }]) {
    assert.deepEqual(recordings(mid, [{ ...replay, ...change }]), [])
  }
  const [item] = recordings(mid, [replay])
  const video = { vid: replay.vid, drm: 0, vh: 720, td: 100, ul }
  const info = { code: '0.0', preview: 100, vl: { vi: [video] }, fl: { fi: [{ name: 'shd', drm: 0, lmt: 0 }] } }
  assert.ok(selectRecording(item, info))
  for (const patch of [{ code: 93 }, { preview: 60 }, { fl: {} },
    ...[{ drm: 1 }, { td: 60 }, { vid: 'other' }, { vh: 1080 }].map(v => ({ vl: { vi: [{ ...video, ...v }] } }))]) {
    assert.equal(selectRecording(item, { ...info, ...patch }), null)
  }
  assert.match(vodManifest(item, ul), /#EXTINF:50,\nhttps:\/\/omexts.tc.qq.com\/v\/a.ts/)
  for (const m3u8 of [ul.m3u8.replace('a.ts', 'https://bad.example/n.ts'), ul.m3u8.replace('a.ts', '#EXT-X-KEY:METHOD=AES-128\na.ts'),
    ul.m3u8.replace('50,', '15,'), ul.m3u8.replace('a.ts', ''), ul.m3u8.replace('#EXT-X-ENDLIST', '')]) {
    assert.throws(() => vodManifest(item, { ...ul, m3u8 }))
  }
})

test('长回放缓存只保留一份 CDN 前缀，播放时展开超过 2 MiB 的清单', async () => {
  const { inlineResolvedManifest } = await import('../utils/appUtils.js')
  const base = 'https://omexts.tc.qq.com/' + 'a'.repeat(560) + '/'
  const long = { ui: [{ url: base }], m3u8: '#EXTM3U\n' +
    '#EXTINF:0.025,\na.ts\n'.repeat(4000) + '#EXT-X-ENDLIST\n' }
  const provider = createReplayProvider({ now: () => midnight - 1,
    fetchImpl: async u => String(u).includes('matchUnion') ? Response.json(days) : reply([replay]),
    load: async () => long })
  try {
    const result = await provider.resolve(vodRef)
    assert.equal(result.manifestUrl, base)
    assert.ok(!result.manifestText.includes(base))
    const output = inlineResolvedManifest(result)
    assert.ok(output.length > 2 * 1024 * 1024)
    assert.equal(output.split(base + 'a.ts').length, 4001)
  } finally { provider.clear() }
})

test('匿名 720P 档位的 AVC 转码必须与免费 shd 的格式和大小完全匹配', () => {
  const item = { ...recordings(mid, [replay])[0], seconds: 12027 }
  const shd = { name: 'shd', id: 341003, fs: 5062230504, drm: 0, lmt: 0 }
  const fhd = { ...shd, name: 'fhd', id: 10218, lmt: 1 }
  const video = { vid: item.vid, vh: 1080, vw: 1920, td: 12019.4, totalduration: 12019400,
    hevc: 0, enc: '0', drm: 0, isprevid: 0, fs: shd.fs, keyid: 'example.f341003', ul }
  const info = { code: '0.0', preview: 12027, vl: { vi: [video] }, fl: { fi: [shd, fhd] } }
  assert.equal(selectRecording(item, info).renditionSeconds, 12019.4)
  assert.equal(selectRecording({ ...item, member: true }, info, true), null)
  assert.equal(selectRecording(item, { ...info, preview: 60 }), null)
  for (const patch of [{ lmt: 1 }, { drm: 1 }, { fs: 100 }, { id: 123 }, { name: 'fhd' }]) {
    assert.equal(selectRecording(item, { ...info, fl: { fi: [{ ...shd, ...patch }, fhd] } }), null)
  }
  for (const patch of [{ keyid: 'example.f10218' }, { totalduration: 12027000 }, { drm: 1 },
    { enc: '1' }, { isprevid: 1 }, { td: 12010, totalduration: 12010000 }, { ul: {} }]) {
    assert.equal(selectRecording(item, { ...info, vl: { vi: [{ ...video, ...patch }] } }), null)
  }
})

test('Docker 免费全场仅有单文件 MP4 时直连，拒绝片段、受限档位、会员和非官方源', async () => {
  const [item] = recordings(mid, [replay])
  const video = { vid: item.vid, td: item.seconds, vh: 486, drm: 0, enc: '0', isprevid: 0,
    cl: { fc: 0 }, fs: 5000000, fn: 'match.f2.mp4', fvkey: 'test+value',
    ul: { ui: [{ url: 'https://omex.tc.qq.com/v/' }] } }
  const hd = { name: 'hd', lmt: 0, drm: 0 }
  const info = { code: '0.0', preview: item.seconds, vl: { vi: [video] }, fl: { fi: [hd] } }
  const selected = selectRecording(item, info)
  assert.equal(selected.canSwitch, false)
  assert.equal(selected.mp4Url, 'https://omex.tc.qq.com/v/match.f2.mp4?vkey=test%2Bvalue')
  assert.equal(selectRecording({ ...item, member: true }, info, true), null)
  assert.equal(selectRecording(item, { ...info, preview: 60 }), null)
  for (const patch of [{ lmt: 1 }, { drm: 1 }, { name: 'shd' }]) {
    assert.equal(selectRecording(item, { ...info, fl: { fi: [{ ...hd, ...patch }] } }), null)
  }
  for (const patch of [{ vid: 'ad' }, { td: 15 }, { drm: 1 }, { enc: '1' }, { isprevid: 1 },
    { cl: { fc: 2 } }, { fs: 0 }, { fn: '../ad.mp4' }, { fn: 'other.ts' }, { fvkey: '' },
    ...['http://omex.tc.qq.com/', 'https://omex.tc.qq.com.example/', 'https://x@omex.tc.qq.com/',
      'https://omex.tc.qq.com:5678/', 'bad'].map(url => ({ ul: { ui: [{ url }] } }))]) {
    assert.equal(selectRecording(item, { ...info, vl: { vi: [{ ...video, ...patch }] } }), null)
  }
  const provider = createReplayProvider({ now: () => midnight - 1,
    fetchImpl: async u => String(u).includes('matchUnion') ? Response.json(days) : reply([replay]),
    load: async () => ({ mp4Url: selected.mp4Url }) })
  try {
    const result = await provider.resolve(vodRef)
    assert.equal(result.directRedirect, 'not-hls')
    assert.equal(result.url, selected.mp4Url)
    assert.equal(result.manifestText, undefined)
  } finally { provider.clear() }
})

const paidReplay = { ...replay, isPay: '1', iconType: '10', payStatus: '6' }
test('会员回放按视频核对官网授权，拒绝其他视频、未授权、受限档位和加密清单', () => {
  assert.deepEqual(recordings(mid, [paidReplay]), [])
  const [item] = recordings(mid, [paidReplay], true)
  assert.ok(item.member)
  const url = new URL('https://vipapi.sports.qq.com/vip/webPlayer?vid=test123')
  const data = { ret: '0', isUserVip: '1', isPay: '1', isUserPay: '1' }
  const grant = grantedReplay(item, url, { code: 0, data })
  assert.equal(grant, true)
  for (const change of [{ ret: 1 }, { isUserVip: '0' }, { isPay: '0' }, { isUserPay: '0' }]) {
    assert.equal(grantedReplay(item, url, { code: 0, data: { ...data, ...change } }), false)
  }
  for (const other of ['?vid=other', 'https://example.org/vip/webPlayer?vid=test123', '/other?vid=test123']) {
    assert.equal(grantedReplay(item, new URL(other, url), { code: 0, data }), false)
  }
  const video = { vid: item.vid, vh: 720, td: 100, drm: 1, ul }
  const shd = { name: 'shd', lmt: 0, drm: 0 }
  const response = { code: '0.0', preview: 60, vl: { vi: [video] }, fl: { fi: [shd] } }
  assert.equal(selectRecording(item, response), null)
  assert.ok(selectRecording(item, response, grant))
  for (const patch of [{ lmt: 1 }, { drm: 1 }, { name: 'hd' }]) {
    assert.equal(selectRecording(item, { ...response, fl: { fi: [{ ...shd, ...patch }] } }, grant), null)
  }
  for (const patch of [{ vid: 'other' }, { drm: 2 }, { td: 60 }, { vh: 1080 }]) {
    assert.equal(selectRecording(item, { ...response, vl: { vi: [{ ...video, ...patch }] } }, grant), null)
  }
  assert.throws(() => vodManifest(item, { ...ul, m3u8: ul.m3u8.replace('a.ts', '#EXT-X-KEY:METHOD=AES-128\na.ts') }))
})

test('会员登录和原声开关即时筛选已有目录，不将授权状态写入目录缓存', async () => {
  let saved = false
  const catalog = createReplayCatalog({ loggedIn: () => saved })
  const rows = [paidReplay, { ...paidReplay, vid: 'alt', title: '另一解说全场回放' },
    { ...paidReplay, vid: 'en', language: '英语' }]
  const byConfig = async config => (await catalog(days, { replayYesterday: false, ...config },
    async () => reply(rows), midnight - 1)).groups.flatMap(g => g.dataList)
  assert.equal((await byConfig({})).length, 0)
  saved = true
  assert.equal((await byConfig({})).length, 2)
  assert.equal((await byConfig({ replayOriginal: true })).length, 3)
  assert.equal((await byConfig({ members: false })).length, 0)
  const nfl = { ...paidReplay, iconType: '14', isPlayback: '0', title: 'NFL 全场回放' }
  assert.equal(recordings('100005:123', [nfl], true).length, 1)
  assert.deepEqual(recordings(mid, [nfl], true), [])
  assert.deepEqual(recordings(mid, [{ ...paidReplay, payStatus: '0' }], true), [])
})

test('会员回放切换账号、关掉会员或请求中退出登录后不沿用旧授权', async () => {
  let saved = true, revision = 0, calls = 0
  const provider = createReplayProvider({ loggedIn: () => saved, version: () => revision, now: () => midnight - 1,
    fetchImpl: async u => String(u).includes('matchUnion') ? Response.json(days) : reply([paidReplay]),
    load: async item => { assert.ok(item.member); if (++calls === 3) saved = false; return ul } })
  try {
    assert.ok((await provider.resolve(vodRef)).manifestText)
    assert.equal((await provider.resolve(vodRef, { members: false })).status, 404)
    revision++
    assert.ok((await provider.resolve(vodRef)).manifestText)
    assert.equal(calls, 2)
    revision++
    assert.equal((await provider.resolve(vodRef)).status, 404)
    assert.equal((await provider.resolve(vodRef)).status, 404)
    assert.equal(calls, 3)
  } finally { provider.clear() }
})

test('同一回放合并并发，过期重新核对条目，停用和跨日不再允许旧入口', async () => {
  let now = midnight - 100000, calls = 0, paid = false
  const provider = createReplayProvider({ now: () => now,
    fetchImpl: async u => String(u).includes('matchUnion') ? Response.json(days) : reply([{ ...replay, isPay: paid ? '1' : '0' }]),
    load: async () => { calls++; return ul } })
  const results = await Promise.all([provider.resolve(vodRef), provider.resolve(vodRef)])
  assert.ok(results.every(r => r.relayHls && r.manifestText.includes('#EXT-X-PLAYLIST-TYPE:VOD')))
  assert.equal((await provider.resolve(vodRef, { replayToday: false })).status, 404)
  assert.equal((await provider.resolve(vodRef.replace('test123', 'bogus'))).status, 404)
  await provider.resolve(vodRef)
  assert.equal(calls, 1)
  now += 61000
  paid = true
  assert.equal((await provider.resolve(vodRef)).status, 404)
  paid = false
  await provider.resolve(vodRef)
  assert.equal(calls, 2)
  now = midnight + 86400000
  assert.equal((await provider.resolve(vodRef)).status, 404)
  provider.clear()
})

test('重排订阅保留点播时长，直播仍为 -1', () => {
  const content = '#EXTM3U\n#EXTINF:100 group-title="腾讯体育-昨天",回放\nhttp://localhost/replay.m3u8\n' +
    '#EXTINF:-1 group-title="直播",直播\nhttp://localhost/live.m3u8\n'
  const output = generateM3u8(parseInterfaceTxt({ content, withStatus: false }))
  assert.match(output, /#EXTINF:100 .*腾讯体育-昨天/)
  assert.match(output, /#EXTINF:-1 .*直播/)
})
