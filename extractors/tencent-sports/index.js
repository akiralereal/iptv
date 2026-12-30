import { matchDay, scheduleData, scheduledTime, videoCandidates } from './catalog.js'
import { createReplayCatalog, createReplayProvider, replayRef } from './replay.js'
import { current, authorize, manifest } from './playback.js'
import { loginStatus, checkLogin, noteLogin, start, poll, cancel, logout, hasLogin, accountVersion, shutdown } from './session.js'

const group = '腾讯体育'
const refPattern = /^txsport-(\d{1,12})-(\d{1,16})$/
const claimsRef = ref => refPattern.test(String(ref)) || replayRef.test(String(ref))
const idleMs = 60000

export function createProvider({ fetchImpl = fetch, grant = authorize, now = Date.now,
  loggedIn = hasLogin, version = accountVersion, onLogin = () => {} } = {}) {
  const entries = new Map()
  let generation = 0, rejectedVersion = null
  function credentialRejected(config = {}) {
    return config.members !== false && loggedIn() && rejectedVersion === version()
      ? '腾讯体育提示登录已失效，请在源管理重新扫码。免费场次仍可播放。' : ''
  }
  async function resolve(ref, config = {}) {
    const match = refPattern.exec(ref)
    if (!match) return { url: '', desc: '腾讯体育赛事编号无效' }
    const mid = match[1] + ':' + match[2]
    const member = config.members !== false && loggedIn()
    const key = [mid, member, version()].join('/')
    const time = now()
    for (const [id, state] of entries) {
      if (!state.pending && time - state.last >= idleMs && time >= state.retry) entries.delete(id)
    }
    let e = entries.get(key)
    if (e?.pending) return e.pending
    if (e?.retry > time) return { url: '', desc: e.message, silent: true }
    if (!e) {
      if (entries.size >= 32) return { url: '', desc: '同时请求的场次过多，请稍后再试' }
      e = { last: 0, retry: 0 }
      entries.set(key, e)
    }
    const epoch = generation, revision = version()
    e.pending = (async () => {
      let stage = '核对赛程'
      try {
        if (!e.event || time - e.checked >= 60000) {
          const event = await current(mid, member, fetchImpl)
          if (e.event?.page !== event.page) e.session = null
          e.event = event
          e.checked = now()
        }
        if (!e.session) {
          stage = '获取官方播放授权'
          e.session = await grant(e.event)
          if (e.event.member && revision === version()) { rejectedVersion = null; onLogin(true) }
        }
        stage = '更新直播清单'
        const result = await manifest(e.session, fetchImpl)
        if (epoch !== generation || revision !== version()) throw Error('登录或配置已更改')
        e.last = now()
        clearTimeout(e.timer)
        e.timer = setTimeout(() => {
          if (!e.pending && entries.get(key) === e) entries.delete(key)
        }, idleMs)
        e.timer.unref()
        return { ...result, desc: e.event.title }
      } catch (err) {
        // Do not let an early click cache a failure across the start of the stream.
        if (err.notStarted) {
          if (entries.get(key) === e) entries.delete(key)
          return { url: '', desc: err.message, status: 503, silent: true }
        }
        if (err.loginRequired && revision === version()) { rejectedVersion = revision; onLogin(false) }
        e.session = e.event = null
        e.retry = now() + 15000
        e.message = err.loginRequired ? credentialRejected(config) : err.status === 403 ? '该场已结束、需要会员权益或不支持独立播放' :
          `腾讯体育${stage}失败，请稍后重试`
        return { url: '', desc: e.message, status: 503 }
      } finally { e.pending = null }
    })()
    return e.pending
  }
  return { resolve, credentialRejected, setLogin(valid) { rejectedVersion = valid ? null : version() }, clear() {
    generation++
    for (const e of entries.values()) clearTimeout(e.timer)
    entries.clear()
  } }
}

