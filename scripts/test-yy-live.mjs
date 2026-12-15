import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'iptv-yy-test-'))
process.env.mdataDir = dir
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
const { getModule, resolverFor } = await import('../extractors/registry.js')
const { getExtractorManager } = await import('../utils/extractorManager.js')
const { channel } = await import('../utils/appUtils.js')
const { mediaUrl } = await import('../extractors/yy-live/playback.js')
const { roomList, parsePage } = await import('../extractors/yy-live/catalog.js')
const yy = getModule('yy-live')
const ref = 'yy-1355652820.flv'
const id = '1355652820'
const second = '1354931580'

function html(sid, title, short = sid, ssid = sid) {
  return '<script>var pageInfo = {nick: "示例", sid : "' + sid + '", ssid : "' + ssid +
    '", shortSid : "' + short + '", roomName: decodeURIComponent("' + encodeURIComponent(title) + '")};</script>'
}
const pages = {
  [id]: html(id, '武林外传', '411376'),
  '411376': html(id, '武林外传', '411376'),
  [second]: html(second, '正阳门下'),
}
async function fetchImpl(url) {
  const page = pages[new URL(url).pathname.slice(1)]
  return page ? new Response(page) : new Response('', { status: 404 })
}

test('独立开关、来源分组、关闭时拒绝旧订阅', async () => {
  assert.equal(resolverFor(ref), yy)
  assert.equal(yy.category, 'live')
  assert.equal(yy.defaultEnabled, false)
  const manager = getExtractorManager()
  assert.equal(manager.isModuleEnabled(yy), false)
  assert.equal((await channel('/' + ref)).code, 404)
  manager.setModuleEnabled(yy.id, true)
  manager.updateModuleConfig(yy.id, { films: false, rooms: '411376' })
  assert.equal((await channel('/' + ref)).code, 404)
  manager.setModuleEnabled(yy.id, false)
  assert.equal((await channel('/yy-411376.flv')).code, 404)
})
test('默认轮播只用网页节目名，输出不含 CDN、账号或回看', async () => {
  const { groups } = await yy.fetch({}, { fetchImpl })
  assert.deepEqual(groups[0].dataList.map(c => [c.name,c.deferredRef,c.catchup,c.groupTitle]), [
    ['武林外传',ref,'none','YY直播'],['正阳门下','yy-1354931580.flv','none','YY直播'],
  ])
  assert.doesNotMatch(JSON.stringify(groups), /https?:|secret|cookie|token/i)
})
test('手填优先、别名去重、识别双层频道地址与注释', async () => {
  const rooms = '# 影视\nhttps://www.yy.com/411376?from=test\n411376\nhttps://yy.com/1355652820/1355652820'
  const { groups } = await yy.fetch({ rooms }, { fetchImpl })
  assert.deepEqual(groups[0].dataList.map(c=>c.deferredRef), ['yy-411376.flv','yy-1354931580.flv'])
  assert.equal(roomList({ films:false, rooms:'https://www.yy.com/100/200?x=3' })[0].room, '100/200')
  assert.equal(yy.claimsRef('yy-100-200.flv'), true)
  assert.deepEqual((await yy.fetch({ films:false }, {fetchImpl})).groups, [])
})
test('自动房间改播即移除，手填仍跟随新标题，控制字符和占位符不进入订阅', async () => {
  const changed = async () => new Response(html(id, '武林外传解说,\r\n"$' + '{replace}'))
  const auto = await yy.fetch({}, { fetchImpl:changed })
  assert.deepEqual(auto.groups, [])
  const manual = await yy.fetch({films:false, rooms:id}, {fetchImpl:changed})
  assert.match(manual.groups[0].dataList[0].name, /^武林外传解说，/)
  assert.doesNotMatch(manual.groups[0].dataList[0].name, /[\n\r",$]/)
  assert.throws(()=>parsePage(pages[id], {room:'789'}))
  assert.throws(()=>parsePage(pages[id], {room:id+'/45'}))
})
test('同名房间补房间号，不重名的不改（#277）', async () => {
  const unnamed = sid => '<script>var pageInfo = {nick: "YY用户", sid : "' + sid + '", ssid : "' + sid +
    '", shortSid : "' + sid + '", roomName: decodeURIComponent("YY%E7%94%A8%E6%88%B7")};</script>'
  const named = { ...pages, '1382851591': unnamed('1382851591'), '1382735624': unnamed('1382735624') }
  const fetchNamed = async url => {
    const page = named[new URL(url).pathname.slice(1)]
    return page ? new Response(page) : new Response('', { status: 404 })
  }
  const { groups } = await yy.fetch({ films: false, rooms: '1382851591\nhttps://www.yy.com/1382735624\n' + second }, { fetchImpl: fetchNamed })
  assert.deepEqual(groups[0].dataList.map(c => c.name), ['YY用户 1382851591', 'YY用户 1382735624', '正阳门下'])
})
test('无效域名、账号和超长编号不会触发浏览器或发出请求', async () => {
  const rooms = 'https://yy.com.invalid/12\nhttps://user@www.yy.com/22\nhttp://127.0.0.1/99\n12345678901'
  const {groups,meta} = await yy.fetch({films:false,rooms}, {fetchImpl:assert.fail})
  assert.equal(meta.warnings.length,4)
  assert.deepEqual(groups,[])
  for (const invalid of ['yy-99', 'yy-00.flv','yy-44.flv?x','yy-11/3.flv','yy-12345678901.flv']) assert.ok(!yy.claimsRef(invalid))
  assert.equal((await yy.resolve('yy-999.flv',{open:assert.fail})).status,404)
})
test('部分网页失败时保留其他房间并告警，全失败时让管理器保留缓存',async()=>{
  const result=await yy.fetch({rooms:'8989'},{fetchImpl})
  assert.equal(result.groups[0].dataList.length,2)
  assert.equal(result.meta.warnings.length,1)
  await assert.rejects(yy.fetch({rooms:'8989',films:false},{fetchImpl}), /8989/)
})
test('播放和跳转只接受对应房间的官方 HTTPS FLV',()=>{
  const room={sid:id,ssid:id}
  const url='https://ks-flv-web.yy.com/live/15013_xv_'+id+'_'+id+'_0_0_0.flv?test=1'
  assert.equal(mediaUrl(url,room),url)
  for (const wrong of ['http://','https://user@','https://127.0.0.1/']) assert.throws(()=>mediaUrl(url.replace('https://',wrong),room))
  for (const wrong of ['yy.com.invalid','yy.com:8443','outside.example']) assert.throws(()=>mediaUrl(url.replace('yy.com',wrong),room))
  assert.throws(()=>mediaUrl(url.replace(id,second),room))
  assert.throws(()=>mediaUrl(url.replace('.flv','.m3u8'),room))
})
test('同时请求只打开一次官网，重连取新流，错误隐藏上游参数',async()=>{
  let count=0
  const open=async()=>({url:String(++count)})
  const results=await Promise.all([yy.resolve(ref,{open}),yy.resolve(ref,{open})])
  assert.deepEqual(results.map(r=>r.url),['1','1'])
  assert.equal((await yy.resolve(ref,{open})).url,'2')
  const failure=await yy.resolve(ref,{open:()=>{throw Error('secret=private')}})
  assert.equal(failure.status,502)
  assert.doesNotMatch(failure.desc,/secret|private/)
})
