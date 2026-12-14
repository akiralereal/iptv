import { catalog } from './catalog.js'
import { resolveRoom } from './playback.js'

export default {
  id: 'yy-live',
  name: 'YY 直播',
  category: 'live',
  description: '收录影视轮播，也可手填房间。播放时用 Chromium 打开 YY 游客页，视频由服务器转发，需要支持 HTTP-FLV 的播放器。',
  defaultEnabled: false,
  playbackRequiresEnabled: true,
  resolveBurstGuard: true,
  streamType: 'flv',
  capabilities: { cache: 'disk', resolve: true, epg: false, catchup: false },
  defaultRefreshMinutes: 30,
  minRefreshMinutes: 15,
  maxRefreshMinutes: 120,
  configSchema: [
    {
      key: 'films', type: 'boolean', default: true, label: '一起看 · 影视轮播',
      hint: '自动检查《武林外传》和《正阳门下》两个房间。标题变更后停止自动收录，手填房间不受此限制。',
    },
    {
      key: 'rooms', type: 'text', multiline: true, default: '', label: '手动房间号或直播间地址（每行一个）',
      placeholder: '411376\nhttps://www.yy.com/1354931580',
      hint: '支持短号和长号。手填房间排在前面，名称随 YY 网页标题刷新，播放时检查是否开播。',
    },
  ],
  fetch: catalog,
  claimsRef: ref => /^yy-[1-9]\d{0,9}(?:-[1-9]\d{0,9})?\.flv$/.test(ref),
  resolve: resolveRoom,
}
