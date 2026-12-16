import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const dir = mkdtempSync(join(tmpdir(), 'iptv-fengshows-test-'))
process.env.mdataDir = dir
process.env.mFengshowsToken = ''
process.env.menableTvgNormalize = 'false'
process.env.menableDisplayNameUnify = 'false'
process.on('exit', () => rmSync(dir, { recursive:true, force:true }))
const { default: module } = await import('../extractors/fengshows/index.js')
const { CHANNELS, parseToken, officialMediaUrl, resolveChannel, checkToken, credentialRejected, resetTokenState, TOKEN_REJECTED_NOTICE } = await import('../extractors/fengshows/api.js')
const { getModule, resolverFor } = await import('../extractors/registry.js')
const { redactConfig, validateConfig, resolveConfig, ExtractorManager } = await import('../utils/extractorManager.js')
const { parseInterfaceTxt, generateM3u8, applyConfig } = await import('../utils/playlistConfig.js')
const { channel, interfaceStr } = await import('../utils/appUtils.js')
const { pipeFlv } = await import('../utils/flvProxy.js')
const ref = 'fengshows-info.flv'
const signed = 'http://dispatch.fengshows.cn:8484/live/0701pin72.flv?txSecret=a%2Fb&txTime=abc'

function mockApi({ token, status, blocked, error } = {}) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url:new URL(url), options })
    assert.equal(options.headers.token, token)
    assert.equal(options.redirect, 'error')
    if (error) throw new Error(error)
    if (String(url).includes('auth-url')) {
      return Response.json(status ? {status, message:'private-test-token'} : {status:'0', data:{live_url:signed}})
    }
    return Response.json({status:'0',data:{live_type:'tv', ...(blocked ? {region_unauthorized:true} : {})}})
  }
  return { calls, fetchImpl }
}

test('注册名、香港分组和频道范围固定，三台均开启三天回看', async () => {
  assert.equal(getModule('fengshows'), module)
  assert.equal(module.name, '凤凰卫视')
  assert.equal(module.streamType, 'flv')
  // 官网节目表走独立的 epg.js（见 test-fengshows-epg.mjs）
  assert.equal(module.capabilities.epg, true)
  assert.equal(module.capabilities.catchup, true)
  assert.match(module.description, /无需付费会员/)
  const {groups} = await module.fetch({})
  assert.deepEqual(groups.map(g=>g.name), ['香港'])
  assert.deepEqual(groups[0].dataList.map(c=>c.name), ['凤凰资讯','凤凰中文','凤凰香港'])
  for (const row of groups[0].dataList) {
    assert.equal(resolverFor(row.deferredRef), module)
    assert.equal(row.catchup, 'append')
    assert.equal(row.catchupDays, 3)
    assert.equal(resolverFor(row.deferredRef.replace('.flv','-replay')), module)
    assert.equal(row.wantsPlayback, undefined)
    assert.equal(row.url, undefined)
    // issue #118：台标写死的 c1.fengshows-cdn.com 已握不上 HTTPS（大陆/香港/美国探针均 alert 40），
    // 官网同路径改挂 q1.fengshows.com；这里锁定主机名，防止回退到旧域名或退回明文 http。
    assert.match(row.logo, /^https:\/\/q1\.fengshows\.com\/a\/\d{4}_\d{2}\/[0-9a-f]+\.png$/)
  }
  for (const bad of ['fengshows-movie.flv','fengshows-info.flv/extra','fengshows-info.flv?token=x','fengshows-info.m3u8']) assert.equal(module.claimsRef(bad), false)
  assert.equal(CHANNELS.length, 3)
})

test('Token/Cookie 提取及密钥配置持久化、掩码、空值保持', () => {
  assert.equal(parseToken('other=discard; App.user.token=%22private-test-token%22; x=1'), 'private-test-token')
  assert.throws(()=>parseToken('abc%0d%0aInjected:bad'))
  assert.throws(()=>parseToken('other=1; x=2'))
  assert.equal(parseToken(''), '')
  const stored = validateConfig(module, {token:'private-test-token'}).config
  assert.equal(validateConfig(module, {token:''}, stored).config.token, 'private-test-token')
  assert.equal(validateConfig(module, {token:null}, stored).config.token, undefined)
  const redacted = redactConfig(module, resolveConfig(module, stored))
  assert.equal(redacted.config.token, '')
  assert.equal(redacted.secretsSet.token, true)
  assert.equal(JSON.stringify(redacted).includes('private-test-token'), false)
  const manager = new ExtractorManager()
  manager.configPath = join(dir,'extractors.json'); manager.cachePath = join(dir,'extractor-cache.json')
  manager.load(); manager.updateModuleConfig('fengshows', stored)
  const restored = new ExtractorManager().load()
  assert.equal(restored.effectiveConfig(module).token, 'private-test-token')
  assert.equal(JSON.stringify(restored.getState()).includes('private-test-token'), false)
  restored.updateModuleConfig('fengshows', {token:null})
})

