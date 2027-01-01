import { buildChannels, claimsRef, resolveChannel } from './api.js'
import epg from './epg.js'

export default {
  id: 'chengdu',
  name: '成都',
  description: '成都五套电视、蓉城先锋及 17 路区县频道，共 23 路；免登录，播放时获取官方签名地址。主频道由本机转发，区县由本机给清单、播放器直连视频。',
  capabilities: { cache: 'disk', resolve: true, epg: true, catchup: false },
  // 官方只有 https，本机不再 302 跳过去（播放器不跟 http 跳 https，见 api.js playRoute）。兼容版沿用
  // 同一套路由；全代理版区县也改由本机转发（分片不绑 IP，服务器取没问题）
  compatRelay: true,
  relayProxyCompatible: true,
  // 3：2027-01-01 移除影视文艺，公共更名为文旅体育，保留原频道引用
  catalogVersion: 3,
  outputGroupName: '四川',
  defaultRefreshMinutes: 1440,
  refreshConfigurable: false,
  refreshDescription: '自动刷新只更新固定频道表，不检测能否播放。播放时从看度获取签名。主频道优先高清，由本机转发清单和视频，区县只转发清单。',
  configSchema: [],
  epg,

  async fetch() {
    return {
      groups: [{ name: '四川', dataList: buildChannels() }],
      meta: { skipped: [], warnings: [] },
    }
  },
  claimsRef,
  resolve: resolveChannel,
}
