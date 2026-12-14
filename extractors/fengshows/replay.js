import { normalizeCatchupParams } from '../../utils/channelCatchup.js'
import { parseXmltvTime, xmltvTime } from '../../utils/epgXmltv.js'
import { MAX_ENTRIES as maxProxySegments } from '../../utils/hlsProxy.js'
import { REPLAY_DAYS } from './channels.js'
import epg from './epg.js'

const HOUR = 3600000
const timeKeys = ['playbackbegin', 'playbackend', 'utc', 'lutc', 'utcend', 'start', 'end']
export const hasReplayQuery = query => timeKeys.some(key => Object.hasOwn(query || {}, key))

export class ReplayError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

// 北京时间的年月日必须能原样换回来，拒绝 Date.UTC 自动进位的非法日期。
function parseStamp(value) {
  if (!/^\d{14}$/.test(value)) return NaN
  const stamp = value + ' +0800'
  const ms = parseXmltvTime(stamp)
  return xmltvTime(ms) === stamp ? ms : NaN
}

function replayTimes(query = {}, now) {
  const { entries, dropped } = normalizeCatchupParams(new URLSearchParams(query), now)
  const { playbackbegin, playbackend } = Object.fromEntries(entries)
  const start = parseStamp(playbackbegin)
  // SIPTV 的 lutc 是当前时间，不能把起点到现在的几十小时当作一个节目。
  const explicitEnd = ['playbackend', 'utcend', 'end'].some(k => Object.hasOwn(query, k))
  const end = explicitEnd ? parseStamp(playbackend) : null
  // 公共转换器会对无效的 Unix 结束时间回退到现在。回看不能因此把节目延长到现在。
  const badUnixEnd = ['utcend', 'end'].some(k => Object.hasOwn(query, k) && !/^(?:\d{9,10}|\d{13})$/.test(query[k]))
  if (badUnixEnd || dropped.some(key => timeKeys.includes(key)) || !Number.isFinite(start) || start >= now ||
      (explicitEnd && (!Number.isFinite(end) || end <= start))) {
    throw new ReplayError('凤凰秀回看时间无效', 404)
  }
  if (now - start > REPLAY_DAYS * 24 * HOUR) throw new ReplayError('凤凰秀仅支持最近 72 小时回看', 404)
  return { start, end }
}

// 只接受实际官方时移域名。分片每次请求与重定向都重新校验，不转交登录凭证。
function mediaUrl(raw) {
  const url = new URL(raw)
  if (!['https:', 'http:'].includes(url.protocol) || url.hostname !== 'timelive.fengshows.cn'
      || url.port || url.username || url.password) throw new ReplayError('凤凰秀回看媒体地址异常')
  return url
}

function segmentHeaders(raw) {
  if (!mediaUrl(raw).pathname.endsWith('.ts')) throw new ReplayError('凤凰秀回看分片地址异常')
  return {}
}

async function readReplay(raw, start, end, { fetchImpl = fetch, timeoutMs }) {
  const url = mediaUrl(raw)
  if (!url.pathname.endsWith('/timeshift.m3u8')) throw new ReplayError('凤凰秀未返回回看清单')
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404) throw new ReplayError('凤凰秀该时段暂无回看或已过期', 404)
    throw new ReplayError(`凤凰秀回看清单 HTTP ${response.status}`)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new ReplayError('凤凰秀回看清单过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  // 仅接收完整的 TS 点播清单。签名地址只在服务端使用，不让其它 URI 标签进入播放器。
  if (!text.startsWith('#EXTM3U') || !/^#EXT-X-ENDLIST\s*$/m.test(text) || /URI\s*=/i.test(text)) {
    throw new ReplayError('凤凰秀回看清单格式异常')
  }
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  // 清单只加载一次，超出登记表容量时前面的分片会在播放前被淘汰。
  if (lines.length > maxProxySegments) throw new ReplayError('凤凰秀回看分片过多，请缩短时段')
  const durations = [...text.matchAll(/^#EXTINF:([\d.]+)/gm)].map(m => Number(m[1]))
  const first = Date.parse(text.match(/^#EXT-X-PROGRAM-DATE-TIME:(.+)$/m)?.[1])
  const last = first + durations.reduce((a, b) => a + b, 0) * 1000
  // 实测分片约四秒，节目边缘允许一个目标分片的偏差。
  if (!lines.length || lines.length !== durations.length || !Number.isFinite(last)
      || Math.abs(first - start) > 15000 || Math.abs(last - end) > 15000) {
    throw new ReplayError('凤凰秀未返回所选时段的完整回看')
  }
  for (const line of lines) segmentHeaders(new URL(line, url).href)
  return { url: url.href, manifestText: text, streamType: 'hls', proxyHls: true, upstreamHeaders: segmentHeaders, desc: '' }
}

export async function requestReplay(channel, query, options, api, now = Date.now()) {
  const requested = replayTimes(query, now)
  const { start } = requested
  const detail = await api(`hub/resource/live/${channel.id}`, { platform: 'web' }, options)
  if (detail?.live_type !== 'tv' || detail.available === 0 || detail.region_unauthorized || detail.is_replayable === false) {
    throw new ReplayError('该凤凰卫视频道当前不可回看', 404)
  }
  const schedule = async time => {
    try {
      return await epg.programmes(channel.id, xmltvTime(time).slice(0, 8), options)
    } catch (error) {
      const status = /^凤凰卫视节目单 HTTP (\d{3})$/.exec(error.message)?.[1]
      throw new ReplayError(status ? `凤凰秀回看节目单接口 HTTP ${status}` : '凤凰秀回看节目单获取失败')
    }
  }
  const programmes = await schedule(start)
  const programme = programmes.find(item => item.start <= start && start < item.stop)
  if (!programme || programme.replayable === false) throw new ReplayError('凤凰秀该节目暂无回看', 404)
  const end = Math.min(requested.end ?? programme.stop, now)
  // 跨午夜的显式区间也要核对次日节目。结束恰好在零点时不用请求次日。
  let rows = programmes
  for (let cursor = start; cursor < end;) {
    if (cursor !== start) rows = await schedule(cursor)
    if (!rows.length || rows[0].start > cursor || rows.some(p => p.replayable === false && p.start < end && p.stop > cursor)) {
      throw new ReplayError('凤凰秀该时段包含不可回看的节目', 404)
    }
    cursor = rows.at(-1).stop // 该上海日的次日零点
  }
  // 有 Token 要 fhd（720p），游客只给 hd（480p）。Token 只发给官方取址接口，不随媒体请求发出。
  const quality = options.token ? 'fhd' : 'hd'
  const ticket = await api('hub/live/auth-url', {
    live_id: channel.id, live_qa: quality, play_type: 'replay',
    ps_time: start.toString(16), pe_time: end.toString(16),
  }, options)
  return { ...(await readReplay(ticket?.live_url, start, end, options)), quality }
}