test('访客 HD、账号 FHD；仅对官方 API 带 Token，签名不改写也不缓存', async () => {
  for (const token of [undefined,'private-test-token']) {
    const api = mockApi({token})
    const ctx = {fetchImpl:api.fetchImpl, config:{token:token || ''}, account:{token:'migu-must-not-be-used'}}
    for (let i=0;i<2;i++) {
      const result = await resolveChannel(ref, ctx)
      assert.equal(result.url, signed)
      assert.equal(result.quality, token ? 'fhd' : 'hd')
      assert.equal(result.upstreamHeaders, undefined)
      assert.equal(result.validateMediaUrl, officialMediaUrl)
    }
    assert.equal(api.calls.length, 4)
    for (const call of api.calls) assert.equal(call.url.origin, 'https://api.fengshows.cn')
    for (const call of api.calls.filter(c=>c.url.pathname.endsWith('auth-url'))) assert.equal(call.url.searchParams.get('live_qa'), token ? 'fhd' : 'hd')
  }
})

// 官网对过期 Token 要 720p 回 10005；不带 Token 要 480p 照常放行（2026-10-06 实测）
function expiringApi() {
  const calls = []
  const fetchImpl = async (url, options) => {
    url = new URL(url); calls.push({ url, token: options.headers.token })
    assert.equal(options.redirect, 'error')
    if (url.pathname.endsWith('auth-url')) {
      return Response.json(options.headers.token
        ? { status:'10005', message:'賬號已過期，請重新登錄' }
        : { status:'0', data:{ live_url:signed } })
    }
    return Response.json({ status:'0', data:{ live_type:'tv' } })
  }
  return { calls, fetchImpl }
}

test('访问限制和错误信息正确收口', async () => {
  const blocked = mockApi({blocked:true})
  assert.equal((await resolveChannel(ref, {fetchImpl:blocked.fetchImpl})).url, '')
  assert.equal(blocked.calls.length, 1)
  const failure = mockApi({error:'request headers token=private-test-token'})
  assert.equal(JSON.stringify(await resolveChannel(ref,{fetchImpl:failure.fetchImpl})).includes('private-test-token'), false)
  assert.equal((await resolveChannel('fengshows-movie.flv',{fetchImpl:()=>assert.fail('invalid ref must not fetch')})).url, '')
})

test('HTTP 418 和 HTML 错误页指出接口，不泄露响应、不重试或判定 Token 过期', async () => {
  resetTokenState()
  const config = {token:'private-test-token'}
  for (const [stage, status, expected] of [
    ['detail', 418, /频道详情接口 HTTP 418/],
    ['auth', 418, /直播取址接口 HTTP 418/],
    ['detail', 200, /频道详情接口.*收到网页/],
  ]) {
    let calls = 0
    const fetchImpl = async url => {
      calls++
      if (stage === 'auth' && !String(url).includes('auth-url')) return Response.json({status:'0',data:{live_type:'tv'}})
      return new Response('<html>private-test-token</html>', {status, headers:{'content-type':'text/html; charset=utf-8'}})
    }
    const result = await resolveChannel(ref, {config, fetchImpl})
    assert.equal(result.url, '')
    assert.match(result.desc, expected)
    assert.equal(calls, stage === 'auth' ? 2 : 1)
    const {meta} = await module.fetch(config, {fetchImpl})
    assert.match(meta.warnings[0], status === 418 ? /直播取址接口 HTTP 418/ : /直播取址接口.*收到网页/)
    assert.equal(calls, stage === 'auth' ? 3 : 2)
    assert.equal(meta.credentialRejected, undefined)
    assert.equal(credentialRejected(config), '')
    assert.doesNotMatch(JSON.stringify({result, meta}), /private-test-token/)
  }
})

test('Token 过期改走游客 480p 不断播，记下后之后直接走游客；换 Token 即恢复', async () => {
  resetTokenState()
  const config = {token:'private-test-token'}
  assert.equal(credentialRejected(config), '')
  const api = expiringApi()
  const first = await resolveChannel(ref, {fetchImpl:api.fetchImpl, config})
  assert.equal(first.url, signed); assert.equal(first.quality, 'hd')
  // 带 Token 撞一次 10005，再不带 Token 重取；游客那两次绝不能带上被拒的 Token
  assert.deepEqual(api.calls.map(c=>[c.url.pathname.split('/').pop(), c.url.searchParams.get('live_qa'), c.token]),
    [[CHANNELS[0].id,null,'private-test-token'],['auth-url','fhd','private-test-token'],[CHANNELS[0].id,null,undefined],['auth-url','hd',undefined]])
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)
  assert.match(TOKEN_REJECTED_NOTICE, /480p/)

  api.calls.length = 0
  const again = await resolveChannel('fengshows-chinese.flv', {fetchImpl:api.fetchImpl, config})
  assert.equal(again.url, signed); assert.equal(again.quality, 'hd')
  assert.equal(api.calls.length, 2)
  assert.ok(api.calls.every(c=>c.token === undefined))

  // 换了 Token 不再算被拒，会重新尝试 720p
  assert.equal(credentialRejected({token:'fresh-test-token'}), '')
  assert.equal(credentialRejected({}), '')
  resetTokenState()
})

