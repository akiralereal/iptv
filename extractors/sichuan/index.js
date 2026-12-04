/** 四川广播电视台：本人官网登录后动态换签并全代理官方 HLS。 */
import {
  buildChannels,
  buildLiveChannels,
  checkToken,
  claimsRef,
  clearCache,
  fetchChannelList,
  fetchLiveEvents,
  fetchProxyMedia,
  parseCredential,
  resolveChannel,
} from './api.js'

export default {
  id: 'sichuan',
  name: '四川',
  description: '四川广电官网 9 个电视频道与当前公开活动直播；活动有则显示、无则隐藏，电视台需关联本人官网登录 Token。',
  category: 'account',
  capabilities: { cache: 'disk', resolve: true, epg: false, catchup: false },
  outputGroupName: '四川',
  channelHlsMode: 'proxy',
  defaultRefreshMinutes: 5,
  refreshConfigurable: false,
  refreshDescription: '自动管理：每 5 分钟发现公开活动并检查 Token 是否仍被官网认可；电视台播放签名按官网给的有效期提前换新，清单、密钥和分片全代理并逐跳加签。',
  helper: 'sichuan-token',
  helperSection: '四川官网登录',

  configSchema: [{
    key: 'accessToken',
    section: '四川官网登录',
    label: '四川广电 access_token',
    type: 'text',
    secret: true,
    env: 'mSichuanAccessToken',
    default: '',
    hint: '支持粘贴裸 access_token、Bearer 值或完整 scgc_userAccountInfo JSON。凭据只保存在服务端配置中，不写入播放列表，也不会发送给媒体 CDN。',
  }],

  credentialCheck: { refresh: true, playback: false, degrade: '9 个电视台照留但播不了（官网没有游客版），活动直播不受影响' },

  async fetch(config, ctx = {}) {
    const accessToken = parseCredential(config?.accessToken)
    const warnings = []
    let credentialRejected = ''
    let rows = []
    let liveRows = []
    if (!accessToken) warnings.push('尚未配置四川官网登录 Token，9 个电视频道暂不加入；公开活动直播不受影响')
    else {
      const options = { timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl, now: ctx.now, retryDelayMs: ctx.retryDelayMs }
      try {
        rows = await fetchChannelList(options)
      } catch (error) {
        warnings.push(error?.message || String(error))
      }
      // 校验结果只做提示，不增删播放列表里的频道
      const check = await checkToken(rows, accessToken, options)
      if (check.warning) warnings.push(check.warning)
      // 没查成（换签超时、502，或频道列表没取到、无从换签）不下结论，后台沿用上一轮（registry.js）
      credentialRejected = check.rejected || (check.warning || !rows.length ? undefined : '')
    }
    try {
      liveRows = await fetchLiveEvents({ timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl })
    } catch (error) {
      warnings.push(`四川活动直播发现失败：${error?.message || String(error)}`)
    }
    const dataList = [...buildChannels(rows), ...buildLiveChannels(liveRows)]
    return {
      groups: dataList.length ? [{ name: '四川', dataList }] : [],
      meta: { skipped: [], warnings, credentialRejected },
    }
  },

  claimsRef,
  resolve: resolveChannel,
  fetchProxyMedia,
  clearResolveCache: clearCache,
}
