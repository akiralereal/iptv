#!/usr/bin/env node
/** 看看新闻当前节目取流、版权状态与节目交接时的缓存回归。 */
import assert from 'node:assert/strict'
import { constants, generateKeyPairSync, privateEncrypt } from 'node:crypto'
import {
  CHANNEL_DETAIL_URL, PROGRAM_LIST_URL, PROGRAM_DETAIL_URL, REISSUE_MIN_MS,
  clearCache, dropRejectedToken, resolveChannel, streamToken,
} from '../extractors/kankanews/api.js'
import { TOKEN_GAP_MS, clearMediaState, fetchProxyMedia } from '../extractors/kankanews/media.js'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 })
// UTC 尚未换日，上海已是次日，避免部署服务器时区影响节目选择。
const now = Date.parse('2026-09-03T16:00:00Z')
const start = now / 1000
const stream = suffix => {
  // 每路地址的 token 不同，才能区分「被拒的是不是当前这张」
  const token = Buffer.from(JSON.stringify({ exp: start + 3600, s: suffix })).toString('base64url')
  return `https://volc-stream.kksmg.com/live/${suffix}/index.m3u8?token=x.${token}.x`
}
function encrypt(plain) {
  const bytes = Buffer.from(plain)
  const blocks = []
  for (let offset = 0; offset < bytes.length; offset += 117) {
    blocks.push(privateEncrypt({ key: privateKey, padding: constants.RSA_PKCS1_PADDING }, bytes.subarray(offset, offset + 117)))
  }
  return Buffer.concat(blocks).toString('base64')
}
function fixture() {
  clearCache()
  const state = {
    channel: { id: 1, is_exist_program: 1, live_address: '', limit_time: 180 },
    programs: [
      { id: 101, name: '上一节目', start_time: start - 600, end_time: start, is_shield: 0 },
      { id: 102, name: '当前节目', start_time: start, end_time: start + 600, is_shield: 0 },
      { id: 103, name: '下一节目', start_time: start + 600, end_time: start + 1200, is_shield: 0 },
    ],
    detail: { channel_id: 1, is_shield: 0, channel_info: { id: 1, live_address: encrypt(stream('current')) } },
    calls: [],
    fail: false,
  }
  state.resolve = (time = now) => resolveChannel('kankanews-1', {
    now: time, publicKey,
    fetchImpl: async (target, options) => {
      const url = new URL(target)
      const endpoint = url.origin + url.pathname
      state.calls.push(endpoint)
      assert.match(options.headers.sign, /^[a-f0-9]{32}$/)
      if (state.fail) throw new Error('模拟网络超时')
      let result
      if (endpoint === CHANNEL_DETAIL_URL) result = state.channel
      else if (endpoint === PROGRAM_LIST_URL) {
        assert.equal(url.searchParams.get('channel_id'), '1')
        assert.equal(url.searchParams.get('date'), '2026-09-04')
        result = { programs: state.programs }
      } else {
        assert.equal(endpoint, PROGRAM_DETAIL_URL)
        assert.equal(url.searchParams.get('channel_program_id'), time < now + 600000 ? '102' : '103')
        result = state.detail
      }
      return { ok: true, json: async () => ({ code: '1000', result }) }
    },
  })
  return state
}