test('刷新时检查 Token：被拒只提示不减频道，检查通过清掉记录，网络异常不冤枉 Token', async () => {
  resetTokenState()
  const config = {token:'private-test-token'}
  assert.deepEqual(await checkToken({}, {fetchImpl:()=>assert.fail('no token must not fetch')}), {})

  const expired = expiringApi()
  let fetched = await module.fetch(config, {fetchImpl:expired.fetchImpl})
  assert.equal(fetched.groups[0].dataList.length, 3)
  assert.equal(fetched.meta.credentialRejected, TOKEN_REJECTED_NOTICE)
  assert.deepEqual(fetched.meta.warnings, [])
  assert.deepEqual(expired.calls.map(c=>[c.url.searchParams.get('live_qa'), c.token]), [['fhd','private-test-token']])
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)

  const valid = mockApi({token:'private-test-token'})
  fetched = await module.fetch(config, {fetchImpl:valid.fetchImpl})
  assert.equal(fetched.meta.credentialRejected, '')
  assert.equal(credentialRejected(config), '')

  const down = mockApi({token:'private-test-token', error:'connect failed token=private-test-token'})
  fetched = await module.fetch(config, {fetchImpl:down.fetchImpl})
  assert.equal(fetched.meta.credentialRejected, undefined, '没查成不下结论，后台沿用上一轮')
  assert.deepEqual(fetched.meta.warnings, ['凤凰秀 Token 检查没有完成：网络异常或接口超时'])
  assert.equal(JSON.stringify(fetched).includes('private-test-token'), false)
  resetTokenState()
})

test('后台状态：播放时发现的失效立刻可见，保存新配置后清掉旧结论', async () => {
  resetTokenState()
  const manager = new ExtractorManager()
  manager.configPath = join(dir,'extractors-alert.json'); manager.cachePath = join(dir,'extractor-cache-alert.json')
  manager.load(); manager.updateModuleConfig('fengshows', {token:'private-test-token'})
  const healthOf = () => manager.getState().modules.find(m=>m.id==='fengshows').health
  assert.equal(healthOf().credentialRejected, '')
  await resolveChannel(ref, {fetchImpl:expiringApi().fetchImpl, config:manager.effectiveConfig(module)})
  assert.equal(healthOf().credentialRejected, TOKEN_REJECTED_NOTICE)
  manager.updateModuleConfig('fengshows', {token:'fresh-test-token'})
  assert.equal(healthOf().credentialRejected, '')
  manager.updateModuleConfig('fengshows', {token:null})
  resetTokenState()
})

test('后台状态：凭证没查成时沿用上一轮结论；换凭证时作废旧配置那一轮的结论', async () => {
  resetTokenState()
  const original = module.fetch
  const manager = new ExtractorManager()
  manager.configPath = join(dir,'extractors-verdict.json'); manager.cachePath = join(dir,'extractor-cache-verdict.json')
  manager.load(); manager.updateModuleConfig('fengshows', {token:'private-test-token'})
  const healthOf = () => manager.getState().modules.find(m=>m.id==='fengshows').health
  const reply = (credentialRejected, warnings = []) => ({ groups: [{ name:'香港', dataList:[{ name:'凤凰资讯', deferredRef:'fengshows-info.flv' }] }],
    meta: { skipped: [], warnings, credentialRejected } })
  try {
    let next
    module.fetch = async () => next
    next = reply(TOKEN_REJECTED_NOTICE)
    await manager.updateAll({ onlyId:'fengshows', forceAll:true })
    assert.equal(healthOf().credentialRejected, TOKEN_REJECTED_NOTICE)
    // 这轮检查超时：不是「没问题」，提醒不能消失
    next = reply(undefined, ['凤凰秀 Token 检查没有完成：网络异常或接口超时'])
    await manager.updateAll({ onlyId:'fengshows', forceAll:true })
    assert.equal(healthOf().credentialRejected, TOKEN_REJECTED_NOTICE)
    // 查过、通过了才清
    next = reply('')
    await manager.updateAll({ onlyId:'fengshows', forceAll:true })
    assert.equal(healthOf().credentialRejected, '')

    // 旧 Token 那一轮还在跑时保存了新 Token：旧那一轮的「被拒」不能写回来冤枉新 Token
    let release
    module.fetch = async config => {
      if (config.token === 'private-test-token') await new Promise(resolve => { release = resolve })
      return reply(config.token === 'private-test-token' ? TOKEN_REJECTED_NOTICE : '')
    }
    const oldRound = manager.updateAll({ onlyId:'fengshows', forceAll:true })
    for (let i = 0; i < 50 && !release; i++) await delay(5)
    manager.updateModuleConfig('fengshows', {token:'fresh-test-token'})
    release()
    await oldRound
    assert.equal(healthOf().credentialRejected, '')
    assert.equal(healthOf().lastSuccessAt, null, '新配置仍要立刻重抓')

    // 凭证没经后台保存就换了（改 compose 重启、导入备份 → reload）：旧凭证的结论不算新凭证的
    module.fetch = async config => reply(config.token === 'fresh-test-token' ? TOKEN_REJECTED_NOTICE : undefined)
    await manager.updateAll({ onlyId:'fengshows', forceAll:true })
    assert.equal(healthOf().credentialRejected, TOKEN_REJECTED_NOTICE)
    assert.equal('credentialConfigKey' in healthOf(), false, '摘要不回传前端')
    const saved = JSON.parse(readFileSync(manager.configPath, 'utf-8'))
    saved.modules.fengshows.config.token = 'imported-test-token'
    writeFileSync(manager.configPath, JSON.stringify(saved))
    manager.reload()
    assert.equal(healthOf().credentialRejected, '', '换了凭证，缓存里的旧结论立刻不显示')
    await manager.updateAll({ onlyId:'fengshows', forceAll:true })  // 新凭证这轮没查成
    assert.equal(healthOf().credentialRejected, '', '没查成也不沿用旧凭证的结论')
  } finally {
    module.fetch = original
    manager.updateModuleConfig('fengshows', {token:null})
    resetTokenState()
  }
})

