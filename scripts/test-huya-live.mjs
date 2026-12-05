import assert from 'node:assert/strict'
import huya from '../extractors/huya-live/index.js'
import { parseRoomList, topRoomsOfArea } from '../extractors/huya-live/catalog.js'
import { localRequestHandlerFor, resolverFor } from '../extractors/registry.js'

assert.deepEqual(parseRoomList('333003\nhttps://www.huya.com/333003\n# 注释\nlpl'), ['333003', 'lpl'])
// 「一起看」只收登记过的正片房间；虎牙的房号名单 v5.4.0 下线时删过，缺了它这里会直接抛错
const watchRows = [
  { lProfileRoom: 11342412, sIntroduction: '星爷经典电影', sNick: '主播甲', lTotalCount: 50000, sGameFullName: '一起看' },
  { lProfileRoom: 99999999, sIntroduction: '未登记的放映厅', sNick: '主播乙', lTotalCount: 90000, sGameFullName: '一起看' },
]
const watchPage = `<script>var ALL_LIST_DATA = ${JSON.stringify(watchRows)};</script>`
const watchRooms = await topRoomsOfArea('一起看', 5, { minHeat: 0, fetchImpl: async () => ({ ok: true, text: async () => watchPage }) })
assert.deepEqual(watchRooms.map(room => room.roomId), ['11342412'])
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
