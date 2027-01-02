#!/usr/bin/env node
/**
 * 频道名称 / TVG 规整回归测试（issue #39）
 *
 * 用 issue #39 提需求者列出的真实别名清单做断言：各种写法的 CCTV 频道名，
 * 都应归一到咪咕 EPG 的规范名，从而能匹配上节目单。
 *
 * 运行： node scripts/test-channel-normalize.mjs   （或 npm test）
 *
 * 注：卫视/港台等规范名在生产环境由 playback.xml 提供（运行时读取）；
 * 测试环境无 EPG 文件，故前 8 组只校验「静态可用」的 CCTV 系列（来自 datas.js 的 cntvNames）；
 * 第 9、10 组（统一频道显示名）自己往临时数据目录写一份小节目单。
 * 数据目录指到临时空目录：不设 mdataDir 时默认是当前目录，在仓库里跑过服务的机器上
 * 那里有 playback.xml（里面有翡翠台），「港台台预期未命中」的断言就会挂。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DATA_DIR = mkdtempSync(join(tmpdir(), 'iptv-normalize-'))
process.env.mdataDir = DATA_DIR
process.env.menableDisplayNameUnify = 'true'   // 第 9、10 组测「统一频道显示名」；前面几组不受它影响
const { normalizeKey, normalizeTvgName, logoMatchName, getDisplayNameLookup, getTvgNameLookup } = await import('../utils/channelNormalize.js')

let passed = 0
function check(name, fn) { fn(); passed++; console.log(`  ✅ ${name}`) }

console.log('频道名称 / TVG 规整回归测试 (issue #39)')

// 1) normalizeKey：归一 key 是否符合预期（含 CCTV5 vs CCTV5+、CCTV4 三路区分）
check('normalizeKey 关键用例', () => {
  assert.equal(normalizeKey('CCTV1综合'), 'CCTV1')
  assert.equal(normalizeKey('CCTV-1高清'), 'CCTV1')
  assert.equal(normalizeKey('CCTV-1综合HD'), 'CCTV1')
  assert.equal(normalizeKey('CCTV5体育'), 'CCTV5')
  assert.equal(normalizeKey('CCTV5+体育赛事'), 'CCTV5+')
  assert.equal(normalizeKey('CCTV5加'), 'CCTV5+')          // 「加」当作 +
  assert.equal(normalizeKey('CCTV4中文国际'), 'CCTV4')
  assert.equal(normalizeKey('CCTV4欧洲'), 'CCTV4欧')        // 欧洲单独成 key，避免覆盖中文国际
  assert.equal(normalizeKey('CCTV4美洲'), 'CCTV4美')
  assert.equal(normalizeKey('湖南卫视HD'), normalizeKey('湖南卫视')) // 清晰度后缀不影响匹配
})

// 2) issue #39 列出的别名清单 → 规范名（咪咕 EPG 频道名）
const cases = {
  'CCTV1综合': ['CCTV1', 'CCTV1综合', 'CCTV-1综合', 'CCTV-1', 'CCTV1HD', 'CCTV1高清',
    'CCTV1综合HD', 'CCTV1综合高清', 'CCTV-1综合HD', 'CCTV-1综合高清', 'CCTV-1HD', 'CCTV-1高清'],
  'CCTV2财经': ['CCTV2', 'CCTV2财经', 'CCTV-2财经', 'CCTV-2', 'CCTV2HD', 'CCTV2高清',
    'CCTV-2财经高清', 'CCTV-2HD', 'CCTV-2高清'],
  'CCTV3综艺': ['CCTV3', 'CCTV3综艺', 'CCTV-3综艺', 'CCTV-3', 'CCTV3HD', 'CCTV3高清', 'CCTV-3综艺HD'],
  'CCTV4中文国际': ['CCTV4', 'CCTV4国际', 'CCTV4中文国际', 'CCTV-4', 'CCTV4HD', 'CCTV4高清', 'CCTV-4中文国际高清'],
  'CCTV5体育': ['CCTV5', 'CCTV-5', 'CCTV5高清', 'CCTV5体育', 'CCTV-5体育HD'],
  'CCTV5+体育赛事': ['CCTV5+', 'CCTV5+体育赛事', 'CCTV-5+', 'CCTV5加', 'CCTV5+高清'],
  'CCTV4欧洲': ['CCTV4欧洲', 'CCTV-4欧洲', 'CCTV4欧洲高清'],
  'CCTV4美洲': ['CCTV4美洲', 'CCTV-4美洲HD'],
}
for (const [canonical, aliases] of Object.entries(cases)) {
  check(`别名归一 → ${canonical}（${aliases.length} 种写法）`, () => {
    for (const alias of aliases) {
      assert.equal(normalizeTvgName(alias), canonical, `「${alias}」应归一为「${canonical}」，实际「${normalizeTvgName(alias)}」`)
    }
  })
}

// 3) 无对应规范名时返回 null，绝不误改
check('无法匹配的名字返回 null（不误改）', () => {
  assert.equal(normalizeTvgName('某体育赛事直播回看'), null)
  assert.equal(normalizeTvgName(''), null)
  assert.equal(normalizeTvgName('翡翠台'), null) // 港台台（测试环境无 EPG，预期未命中）
})

// 4) issue #40：去运营商/信源后缀，让带「（电信）」等标识的常见频道也能归一（EPG 匹配受益）
check('normalizeKey 去运营商/信源后缀', () => {
  assert.equal(normalizeKey('湖南卫视（电信）'), normalizeKey('湖南卫视'))
  assert.equal(normalizeKey('湖南卫视(联通)'), normalizeKey('湖南卫视'))
  assert.equal(normalizeKey('浙江卫视 移动'), normalizeKey('浙江卫视'))
  assert.equal(normalizeKey('东方卫视IPTV'), normalizeKey('东方卫视'))
  assert.equal(normalizeKey('CCTV1高清（电信）'), 'CCTV1')   // CCTV 仍按频道号收敛
  // 不误伤频道身份：括号里非运营商标注（资讯/国际等）不应被当成运营商剔除
  assert.notEqual(normalizeKey('凤凰资讯'), normalizeKey('凤凰中文'))
})

// 5) issue #40：台标匹配名清洗到公共库（fanmingming）短文件名约定
check('logoMatchName 清洗到公共库短名', () => {
  // CCTV：收敛到短名，保留 +、CCTV4 三路全称（fanmingming 实测 CCTV1.png/CCTV5+.png/CCTV4欧洲.png 存在）
  assert.equal(logoMatchName('CCTV1高清（电信）'), 'CCTV1')
  assert.equal(logoMatchName('CCTV-1综合'), 'CCTV1')
  assert.equal(logoMatchName('CCTV5+体育赛事'), 'CCTV5+')
  assert.equal(logoMatchName('CCTV5加'), 'CCTV5+')
  assert.equal(logoMatchName('CCTV4中文国际'), 'CCTV4')
  assert.equal(logoMatchName('CCTV4欧洲'), 'CCTV4欧洲')      // 不砍成 CCTV4欧（库里是全称）
  assert.equal(logoMatchName('CCTV4美洲HD'), 'CCTV4美洲')
  // 中文「央视N套」写法也要收敛到 CCTVN（issue #38 截图里的真实频道：央视1套高清；库里只有 CCTV1.png）
  assert.equal(logoMatchName('央视1套高清'), 'CCTV1')
  assert.equal(logoMatchName('央视5套体育'), 'CCTV5')
  assert.equal(logoMatchName('央视十三套'), 'CCTV13')
  // 非 CCTV：去清晰度/运营商标注，保留大小写与中文原样
  assert.equal(logoMatchName('湖南卫视（电信）'), '湖南卫视')
  assert.equal(logoMatchName('湖南卫视高清'), '湖南卫视')
  assert.equal(logoMatchName('Discovery高清'), 'Discovery') // 英文台名保大小写，不大写化
  assert.equal(logoMatchName('凤凰中文'), '凤凰中文')        // 干净名原样返回
  assert.equal(logoMatchName(''), '')
})

// 6) issue #56：CCTV 4K / 8K 超高清是独立频道，归一时不能和 CCTV4 / CCTV8 撞成同一台
check('CCTV 4K/8K 与普通频道区分（issue #56）', () => {
  // normalizeKey：4K/8K 各自独立的 key
  assert.equal(normalizeKey('CCTV4K'), 'CCTV4K')
  assert.equal(normalizeKey('CCTV-4K'), 'CCTV4K')
  assert.equal(normalizeKey('CCTV4K超高清'), 'CCTV4K')
  assert.equal(normalizeKey('CCTV-4k高码'), 'CCTV4K')
  assert.equal(normalizeKey('cctv4k_10m'), 'CCTV4K')
  assert.equal(normalizeKey('CCTV8K'), 'CCTV8K')
  assert.equal(normalizeKey('CCTV-8K超高清[3840*2160]'), 'CCTV8K')
  // 关键断言：4K/8K 不再与普通 CCTV4/CCTV8 同 key
  assert.notEqual(normalizeKey('CCTV4'), normalizeKey('CCTV4K'))
  assert.notEqual(normalizeKey('CCTV8'), normalizeKey('CCTV8K'))
  // 普通 CCTV4/CCTV8 不受影响
  assert.equal(normalizeKey('CCTV4'), 'CCTV4')
  assert.equal(normalizeKey('CCTV-4中文国际'), 'CCTV4')
  assert.equal(normalizeKey('CCTV8电视剧'), 'CCTV8')
  // CCTV5+ / CCTV4欧美 不被误判（K 捕获不影响 +、欧、美）
  assert.equal(normalizeKey('CCTV5+体育赛事'), 'CCTV5+')
  assert.equal(normalizeKey('CCTV4欧洲'), 'CCTV4欧')
  // logoMatchName 同步区分
  assert.equal(logoMatchName('CCTV4K超高清'), 'CCTV4K')
  assert.equal(logoMatchName('CCTV-8K超高清'), 'CCTV8K')
  assert.notEqual(logoMatchName('CCTV4'), logoMatchName('CCTV4K'))
})

// 7) issue #62：繁体频道名归一时转简体，能对上简体规范名
check('繁体 → 简体 归一（issue #62）', () => {
  assert.equal(normalizeKey('鳳凰衛視'), normalizeKey('凤凰卫视'))
  assert.equal(normalizeKey('東森綜合台'), normalizeKey('东森综合台'))
  assert.equal(normalizeKey('緯來體育'), normalizeKey('纬来体育'))
  assert.equal(normalizeKey('中天新聞'), normalizeKey('中天新闻'))
  assert.equal(normalizeKey('電視劇場'), normalizeKey('电视剧场'))
  assert.equal(normalizeTvgName('CCTV1綜合'), 'CCTV1综合')   // 繁体也能命中 CCTV 规范名
  assert.equal(logoMatchName('鳳凰衛視'), logoMatchName('凤凰卫视'))
  assert.equal(logoMatchName('體育'), '体育')                // 台标匹配名也转简体
})

// 8) issue #97：凤凰系长短名收敛，内置长名（凤凰卫视中文台）与外部 EPG 短名（凤凰中文）能配对
check('凤凰系长短名收敛（issue #97）', () => {
  // 内置列表长名 ↔ 肥羊 EPG 短名
  assert.equal(normalizeKey('凤凰卫视中文台'), normalizeKey('凤凰中文'))
  assert.equal(normalizeKey('凤凰卫视资讯台'), normalizeKey('凤凰资讯'))
  assert.equal(normalizeKey('凤凰卫视香港台'), normalizeKey('凤凰香港'))
  assert.equal(normalizeKey('凤凰卫视电影台'), normalizeKey('凤凰电影'))
  // 中间写法与繁体也收敛到同一 key
  assert.equal(normalizeKey('凤凰资讯台'), normalizeKey('凤凰资讯'))
  assert.equal(normalizeKey('鳳凰衛視資訊台'), normalizeKey('凤凰资讯'))
  assert.equal(normalizeKey('鳳凰衛視中文台'), normalizeKey('凤凰中文'))
  assert.equal(normalizeKey('凤凰中文HD'), normalizeKey('凤凰卫视中文台'))
  // 不同凤凰频道互不误并；裸「凤凰卫视」不收敛到任何具体频道
  assert.notEqual(normalizeKey('凤凰中文'), normalizeKey('凤凰资讯'))
  assert.notEqual(normalizeKey('凤凰卫视'), normalizeKey('凤凰中文'))
  assert.notEqual(normalizeKey('凤凰卫视'), normalizeKey('凤凰资讯'))
})

// 9) 统一频道显示名：比节目单配对严一档，4K / 8K 线路和高清线路不互相顶替。
// 节目单照作者自用实例的样子：湖南、浙江卫视只有带 4K 的规范名，江苏卫视只有不带的。
writeFileSync(join(DATA_DIR, 'playback.xml'), `<?xml version="1.0" encoding="UTF-8"?><tv>${
  ['江苏卫视', 'CCTV16奥林匹克', 'CCTV4K超高清', '浙江卫视4K', '湖南卫视4K', '广东4K超高清', '凤凰卫视中文台']
    .map(id => `<channel id="${id}"><display-name>${id}</display-name></channel>`).join('')
}</tv>`)

check('统一显示名：常见写法照旧统一', () => {
  const unify = getDisplayNameLookup()
  for (const name of ['CCTV-1', 'CCTV1 HD', 'CCTV-1高清', '央视一套']) assert.equal(unify(name, ''), 'CCTV1综合', name)
  assert.equal(unify('CCTV16', ''), 'CCTV16奥林匹克')
  assert.equal(unify('CCTV-4K', ''), 'CCTV4K超高清')
  assert.equal(unify('江苏卫视高清', ''), '江苏卫视')
  assert.equal(unify('鳳凰中文', ''), '凤凰卫视中文台')
  assert.equal(unify('民視 HD', ''), null)                    // 节目单里没有的台不动
})

check('统一显示名：高清线路不改成 4K，4K 线路不丢 4K', () => {
  const unify = getDisplayNameLookup()
  // 节目单只有「湖南卫视4K」：高清线路统一成去掉 4K 的台名，不是「湖南卫视4K」
  for (const name of ['湖南卫视', '湖南卫视HD', '湖南卫视 高清', '湖南卫视(电信)']) assert.equal(unify(name, ''), '湖南卫视', name)
  for (const name of ['湖南卫视 4K', '湖南卫视-UHD', '湖南卫视超高清']) assert.equal(unify(name, ''), '湖南卫视4K', name)
  assert.equal(unify('浙江卫视', '浙江卫视'), '浙江卫视')
  // 节目单只有不带 4K 的规范名：4K 线路保持原名
  assert.equal(unify('江苏卫视4K', ''), null)
  assert.equal(unify('CCTV16 4K', ''), null)
  // 「广东移动」去掉运营商词后和「广东4K超高清」同 key，不能改成它，也不能改成「广东」
  assert.equal(unify('广东移动', ''), null)
  assert.equal(unify('广东4K', ''), '广东4K超高清')
  // 节目单配对不受影响：高清的湖南卫视照旧配到「湖南卫视4K」的节目单
  assert.equal(normalizeTvgName('湖南卫视'), '湖南卫视4K')
  assert.equal(normalizeTvgName('江苏卫视4K'), '江苏卫视')
})

check('统一显示名：tvg-name 比不上时再认显示名', () => {
  const unify = getDisplayNameLookup()
  assert.equal(unify('湖南卫视HD', 'hunan'), '湖南卫视')
  assert.equal(unify('CCTV-1', '央视综合频道'), 'CCTV1综合')
  assert.equal(unify('综合频道', 'CCTV1'), 'CCTV1综合')        // tvg-name 认得出的，照旧以它为准
  assert.equal(unify('某个台', 'A01'), null)
})

check('统一显示名：别名规则照旧生效，明写的 4K 别名也认', () => {
  writeFileSync(join(DATA_DIR, 'channel-aliases.json'), JSON.stringify({
    '翡翠台': ['TVB翡翠', '翡翠台 4K'],
    '停用台': { aliases: ['停用别名'], enabled: false },
  }))
  const unify = getDisplayNameLookup()
  assert.equal(unify('TVB翡翠 HD', ''), '翡翠台')
  assert.equal(unify('翡翠台4K', ''), '翡翠台')               // 别名里明写了 4K 的写法
  assert.equal(unify('TVB翡翠 4K', ''), null)                 // 没写的 4K 线路不动
  assert.equal(unify('停用别名', ''), null)
  assert.equal(unify('湖南卫视HD', ''), '湖南卫视')            // 别的台不受影响
})

check('tvg-name：分 4K / 8K 档，同档没有规范名时保留源里的名字', () => {
  const tvg = getTvgNameLookup()
  assert.equal(tvg('CCTV-1', 'CCTV-1'), 'CCTV1综合')
  assert.equal(tvg('湖南卫视HD', '湖南卫视HD'), '湖南卫视')
  assert.equal(tvg('湖南卫视 4K', '湖南卫视 4K'), '湖南卫视4K')
  assert.equal(tvg('江苏卫视 4K', '江苏卫视 4K'), '江苏卫视 4K')
  assert.equal(tvg('广东移动', '广东移动'), '广东移动')
  // 源里 tvg-name 的档写错了，以显示名为准
  assert.equal(tvg('湖南卫视', '湖南卫视4K'), '湖南卫视')
  assert.equal(tvg('江苏卫视 4K', '江苏卫视'), '江苏卫视 4K')
  // 显示名认不出、tvg-name 认得出的照旧
  assert.equal(tvg('综合频道', 'CCTV1'), 'CCTV1综合')
})

// 10) applyConfig：开关打开时只改显示名；tvg-id / tvg-name 规整照旧
{
  for (const k of ['log', 'info', 'warn']) {
    const orig = console[k]
    console[k] = (...a) => { if (a.some(x => typeof x === 'string' && /应用播放列表配置|配置应用完成|配置文件不存在/.test(x))) return; orig.apply(console, a) }
  }
  const { parseInterfaceTxt, applyConfig } = await import('../utils/playlistConfig.js')
  const content = [
    '#EXTM3U',
    '#EXTINF:-1 group-title="订阅",CCTV-1', 'http://a.example/1.m3u8',
    '#EXTINF:-1 tvg-name="湖南卫视" group-title="订阅",湖南卫视', 'http://a.example/2.m3u8',
    '#EXTINF:-1 tvg-id="hunan" tvg-name="hunan" group-title="订阅",湖南卫视HD', 'http://a.example/3.m3u8',
    '#EXTINF:-1 group-title="订阅",CCTV16 4K', 'http://a.example/4.m3u8',
    '#EXTINF:-1 group-title="订阅",湖南卫视 4K', 'http://a.example/5.m3u8',
  ].join('\n')
  const rows = applyConfig(parseInterfaceTxt({ content, withStatus: false }), {}).flatMap(g => g.channels)
  const of = (url) => rows.find(c => c.url === url)

  check('applyConfig：显示名按严一档的规则改，节目单属性照旧规整', () => {
    assert.equal(of('http://a.example/1.m3u8').name, 'CCTV1综合')
    assert.equal(of('http://a.example/2.m3u8').name, '湖南卫视')
    assert.equal(of('http://a.example/2.m3u8').tvgId, '湖南卫视4K')     // 节目单照旧配到 4K 那份
    assert.equal(of('http://a.example/2.m3u8').tvgName, '湖南卫视')     // tvg-name 不叫 4K（索映列表显示它）
    assert.equal(of('http://a.example/3.m3u8').name, '湖南卫视')
    assert.equal(of('http://a.example/3.m3u8').tvgName, 'hunan')   // tvg-name 认不出的不动，只统一显示名
    assert.equal(of('http://a.example/4.m3u8').name, 'CCTV16 4K')
    assert.equal(of('http://a.example/4.m3u8').tvgId, 'CCTV16奥林匹克')
    assert.equal(of('http://a.example/4.m3u8').tvgName, 'CCTV16 4K')
    assert.equal(of('http://a.example/5.m3u8').name, '湖南卫视4K')
    assert.equal(of('http://a.example/5.m3u8').tvgId, '湖南卫视4K')
    assert.equal(of('http://a.example/5.m3u8').tvgName, '湖南卫视4K')
  })

  check('applyConfig：手动重命名优先', () => {
    const groups = parseInterfaceTxt({ content, withStatus: false })
    const first = groups[0].channels[0]
    const renamed = applyConfig(groups, { channelRenameMap: { [`${groups[0].name}::${first.id}`]: '我的一套' } }).flatMap(g => g.channels)
    assert.equal(renamed.find(c => c.url === 'http://a.example/1.m3u8').name, '我的一套')
  })
}

rmSync(DATA_DIR, { recursive: true, force: true })
console.log(`\n全部通过：${passed} 组 ✅`)