test('模块路由保留签名，不向上游拼接播放器查询；FLV 类型传至主路由', async () => {
  const original = module.resolve
  module.resolve = async () => ({url:signed,validateMediaUrl:officialMediaUrl})
  try {
    const result = await channel('/fengshows-info.flv?live=1','migu-user','migu-token')
    assert.equal(result.playURL, signed)
    assert.equal(result.streamType, 'flv')
    assert.equal(result.validateMediaUrl, officialMediaUrl)
  } finally { module.resolve = original }
})

test('旧缓存的 catchup=none 经内部解析和重生成仍保留，分发时才升级为三天', async () => {
  const {groups} = await module.fetch({})
  const lines = groups[0].dataList.map(c=>`#EXTINF:-1 tvg-id="${c.name}" tvg-name="${c.name}" catchup="none" group-title="香港",${c.name}\n\${replace}/${c.deferredRef}\n`).join('')
  writeFileSync(join(dir,'interface.txt'), '#EXTM3U catchup="append"\n'+lines)
  const parsed = parseInterfaceTxt()
  assert.equal(parsed[0].name, '香港')
  assert.ok(parsed[0].channels.every(c=>c.catchup==='none'))
  const generated = generateM3u8(applyConfig(parsed,{}))
  assert.equal((generated.match(/catchup="none"/g)||[]).length, 3)
  assert.equal((generated.match(/fengshows-[a-z]+\.flv/g)||[]).length, 3)
})

test('TiviMate：旧缓存和个性化 M3U 都为凤凰三台加直播标记', async () => {
  const { groups } = await module.fetch({})
  const channels = groups[0].dataList.map(c => ({ ...c, url: `\${replace}/${c.deferredRef}` }))
  const external = 'https://example.test/fengshows-info.flv'
  const rows = [...channels, { name: '凤凰资讯（备用）', url: external }]
  const cached = generateM3u8([{ name: '香港', channels: rows.map(c => ({ ...c, tvgId: c.name, tvgName: c.name })) }])
  writeFileSync(join(dir, 'interface.txt'), cached)
  writeFileSync(join(dir, 'interfaceTXT.txt'), '香港,#genre#\n' + rows.map(c => `${c.name},${c.url}\n`).join(''))
  writeFileSync(join(dir, 'my-playlist-config.json'), '{}')
  writeFileSync(join(dir, 'my-playlist-config.family.json'), JSON.stringify({ groupRenameMap: { 香港: '家人' } }))

  const host = 'localhost:1905'
  const base = `http://${host}/u/test`
  const expected = channels.map(c => `${base}/${c.deferredRef}?live=1`)
  const adminChannels = parseInterfaceTxt()[0].channels.filter(c => c.url.startsWith('${replace}/'))
  assert.deepEqual(adminChannels.map(c => [c.id, c.url]), channels.map(c => [c.deferredRef, c.url + '?live=1']))
  for (const profile of ['default', 'family']) {
    for (const relay of ['', '1', '2']) {
      const output = interfaceStr('/interface.m3u', { host }, '', '', profile, '/u/test', relay).content
      assert.deepEqual(output.split('\n').filter(line => line.startsWith(base + '/fengshows-')), expected)
      assert.ok(output.split('\n').includes(external))
      const attrs = output.split('\n').filter(l => l.startsWith('#EXTINF:'))
      const shift = interfaceStr('/interface.m3u', { host }, '', '', profile, '/u/test', relay, 'shift').content
      const shifted = shift.split('\n').filter(l => l.startsWith('#EXTINF:'))
      for (const [i, c] of CHANNELS.entries()) {
        const address = base + '/proxy/fengshows-' + c.key + '-replay.m3u8?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}'
        assert.ok(attrs[i].includes('catchup="default" catchup-days="3" catchup-source="' + address + '"'), attrs[i])
        assert.equal(attrs[i].match(/ catchup=/g).length, 1)
        assert.match(shifted[i], /catchup="shift" catchup-days="3"/)
        assert.doesNotMatch(shifted[i], /catchup-source=/)
      }
      assert.doesNotMatch(attrs.at(-1), /fengshows-info-replay/)
      if (profile === 'family') assert.match(output, /group-title="家人"/)
    }
    const txt = String(interfaceStr('/txt', { host }, '', '', profile, '/u/test').content)
    assert.ok(txt.includes(`凤凰资讯,${base}/fengshows-info.flv\n`))
    assert.ok(!txt.includes('?live=1'))
  }
  assert.equal(readFileSync(join(dir, 'interface.txt'), 'utf8'), cached)
})

