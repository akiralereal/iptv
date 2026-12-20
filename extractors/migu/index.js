/**
 * 抓取模块：咪咕视频。
 *
 * 这是把既有内核收编成模块的第一例，所以处处以「对老用户零变化」为准绳。
 * 三条 wire format 一个都不能动，每一条被违反都是静默摧毁存量配置：
 *
 * 1. 写盘地址保持 `${replace}/<裸数字pID>` 单段 —— playlistConfig.buildChannelId
 *    用它当频道主键，改了老用户「我的频道」的隐藏/重命名/归类/排序全部作废。
 *    所以 deferredRef 直接就是 pID，不加任何前缀。
 * 2. source-ids 保持字面量 'migu' —— 老用户「按配置档禁用源」里存的就是它。
 *    所以声明 sourceId: 'migu' 覆盖注册表默认的 'xt:<id>'。
 * 3. 节目单照常抓 —— 频道上打 wantsPlayback，让 updateData 按能力而不是按源类型
 *    决定要不要抓，否则会被 `!isExtractor` 那条守卫掐断。
 *
 * 开关继续是 config.js 的 enableMigu：它被 updateData / channelMerger / app.js
 * 等多处直接 import，在 extractors.json 里另开一份会两个开关打架。
 *
 * 已收编：频道列表抓取（fetch）、播放时解析（resolve，见 ./resolve.js）、
 * 账号与画质参数（userId / token / rateType / enableHDR / enableH265 /
 * enableClientDispatch）——它们全在下面的 configSchema 里，加载期由
 * legacySystemConfigKeys 从 system-config.json 一次性迁入（只搬文件里真有的，
 * 纯 env 部署 env 继续 live 生效）；coerceEnvValue 对 boolean/select 做了
 * parseBool 语义的归一（menableHDR=false / mrateType=4 都正确生效），
 * updateModuleConfig 保存时触发 clearResolveCache。别再从 config.js 取这些值。
 *
 * 刻意**不**收编、且不是「以后有空再说」的一块：
 *   - 体育赛事（utils/updateData.js 的 updatePE）。模块 fetch() 有 90 秒墙钟上限，
 *     而它要串行打 141+ 次赛事接口，塞进来必超时 → 记为模块失败 → 冷启动时
 *     0 频道守卫触发 → 整份播放列表停止生成。且两者失败语义相反：频道列表失败
 *     要沿用旧数据，赛事失败宁可没有也不要分发过期 pID。
 */
import { dataList } from "../../utils/fetchList.js"
import { resolve, clearCache, cachedStreamInfo } from "./resolve.js"
import { enableMigu } from "../../config.js"
import { setSystemFlagAPI } from "../../utils/systemConfigAPI.js"
import { checkAccount, credentialRejected } from "./account.js"
import danmaku from "./danmaku.js"
import { storedProgrammeStop } from "../../utils/epgHistory.js"
import { dataPath } from "../../utils/paths.js"
import { mainlandRegion, mainlandRegions } from "../radio/provinces.js"

