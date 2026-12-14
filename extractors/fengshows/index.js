import { buildGroups, checkToken, claimsRef, credentialRejected, parseToken, resolveChannel } from './api.js'
import { hasReplayQuery } from './replay.js'
import epg from './epg.js'

export default {
  id: 'fengshows',
  name: '凤凰卫视',
  description: '凤凰资讯、凤凰中文、凤凰香港三台归入香港，支持约 72 小时回看（480p，无需登录）。游客直播 480p，普通账号直播 720p，无需付费会员。',
  category: 'account',
  capabilities: { cache: 'disk', resolve: true, epg: true, catchup: true },
  catalogVersion: 2,
  hasReplayQuery,
  streamType: 'flv',
  outputGroupName: '香港',
  defaultRefreshMinutes: 360,
  refreshConfigurable: false,
  refreshDescription: '每 6 小时检查一次凤凰秀 Token，播放时再向官网取址。遇到 HTTP 418 请稍后重试，单凭此错误无法判断 Token 是否过期。',
  helper: 'fengshows-bookmarklet',
  credentialCheck: { refresh: true, playback: true, degrade: 'Token 被拒时三台自动改用游客 480p 继续播' },
  configSchema: [{
    key: 'token', section: '凤凰秀账号（选填）', label: '凤凰秀 Token / Cookie',
    type: 'text', secret: true, env: 'mFengshowsToken', default: '',
    hint: '官网普通账号登录后复制 App.user.token，支持粘贴该值或完整 Cookie。游客 480p，已实测普通账号三台直播和回看均为 720p / 25 帧，无需付费会员。保存后持久保留；过期后三台直播和回看自动改用游客 480p 继续播放，后台会提示重新获取。直播采用 HTTP-FLV。',
  }],
  // 官网直播页的节目表，按官方直播 id 取；与取流链路互不依赖（见 epg.js）
  epg,
  async fetch(config, ctx = {}) {
    parseToken(config?.token || '')
    // 校验结果只做提示，频道照常输出（Token 被拒时播放自动退回游客 480p）；
    // 没查成不下结论，后台沿用上一轮（registry.js）
    const { rejected, warning } = await checkToken(config, ctx)
    return {
      groups: buildGroups(),
      meta: { skipped: [], warnings: warning ? [warning] : [], credentialRejected: warning ? undefined : (rejected || '') },
    }
  },
  claimsRef,
  credentialRejected,
  resolve: resolveChannel,
}
