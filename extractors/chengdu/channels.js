/** 看度官网「电视直播」4845、「区县直播」4844 两个栏目；编号取自 rmtapi 列表接口，2026-12-12 已逐台核对官方响应。 */
import { OFFICIAL_LOGOS } from './logos.js'

const rows = [
  ['cdtv1', 4845, 563, '成都新闻综合', 'CDTV-1 新闻综合频道'],
  ['cdtv2', 4845, 562, '成都经济资讯', 'CDTV-2 经济资讯频道'],
  ['cdtv3', 4845, 561, '成都都市生活', 'CDTV-3 都市生活频道'],
  ['cdtv4', 4845, 560, '成都影视文艺', 'CDTV-4 影视文艺频道'],
  ['cdtv5', 4845, 559, '成都公共', 'CDTV-5 公共频道'],
  ['cdtv6', 4845, 558, '成都少儿', 'CDTV-6 少儿频道'],
  ['cdrcxf', 4845, 592, '成都蓉城先锋', '蓉城先锋'],
  ['jy', 4844, 578, '简阳新闻综合', '简阳市广播电视台', 'jianyang'],
  ['pz', 4844, 576, '彭州电视台', '彭州市广播电视台', 'pengzhou'],
  ['qbj', 4844, 584, '青白江电视台', '青白江融媒体中心', 'qingbaijiang'],
  ['pj', 4844, 571, '蒲江电视台', '蒲江电视台', 'pujiang'],
  ['dy', 4844, 572, '大邑综合', '大邑广播电视台', 'dayi'],
  ['jt', 4844, 573, '金堂电视台', '金堂电视台', 'jintang'],
  ['ql', 4844, 575, '邛崃综合', '邛崃电视台综合频道', 'qionglai'],
  ['pd', 4844, 580, '郫都新闻综合', '郫都区广播电视台', 'pidu'],
  ['sl', 4844, 581, '双流综合', '双流区广播电视台', 'shuangliu'],
  ['wj', 4844, 582, '温江电视台', '温江电视台', 'wenjiang'],
  ['xd', 4844, 583, '新都电视台', '新都区广播电视台', 'xindu'],
  ['ch', 4844, 586, '成华有线电视', '成华有线电视', 'chenghua'],
  ['wh', 4844, 587, '武侯电视台', '武侯电视', 'wuhou'],
  ['jn', 4844, 588, '金牛电视台', '金牛区有线电视台', 'jntv'],
  ['qy', 4844, 589, '青羊电视台', '青羊区融媒体中心', 'qingyang'],
  ['jj', 4844, 590, '锦江电视', '锦江电视', 'jinjiang'],
  ['gx', 4844, 591, '成都高新电视台', '高新电视台', 'gaoxin'],
]

// 频道图取新版官网移动直播页的 cmsimg 图床。
// 龙泉、崇州、都江堰、新津已从官网栏目删除（详情回「直播不存在或已删除」），不再收录；
// 旧的 192 栏目接口所在域名 mob.api.cditv.cn 2026-12-12 起解析不到。
export const CHANNELS = Object.freeze(rows.map(([id, cat, code, name, rawName, stream]) => {
  const main = !stream
  const base = id === 'cdrcxf' ? 'dangjiao' : id
  return Object.freeze({
    id, cat, code, name, rawName, main, ref: `chengdu-${id}`,
    logo: OFFICIAL_LOGOS[rawName]?.url || '',
    // 官方 CDN 主机与路径会调整，地址校验只认 cditv.cn 域；streamKeys 用于防止拿到别台地址。
    streamKeys: Object.freeze(main ? [base, `${base}high`] : [stream]),
  })
}))

export const CHANNEL_BY_REF = new Map(CHANNELS.map(channel => [channel.ref, channel]))
