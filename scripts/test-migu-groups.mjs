#!/usr/bin/env node
/**
 * 咪咕跨分组去重测试。
 *
 * 咪咕按自己的分类给同一个频道打多个标签：CCTV1 同时在 央视/影视/新闻/纪实，
 * 四份完全一样（同名、同 tvg-id、同地址），只有 group-title 不同。实测代价：
 * 645 个条目对应 593 个真实频道，47 个频道跨分组重复；播放器按名聚合成「源1/源2」
 * 后 CCTV1 显示成有 4 个源而它们指向同一个地址；「我的频道」的配置键带原始分组名，
 * 隐藏一次只隐藏一份。
 *
 * 规则：同一个 pID 只留在**最先出现**的分组里，CCTV5 / CCTV5+
 * 例外地同时保留在体育和央视。咪咕「地方」分类的台（不论还挂在哪个分类）按省归组（2026-12-06）：
 * 与地方官方模块同台的进官方模块的分组当备用线路；财富天下并入江苏；上海三台给看看新闻作补充
 * （新闻综合、第一财经作源2，东方影视是看看新闻没有的台）；其余按台名认省份，认不出的进「地方」组。
 * 咪咕「熊猫」放进 iPanda 组；「综艺」整组不输出，只捞出最强综艺趴放进娱乐时尚。
 *
 * 这是条纯数据整形规则，改错了**不会报错** —— 频道只是悄悄跑到别的分组、
 * 或者又开始到处重复。所以把它钉在这里。
 *
 * 运行： node scripts/test-migu-groups.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
// 经 registry 入口导入：直接 import 模块文件会撞上既有的循环依赖
//（migu → systemConfigAPI → updateData → extractorManager → registry → migu）的 TDZ。
import '../extractors/registry.js'
const { dedupeAcrossGroups, redistributeMiguLocalChannels } = await import('../extractors/migu/index.js')

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }

const g = (name, ...pids) => ({ name, dataList: pids.map(p => ({ pID: String(p), name: 'ch' + p })) })
const shape = (groups) => groups.map(x => [x.name, x.dataList.map(c => c.pID)])

console.log('咪咕跨分组去重测试')

check('★ 普通频道的同一 pID 只留在最先出现的分组里', () => {
  const out = dedupeAcrossGroups([
    g('体育', 5),
    g('央视', 1, 5, 13),
    g('新闻', 1, 13),
  ])
  assert.deepEqual(shape(out), [['体育', ['5']], ['央视', ['1', '13']]],
    '普通频道仍按先出现的分组归属')
})

check('CCTV5 / CCTV5+ 同时保留在体育和央视，但不泄漏到其它组', () => {
  const c5 = { pID: '641886683', name: 'CCTV5体育' }
  const c5plus = { pID: '641886773', name: 'CCTV5+体育赛事' }
  const out = dedupeAcrossGroups([
    { name: '体育', dataList: [c5, c5plus, { ...c5 }] },
    { name: '央视', dataList: [{ ...c5 }, { ...c5plus }] },
    { name: '新闻', dataList: [{ ...c5 }, { ...c5plus }] },
  ])
  assert.deepEqual(shape(out), [
    ['体育', ['641886683', '641886773']],
    ['央视', ['641886683', '641886773']],
  ])
})

check('顺序原样保留，不做任何重排', () => {
  const out = dedupeAcrossGroups([g('体育', 1), g('央视', 2), g('卫视', 3), g('地方', 4)])
  assert.deepEqual(out.map(x => x.name), ['体育', '央视', '卫视', '地方'],
    '顺序由 fetchList 从咪咕拿到，这里不许重排（两处各自定义顺序必然走偏）')
})

check('去空的分组不出现在结果里（免得播放列表挂空分组）', () => {
  const out = dedupeAcrossGroups([g('体育', 1), g('新闻', 1)])
  assert.deepEqual(out.map(x => x.name), ['体育'])
})

check('同名不同 pID 都保留（只按 pID 去重，不按名字）', () => {
  const a = { name: '体育', dataList: [{ pID: '1', name: '梨园频道' }] }
  const b = { name: '综艺', dataList: [{ pID: '2', name: '梨园频道' }] }
  const out = dedupeAcrossGroups([a, b])
  assert.deepEqual(shape(out), [['体育', ['1']], ['综艺', ['2']]],
    '同名但不同频道（不同 pID）必须都留着')
})

check('不修改传入的对象（渲染/缓存可能还拿着原引用）', () => {
  const input = [g('体育', 1), g('央视', 1)]
  const before = JSON.stringify(input)
  dedupeAcrossGroups(input)
  assert.equal(JSON.stringify(input), before, 'dedupeAcrossGroups 不该原地改调用方的数组')
})

check('空输入 / 空分组不炸', () => {
  assert.deepEqual(dedupeAcrossGroups([]), [])
  assert.deepEqual(dedupeAcrossGroups([{ name: '体育', dataList: [] }]), [])
})

// 同台备用线路的形状：打 supplement，带同台官方频道的台名 sameAs，台名保持咪咕原样
const dup = (pID, name, sameAs) => ({ pID, name, sameAs, supplement: true })

// 按台名认出省份、排在该省官方频道之后的地方台
const byName = (pID, name) => ({ pID, name, supplement: true })

check('★ 咪咕地方组按省归组：同台作备用线路、名单里的照名单，其余按台名认省份，认不出的进「地方」', () => {
  const local = {
    name: '地方',
    dataList: [
      { pID: '1', name: '上海新闻综合' },          // 看看新闻被版权屏蔽时的源2：见下面的用例
      { pID: '2', name: '上视东方影视' },          // 看看新闻没有：补进上海
      { pID: '3', name: '南京新闻综合频道' },      // 南京官方模块已有：备用线路进江苏
      { pID: '4', name: '盐城新闻综合' },          // 台名认出江苏
      { pID: '5', name: '陕西银龄频道' },          // 陕西官方模块已有：备用线路进陕西
      { pID: '6', name: '陕西都市青春频道' },
      { pID: '7', name: '陕西秦腔频道' },
      { pID: '8', name: '陕西新闻资讯频道' },
      { pID: '9', name: '财富天下' },              // 江苏：保留
      { pID: '10', name: '广东珠江频道' },         // 广东官方模块已有：备用线路进广东
      { pID: '11', name: '泰州新闻综合' },         // 台名认出江苏
      { pID: '12', name: '湖北经视' },             // 咪咕以后新上的台：认出湖北，自动建组
      { pID: '13', name: '宜兴新闻综合' },         // 县级市也认得出
      { pID: '14', name: '星空卫视' },             // 认不出省份：进「地方」
    ],
  }
  const out = redistributeMiguLocalChannels([g('体育', 100), local, g('影视', 200)])
  assert.deepEqual(out.map(group => group.name), ['体育', '上海', '江苏', '陕西', '广东', '湖北', '地方', '影视'])
  assert.deepEqual(shape(out), [
    ['体育', ['100']],
    ['上海', ['1', '2']],
    ['江苏', ['3', '4', '9', '11', '13']],
    ['陕西', ['5', '6', '7', '8']],
    ['广东', ['10']],
    ['湖北', ['12']],
    ['地方', ['14']],
    ['影视', ['200']],
  ])
  assert.deepEqual(out.find(group => group.name === '江苏').dataList, [
    dup('3', '南京新闻综合频道', '南京新闻综合'),
    byName('4', '盐城新闻综合'),
    { pID: '9', name: '财富天下' },
    byName('11', '泰州新闻综合'),
    byName('13', '宜兴新闻综合'),
  ], '财富天下是官方模块没有的台，照旧不打 supplement')
  assert.deepEqual(out.find(group => group.name === '地方').dataList, [byName('14', '星空卫视')])
  assert.deepEqual(out.find(group => group.name === '广东').dataList, [dup('10', '广东珠江频道', '广东珠江')])
})

check('★ 同台备用线路不论在咪咕哪个分类都只进官方分组，不在内容组另出一份', () => {
  const out = dedupeAcrossGroups(redistributeMiguLocalChannels([
    { name: '体育', dataList: [{ pID: '1', name: 'CCTV5体育' }, { pID: '2', name: '武术世界' }, { pID: '3', name: '陕西体育休闲频道' }] },
    { name: '地方', dataList: [{ pID: '3', name: '陕西体育休闲频道' }, { pID: '4', name: '江苏教育' }, { pID: '5', name: '优漫卡通频道' }] },
    { name: '教育', dataList: [{ pID: '4', name: '江苏教育' }, { pID: '6', name: 'CETV1' }] },
    { name: '少儿', dataList: [{ pID: '5', name: '优漫卡通频道' }, { pID: '7', name: '嘉佳卡通' }, { pID: '8', name: '海南广播电视总台少儿频道' }] },
  ]))
  assert.deepEqual(shape(out), [
    ['体育', ['1']],
    ['河南', ['2']],
    ['陕西', ['3']],
    ['江苏', ['4', '5']],
    ['教育', ['6']],
    ['广东', ['7']],
    ['海南', ['8']],
  ])
  assert.deepEqual(out.find(group => group.name === '江苏').dataList, [
    dup('4', '江苏教育', '江苏教育'),
    dup('5', '优漫卡通频道', '优漫卡通'),
  ])
  assert.deepEqual(out.find(group => group.name === '海南').dataList, [dup('8', '海南广播电视总台少儿频道', '海南少儿')])
})

// 作者 12-06 定：吉林影视频道与吉林台官方「吉林影视」对齐，和其余四台一样作备用线路进吉林组，
// 它同时挂在咪咕「影视」分类里，影视组不再另出一份
check('吉林五台（含也在影视分类的吉林影视频道）都作备用线路进吉林组', () => {
  const out = dedupeAcrossGroups(redistributeMiguLocalChannels([
    { name: '地方', dataList: [
      { pID: '133', name: '吉林生活频道' },
      { pID: '163', name: '吉林综艺文化频道' },
      { pID: '176', name: '吉林乡村频道' },
      { pID: '184', name: '吉林影视频道' },
      { pID: '190', name: '吉林都市频道' },
    ] },
    { name: '影视', dataList: [{ pID: '952383261', name: 'CHC影迷电影' }, { pID: '184', name: '吉林影视频道' }] },
    { name: '综艺', dataList: [{ pID: '163', name: '吉林综艺文化频道' }] },
  ]))
  assert.deepEqual(shape(out), [
    ['吉林', ['133', '163', '176', '184', '190']],
    ['影视', ['952383261']],
  ])
  assert.deepEqual(out[0].dataList.map(channel => [channel.name, channel.sameAs, channel.supplement]), [
    ['吉林生活频道', '吉林生活', true],
    ['吉林综艺文化频道', '吉林综艺文化', true],
    ['吉林乡村频道', '吉林乡村', true],
    ['吉林影视频道', '吉林影视', true],
    ['吉林都市频道', '吉林都市', true],
  ])

  // 咪咕哪天先列影视、后列地方，也照样只进吉林组
  const reordered = dedupeAcrossGroups(redistributeMiguLocalChannels([
    { name: '影视', dataList: [{ pID: '184', name: '吉林影视频道' }] },
    { name: '地方', dataList: [{ pID: '184', name: '吉林影视频道' }] },
  ]))
  assert.deepEqual(shape(reordered), [['吉林', ['184']]])
})

// issue #146：看看新闻对没有网络版权的节目（主要是电视剧）暂停直播，咪咕同一时段照常出画面
check('上海三台并入上海作补充：打 supplement，第一财经改成看看新闻的台名，不改动原对象', () => {
  const news = { pID: '651632657', name: '上海新闻综合', wantsPlayback: true }
  const finance = { pID: '608780988', name: '上海第一财经', wantsPlayback: true }
  const drama = { pID: '617290047', name: '上视东方影视', wantsPlayback: true }
  const [shanghai] = redistributeMiguLocalChannels([{ name: '地方', dataList: [news, finance, drama] }])
  assert.equal(shanghai.name, '上海')
  assert.deepEqual(shanghai.dataList, [
    // 看看新闻也有这两台：节目单用它的官方节目单，不抓咪咕的
    { pID: '651632657', name: '上海新闻综合', wantsPlayback: false, supplement: true },
    { pID: '608780988', name: '第一财经', wantsPlayback: false, supplement: true },
    // 看看新闻没有：节目单照常抓咪咕的
    { pID: '617290047', name: '上视东方影视', wantsPlayback: true, supplement: true },
  ])
  assert.equal(news.wantsPlayback, true, '不该原地改咪咕返回的频道对象')
  assert.equal(finance.name, '上海第一财经')
  assert.equal('supplement' in drama, false)
})

// 2026-12-05 咪咕把「上海新闻综合」改名「上视新闻综合」，补充表按台名匹配，这台没并进上海也不报错
check('咪咕新名「上视新闻综合」照样并入上海，改回看看新闻的台名', () => {
  const renamed = { pID: '651632657', name: '上视新闻综合', wantsPlayback: true }
  const [shanghai] = redistributeMiguLocalChannels([{ name: '地方', dataList: [renamed] }])
  assert.equal(shanghai.name, '上海')
  assert.deepEqual(shanghai.dataList, [
    { pID: '651632657', name: '上海新闻综合', wantsPlayback: false, supplement: true },
  ])
  assert.equal(renamed.name, '上视新闻综合', '不该原地改咪咕返回的频道对象')
})

check('补充频道只从「地方」取：别的分类里同名频道不并入', () => {
  const out = redistributeMiguLocalChannels([
    { name: '新闻', dataList: [{ pID: '651632657', name: '上海新闻综合' }] },
  ])
  assert.deepEqual(shape(out), [['新闻', ['651632657']]])
  assert.equal(out[0].dataList[0].supplement, undefined)
})

check('咪咕新闻组：地方台按省归组（不管新闻排在地方前面还是后面），去掉空的新闻分组', () => {
  const news = {
    name: '新闻',
    dataList: [
      { pID: '1', name: '中国天气' },
      { pID: '2', name: '公共新闻频道' },
      { pID: '3', name: '淮安新闻综合' },
      { pID: '4', name: '宿迁新闻综合' },
      { pID: '5', name: '徐州新闻综合' },
      { pID: '6', name: '盐城新闻综合' },
      { pID: '7', name: '江阴新闻综合' },
      { pID: '8', name: '南通新闻综合' },
      { pID: '9', name: '宜兴新闻综合' },
      { pID: '10', name: '溧水新闻综合' },
      { pID: '11', name: '镇江新闻综合' },
      { pID: '12', name: '海南广播电视总台新闻频道' },
      { pID: '13', name: '陕西新闻资讯频道' },       // 陕西官方模块已有：不能在新闻组单独冒出来
    ],
  }
  // 真实数据里这些市县台同时挂在「地方」和「新闻」
  const localGroup = { name: '地方', dataList: news.dataList.filter(channel => Number(channel.pID) >= 3 && Number(channel.pID) <= 11) }
  const expected = [
    { name: '江苏', dataList: [
      dup('2', '公共新闻频道', '江苏新闻'),
      byName('3', '淮安新闻综合'), byName('4', '宿迁新闻综合'), byName('5', '徐州新闻综合'),
      byName('6', '盐城新闻综合'), byName('7', '江阴新闻综合'), byName('8', '南通新闻综合'),
      byName('9', '宜兴新闻综合'), byName('10', '溧水新闻综合'), byName('11', '镇江新闻综合'),
    ] },
    { name: '海南', dataList: [dup('12', '海南广播电视总台新闻频道', '海南新闻')] },
    { name: '陕西', dataList: [dup('13', '陕西新闻资讯频道', '陕西新闻资讯频道')] },
  ]
  assert.deepEqual(dedupeAcrossGroups(redistributeMiguLocalChannels([news, localGroup])), expected, '新闻在前')
  assert.deepEqual(dedupeAcrossGroups(redistributeMiguLocalChannels([localGroup, news])).map(group => group.name),
    ['江苏', '海南', '陕西'], '地方在前')
})

// 09-06 因取不到流全局剔除，09-28 复测游客、登录都能播，撤出剔除名单
check('上视东方影视不再剔除：从地方补进上海', () => {
  const input = [
    { name: '地方', dataList: [{ pID: '1', name: '上视东方影视' }] },
    { name: '影视', dataList: [{ pID: '2', name: '南方影视' }] },
  ]
  assert.deepEqual(shape(redistributeMiguLocalChannels(input)), [['上海', ['1']], ['影视', ['2']]])
})

check('咪咕熊猫分组放进 iPanda 组作补充，排在官方机位之后', () => {
  const input = [
    g('央视', 1),
    { name: '熊猫', dataList: [
      { pID: '2', name: '熊猫频道01高清' },
      { pID: '3', name: '熊猫频道1' },
    ] },
    g('少儿', 4),
  ]
  const out = redistributeMiguLocalChannels(input)
  assert.deepEqual(shape(out), [
    ['央视', ['1']],
    ['iPanda', ['2', '3']],
    ['少儿', ['4']],
  ])
  assert.deepEqual(out[1].dataList, [
    { pID: '2', name: '熊猫频道01高清', supplement: true },
    { pID: '3', name: '熊猫频道1', supplement: true },
  ], '机位名和官方对不上，不标 sameAs')
})

check('咪咕综艺分组不输出：最强综艺趴捞进娱乐时尚，江苏综艺频道作备用线路进江苏', () => {
  const input = [
    g('体育', 1),
    g('影视', 5),
    { name: '综艺', dataList: [
      { pID: '6', name: 'CCTV3综艺' },             // 央视组已有，综艺这份不输出
      { pID: '2', name: '最强综艺趴' },
      { pID: '3', name: '江苏综艺频道' },
    ] },
    g('少儿', 4),
  ]
  const out = redistributeMiguLocalChannels(input)
  assert.deepEqual(shape(out), [
    ['体育', ['1']],
    ['影视', ['5']],
    ['娱乐时尚', ['2']],
    ['江苏', ['3']],
    ['少儿', ['4']],
  ])
  assert.equal(out[2].dataList[0].supplement, undefined, '娱乐时尚组里它就是普通频道')
})

check('文旅精简会剔除专题轮播，已有地方官方源的副本进官方分组', () => {
  const documentary = {
    name: '纪实',
    dataList: [
      { pID: '1', name: '新动力量创一流' },
      { pID: '2', name: '中华特产' },
      { pID: '3', name: '环球旅游' },
      { pID: '4', name: '梨园频道' },
      { pID: '5', name: '海南广播电视总台社会与法频道' },
      { pID: '6', name: '海南广播电视总台文旅频道' },
    ],
  }
  assert.deepEqual(shape(redistributeMiguLocalChannels([documentary])), [
    ['纪实', ['2', '3']],
    ['河南', ['4']],
    ['海南', ['5', '6']],
  ])
})

check('重分组会合并已有地区组，且不修改输入', () => {
  const input = [
    { name: '江苏', dataList: [{ pID: '1', name: '旧频道' }] },
    { name: '地方', dataList: [{ pID: '2', name: '财富天下' }] },
  ]
  const before = JSON.stringify(input)
  const out = redistributeMiguLocalChannels(input)
  assert.deepEqual(shape(out), [['江苏', ['1', '2']]])
  assert.equal(JSON.stringify(input), before)
})

console.log(`全部通过：${passed} ✅`)
