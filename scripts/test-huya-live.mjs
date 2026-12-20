import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import huya from '../extractors/huya-live/index.js'
import { HuyaRoomMissingError, fetchRoom, parseRoomList, topRoomsOfArea } from '../extractors/huya-live/catalog.js'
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
// 英文房间短名（issue 297）：房间信息接口只认数字，要先从官网房间页查出数字房间号
{
  const asked = []
  const roomApi = number => ({ ok: true, json: async () => ({ data: {
    profileInfo: { profileRoom: number, nick: '虎牙英雄联盟赛事', avatar180: 'https://huyaimg.msstatic.com/a.jpg' },
    liveData: { introduction: 'LPL 赛事' }, realLiveStatus: 'ON',
  } }) })
  const fetchImpl = async url => {
    const target = new URL(url)
    asked.push(target.host + target.pathname)
    if (target.host === 'www.huya.com') {
      const profileRoom = target.pathname === '/lpl' ? 660000 : 0
      return { ok: true, text: async () => `<script>var TT_PROFILE_INFO = {"nick":"x","host":"lpl","profileRoom":${profileRoom}};</script>` }
    }
    assert.match(target.searchParams.get('roomid'), /^\d+$/, '房间信息接口只能收到数字房间号')
    return roomApi(Number(target.searchParams.get('roomid')))
  }
  assert.equal((await fetchRoom('lpl', { fetchImpl })).roomId, '660000')
  assert.deepEqual(asked, ['www.huya.com/lpl', 'mp.huya.com/cache.php'])
  asked.length = 0
  assert.equal((await fetchRoom('333003', { fetchImpl })).roomId, '333003')
  assert.deepEqual(asked, ['mp.huya.com/cache.php'], '数字房间号不多取官网房间页')
  await assert.rejects(fetchRoom('nosuchroom', { fetchImpl }), HuyaRoomMissingError)
}
assert.equal(resolverFor('huya-333003'), huya)
for (const prefix of ['', '/u/subscription', '/password']) {
  const request = { path: '/huya-333003.m3u8', method: 'GET', accessPrefix: prefix }
  const master = await huya.handleLocalRequest(request)
  assert.equal(master.status, 200)
  assert.ok(master.body.startsWith('#EXTM3U\n'))
  assert.equal(master.body.trim().split('\n').at(-1), prefix + '/huya-media/333003.m3u8')
}
// 标准版订阅的 /relay/huya-<房间>.m3u8 不在本机转封装，交回 app.js 由 resolve（relay.js）取官网清单（issue #269）
for (const path of ['/huya-333003', '/account/token/huya-lpl']) {
  assert.equal(await huya.handleLocalRequest({ path, method: 'GET', relay: true }), null)
}
assert.equal((await huya.handleLocalRequest({ path: '/huya-media/333003.m3u8', method: 'HEAD', relay: true })).status, 200)
for (const path of ['/account/token/huya-lpl', '/huya-media/333003.m3u8']) {
  assert.equal(localRequestHandlerFor(path), huya)
  assert.equal((await huya.handleLocalRequest({ path, method: 'HEAD' })).status, 200)
  assert.equal((await huya.handleLocalRequest({ path, method: 'OPTIONS' })).status, 204)
  assert.equal((await huya.handleLocalRequest({ path, method: 'POST' })).status, 405)
}
const expiredSegment = '/huya-media/333003/00000000-0000-0000-0000-000000000000/seg000000001.ts'
assert.equal((await huya.handleLocalRequest({ path: expiredSegment, method: 'GET' })).status, 404)
assert.equal(huya.claimsLocalPath(expiredSegment.replace('seg000000001.ts', '../live.m3u8')), false)
// 媒体进程已经知道取不到（HS、TX 都拒，或房间未开播）时马上回 503 和原因，不挂着等到播放器超时（issue #269）
const fakeDir = mkdtempSync(join(tmpdir(), 'huya-fake-'))
const fakePython = join(fakeDir, 'python')
writeFileSync(fakePython, "#!/bin/sh\nprintf '房间未开播' > status.txt\nexec sleep 30\n", { mode: 0o755 })
process.env.HUYA_REMUX_PYTHON = fakePython
const asked = Date.now()
const refused = await huya.handleLocalRequest({ path: '/huya-media/test269.m3u8', method: 'GET' })
delete process.env.HUYA_REMUX_PYTHON
assert.equal(refused.status, 503)
assert.equal(refused.body, '虎牙 test269：房间未开播')
assert.ok(Date.now() - asked < 5000, `等了 ${Date.now() - asked} 毫秒才回`)
await huya.shutdown()
rmSync(fakeDir, { recursive: true, force: true })
console.log('虎牙频道引用、鉴权前缀、本地 HLS 路由及取不到流时的 503 检查通过')