test('每次媒体调度都限制为官方 FLV 地址', () => {
  assert.equal(officialMediaUrl(signed).port, '8484')
  for(const url of ['http://127.0.0.1/x.flv','http://fengshows.cn.evil.test/x.flv','https://u:p@qctv.fengshows.cn/x.flv','http://qctv.fengshows.cn:9999/x.flv','http://qctv.fengshows.cn/x.m3u8']) assert.throws(()=>officialMediaUrl(url))
})

async function serverFor(t, fetchImpl) {
  const server = http.createServer((req,res)=>pipeFlv(signed,req,res,officialMediaUrl,{fetchImpl}))
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve))})
  return `http://127.0.0.1:${server.address().port}`
}

test('真实 HTTP 代理跟随官方调度、保持 FLV 类型且不带凭证', async t => {
  let calls = 0
  const url = await serverFor(t, async (target, options) => {
    calls++; assert.equal(options.headers.token, undefined); assert.equal(options.headers.Cookie, undefined)
    if(calls===1)return new Response(null,{status:301,headers:{Location:'http://qctv.fengshows.cn/live/a.flv?txSecret=opaque'}})
    return new Response(new Uint8Array([70,76,86,1,5,0,0,0,9,0,0,0,0]))
  })
  const res = await fetch(url)
  assert.equal(res.status,200);assert.equal(res.headers.get('content-type'),'video/x-flv')
  assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0,3).toString(),'FLV')
  assert.equal(calls,2)
})

test('禁止越界重定向与假 FLV，客户端断开会取消上游', async t => {
  let calls=0
  const rejected=await serverFor(t,async()=>{calls++;return new Response(null,{status:302,headers:{Location:'http://127.0.0.1/private.flv'}})})
  assert.equal((await fetch(rejected)).status,502);assert.equal(calls,1)
  const invalid=await serverFor(t,async()=>new Response('<html>denied</html>'))
  assert.equal((await fetch(invalid)).status,502)
  let cancelled=false, ticker
  const live=await serverFor(t,async()=>new Response(new ReadableStream({
    start(c){c.enqueue(Buffer.from('FLV\x01\x05\0\0\0\x09\0\0\0\0'));ticker=setInterval(()=>c.enqueue(new Uint8Array(188)),10)},
    cancel(){clearInterval(ticker);cancelled=true},
  })))
  const res=await fetch(live);const reader=res.body.getReader();await reader.read();await reader.cancel()
  for(let i=0;i<40&&!cancelled;i++)await delay(10)
  assert.equal(cancelled,true)
})

// 日志要分清断法：开播后没数据、中途断开、上游关连接、连不上；带已播时长和上游主机，不带路径和签名
async function flvResult(t, fetchImpl, stallMs = 1000) {
  let result
  const done = new Promise(resolve => {
    const server = http.createServer(async (req, res) => { result = await pipeFlv(signed, req, res, officialMediaUrl, { fetchImpl, stallMs }); resolve() })
    server.listen(0, '127.0.0.1')
    t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)) })
    once(server, 'listening').then(() => fetch(`http://127.0.0.1:${server.address().port}`).then(r => r.arrayBuffer()).catch(() => {}))
  })
  await done
  assert.doesNotMatch(result.error, /txSecret|live\/|0701/)
  return result
}
const flvHeader = () => Buffer.from('FLV\x01\x05\0\0\0\x09\0\0\0\0')
const viaCdn = body => { let calls = 0; return async (url, { signal }) => {
  if (calls++ === 0) return new Response(null, { status: 301, headers: { Location: 'http://qctv.fengshows.cn/live/0701pin72.flv?txSecret=x' } })
  return typeof body === 'function' ? body(signal) : body
} }

