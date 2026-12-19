#!/usr/bin/env node
/**
 * 海南网台官方节目单回归测试：按天请求、钟点配日期按北京时间解析、错误路径、
 * 节目单频道与模块实际输出的频道一一对应。全部离线，夹具按 2026-12-19 实测返回裁剪。
 *
 * 运行： node scripts/test-hnntv-epg.mjs
 *       TZ=UTC node scripts/test-hnntv-epg.mjs
 *       TZ=America/Los_Angeles node scripts/test-hnntv-epg.mjs
 */
import assert from 'node:assert/strict'

import hnntvEpg, { EPG_API, parseShanghaiTime, pickDay } from '../extractors/hnntv/epg.js'
import { getModule, resolverFor, validateModule } from '../extractors/registry.js'
import { channelXml, providerProgrammes } from '../utils/epgXmltv.js'

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }
const checkAsync = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }

const shanghai = text => Date.parse(`${text.replace(' ', 'T')}+08:00`)
const json = (body, init) => new Response(JSON.stringify(body), {
  headers: { 'content-type': 'application/json' },
  ...init,
})

// 实测条目的字段；m3u8_url（已播完节目的回看文件）、clickForbid、isLive 节目单用不上
const entry = (date, [menu_id, menu_name, start_hhmiss, end_hhmiss]) => ({
  menu_id, chanel_id: 13, menu_name, main_name: menu_name, start_mmdd: date.slice(5),
  start_hhmi: start_hhmiss.slice(0, 5), start_hhmiss, end_hhmiss, end_hhmi: end_hhmiss.slice(0, 5),
  menu_intro: '', menu_type: 1, clickForbid: 0, isLive: 0,
})
const dayPayload = (date, rows) => ({
  msg: 'success', code: 0,
  data: { date, list: rows.map(row => entry(date, row)), mmdd_date: date.slice(5) },
})

// GET /mi4-web/tv/get_menu_list_by_date?chanel_id=13&date=2026-12-19&days=1&wbId=1（海南卫视），首尾和晚间各留几条
const SCHEDULE_1219 = dayPayload('2026-12-19', [
  [14458, '卫视高尔夫', '00:00:01', '00:20:00'],
  [14459, '凌晨剧场', '00:20:00', '02:35:00'],
  [14471, '天气预报', '18:22:30', '18:30:00'],
  [14472, '海南新闻联播（直播）', '18:30:00', '19:00:00'],
  [14473, '新闻联播', '19:00:00', '19:30:00'],
  [14474, '潮起海之南', '19:30:00', '19:55:00'],
  [14479, '乡村振兴电视夜校', '23:30:00', '23:59:59'],
])
const SCHEDULE_1220 = dayPayload('2026-12-20', [
  [14434, '乡村振兴电视夜校', '00:00:01', '00:10:00'],
  [14457, '纪录中国', '23:20:00', '23:59:59'],
])
// 实测：不存在的频道、非数字 chanel_id、缺 chanel_id、没排的日期都是 200 + 空 list
const EMPTY_DAY = { msg: 'success', code: 0, data: { date: '2026-12-19', list: [], mmdd_date: '12-19' } }
const urlFor = (key, date) => `${EPG_API}?chanel_id=${key}&date=${date}&days=1&wbId=1`
const byDate = async url => {
  const date = new URL(url).searchParams.get('date')
  return json(date === '2026-12-19' ? SCHEDULE_1219 : date === '2026-12-20' ? SCHEDULE_1220
    : { msg: 'success', code: 0, data: { date, list: [], mmdd_date: date.slice(5) } })
}

const clone = value => structuredClone(value)
const serve = body => async () => json(body)

console.log('海南网台节目单测试')

check('「YYYY-MM-DD HH:mm:ss」一律按北京时间解析，非法值返回 NaN', () => {
  assert.equal(parseShanghaiTime('2026-09-25 19:00:00'), Date.parse('2026-09-25T11:00:00Z'))
  assert.equal(parseShanghaiTime('2026-09-25 00:00:01'), Date.parse('2026-09-24T16:00:01Z'))
  assert.equal(parseShanghaiTime(' 2026-09-25 23:59:59 '), Date.parse('2026-09-25T15:59:59Z'))
  for (const bad of ['', null, undefined, '2026-09-25', '2026/09/25 19:00:00', '2026-09-31 19:00:00',
    '2026-09-25 24:00:00', '2026-09-25 19:00', '1790334000', '2026-09-25 19:00:00+08:00']) {
    assert.ok(Number.isNaN(parseShanghaiTime(bad)), String(bad))
  }
})

