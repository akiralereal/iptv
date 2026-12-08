import { createProvider, GROUP_NAME } from './api.js'

const PREFIX = 'websports-'
const claimsRef = ref => /^websports-\d{1,12}$/.test(String(ref || ''))
let defaultProvider = createProvider(), providers = new WeakMap()
function providerFor(ctx) {
  if (typeof ctx.fetchImpl !== 'function') return defaultProvider
  if (!providers.has(ctx.fetchImpl)) providers.set(ctx.fetchImpl, createProvider(ctx))
  return providers.get(ctx.fetchImpl)
}

export default {
  id: 'websports', name: 'WebSports', category: 'live',
  description: '来自第三方赛事网站的足球、篮球等比赛，每场一个频道，未开赛的场次播不了。已打完的不列出：开赛满 100 分钟起每轮查一次线路，连续两次都没在播就去掉，最晚到开赛后 165 分钟（足球）或 180 分钟。入口页只放行大陆和香港网络，部署在其他地区的实例取不到地址。本机只中继清单，视频由播放器直连。',
  // 第三方网站、不是官方来源，不进默认内容，由用户自己打开
  defaultEnabled: false,
  capabilities: { cache: 'disk', resolve: true, epg: false, catchup: false },
  outputGroupName: GROUP_NAME, configSchema: [],
  // 实测的线路 CDN 都不看 Referer 和 UA（10-31 不带请求头或带错误 Referer 都能取清单和分片）：
  // 本机只中继清单，视频由播放器直连，不占服务器带宽。
  relayProxyCompatible: true,
  // 第一次解析要代观众打四五个第三方页面，不能让播放器的批量探测把整张列表扫一遍
  resolveBurstGuard: true,
  defaultRefreshMinutes: 10, refreshConfigurable: false,
  refreshDescription: '自动同步赛事列表；播放时同时查各条线路，选分辨率最高的，断了自动换。',
  async fetch(_config, ctx = {}) {
    const matches = await providerFor(ctx).discover()
    return { groups: [{ name: GROUP_NAME, dataList: matches.map(match => ({
      name: `${match.time} ${match.league} ${match.home} vs ${match.away}`,
      deferredRef: `${PREFIX}${match.id}`, relayHls: true, catchup: 'none',
      // 比赛不是电视频道，按台标规则留空
      logo: '',
      opts: ['network-caching=3000'],
    })) }], meta: { skipped: [], warnings: [] } }
  },
  claimsRef,
  async resolve(ref, ctx = {}) {
    if (!claimsRef(ref)) return { url: '', desc: '未知的赛事引用' }
    try {
      const stream = await providerFor(ctx).resolve(ref.slice(PREFIX.length))
      return { url: stream.url, desc: stream.line, manifestText: stream.text, manifestUrl: stream.manifestUrl }
    } catch (error) { return { url: '', status: 503, desc: error.message } }
  },
  clearResolveCache() { defaultProvider = createProvider(); providers = new WeakMap() },
}
