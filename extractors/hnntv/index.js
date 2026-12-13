/** 海南网络广播电视台：定时同步七套频道，播放时换取短效签名 HLS。 */
import { buildChannels, clearCache, fetchChannelList, primeChannelCache, resolveChannel } from './api.js'
import epg from './epg.js'

export default {
  id: 'hnntv',
  name: '海南',
  description: '海南卫视、三沙卫视及五个地面频道官方直播。播放时自动换取短效签名地址。',
  // catchup: false —— 只做直播：官方直播地址不认回看时间参数（带上也照回直播），频道逐条标 catchup:'none'，不继承订阅头的回看声明
  capabilities: { cache: 'disk', resolve: true, epg: true, catchup: false },
  // 标准版 302 到换成 http 的官方地址（见 api.js playerUrl）。兼容版由本机取清单直出，全代理版连分片也转发：
  // CDN 不看来源头，签名不绑取清单的 IP（2026-12-13 大陆四个不同运营商的探针取本机拿到的分片都是 200）
  compatRelay: true,
  relayProxyCompatible: true,
  outputGroupName: '海南',
  defaultRefreshMinutes: 240,
  refreshConfigurable: false,
  refreshDescription: '自动管理：频道列表每 240 分钟刷新；播放时按频道换取签名地址，最多复用 90 分钟。',

  configSchema: [],
  // 官网节目单，按频道表里的 id 取今天；与取流链路互不依赖（见 epg.js）
  epg,

  async fetch(_config, ctx = {}) {
    // 不传 ctx.timeoutMs（通用 10 秒）：这个接口常要 12～13 秒，等 CHANNEL_LIST_TIMEOUT_MS（见 api.js）
    const rows = await fetchChannelList({ fetchImpl: ctx.fetchImpl })
    primeChannelCache(rows, ctx.now ?? Date.now())
    const channels = buildChannels(rows)
    if (!channels.length) throw new Error('海南网台接口成功，但没有找到七套正式电视频道（官网可能已改版）')
    return { groups: [{ name: '海南电视台', dataList: channels }], meta: { skipped: [], warnings: [] } }
  },

  claimsRef: ref => /^hnntv-\d{1,3}$/.test(String(ref || '')),
  resolve: resolveChannel,
  clearResolveCache: clearCache,
}