const provider = createProvider({ onLogin: noteLogin })
const replayCatalog = createReplayCatalog()
const replays = createReplayProvider()
function clear() { provider.clear(); replays.clear() }
export default {
  id: 'tencent-sports', name: group, category: 'account', defaultEnabled: false,
  description: '按北京时间分为昨天、今天和明天。预告在开播后可直接点播。会员可扫码登录。点播时短暂启动 Chrome，解析后自动关闭。',
  catalogVersion: 5,
  capabilities: { cache: 'disk', resolve: true, epg: false, catchup: false },
  playbackRequiresEnabled: true, resolveBurstGuard: true, relayProxyCompatible: true,
  defaultRefreshMinutes: 2, refreshConfigurable: false,
  refreshDescription: '同步今天和明天的直播预告、在播赛事和近两天的回放。回放优先中文全场，只有分局视频时按局列出。',
  helper: 'tencent-sports-login',
  credentialCheck: { refresh: false, playback: true, degrade: '免费场次仍可播放，会员场次保留并提示重新扫码' },
  credentialRejected: provider.credentialRejected,
  configSchema: [
    { key: 'column', label: '赛事范围', type: 'select', default: 'hot', options: [
      { value: 'hot', label: '腾讯体育热门赛事' }, { value: '100000', label: 'NBA' }] },
    { key: 'members', label: '登录后加入会员直播和回放', type: 'boolean', default: true,
      hint: '点播时按场次和解说版本核对官网授权。仅播放已含在权益内的内容，不会用券或购买。' },
    { key: 'replayToday', label: '今天的回放', type: 'boolean', default: true,
      hint: '关闭回放不影响直播。未登录时仅收录公开回放。部分回放需播放器支持 HEVC。' },
    { key: 'replayYesterday', label: '昨天的回放', type: 'boolean', default: true },
    { key: 'replayOriginal', label: '同时列出英文原声全场', type: 'boolean', default: false },
  ],
  loginFlow: { browserQR: true, start, poll, cancel },
  browserLoginFlow: {
    status: loginStatus,
    async check() {
      const state = await checkLogin()
      if (['verified', 'expired'].includes(state.status)) provider.setLogin(state.authenticated)
      return state
    },
    async close() { const state = await logout(); clear(); return state },
  },
  async fetch(config = {}, ctx = {}) {
    const member = config.members !== false && hasLogin()
    const now = Date.now()
    const fetchImpl = ctx.fetchImpl || fetch
    const schedule = await scheduleData(config, fetchImpl, now)
    const liveByDay = new Map()
    for (const item of videoCandidates(schedule)) {
      if (item.payFlag && !member) continue
      // A live entry without a start time is still available to watch now.
      const day = matchDay(item.start, now) || (item.upcoming ? null : '今天')
      if (!day || (item.upcoming && day === '昨天')) continue
      if (!liveByDay.has(day)) liveByDay.set(day, [])
      const title = [item.event, item.title, item.accessLabel ? '（' + item.accessLabel + '）' : '']
        .filter(Boolean).join(' ').replace(/[\r\n]/g, ' ')
      const prefix = item.upcoming ? '【预告】' + scheduledTime(item.start) + ' ' : '【直播】'
      liveByDay.get(day).push({
        name: prefix + title.replace(/"/g, '＂'),
        deferredRef: 'txsport-' + item.mid.replace(':', '-'), refIdentity: true, relayHls: true,
        catchup: 'none', logo: '', opts: ['network-caching=3000'],
      })
    }
    const catalog = ctx.fetchImpl ? createReplayCatalog() : replayCatalog
    const { groups, warnings } = await catalog(schedule, config, fetchImpl, now, liveByDay)
    return { groups, meta: { skipped: [], warnings } }
  },
  claimsRef,
  resolve(ref, ctx = {}) {
    return (replayRef.test(ref) ? replays : provider).resolve(ref, ctx.config)
  },
  clearResolveCache: clear,
  async shutdown() { clear(); await shutdown() },
}