await checkAsync('按 chanel_id 和日期请求一次，钟点配上当天日期，时间、顺序正确', async () => {
  const calls = []
  const fetchImpl = async (url, options) => { calls.push({ url, options }); return byDate(url) }
  const today = await hnntvEpg.programmes('13', '20261219', { fetchImpl })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, urlFor('13', '2026-12-19'))
  assert.equal(calls[0].options.redirect, 'manual')
  assert.ok(calls[0].options.signal instanceof AbortSignal)
  assert.deepEqual(today.map(item => item.title),
    ['卫视高尔夫', '凌晨剧场', '天气预报', '海南新闻联播（直播）', '新闻联播', '潮起海之南', '乡村振兴电视夜校'])
  const news = today.find(item => item.title === '新闻联播')
  assert.deepEqual(news, { title: '新闻联播', start: shanghai('2026-12-19 19:00:00'), stop: shanghai('2026-12-19 19:30:00') })
  assert.equal(today[0].start, shanghai('2026-12-19 00:00:01'))
  assert.equal(today.at(-1).stop, shanghai('2026-12-19 23:59:59'))
  assert.ok(today.every((item, i) => item.start < item.stop && (i === 0 || today[i - 1].start <= item.start)))

  const tomorrow = await hnntvEpg.programmes('13', '20261220', { fetchImpl })
  assert.equal(calls[1].url, urlFor('13', '2026-12-20'))
  assert.deepEqual(tomorrow.map(item => [item.title, item.start]), [
    ['乡村振兴电视夜校', shanghai('2026-12-20 00:00:01')],
    ['纪录中国', shanghai('2026-12-20 23:20:00')],
  ])
})

check('乱序排好、标题去首尾空白、缺标题退回 main_name、残缺条目跳过', () => {
  const payload = clone(SCHEDULE_1219)
  const rows = payload.data.list
  rows.reverse()
  rows[0].menu_name = '  乡村振兴电视夜校\n'
  rows[1].menu_name = ''
  rows.push({ ...rows[2], menu_id: 2, menu_name: '   ', main_name: '' })
  rows.push({ ...rows[2], menu_id: 3, menu_name: '倒挂', start_hhmiss: '20:00:00', end_hhmiss: '19:00:00' })
  rows.push({ ...rows[2], menu_id: 4, menu_name: '零时长', end_hhmiss: rows[2].start_hhmiss })
  rows.push({ ...rows[2], menu_id: 5, menu_name: '坏时间', start_hhmiss: '19:00' })
  const items = pickDay(payload, '20261219')
  assert.equal(items.length, 7)
  assert.equal(items.at(-1).title, '乡村振兴电视夜校')
  assert.ok(items.some(item => item.title === '潮起海之南'), 'menu_name 为空时用 main_name')
  assert.ok(items.every((item, i) => i === 0 || items[i - 1].start <= item.start))
  assert.ok(!items.some(item => ['倒挂', '零时长', '坏时间', ''].includes(item.title)))
})

await checkAsync('当天没排、不存在的频道、接口回的不是要的那天，返回空数组', async () => {
  assert.deepEqual(await hnntvEpg.programmes('13', '20250101', { fetchImpl: byDate }), [])
  assert.deepEqual(await hnntvEpg.programmes('999', '20261219', { fetchImpl: serve(EMPTY_DAY) }), [])
  assert.deepEqual(pickDay(SCHEDULE_1219, '20261220'), [], '日期对不上不能把别的日子当成这天')
})

await checkAsync('HTTP、跳转、业务码、非 JSON、结构与时间格式异常一律抛出', async () => {
  const today = (fetchImpl, key = '13') => hnntvEpg.programmes(key, '20261219', { fetchImpl })
  // 旧接口 /api/schedule/byDay 2026-12-19 起就是这样回的
  await assert.rejects(today(async () => new Response('<html>404 Not Found</html>', { status: 404 })), /HTTP 404/)
  await assert.rejects(today(async (_url, options) => {
    assert.equal(options.redirect, 'manual')
    return new Response(null, { status: 302, headers: { location: 'https://example.com/' } })
  }), /HTTP 302/)
  await assert.rejects(today(serve({ msg: '参数错误', code: 500 })), /参数错误/)
  await assert.rejects(today(async () => new Response('<html>维护中</html>', { headers: { 'content-type': 'text/html' } })), /不是 JSON/)
  await assert.rejects(today(async () => new Response('')), /不是 JSON/)
  await assert.rejects(today(serve({ msg: 'success', code: 0, list: [] })), /结构不符合预期/)
  await assert.rejects(today(serve({ msg: 'success', code: 0, data: { date: '2026-12-19', list: null } })), /结构不符合预期/)
  // 钟点换成时间戳之类的改版：有条目却一条都读不出来
  const epochTimes = clone(SCHEDULE_1219)
  for (const row of epochTimes.data.list) {
    row.start_hhmiss = String(shanghai(`2026-12-19 ${row.start_hhmiss}`))
    row.end_hhmiss = String(shanghai(`2026-12-19 ${row.end_hhmiss}`))
  }
  await assert.rejects(today(serve(epochTimes)), /时间格式异常/)
  await assert.rejects(today(async () => { throw new TypeError('fetch failed') }), /fetch failed/)
})