/**
 * 跨分组去重：同一个 pID 只留在**最先出现**的那个分组里；
 * CCTV5 / CCTV5+ 是明确例外，同时保留在「体育」和「央视」。
 *
 * 咪咕按自己的分类给同一个频道打多个标签：CCTV1 同时出现在 央视/影视/新闻/纪实，
 * 四份**完全一样**——同名、同 tvg-id、同地址，只有 group-title 不同。代价都是实的：
 *
 *   · 播放器按名把同名频道聚合成「源1 / 源2…」（本项目自己的设计），于是 CCTV1 显示成
 *     「有 4 个源」，而那 4 个源指向同一个地址 —— 挂了一起挂，是噪音不是冗余；
 *   · 「我的频道」的配置键是 `原始分组::频道ID`（playlistConfig），隐藏 CCTV1 要操作
 *     4 次，而界面上没有任何地方提示还有另外 3 份；
 *   · 频道数虚高：实测 645 个条目对应 593 个真实频道，47 个频道跨分组重复。
 *
 * 顺序**不在这里定义**，除「地方」经 redistributeMiguLocalChannels
 * 收窄并归类外，原样沿用 fetchList.cateList() 拿到的咪咕分类顺序。所以
 * 「先出现者胜」等价于「按咪咕自己的分类优先级归属」；CCTV5 / CCTV5+
 * 因用户需要在体育和央视两个入口中都能找到，只对这两台放开双分组。
 * 刻意不另立一张优先级表——两处各自定义顺序必然走偏。
 *
 * 去重只在**咪咕模块内部**按 pID 做，绝不跨源：「咪咕的 CCTV1 + 精选频道的 CCTV1」
 * 是两个不同的地址，正是「源1 / 源2」要的那种真冗余，删掉就没了备用地址。
 *
 * 导出是为了能被测试直接打 —— 这是条纯数据整形规则，改错了不报错，
 * 只是频道悄悄跑到别的分组、或者又开始到处重复。
 */
