/** 斗鱼直播：按官网分类自动加入热门房间，也支持手动固定房间。 */
import {
  AREA_APIS,
  DEFAULT_MIN_HEAT,
  DEFAULT_QUALITY,
  DOUYU_GROUP,
  DouyuOfflineError,
  QUALITY_OPTIONS,
  clearResolveCache,
  fetchRoom,
  parseRoomList,
  resolveRoom,
  topRoomsOfArea,
} from './api.js'

const CONCURRENCY = 3

async function mapLimit(items, limit, worker) {
  const output = new Array(items.length)
  let cursor = 0
  async function run() {
    while (cursor < items.length) {
      const index = cursor++
      output[index] = await worker(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return output
}

export function parseAreaNames(text) {
  return String(text || '').split('\n').map(value => value.trim()).filter(Boolean)
}

export function mergeRooms(manual, automatic) {
  const seen = new Set()
  const merged = []
  for (const room of [...(manual || []), ...(automatic || [])]) {
    const id = String(room?.roomId || '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    merged.push(room)
  }
  return merged
}

function toChannel(room) {
  return {
    // 未开播的手动房间照样列出，播放时现查
    name: room.offline ? `${room.nick || `斗鱼 ${room.roomId}`} · 未开播` : room.name || `斗鱼 ${room.roomId}`,
    deferredRef: `douyu-${room.roomId}`,
    // 不标 relayHls：播放时 302 到官方主清单，由播放器自己取（issue #260）。斗鱼的华为云
    // CDN 按取主清单的那方分边缘节点，并把子清单写死在那个节点上；本机代取的话，服务器
    // 在移动网、播放器在电信网时，分片也只能去移动节点拉。
    logo: room.logo || '',
    groupTitle: DOUYU_GROUP,
  }
}

export default {
  id: 'douyu-live',
  name: '斗鱼直播',
  description: '按斗鱼官网分类加入热门直播间，也可手动指定房间；匿名播放时即时生成短效 HLS。',
  category: 'live',
  // 1：频道地址从 /relay/douyu-<房间>.m3u8 改成 302 的 /douyu-<房间>（issue #260），旧磁盘缓存启动时重抓
  catalogVersion: 1,
  // 兼容版订阅（?relay=1/2）的播放器不跟随 302，照旧由本机取清单
  compatRelay: true,
  // 纯直播：地址上的查询参数（?quality= 等）不当回看参数拼进签名地址
  capabilities: { cache: 'disk', resolve: true, epg: false, catchup: false },
  defaultRefreshMinutes: 30,
  minRefreshMinutes: 15,
  maxRefreshMinutes: 120,

  configSchema: [
    {
      key: 'topAreas',
      section: '频道从哪来 —— 自动分类和手动房间可以同时使用，频道统一放入「斗鱼」组',
      group: '① 自动：按分类加入热门直播间',
      label: '选择分类（可多选）',
      type: 'multiselect',
      options: Object.keys(AREA_APIS).map(value => ({ value, label: value })),
      default: '一起看',
      hint: '默认只选「一起看」：从官网专区挑选已核验的影视正片房间，数量少时可调低「最低人气」。网游竞技等分类按需自己勾选。只用手动房间时，每类数量填 0。',
    },
    {
      key: 'topPerArea',
      section: '频道从哪来 —— 自动分类和手动房间可以同时使用，频道统一放入「斗鱼」组',
      group: '① 自动：按分类加入热门直播间',
      label: '每个分类取前几名',
      type: 'int',
      min: 0,
      max: 20,
      default: 8,
      hint: '按官网当前人气从高到低，受最低人气过滤；填 0 只关闭自动分类。',
    },
    {
      key: 'minHeat',
      section: '频道从哪来 —— 自动分类和手动房间可以同时使用，频道统一放入「斗鱼」组',
      group: '① 自动：按分类加入热门直播间',
      label: '最低人气',
      type: 'int',
      min: 0,
      max: 100000000,
      default: DEFAULT_MIN_HEAT,
      hint: '斗鱼人气不是实际在线人数。默认 10 万用于滤掉低热度推荐位；填 0 不设门槛。',
    },
    {
      key: 'rooms',
      section: '频道从哪来 —— 自动分类和手动房间可以同时使用，频道统一放入「斗鱼」组',
      group: '② 手动：指定直播间',
      label: '房间号 / 直播间地址（一行一个，可留空）',
      type: 'text',
      multiline: true,
      placeholder: '9999\nhttps://www.douyu.com/9999\n# 井号开头是注释',
      hint: '支持房间号、PC / 手机完整地址和分享地址。手填房间排在自动分类之前；没开播的也会列出，名字带「未开播」，主播开播后直接能播，名字等下次刷新更新。',
      default: '',
    },
    {
      key: 'quality',
      section: '播放偏好',
      label: '优先画质',
      type: 'select',
      options: QUALITY_OPTIONS,
      default: DEFAULT_QUALITY,
      hint: '官网会按直播间实际档位自动回落，默认 2M 更适合电视端长时间播放。'
        + '未登录时斗鱼官方最高只给超清（720P），选原画也会拿到超清，播放日志会写明实际档位。'
        + '单个频道可在播放地址末尾加 ?quality= 覆盖：0 原画、3 超清、2 高清。',
    },
  ],

  async fetch(config, ctx = {}) {
    const warnings = []
    let hardErrors = 0
    const manualRefs = parseRoomList(config.rooms)
    const manual = (await mapLimit(manualRefs, CONCURRENCY, async room => {
      try {
        return await fetchRoom(room, { timeoutMs: ctx.timeoutMs, fetchImpl: ctx.fetchImpl })
      } catch (error) {
        // 未开播的手动房间也列出：频道播放时现查，主播开播后不用等下次刷新就能播
        if (error instanceof DouyuOfflineError && error.room) return error.room
        if (!(error instanceof DouyuOfflineError)) hardErrors++
        warnings.push(error.message)
        return null
      }
    })).filter(Boolean)

    const automatic = []
    if (Number(config.topPerArea) > 0) {
      for (const area of parseAreaNames(config.topAreas)) {
        try {
          automatic.push(...await topRoomsOfArea(area, config.topPerArea, {
            minHeat: config.minHeat,
            timeoutMs: ctx.timeoutMs,
            fetchImpl: ctx.fetchImpl,
          }))
        } catch (error) {
          hardErrors++
          warnings.push(`斗鱼分类「${area}」抓取失败：${error.message}`)
        }
      }
    }

    const rooms = mergeRooms(manual, automatic)
    // 「未开播」占位不算抓到：只剩它们又有真出错时整轮判失败、保上一轮缓存，和改之前一样
    if (!rooms.some(room => !room.offline) && hardErrors > 0) throw new Error(warnings[0] || '斗鱼直播抓取失败')
    return {
      groups: rooms.length ? [{ name: DOUYU_GROUP, dataList: rooms.map(toChannel) }] : [],
      meta: { skipped: warnings, warnings },
    }
  },

  claimsRef: ref => /^douyu-\d{1,12}$/.test(String(ref || '')),
  resolve: resolveRoom,
  clearResolveCache,
}
