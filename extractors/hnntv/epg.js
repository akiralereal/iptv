/**
 * 海南网台官方节目单。
 *
 * 官网直播页的节目单取自 www.hnntv.cn/mi4-web/tv/get_menu_list_by_date?chanel_id=<id>&date=YYYY-MM-DD&days=1&wbId=1
 *（2026-12-19 官网改版后的接口，原 /api/schedule/byDay 已 404）：不用登录、不带签名，chanel_id 仍是
 * 原来那套频道编号（channels.js 里的 id）。七套电视都有节目单。
 *
 * 一次回一天：{ code: 0, data: { date, list: [...] } }，今天、明天、往前几天都给；days 传大也只回一天。
 * 没有的日期、不存在的频道回空 list。每条只有钟点（start_hhmiss / end_hhmiss，北京时间），日期取 data.date；
 * 平台在零点把跨日节目切成两段，当天最后一条止于 23:59:59。
 *
 * 和取流链路没有任何共享状态：只用 channels.js 里的频道表和调用方注入的 fetch，
 * 不 import 项目里的其它模块——两个文件拿出去就能单独产出节目单。
 */
import { CHANNELS } from './channels.js'

export const EPG_API = 'https://www.hnntv.cn/mi4-web/tv/get_menu_list_by_date'
// 一天一份实测 7–16 KB
const MAX_BYTES = 1024 * 1024
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/

/** 「2026-09-25 19:00:00」按北京时间换成毫秒时间戳，与运行机器的时区无关；格式不对返回 NaN。 */
export function parseShanghaiTime(text) {
  const match = DATETIME.exec(String(text ?? '').trim())
  if (!match) return NaN
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  const utc = Date.UTC(year, month - 1, day, hour, minute, second)
  const d = new Date(utc)
  // Date.UTC 会把 09-31、24:00 悄悄进位成别的时刻，这里直接拒掉
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day
    || d.getUTCHours() !== hour || d.getUTCMinutes() !== minute || d.getUTCSeconds() !== second) return NaN
  return utc - SHANGHAI_OFFSET_MS
}

/** 从一天的返回里读出那一天（YYYYMMDD）的节目，按开始时间升序；接口回的不是这一天或当天没排就是空数组。 */
export function pickDay(payload, day) {
  const data = payload?.data
  if (Number(payload?.code) !== 0 || !data || !Array.isArray(data.list)) {
    throw new Error(`海南网台节目单返回异常：${Number(payload?.code) !== 0 && payload?.msg || '结构不符合预期'}`)
  }
  const date = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`
  if (data.date !== date) return []
  const programmes = []
  for (const item of data.list) {
    const title = String(item?.menu_name || item?.main_name || '').trim()
    const start = parseShanghaiTime(`${date} ${item?.start_hhmiss}`)
    const stop = parseShanghaiTime(`${date} ${item?.end_hhmiss}`)
    if (title && start < stop) programmes.push({ title, start, stop })
  }
  // 有条目却一条都读不出来，多半是时间格式改了；抛出去比悄悄当成「当天没发」好查
  if (data.list.length && !programmes.length) throw new Error('海南网台节目单时间格式异常')
  return programmes.sort((a, b) => a.start - b.start)
}

async function discard(response) {
  response.body?.destroy?.()
  await response.body?.cancel?.().catch(() => {})
}

async function readText(response) {
  if (Number(response.headers?.get?.('content-length')) > MAX_BYTES) {
    await discard(response)
    throw new Error('海南网台节目单响应过大')
  }
  if (!response.body) return ''
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    // 在循环里抛出会让迭代器收尾、取消剩下的下载
    if (total > MAX_BYTES) throw new Error('海南网台节目单响应过大')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

export default {
  id: 'hnntv',
  // 今天和明天各取一次
  days: 2,

  /** 本模块哪些频道出节目单：频道 ref、显示名 → 节目单接口的 chanel_id。 */
  channels() {
    return CHANNELS.map(channel => ({ ref: `hnntv-${channel.id}`, name: channel.name, key: channel.id }))
  },

  /** 取一个频道某一天（上海日期 YYYYMMDD）的节目，按开始时间升序。 */
  async programmes(key, day, { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
    if (!/^\d{1,6}$/.test(String(key)) || !/^\d{8}$/.test(String(day))) {
      throw new Error('海南网台节目单参数非法')
    }
    day = String(day)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(`${EPG_API}?chanel_id=${key}&date=${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}&days=1&wbId=1`, {
        headers: { Accept: 'application/json', Referer: 'https://www.hnntv.cn/lives.html' },
        redirect: 'manual',
        signal: controller.signal,
      })
      if (!response.ok) {
        await discard(response)
        throw new Error(`海南网台节目单 HTTP ${response.status}`)
      }
      let payload
      try {
        payload = JSON.parse(await readText(response))
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error('海南网台节目单不是 JSON')
        throw error
      }
      return pickDay(payload, String(day))
    } finally {
      clearTimeout(timer)
    }
  },
}
