const schedule = 'https://sports.qq.com/kbsweb/index.htm'
const midPattern = /^\d{1,12}:\d{1,16}$/
const game = mid => `https://sports.qq.com/kbsweb/game.htm?mid=${mid}`
// 腾讯体育的VIP、用券及 SVIP 场次均须再核对播放器是否已授予完整权益。
export function acceptsAccess(item, member) {
  return member ? item.isPay === '1' && ['10', '11', '13'].includes(item.iconType)
    : item.isPay === '0' && item.iconType === '0'
}

function scheduleRows(data) {
  if (data?.code !== 0 || !data.data || typeof data.data !== 'object' ||
      !Object.values(data.data).every(Array.isArray)) throw new Error('腾讯赛程响应异常')
  return Object.values(data.data).flat()
}

export function scheduledTime(start) {
  return typeof start === 'string' && start.match(/^\d{4}-\d\d-\d\d[ T]([01]\d:[0-5]\d|2[0-3]:[0-5]\d)(?::[0-5]\d)?$/)?.[1]
}

export function videoCandidates(data) {
  const matches = new Map()
  for (const row of scheduleRows(data)) {
    if (!midPattern.test(row.mid) || !/^[1-9]\d*$/.test(row.programId) ||
        !/^[1-9]\d*$/.test(row.liveId) || String(row.liveType) !== '3') continue
    const state = String(row.livePeriod)
    const upcoming = state === '0' && String(row.matchPeriod) === '0' && !!scheduledTime(row.startTime)
    if (!upcoming && (state !== '1' || !['0', '1'].includes(String(row.matchPeriod)))) continue
    if (upcoming && matches.has(row.mid)) continue
    if (!acceptsAccess(row, row.isPay === '1')) continue
    matches.set(row.mid, {
      mid: row.mid, start: row.startTime, event: row.matchDesc, upcoming,
      title: [row.leftName, row.rightName].filter(Boolean).join(' vs ') || row.title,
      payFlag: row.isPay === '1',
      accessLabel: ({ 10: 'VIP', 11: '会员', 13: 'SVIP' })[row.iconType] || '',
      programId: row.programId, liveId: row.liveId, officialPage: game(row.mid)
    })
  }
  return [...matches.values()].sort((a, b) => Number(a.upcoming) - Number(b.upcoming) ||
    String(a.start).localeCompare(String(b.start)))
}

// Tencent schedule timestamps use Beijing time, including games that run past midnight.
export function matchDay(start, now) {
  const day = typeof start === 'string' ? start.slice(0, 10) : ''
  if (day === chinaDay(now, 0)) return '今天'
  if (day === chinaDay(now, -1)) return '昨天'
  if (day === chinaDay(now, 1)) return '明天'
}

function chinaDay(now, offset) {
  return new Date(now + (8 + offset * 24) * 3600000).toISOString().slice(0, 10)
}

export function replayEvents(data, now, config) {
  const result = new Map()
  for (const row of scheduleRows(data)) {
    if (!midPattern.test(row.mid) || row.matchPeriod !== '2' || row.livePeriod !== '2' ||
        row.ifHasPlayback !== '1' || typeof row.startTime !== 'string') continue
    const day = matchDay(row.startTime, now)
    if (!day || day === '明天' || (day === '今天' ? config.replayToday : config.replayYesterday) === false) continue
    result.set(row.mid, { mid: row.mid, day, start: row.startTime, event: row.matchDesc })
  }
  return [...result.values()].sort((a, b) => b.start.localeCompare(a.start))
}

export async function scheduleData(config, fetchImpl, now) {
  const column = config.column === '100000' ? '100000' : 'hot'
  const url = new URL('https://matchweb.sports.qq.com/matchUnion/list')
  // Include yesterday for events still live across midnight in China.
  url.search = new URLSearchParams({ columnId: column, startTime: chinaDay(now, -1), endTime: chinaDay(now, 1) })
  const res = await fetchImpl(url, { headers: { referer: schedule }, signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`赛程 HTTP ${res.status}`)
  return res.json()
}
