// #272：只自动加入核对过正片和标题的房间。YY 的「综合」还包括聊天等非影视内容。
const films = new Map([
  ['1355652820', '武林外传'],
  ['1354931580', '正阳门下'],
])
const roomPattern = /^([1-9]\d{0,9})(?:\/([1-9]\d{0,9}))?\/?$/

function parseRoom(value) {
  let path = value
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value)
    if (!['yy.com', 'www.yy.com'].includes(url.hostname) || url.username || url.password || url.port) return
    path = url.pathname.slice(1)
  }
  const match = roomPattern.exec(path)
  if (!match) return
  const [, sid, ssid] = match
  return ssid && sid !== ssid ? sid + '/' + ssid : sid
}

export function roomList(config, warnings = []) {
  const rooms = new Map()
  for (const [index, raw] of String(config.rooms || '').split('\n').entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    let room
    try { room = parseRoom(line) } catch { /* 无效网址 */ }
    if (room) rooms.set(room, { room })
    else warnings.push('第 ' + (index + 1) + ' 行的 YY 房间号或地址无效')
  }
  if (config.films !== false) {
    for (const [room, title] of films) if (!rooms.has(room)) rooms.set(room, { room, title })
  }
  return [...rooms.values()]
}

function clean(value) {
  return value.replace(/[\x00-\x1f\x7f"$\u2028\u2029]/g, ' ').replace(/,/g, '，').trim().slice(0, 80)
}

// 只读公开房间页上的字符串字段，不执行网页代码。短号和长号按实际主、子频道去重。
export function parsePage(html, entry) {
  const info = html.match(/\bvar\s+pageInfo\s*=\s*\{([\s\S]*?)<\/script>/)?.[1] || ''
  const sid = info.match(/\bsid\s*:\s*"(\d{1,10})"/)?.[1]
  const ssid = info.match(/\bssid\s*:\s*"(\d{1,10})"/)?.[1]
  const short = info.match(/\bshortSid\s*:\s*"(\d{1,10})"/)?.[1]
  const [main, sub] = entry.room.split('/')
  if (!sid || !ssid || (main !== sid && main !== short) || (sub && sub !== ssid)) throw Error('未找到对应的 YY 频道')
  const encoded = info.match(/\broomName\s*:\s*decodeURIComponent\("([^"]*)"\)/)?.[1]
  const title = clean(decodeURIComponent(encoded || ''))
  if (entry.title && (title !== entry.title || sid !== entry.room || ssid !== sid)) return null
  const nick = clean(info.match(/\bnick\s*:\s*"([^"]*)"/)?.[1] || '')
  return { sid, ssid, name: title || nick || 'YY ' + entry.room }
}

export function roomUrl(entry) {
  return 'https://www.yy.com/' + entry.room
}

export async function catalog(config, { fetchImpl = fetch, timeoutMs = 10000, isEnabled } = {}) {
  const warnings = []
  const entries = roomList(config, warnings)
  let next = 0
  const rows = []
  let failures = 0
  async function worker() {
    while (next < entries.length && isEnabled?.() !== false) {
      const index = next++
      const entry = entries[index]
      try {
        const res = await fetchImpl(roomUrl(entry), { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
        if (!res.ok) throw Error('HTTP ' + res.status)
        const room = parsePage(await res.text(), entry)
        if (room) rows[index] = { ...room, entry }
      } catch {
        failures++
        warnings.push('无法读取 YY 房间 ' + entry.room + '，请检查房间号或稍后刷新')
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, entries.length) }, worker))
  if (failures && failures === entries.length) throw Error(warnings.at(-1))
  const seen = new Set()
  const picked = []
  for (const row of rows) {
    if (!row) continue
    const key = row.sid + '/' + row.ssid
    if (seen.has(key)) continue
    seen.add(key)
    picked.push(row)
  }
  // #277：没起名的房间网页上都叫「YY用户」。同组同名的频道会被播放列表去重和播放器合并成一个，
  // 所以重名时在名字后补上填写的房间号。
  const nameKey = row => row.name.toLowerCase()
  const counts = new Map()
  for (const row of picked) counts.set(nameKey(row), (counts.get(nameKey(row)) || 0) + 1)
  const dataList = picked.map(row => ({
    name: counts.get(nameKey(row)) > 1 ? row.name + ' ' + row.entry.room : row.name,
    deferredRef: refFor(row.entry),
    groupTitle: 'YY直播',
    catchup: 'none',
  }))
  return { groups: dataList.length ? [{ name: 'YY直播', dataList }] : [], meta: { warnings, skipped: warnings } }
}

export function refFor(entry) {
  return 'yy-' + entry.room.replace('/', '-') + '.flv'
}