test('FLV 转发失败的日志写明断法、已播时长和上游主机', async t => {
  const netError = code => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('socket ' + code), { code }) })
  const reset = await flvResult(t, viaCdn(() => new Response(new ReadableStream({
    start(c) { c.enqueue(flvHeader()); c.enqueue(new Uint8Array(4096)); setTimeout(() => c.error(netError('ECONNRESET')), 20) },
  }))))
  assert.equal(reset.ok, false); assert.equal(reset.disconnected, false)
  assert.match(reset.error, /^上游中途断开，连接被重置（已播 \d+ 秒、4 KB，qctv\.fengshows\.cn）$/)

  const closed = await flvResult(t, viaCdn(new Response(new ReadableStream({ start(c) { c.enqueue(flvHeader()); c.close() } }))))
  assert.equal(closed.ok, false)
  assert.match(closed.error, /^上游结束了直播（已播 \d+ 秒、0 KB，qctv\.fengshows\.cn）$/)

  // 没数据要靠 fetch 把超时信号接到响应体上，用真实上游测：发完文件头就不再发
  const upstream = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/x-flv' }); res.write(flvHeader()) })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); return new Promise(r => upstream.close(r)) })
  const stalled = await flvResult(t, viaCdn(signal => fetch(`http://127.0.0.1:${upstream.address().port}/`, { signal })))
  assert.match(stalled.error, /^上游 1 秒没有新数据（已播 1 秒、0 KB，qctv\.fengshows\.cn）$/)

  const forbidden = await flvResult(t, viaCdn(new Response('denied', { status: 403 })))
  assert.equal(forbidden.error, '直播媒体 HTTP 403，上游 qctv.fengshows.cn')

  const dns = await flvResult(t, async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) })
  assert.equal(dns.error, '连不上上游（域名解析失败），上游 dispatch.fengshows.cn:8484')

  const silent = await flvResult(t, (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
  assert.equal(silent.error, '连接上游超时（1 秒没有响应），上游 dispatch.fengshows.cn:8484')
})

// 上游一直在发（每 20ms 一块）的真实 HTTP 上游，看「没数据」是不是误报
async function steadyUpstream(t) {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/x-flv' }); res.write(flvHeader())
    const ticker = setInterval(() => res.write(Buffer.alloc(8192, 1)), 20)
    res.on('close', () => clearInterval(ticker))
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  t.after(() => { upstream.closeAllConnections(); return new Promise(r => upstream.close(r)) })
  return viaCdn(signal => fetch(`http://127.0.0.1:${upstream.address().port}/`, { signal }))
}

test('播放器不读时记成播放器没读取，不算上游没数据', async t => {
  const fetchImpl = await steadyUpstream(t)
  let result
  const done = new Promise(resolve => {
    const server = http.createServer(async (req, res) => { result = await pipeFlv(signed, req, res, officialMediaUrl, { fetchImpl, stallMs: 1000 }); resolve() })
    server.listen(0, '127.0.0.1')
    t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)) })
    // 播放器读到响应头后就不再读：连接还开着，数据堆满缓冲区
    once(server, 'listening').then(() => http.get(`http://127.0.0.1:${server.address().port}/`, res => res.pause()))
  })
  await done
  assert.equal(result.ok, false); assert.equal(result.disconnected, false)
  assert.match(result.error, /^播放器 1 秒没有读取，停止转发（已播 \d+ 秒、[\d.]+ (?:KB|MB)，qctv\.fengshows\.cn）$/)
})

test('服务器卡住后计时器迟到，不把卡顿算成上游没数据', async t => {
  const fetchImpl = await steadyUpstream(t)
  let result
  const done = new Promise(resolve => {
    const server = http.createServer(async (req, res) => { result = await pipeFlv(signed, req, res, officialMediaUrl, { fetchImpl, stallMs: 500, lateMs: 300, graceMs: 300 }); resolve() })
    server.listen(0, '127.0.0.1')
    t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)) })
    once(server, 'listening').then(() => http.get(`http://127.0.0.1:${server.address().port}/`, res => {
      res.resume()
      // 播了一会儿，事件循环被同步任务占住 1.5 秒（比 stallMs 长），之后再播 1 秒由播放器断开
      setTimeout(() => {
        const end = Date.now() + 1500; while (Date.now() < end) { /* 模拟整点更新里的长同步计算 */ }
        setTimeout(() => res.destroy(), 1000)
      }, 300)
    }))
  })
  await done
  assert.equal(result.disconnected, true, '没被误判成上游没数据，最后是播放器自己断开')
})

const begin = Date.parse('2026-12-13T22:00:00+08:00')
const stop = begin + 120000
const now = begin + 26 * 3600000
const replayQuery = { playbackbegin: '20261213220000', playbackend: '20261213220200' }
const replayUrl = 'http://timelive.fengshows.cn/live/pin48/timeshift.m3u8?txSecret=a%2Fb&txTime=abc'
const vod = [
  '#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PROGRAM-DATE-TIME:2026-12-13T21:59:58+08:00',
  ...Array.from({ length: 30 }, (_, i) => `#EXTINF:4.0,\r\n/record/${i}.ts?timeshift=1`),
  '#EXT-X-ENDLIST', '',
].join('\r\n')

