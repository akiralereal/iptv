import assert from 'node:assert/strict'
import huya from '../extractors/huya-live/index.js'
import { parseRoomList } from '../extractors/huya-live/catalog.js'
import { localRequestHandlerFor, resolverFor } from '../extractors/registry.js'

assert.deepEqual(parseRoomList('333003\nhttps://www.huya.com/333003\n# 注释\nlpl'), ['333003', 'lpl'])
assert.equal(resolverFor('huya-333003'), huya)
for (const prefix of ['', '/u/subscription', '/password']) {
  const request = { path: '/huya-333003.m3u8', method: 'GET', accessPrefix: prefix }
  const master = await huya.handleLocalRequest(request)
  assert.equal(master.status, 200)
  assert.ok(master.body.startsWith('#EXTM3U\n'))
  assert.equal(master.body.trim().split('\n').at(-1), prefix + '/huya-media/333003.m3u8')
}
for (const path of ['/account/token/huya-lpl', '/huya-media/333003.m3u8']) {
  assert.equal(localRequestHandlerFor(path), huya)
  assert.equal((await huya.handleLocalRequest({ path, method: 'HEAD' })).status, 200)
  assert.equal((await huya.handleLocalRequest({ path, method: 'OPTIONS' })).status, 204)
  assert.equal((await huya.handleLocalRequest({ path, method: 'POST' })).status, 405)
}
const expiredSegment = '/huya-media/333003/00000000-0000-0000-0000-000000000000/seg000000001.ts'
assert.equal((await huya.handleLocalRequest({ path: expiredSegment, method: 'GET' })).status, 404)
assert.equal(huya.claimsLocalPath(expiredSegment.replace('seg000000001.ts', '../live.m3u8')), false)
await huya.shutdown()
console.log('虎牙频道引用、鉴权前缀及本地 HLS 路由检查通过')