await checkAsync('超时中止请求，参数非法时不发请求', async () => {
  const hang = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  await assert.rejects(hnntvEpg.programmes('13', '20261219', { fetchImpl: hang, timeoutMs: 20 }), { name: 'AbortError' })
  const never = async () => { throw new Error('不应请求') }
  for (const [key, date] of [['13&x=1', '20261219'], ['', '20261219'], ['abc', '20261219'], ['13', '2026-12-19'], ['13', '']]) {
    await assert.rejects(hnntvEpg.programmes(key, date, { fetchImpl: never }), /参数非法/)
  }
})

await checkAsync('响应过大：声明长度超限直接拒，流式超限读到上限就取消下载', async () => {
  let cancelled = false
  await assert.rejects(hnntvEpg.programmes('13', '20261219', {
    fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), {
      headers: { 'content-length': String(2 * 1024 * 1024) },
    }),
  }), /响应过大/)
  assert.ok(cancelled, '声明超限时丢弃响应体')

  let pulled = 0
  cancelled = false
  await assert.rejects(hnntvEpg.programmes('13', '20261219', {
    fetchImpl: async () => new Response(new ReadableStream({
      pull(controller) { pulled++; controller.enqueue(new Uint8Array(64 * 1024).fill(0x20)) },
      cancel() { cancelled = true },
    })),
  }), /响应过大/)
  assert.ok(cancelled, '流式超限时取消剩余下载')
  assert.ok(pulled <= 20, `只读到上限附近（读了 ${pulled} 块）`)
})

await checkAsync('节目单频道与模块 fetch() 实际输出一一对应，ref 都能路由回本模块', async () => {
  const module = getModule('hnntv')
  assert.equal(module.epg, hnntvEpg)
  assert.equal(module.capabilities.epg, true)
  assert.doesNotThrow(() => validateModule(module))
  // 频道表固定在 channels.js，fetch() 不发请求
  const output = await module.fetch({}, { fetchImpl: async () => { throw new Error('不应请求') } })
  const emitted = output.groups.flatMap(group => group.dataList)
  const providers = hnntvEpg.channels()
  // 七套电视官网都有节目单（2026-12-19 实测），所以两边应当完全一致
  assert.deepEqual(providers.map(channel => channel.ref), emitted.map(channel => channel.deferredRef))
  for (const channel of providers) {
    const match = emitted.find(item => item.deferredRef === channel.ref)
    assert.equal(channel.name, match.name)
    assert.equal(channel.ref, `hnntv-${channel.key}`, '节目单 chanel_id 就是频道表 id')
    assert.ok(module.claimsRef(channel.ref))
    assert.equal(resolverFor(channel.ref)?.epg, hnntvEpg, 'utils/moduleEpg.js 按 ref 找得到提供者')
  }
  assert.deepEqual(providers.map(channel => channel.key), ['13', '5', '1', '3', '4', '6', '7'])
})

await checkAsync('接入公共件：days=2 取上海今天和明天，写出的 XMLTV 时间是 +0800 本地钟点', async () => {
  const requested = []
  const fetchImpl = async url => { requested.push(url); return byDate(url) }
  // 2026-12-19 00:30（上海）——UTC 还是 18 号
  const items = await providerProgrammes(hnntvEpg, '13', { now: Date.parse('2026-12-18T16:30:00Z'), fetchImpl })
  assert.deepEqual(requested.sort(), [urlFor('13', '2026-12-19'), urlFor('13', '2026-12-20')])
  assert.equal(items.length, 9)
  const xml = channelXml('海南卫视', items)
  assert.match(xml, /<programme channel="海南卫视" start="20261219190000 \+0800" stop="20261219193000 \+0800">\n {8}<title lang="zh">新闻联播<\/title>/)
  assert.match(xml, /start="20261219000001 \+0800" stop="20261219002000 \+0800"/)
  assert.match(xml, /start="20261220232000 \+0800" stop="20261220235959 \+0800"/)
})

console.log(`\n全部通过：${passed} ✅（TZ=${process.env.TZ || '本机'}）`)