function replayApi({ detail = {}, playable = true, media = replayUrl, text = vod, status = 200, ticketStatus = 200 } = {}) {
  const calls = []
  const fetchImpl = async (raw, options) => {
    const url = new URL(raw)
    calls.push({ url, options })
    if (url.pathname.endsWith('/resources')) {
      return Response.json([begin, stop].map(time => ({
        title: '鳳凰新聞', event_time: new Date(time).toISOString(), is_replayable: playable,
      })))
    }
    if (url.pathname.includes('/resource/live/')) return Response.json({ live_type:'tv', is_replayable:true, ...detail })
    if (url.pathname.endsWith('/auth-url')) return Response.json({ status:0, data:{live_url:media} }, {status:ticketStatus})
    if (url.href === replayUrl) return new Response(text, {status})
    throw new Error('unexpected private-test-token')
  }
  return {calls, fetchImpl}
}

test('回看无 Token 取游客 480p、有 Token 取 720p，标准模板、shift、缺结束时间同一档节目，签名与凭证留在服务端', async () => {
  const { inlineResolvedManifest } = await import('../utils/appUtils.js')
  const { toProxyManifest, lookup } = await import('../utils/hlsProxy.js')
  const original = module.resolve
  resetTokenState()
  try {
    for (const token of ['', 'private-test-token']) for (const path of [
      '/fengshows-info-replay?' + new URLSearchParams(replayQuery),
      '/fengshows-info.flv?live=1&utc=' + begin / 1000 + '&lutc=' + now / 1000,
      '/fengshows-info.flv?start=' + begin + '&end=' + stop,
      '/fengshows-info-replay?playbackbegin=20261213220000',
    ]) {
      const { calls, fetchImpl } = replayApi()
      module.resolve = (id, ctx) => original(id, { ...ctx, fetchImpl, now, config:{token} })
      const result = await channel(path, 'other', 'another-token')
      assert.equal(result.playURL, replayUrl, result.desc)
      assert.equal(result.streamType, 'hls')
      assert.equal(result.proxyHls, true)
      const auth = calls.find(c => c.url.pathname.endsWith('/auth-url'))
      assert.deepEqual(Object.fromEntries(auth.url.searchParams), {
        live_id: CHANNELS[0].id, live_qa: token ? 'fhd' : 'hd', play_type:'replay', ps_time:begin.toString(16), pe_time:stop.toString(16),
      })
      assert.equal(calls.at(-1).url.href, replayUrl)
      assert.ok(calls.slice(0,-1).every(c => c.url.href.startsWith('https://m.fengshows.com/api/v3/')))
      for (const { url, options } of calls) {
        assert.ok(['manual','error'].includes(options.redirect))
        // Token 只发给频道详情和取址两个账号接口；节目单和回看清单、分片都不带
        const account = url.pathname.includes('/resource/live/') || url.pathname.endsWith('/auth-url')
        assert.equal(options.headers?.token, account && token ? token : undefined, url.pathname)
        assert.doesNotMatch(JSON.stringify({ ...(options.headers || {}), token: undefined }), /token|cookie/i)
      }
      const local = toProxyManifest(inlineResolvedManifest(result), 'fengshows-info-replay', undefined, result.upstreamHeaders)
      assert.doesNotMatch(local, /https?:|txSecret|private-test-token/)
      const segments = local.split('\n').filter(l => l.endsWith('.ts'))
      assert.equal(segments.length, 30)
      const last = lookup(segments.at(-1).split('.')[0])
      assert.equal(last.url, 'http://timelive.fengshows.cn/record/29.ts?timeshift=1')
      assert.deepEqual(last.upstreamHeaders(last.url), {})
      assert.throws(() => last.upstreamHeaders('http://example.com/redirect.ts'))
    }
  } finally { module.resolve = original }
})

test('回看 Token 被拒（10005）记为失效、本次改走游客 480p，之后不再带它', async () => {
  resetTokenState()
  const config = {token:'private-test-token'}
  const run = async () => {
    const { calls, fetchImpl } = replayApi()
    const reject = async (raw, options) => {
      const url = new URL(raw)
      if (url.pathname.endsWith('/auth-url') && options.headers?.token) {
        calls.push({ url, options })
        return Response.json({ status:'10005', message:'賬號已過期，請重新登錄' })
      }
      return fetchImpl(raw, options)
    }
    const result = await resolveChannel(ref, {query:replayQuery, now, config, fetchImpl:reject})
    return { result, tickets: calls.filter(c => c.url.pathname.endsWith('/auth-url'))
      .map(c => [c.url.searchParams.get('live_qa'), c.options.headers?.token]) }
  }
  const first = await run()
  assert.equal(first.result.url, replayUrl, first.result.desc)
  assert.equal(first.result.quality, 'hd')
  assert.deepEqual(first.tickets, [['fhd','private-test-token'],['hd',undefined]])
  assert.equal(credentialRejected(config), TOKEN_REJECTED_NOTICE)
  const second = await run()
  assert.equal(second.result.url, replayUrl)
  assert.deepEqual(second.tickets, [['hd',undefined]])
  resetTokenState()
})