{
  const f = fixture()
  const first = await f.resolve()
  assert.equal(first.url, stream('current'), '空频道地址应改从当前节目取流')
  // 地址绑定服务端 UA：服务端取清单失败时只能回 502，回退 302 让播放器直连必然 403（#244）
  assert.equal(first.proxyHls, true, '电视频道必须声明全代理')
  assert.deepEqual(f.calls, [CHANNEL_DETAIL_URL, PROGRAM_LIST_URL, PROGRAM_DETAIL_URL])
  assert.equal((await f.resolve(now + 1000)).url, stream('current'))
  assert.equal(f.calls.length, 3, '轮询播放清单应复用解析缓存')
  f.detail.channel_info.live_address = encrypt(stream('refreshed'))
  assert.equal((await f.resolve(now + 150000)).url, stream('refreshed'))
  assert.equal(f.calls.length, 6, '150 秒后重新验签取流')
  f.detail.channel_info.live_address = encrypt(stream('next'))
  assert.equal((await f.resolve(now + 600000)).url, stream('next'), '节目交接后选择新节目并换流')
}
{
  const f = fixture()
  f.programs[1].end_time = start + 60
  f.programs[2].start_time = start + 60
  assert.equal((await f.resolve()).url, stream('current'))
  f.programs[2].is_shield = 1
  const blocked = await f.resolve(now + 60000)
  assert.equal(blocked.url, '', '节目结束后，即使旧 token 未过期也不能继续复用')
  assert.match(blocked.desc, /下一节目.*版权限制/)
}
{
  const f = fixture()
  await f.resolve()
  f.programs[1].is_shield = 1
  const blocked = await f.resolve(now + 150000)
  assert.equal(blocked.url, '', '官网明确屏蔽时不能使用旧缓存兜底')
  assert.match(blocked.desc, /当前节目.*版权限制/)
  f.programs[1].is_shield = 0
  f.fail = true
  assert.equal((await f.resolve(now + 151000)).url, '', '明确停供后清掉旧缓存')
}
{
  const f = fixture()
  await f.resolve()
  f.fail = true
  assert.equal((await f.resolve(now + 150000)).url, stream('current'), '临时网络失败仍可复用有效旧流')
  const calls = f.calls.length
  await f.resolve(now + 151000)
  assert.equal(f.calls.length, calls, '失败退避期间不重复请求')
  assert.equal((await f.resolve(now + 600000)).url, '', '网络失败不能让缓存跨越节目结束')
}
for (const [mutate, message] of [
  [f => { f.programs = [] }, /没有当前正在播出/],
  [f => { f.programs = null }, /没有返回节目列表/],
  [f => { f.detail.is_shield = 1 }, /版权限制/],
  [f => { f.detail.channel_info.live_address = '' }, /官网当前未提供直播地址/],
  [f => { f.detail.channel_info.id = 2 }, /频道与请求不一致/],
  [f => { f.detail.channel_info.live_address = 'broken!' }, /密文格式/],
]) {
  const f = fixture()
  mutate(f)
  const result = await f.resolve()
  assert.equal(result.url, '')
  assert.match(result.desc, message)
}
{
  const f = fixture()
  f.channel = { id: 1, is_exist_program: 0, live_address: encrypt(stream('no-program')), limit_time: 180 }
  assert.equal((await f.resolve()).url, stream('no-program'))
  assert.deepEqual(f.calls, [CHANNEL_DETAIL_URL], '无节目单频道保留原取流方式')
}
{
  clearCache()
  const scenic = await resolveChannel('kankanews-scenic-15989', {
    now, publicKey,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ code: '1000', result: { limit_time: 180, play_info: [{ id: 15989, title: '陆家嘴', play_url: encrypt(stream('lujiazui')) }] } }),
    }),
  })
  assert.equal(scenic.url, stream('lujiazui'))
  assert.equal(scenic.proxyHls, true, '景观频道同样必须声明全代理')
}
// ---- 全代理回源：CDN 对同一 token 约 1 秒超过 10 次就整张作废（2026-12-03 实测） ----
const MANIFEST = '#EXTM3U\n#EXT-X-TARGETDURATION:8\n#EXTINF:8,\nseg-1\n'
function upstream(status = 200, headers = { 'Content-Type': 'application/vnd.apple.mpegurl' }) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, at: Date.now(), method: options.method })
    await new Promise(resolve => setTimeout(resolve, 20))
    return new Response(status === 200 ? MANIFEST : null, { status, headers })
  }
  return { calls, fetchImpl }
}
{
  // 腾讯、火山 CDN 的 403 是空正文、不带类型；转回来不能凭空多出 text/plain，日志才看得出是 CDN 回的
  clearMediaState()
  const rejected = await fetchProxyMedia('kankanews-12', {}, stream('bare-403'), { fetchImpl: upstream(403, {}).fetchImpl })
  assert.equal(rejected.status, 403)
  assert.equal(rejected.headers.get('content-type'), null, '上游没给类型，转回来也不带')
  assert.equal(await rejected.text(), '')
}
{
  clearMediaState()
  const up = upstream()
  const url = stream('share')
  const responses = await Promise.all(Array.from({ length: 12 }, () => fetchProxyMedia('kankanews-1', {}, url, { fetchImpl: up.fetchImpl })))
  assert.equal(up.calls.length, 1, '同一清单同时 12 个请求只回源一次')
  for (const response of responses) {
    assert.equal(response.status, 200)
    assert.equal(response.url, url, '合成响应要带上游地址，供相对分片路径解析')
    assert.equal(await response.text(), MANIFEST)
  }
  await fetchProxyMedia('kankanews-1', {}, url, { fetchImpl: up.fetchImpl })
  assert.equal(up.calls.length, 1, '取到后 1 秒内的请求共用同一份')
}
{
  clearMediaState()
  const up = upstream(403)
  const url = stream('denied-share')
  await Promise.all([1, 2, 3].map(() => fetchProxyMedia('kankanews-1', {}, url, { fetchImpl: up.fetchImpl })))
  assert.equal(up.calls.length, 1, '在途的失败结果同时在等的请求共用')
  await fetchProxyMedia('kankanews-1', {}, url, { fetchImpl: up.fetchImpl })
  assert.equal(up.calls.length, 2, '失败结果不留给后来的请求')
}
{
  clearMediaState()
  const up = upstream()
  const segment = `https://edge.100ycdn.com/ws-channels.kksmg.com/live/ylpd/1796289?token=${streamToken(stream('ws'))}&wsSession=x`
  await Promise.all([1, 2, 3, 4].map(() => fetchProxyMedia('kankanews-4', {}, segment, { fetchImpl: up.fetchImpl })))
  const gaps = up.calls.slice(1).map((call, index) => call.at - up.calls[index].at)
  assert.ok(gaps.every(gap => gap >= TOKEN_GAP_MS - 5), `同一 token 的分片按间隔排队：${gaps.join(',')}ms`)
  const volc = 'https://volc-stream.kksmg.com/live/xwzh/xwzh-ss-1-2?volcDst=x'
  const before = up.calls.length
  const started = Date.now()
  await Promise.all([1, 2, 3, 4].map(() => fetchProxyMedia('kankanews-2', {}, volc, { fetchImpl: up.fetchImpl })))
  assert.equal(up.calls.length, before + 4)
  assert.ok(Date.now() - started < TOKEN_GAP_MS * 2, '不带 token 的分片不排队')
}
{
  // 官网 CDN 拒了当前 token：立刻作废，下一次播放请求重新验签，不再等 150 秒缓存到期
  clearMediaState()
  const f = fixture()
  const first = await f.resolve()
  f.detail.channel_info.live_address = encrypt(stream('reissued'))
  const up = upstream(403)
  const rejected = await fetchProxyMedia('kankanews-1', {}, first.url, { fetchImpl: up.fetchImpl })
  assert.equal(rejected.status, 403)
  const calls = f.calls.length
  assert.equal((await f.resolve(now + 1000)).url, stream('reissued'), '被拒后下一次请求换新地址')
  assert.equal(f.calls.length, calls + 3)
  assert.equal(dropRejectedToken('kankanews-1', streamToken(first.url)), false, '旧 token 已换掉，再报 403 不重复作废')
  const fresh = streamToken(stream('reissued'))
  assert.equal(dropRejectedToken('kankanews-1', fresh, Date.now() + 1000), false, '同一台 10 秒内只重取一次')
  assert.equal(dropRejectedToken('kankanews-1', fresh, Date.now() + REISSUE_MIN_MS + 1), true)
  assert.equal(dropRejectedToken('kankanews-9', fresh), false, '别的台不受影响')
}
clearCache()
clearMediaState()
console.log('✓ 看看新闻当前节目取流、版权状态、上海日期、全代理声明、缓存交接与回源限频测试通过')
