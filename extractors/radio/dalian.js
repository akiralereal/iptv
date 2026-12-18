import { createMediaSession } from '../dalian/auth.js'

export async function dalianRadioCatalog(fetchImpl = fetch) {
  const options = { fetchImpl, timeoutMs: 12000 }
  const payload = await createMediaSession().get('channels', { type: '2' }, options)
  if (Number(payload.status) !== 0) throw Error('大连云广播目录暂不可用')
  const urls = new Map()
  for (const row of payload.data.channels) {
    if (Number(row.siteID) !== 1 || Number(row.type) !== 2 || !row.liveUrl) continue
    const media = new URL(row.liveUrl)
    if (['http:', 'https:'].includes(media.protocol) && media.host === 'livepull.dlrm.cn' && !media.username && !media.password) {
      urls.set(String(row.id), media.href)
    }
  }
  return urls
}