test('过期、非法、未展开或缺失的回看参数不会触发直播或远程请求', async () => {
  for (const query of [{}, {playbackbegin:'20261212215959'}, {playbackbegin:'20261215235959'},
    {playbackbegin:'20261213226000'}, {playbackbegin:'${(b)yyyyMMddHHmmss}'},
    {utc:begin/1000,utcend:'bad'}, {...replayQuery,playbackend:replayQuery.playbackbegin}, {utc:'oops'}, {utc:begin/1000,utcend:begin/1000}]) {
    const api = replayApi()
    const result = await resolveChannel('fengshows-info-replay', { now: begin + 48 * 3600000, query, fetchImpl:api.fetchImpl })
    assert.equal(result.status, 404, JSON.stringify(query))
    assert.equal(api.calls.length, 0)
  }
  const live = mockApi()
  assert.equal((await resolveChannel(ref,{query:{live:'1'},fetchImpl:live.fetchImpl})).url, signed)
})

test('回看拒绝越界媒体、伪直播、错误时间、未授权节目和过期录像；不泄露签名或误判登录失效', async () => {
  resetTokenState()
  const config = {token:'private-test-token'}
  for (const [options, status] of [
    [{detail:{region_unauthorized:true}},404], [{detail:{is_replayable:false}},404], [{playable:false},404],
    [{status:404},404], [{ticketStatus:418},502], [{media:signed},502],
    [{media:'http://127.0.0.1/live/timeshift.m3u8'},502],
    [{text:vod.replace('/record/0.ts','http://example.com/0.ts')},502],
    [{text:vod.replace('#EXT-X-ENDLIST','')},502],
    [{text:vod.replace('21:59:58','20:59:58')},502],
    [{text:vod.replace('#EXTM3U','#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://example.com/key"')},502],
  ]) {
    const api = replayApi(options)
    const result = await resolveChannel(ref, {query:replayQuery, now, config, fetchImpl:api.fetchImpl})
    assert.equal(result.status,status,result.desc)
    assert.equal(result.url,'')
    assert.doesNotMatch(JSON.stringify(result),/txSecret|private-test-token/)
    assert.equal(credentialRejected(config),'')
    if (options.ticketStatus) assert.match(result.desc,/回看取址接口 HTTP 418/)
    if (options.media || options.detail || options.playable === false) assert.ok(api.calls.length <= 3)
  }
})

test('官方 XMLTV 补齐滚动 72 小时，往日缓存跨轮复用，到期清理，单日失败不影响其它节目', async () => {
  const { appendModuleEpg } = await import('../utils/moduleEpg.js')
  const { shanghaiDayRange } = await import('../extractors/fengshows/epg.js')
  const { readdirSync } = await import('node:fs')
  const playback = join(dir, 'phoenix.xml')
  const history = join(dir, 'epg-cache', 'fengshows-history')
  const run = async (at, failDay) => {
    const requests = []
    writeFileSync(playback, '')
    const result = await appendModuleEpg(playback, [{ ref, name:CHANNELS[0].name }], new Set(), {
      now: Date.parse(at + '+08:00'),
      fetchImpl: async raw => {
        const day = new URL(raw).searchParams.get('date')
        requests.push(day)
        if (day === failDay) return new Response('', { status:503 })
        const { start } = shanghaiDayRange(day)
        return Response.json([0, 12, 20].map(hour => ({
          event_time: new Date(start + hour * 3600000).toISOString(), title: day + '-' + hour,
        })))
      },
    })
    assert.equal(result.appended, 1)
    return { xml:readFileSync(playback, 'utf8'), requests:requests.sort() }
  }
  const first = await run('2026-12-14T12:00:00', '20261212')
  assert.deepEqual(first.requests, ['20261211','20261212','20261213','20261214','20261215'])
  assert.doesNotMatch(first.xml, /20261211-0|20261212-/)
  assert.match(first.xml, /20261211-12/)
  assert.match(first.xml, /20261215-20/)
  const second = await run('2026-12-14T13:00:00')
  assert.deepEqual(second.requests, ['20261212','20261214','20261215'])
  assert.doesNotMatch(second.xml, /20261211-12/)
  assert.match(second.xml, /20261211-20/)
  assert.match(second.xml, /20261212-12/)
  const third = await run('2026-12-15T00:01:00')
  assert.deepEqual(third.requests, ['20261214','20261215','20261216'])
  assert.deepEqual(readdirSync(history).sort(), ['20261212.json','20261213.json','20261214.json'])
})

test('回看跨上海零点核对次日节目，不可回看时不申请签名', async () => {
  const api = replayApi()
  const days = []
  const fetchImpl = async (url, opts) => {
    const day = new URL(url).searchParams.get('date')
    if (!day) return api.fetchImpl(url, opts)
    days.push(day)
    return Response.json([{
      title:'晚间新闻', event_time:day === '20261213' ? '2026-12-13T15:30:00Z' : '2026-12-13T16:00:00Z',
      is_replayable:day === '20261213',
    }])
  }
  const query = {playbackbegin:'20261213235900',playbackend:'20261214000100'}
  const result = await resolveChannel(ref,{now,query,fetchImpl})
  assert.equal(result.status,404)
  assert.deepEqual(days,['20261213','20261214'])
  assert.equal(api.calls.some(c=>c.url.pathname.endsWith('/auth-url')),false)
})