export function dedupeAcrossGroups(groups) {
  const seen = new Set()
  const seenExceptions = new Set()
  const out = []
  for (const group of groups) {
    const dataList = group.dataList.filter(item => {
      const key = String(item.pID)
      const keepInBoth = (group.name === '体育' || group.name === '央视')
        && (item.name === 'CCTV5体育' || item.name === 'CCTV5+体育赛事')
      if (keepInBoth) {
        const groupKey = `${key}::${group.name}`
        if (seenExceptions.has(groupKey)) return false
        seenExceptions.add(groupKey)
        seen.add(key)
        return true
      }
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    // 整组被去空的不再输出，免得播放列表里挂空分组
    if (dataList.length > 0) out.push({ ...group, dataList })
  }
  return out
}

// 咪咕「地方」分类的台（不管它还挂在哪个分类里）一律按省归组，2026-12-06 作者定：
//   1. 与地方官方模块同台的：进官方模块的分组，紧跟同台官方频道当备用线路（MIGU_LOCAL_DUPLICATES）
//   2. 下面两张名单里的：按名单放（财富天下进江苏、上海三台给看看新闻作备用线路）
//   3. 其余按台名认省份（台名开头的省名或城市名，对照表与广播模块共用），排在该省分组的官方频道之后；
//      认不出省份的放进「地方」组。咪咕以后新上的地方台照此自动归组，不用改名单
// 08-30 起曾只收名单里的几台、其余（江苏市县新闻综合等）全部丢弃，12-06 改成上面的规则。
// 「上视东方影视」曾在此列并入上海，09-06 因取不到流剔除，09-28 复测能播，改走下方的补充名单。
export const MIGU_LOCAL_FALLBACK_GROUP = '地方'
const PROVINCE_GROUPS = new Set(Object.keys(mainlandRegions))

/** 咪咕地方台按台名归到哪个省的分组；认不出省份的归「地方」。 */
export function miguLocalGroupOf(name) {
  const text = String(name || '').trim()
  // 广播模块的对照表只有大陆省份
  const hmt = ['香港', '澳门', '台湾'].find(prefix => text.startsWith(prefix))
  if (hmt) return hmt
  const region = mainlandRegion(text)
  return PROVINCE_GROUPS.has(region) && region !== '全国' && region !== '大陆其他' ? region : MIGU_LOCAL_FALLBACK_GROUP
}

// 官方模块没有、要放进别的分组的地方台（不按台名认省份）
export const MIGU_LOCAL_REASSIGNMENTS = Object.freeze({
  '财富天下': '江苏',
})

// 补充进地区分组的咪咕频道（issue #146）：打 supplement，排在同组官方模块的频道之后，
// 也不决定分组位置（extractorManager.getValidChannels）。
//   name        改成官方模块里的台名：同名播放器才会合成一个台的源1 / 源2
//   officialEpg 节目单用官方模块的，不抓咪咕的
export const MIGU_LOCAL_SUPPLEMENTS = Object.freeze({
  // 看看新闻对没有网络版权的节目（主要是电视剧）暂停直播，这两台每天有大段放不了，咪咕
  // 同一时段照常出画面（2026-09-28 实测）。咪咕新闻综合的节目单是过期模板（剧名停在上周）。
  // 2026-12-05 发现咪咕已改名「上视新闻综合」（pID 651632657 不变），旧键对不上，这台悄悄没了。
  // 改回看看新闻的台名才能合成同一个台；旧名留着，咪咕改回去也认。
  '上视新闻综合': { group: '上海', name: '上海新闻综合', officialEpg: true },
  '上海新闻综合': { group: '上海', officialEpg: true },
  '上海第一财经': { group: '上海', name: '第一财经', officialEpg: true },
  // 看看新闻没有这个台，节目单照常用咪咕的
  '上视东方影视': { group: '上海' },
})

// 与地方官方模块同台的咪咕频道：放进官方模块的分组当备用线路，紧跟同台官方频道。
// 以前这些直接丢掉（官方模块免登录、画质不差），2026-12-06 作者定两条都留。
// 不管出现在咪咕哪个分类（体育、少儿、新闻…）都只进这里，不会再在内容组里另出一份。
//   group   官方模块的输出分组
//   sameAs  同台官方频道的台名：输出时紧跟它（extractorManager.getValidChannels），
//           体育/少儿/教育组归并时也按它认同台（channelMerger.consolidateLocalChannels）。
//           官方模块关着或没出这台时排在组尾，那时内容组里由咪咕这条顶上
// 台名保持咪咕原样，不改成官方台名（作者 12-06 定）。
export const MIGU_LOCAL_DUPLICATES = Object.freeze({
  // 吉林广电（jlntv）
  '吉林都市频道': { group: '吉林', sameAs: '吉林都市' },
  '吉林生活频道': { group: '吉林', sameAs: '吉林生活' },
  '吉林乡村频道': { group: '吉林', sameAs: '吉林乡村' },
  '吉林综艺文化频道': { group: '吉林', sameAs: '吉林综艺文化' },
  // 也挂在咪咕「影视」分类里，和其余四台一样只进吉林组，影视组不另出一份（作者 12-06 定对齐）
  '吉林影视频道': { group: '吉林', sameAs: '吉林影视' },
  // 海南广电（hnntv）
  '海南广播电视总台自贸频道': { group: '海南', sameAs: '海南自贸' },
  '海南广播电视总台新闻频道': { group: '海南', sameAs: '海南新闻' },
  '海南广播电视总台社会与法频道': { group: '海南', sameAs: '海南社会与法' },
  '海南广播电视总台文旅频道': { group: '海南', sameAs: '海南文旅' },
  '海南广播电视总台少儿频道': { group: '海南', sameAs: '海南少儿' },
  // 陕西广电（shaanxi），台名与官方一致
  '陕西新闻资讯频道': { group: '陕西', sameAs: '陕西新闻资讯频道' },
  '陕西都市青春频道': { group: '陕西', sameAs: '陕西都市青春频道' },
  '陕西银龄频道': { group: '陕西', sameAs: '陕西银龄频道' },
  '陕西秦腔频道': { group: '陕西', sameAs: '陕西秦腔频道' },
  '陕西体育休闲频道': { group: '陕西', sameAs: '陕西体育休闲频道' },
  // 河南广电（hntv）
  '梨园频道': { group: '河南', sameAs: '梨园频道' },
  '武术世界': { group: '河南', sameAs: '武术世界' },
  // 广东广电（gdtv）
  '广东珠江频道': { group: '广东', sameAs: '广东珠江' },
  '嘉佳卡通': { group: '广东', sameAs: '嘉佳卡通' },
  // 江苏广电（jstv）。「公共新闻频道」就是江苏新闻频道：节目单是新闻眼、江苏新时空（12-06 核对）
  '江苏城市频道': { group: '江苏', sameAs: '江苏城市' },
  '江苏综艺频道': { group: '江苏', sameAs: '江苏综艺' },
  '江苏影视频道': { group: '江苏', sameAs: '江苏影视' },
  '公共新闻频道': { group: '江苏', sameAs: '江苏新闻' },
  '江苏教育': { group: '江苏', sameAs: '江苏教育' },
  '体育休闲频道': { group: '江苏', sameAs: '江苏体育休闲' },
  '优漫卡通频道': { group: '江苏', sameAs: '优漫卡通' },
  '江苏国际': { group: '江苏', sameAs: '江苏国际' },
  // 南京广电（njtv），输出在「江苏」组
  '南京新闻综合频道': { group: '江苏', sameAs: '南京新闻综合' },
  '南京教科频道': { group: '江苏', sameAs: '南京教育科技' },
  '南京十八频道': { group: '江苏', sameAs: '南京十八·生活' },
})

// 咪咕「熊猫」11 路放进 iPanda 模块的分组，排在官方 22 路之后。机位名和官方对不上，不标 sameAs。
const MIGU_PANDA_GROUP = 'iPanda'

// 咪咕「综艺」整组不输出（其余几台在央视、卫视等组已有），只把这几台捞出来放进指定分组。
// 最强综艺趴是《等着我》《星光大道》等节目的轮播台，放进「娱乐时尚」（作者 12-06 定）。
// 娱乐时尚在默认分组顺序里，此外只有海外频道模块（默认关）往里放台，排在它后面。
export const MIGU_VARIETY_RESCUES = Object.freeze({
  '最强综艺趴': '娱乐时尚',
})

// 不输出的咪咕频道，所有分类里都剔除。江苏市县新闻综合 08-30 起在此，12-06 撤出、按省归进江苏。
export const MIGU_CHANNEL_EXCLUSIONS = new Set([
  '中国天气',
  '新动力量创一流',   // 宣传专题轮播
])

/** 咪咕地方台按省归组（同台备用线路、名单里的、按台名认省份），熊猫进 iPanda，综艺只捞名单里的。 */
export function redistributeMiguLocalChannels(groups) {
  const input = Array.isArray(groups) ? groups : []
  const channelsOf = group => (Array.isArray(group?.dataList) ? group.dataList : [])
  const pidsOf = list => new Set(list.flatMap(group => channelsOf(group).map(channel => String(channel?.pID))))
  // 「地方」分类里的台不管在哪个分类遇到都按地方台处理：江苏市县新闻综合也挂在「新闻」里，
  // 不能因为咪咕调整分类顺序就跑进新闻组
  const localPids = pidsOf(input.filter(group => group?.name === '地方'))

  const output = []
  const append = (name, channels) => {
    if (!channels.length) return
    const existing = output.find(group => group.name === name)
    if (existing) existing.dataList.push(...channels)
    else output.push({ name, dataList: [...channels] })
  }
  const appendLocal = (name, channel) => {
    const supplement = MIGU_LOCAL_SUPPLEMENTS[name]
    if (supplement) {
      append(supplement.group, [{
        ...channel,
        ...(supplement.name ? { name: supplement.name } : {}),
        ...(supplement.officialEpg ? { wantsPlayback: false } : {}),
        supplement: true,
      }])
      return
    }
    const target = MIGU_LOCAL_REASSIGNMENTS[name]
    if (target) append(target, [channel])
    else append(miguLocalGroupOf(name), [{ ...channel, supplement: true }])
  }

  for (const group of input) {
    const groupName = group?.name
    for (const channel of channelsOf(group)) {
      const name = String(channel?.name || '').trim()
      const pid = String(channel?.pID)
      const duplicate = MIGU_LOCAL_DUPLICATES[name]
      if (duplicate) {
        append(duplicate.group, [{ ...channel, sameAs: duplicate.sameAs, supplement: true }])
        continue
      }
      if (MIGU_CHANNEL_EXCLUSIONS.has(name)) continue
      if (localPids.has(pid)) {
        appendLocal(name, channel)
        continue
      }
      if (groupName === '地方') continue
      if (groupName === '熊猫') {
        append(MIGU_PANDA_GROUP, [{ ...channel, supplement: true }])
        continue
      }
      if (groupName === '综艺') {
        const target = MIGU_VARIETY_RESCUES[name]
        if (target) append(target, [channel])
        continue
      }
      append(groupName, [channel])
    }
  }
  return output
}

/**
 * 这一轮算不算失败（与 B 站模块的 shouldFailRound 同一套约定）。
 *
 * fetchList 对逐个分类的失败只吞错保其余分类，但「一个频道都没拿到且确有分类
 * 失败」必须判失败并抛出——当成功返回的话，extractorManager 会用空结果覆盖上
 * 一轮缓存、consecutiveFailures 归零：既不退避重试，还让 criticalShortfall 把
 * 所有播放列表重生成挡到下个刷新周期（默认 6 小时）。抛错走的失败路径反而全都
 * 对：保缓存、指数退避、5 分钟 tick 自愈。部分分类失败不算整轮失败，只记
 * meta.warnings 让「源管理」的健康状态看得见。
 *
 * 抽成纯函数是为了能单测——否则要真断网才走得到这条路径。
 */
export function shouldFailRound(channelCount, failedCateCount) {
  return channelCount === 0 && failedCateCount > 0
}

export default {
  id: 'migu',
  name: '咪咕视频',
  description: '央视 / 卫视 / 体育等 300+ 频道，含体育赛事与节目单。',
  category: 'account',

  // 归属标识保持字面量 'migu'，不用注册表默认的 'xt:migu'（见文件头约束 2）
  sourceId: 'migu',

  // 结果大、每轮都变、带着咪咕返回的全部原始字段，落盘纯属浪费
  // critical: 这个模块拿不到频道时，宁可保留上一份播放列表也不要覆盖。
  // 收编前咪咕是现抓，失败会让 getAllChannels 返回空、0 频道守卫触发、一个字节都不写；
  // 收编后失败被吞在模块内，而外部源撑着总数不为 0，守卫就失效了——那份保护是靠
  // 「咪咕失败 = 全局 0 条」这个巧合得来的，收编后必须显式声明才能保住。
  capabilities: { cache: 'memory', resolve: true, epg: true, critical: true },

  // 与 app.js 的整点更新同频；咪咕地址是播放时才解析的，不存在过期问题
  defaultRefreshMinutes: 360,

  // 画质参数。这些是纯咪咕的东西，原先和端口、访问密码一起摆在「系统配置」页，
  // 现在归位到模块自己名下。存量用户的 system-config.json 由 extractorManager
  // 的加载期迁移自动搬过来（一次性、幂等、带标记），原字段保留不删以便回滚。
  // 文案沿用原来的——用户认得它们。
  configSchema: [
    {
      key: 'userId',
      section: '咪咕账号（选填，决定可用画质上限）',
      label: '咪咕账号 ID',
      type: 'text',
      headerValue: true,
      env: 'muserId',
      default: '',
      hint: '填咪咕账号可解锁更高画质：免费账号即到 720p；游客不填最高 540p，1080p+ 需 VIP。',
    },
    {
      // 标成 secret：后台只回传「有没有值」不回传明文。原先它在 /api/system-config
      // 里是明文返回的，而未设访问密码的部署后台是无鉴权的——凭据不该那样暴露。
      key: 'token',
      section: '咪咕账号（选填，决定可用画质上限）',
      label: '咪咕 Token',
      type: 'text',
      secret: true,
      headerValue: true,
      env: 'mtoken',
      default: '',
      hint: '留空为游客模式。等同登录态，别外传。',
    },
    {
      key: 'rateType',
      section: '画质与兼容性',
      label: '画质',
      type: 'select',
      env: 'mrateType',
      default: 3,
      options: [
        { value: 2, label: '标清 (480p)' },
        { value: 3, label: '高清 (720p)' },
        { value: 4, label: '蓝光 (1080p · 需VIP)' },
        { value: 7, label: '原画 (1080p+ · 需VIP)' },
        { value: 9, label: '4K (2160p · 需VIP)' },
      ],
      hint: '实际画质受咪咕账号档位限制：游客（不填账号）最高 540p；填免费咪咕账号可到 720p；蓝光 1080p / 原画 / 4K 需 VIP。选 4K 时，含电视端权益的会员在有「投屏专享」的赛事上会拿到 4K 投屏流',
    },
    {
      key: 'enableH265',
      section: '画质与兼容性',
      label: '启用 H.265 原画（可能存在兼容性问题）',
      type: 'boolean',
      env: 'menableH265',
      default: true,
      hint: '若部分频道只有声音、没有画面，多是播放器/设备不支持 H.265(HEVC) 编码——关闭本项即可回落到兼容性最好的 H.264。',
    },
    {
      key: 'enableClientDispatch',
      section: '画质与兼容性',
      label: '客户端就近取流（跨运营商观看时开启）',
      type: 'boolean',
      env: 'menableClientDispatch',
      default: false,
      hint: '服务器和观看设备不在同一运营商网络时（如服务器接移动宽带、电视用联通），咪咕频道加载慢 / 播不了。开启后由播放器所在网络就近选 CDN 节点。同网部署无需开启。',
    },
    {
      // 原「系统配置」页里这一项就是 display:none 隐藏的，没有任何说明文案。
      // 保持隐藏——让它突然出现在界面上，对「零变化」同样是变化。用 menableHDR
      // 环境变量控制；hidden 字段的 env 压过已存值（老页面整份写回的 true 迁移过来后
      // 曾把 env 顶死，issue #117），见 extractorManager.resolveConfig。
      key: 'enableHDR',
      label: '启用 HDR',
      type: 'boolean',
      env: 'menableHDR',
      default: true,
      hidden: true,
    },
  ],

  // 这些配置在模块化之前存在 system-config.json 里（由「系统配置」页管理）。
  // extractorManager 在加载期把它们一次性搬进 extractors.json——只搬**文件里真有的**，
  // 纯环境变量部署的用户什么都不写，env 继续 live 生效（否则 mrateType=4 会被固化，
  // 用户改 compose 就不生效了）。两边键名相同，故直接列键名。
  // 后台在这个模块的卡片里额外渲染一个助手（「获取咪咕账号」书签工具）。
  // 只声明 key，具体markup 留在 admin.html——那边有配套的 CSS、引导弹窗和
  // bookmarklet 代码，拆开反而更碎。
  helper: 'migu-bookmarklet',

  credentialCheck: { refresh: true, playback: true, degrade: 'Token 失效时咪咕照样给流，按游客播放（最高 540p）' },

  legacySystemConfigKeys: ['userId', 'token', 'rateType', 'enableHDR', 'enableH265', 'enableClientDispatch'],

  // 开关代理到 config.js 的 enableMigu：它被 updateData / channelMerger / app.js 等
  // 六处直接 import，还带着 menableMigu 环境变量与 mblank 空白模式语义，
  // 不能在 extractors.json 里另开一份。这里只是把读写入口挪到模块名下。
  enabledGetter: () => enableMigu,
  enabledEnv: 'menableMigu',
  enabledSetter: (on) => {
    const result = setSystemFlagAPI('enableMigu', on)
    if (!result.success) throw new Error(result.message)
  },

  /**
   * 这个 ref 是不是咪咕的。
   *
   * 保持 isNaN 语义，**不要**收紧成 /^\d+$/——现网 isNaN("") / isNaN("1e3") /
   * isNaN("0x10") 都是 false，都会被放行走到咪咕接口。收紧会改掉
   * 「地址格式错误」的边界，属于可观察行为变更。
   */
  claimsRef: (ref) => !isNaN(ref),

  /**
   * 播放时解析。注意**不判 enableMigu**：收编前的 channel() 也从不判，
   * 加守卫会让「关掉咪咕源但订阅里仍有咪咕地址」的用户从能播变不能播。
   */
  resolve,
  cachedStreamInfo,

  /**
   * 回看请求没带结束时间时（Kodi、IPTVnator 的 shift 式），channel() 外壳拿开始时间来问这档节目
   * 几点结束：从存盘的往日节目单（utils/updateData.js 的 epg-cache/migu-history）里找开始时间
   * 完全一致的那档，返回结束的 Unix 秒；找不到返回 undefined，外壳照旧用「现在」。
   * CHC影迷电影 24 小时外的回看按整档存，起止对不上节目单就 404。
   * 节目单取自央视网的央视频道（键是 cntv:…）这里查不到，它们的回看本来就是连续存的。
   */
  resolveCatchupEnd(pid, startSeconds) {
    const stop = storedProgrammeStop(dataPath('epg-cache/migu-history'), `migu:${pid}`, startSeconds * 1000)
    return stop === undefined ? undefined : Math.floor(stop / 1000)
  },

  // 播放器「检测频道 / 测速 / 刷新预览图」会把整张列表逐一 GET 一遍：缓存只按台记 3 小时，
  // 没缓存的台每台都带着站长账号向咪咕要一次地址，几秒内几十次（issue #177 账号被判「异常
  // 播放行为」封禁，原因未证实，先堵这条路）。规则与央视频共用 utils/clientScanGuard.js。
  resolveBurstGuard: true,

  clearResolveCache: clearCache,

  // 体育赛事直播弹幕（统一弹幕接口的直播扩展，见 DANMAKU.md）：/danmaku/migu/<pID>[/live|/segments]
  // 走 app.js 的本机路由钩子，鉴权与频道地址同一套；聊天室 ID 由 updatePE 抓赛事时记下
  claimsLocalPath: danmaku.claimsLocalPath,
  handleLocalRequest: danmaku.handleLocalRequest,
  shutdown: danmaku.shutdown,

  credentialRejected,

  async fetch(config = {}) {
    const { cates, failed } = await dataList()

    // 咪咕接口返回的就是 [{name, dataList}] 形状，与注册表契约天然同构，
    // 这里只补三个字段，其余原样透传（EPG 要 pID，台标要 pics）。
    const groups = (cates || [])
      .filter(cate => cate && cate.name && Array.isArray(cate.dataList))
      .map(cate => ({
        name: cate.name,
        dataList: cate.dataList
          .filter(item => item && item.name && item.pID != null)
          .map(item => ({
            ...item,
            deferredRef: item.pID,   // → ${replace}/<pID>，必须是裸数字单段
            wantsPlayback: true,     // 要抓节目单
          })),
      }))

    const redistributed = redistributeMiguLocalChannels(groups)
    const deduped = dedupeAcrossGroups(redistributed)
    const count = deduped.reduce((sum, g) => sum + g.dataList.length, 0)

    if (shouldFailRound(count, failed.length)) {
      throw new Error(`咪咕分类数据本轮全部抓取失败（${failed.length} 个分类）：网络不可达或接口异常`)
    }

    // 配了账号就拿第一个频道试要一次地址，看咪咕还认不认这个 Token（失效时只提醒，播放自动按游客）
    const probe = deduped.find(g => g.dataList.length)?.dataList[0]?.pID
    const account = await checkAccount(config, probe, { enableHDR: false, enableH265: false })

    return {
      groups: deduped,
      meta: {
        skipped: [],
        // 部分分类失败不算整轮失败，但要让「源管理」的健康状态看得见，
        // 不能像原来那样只在日志里刷一行就完事。
        warnings: [
          ...failed.map(name => `分类「${name}」本轮抓取失败，该分类频道缺失`),
          ...(account.warning ? [account.warning] : []),
        ],
        requested: count,
        // 没查成不下结论，后台沿用上一轮（registry.js）
        credentialRejected: account.warning ? undefined : (account.rejected || ''),
      },
    }
  },
}
