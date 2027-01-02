#!/usr/bin/env node
/**
 * 第三方订阅自带的回看声明贯通测试（issue #190）。
 *
 * 背景：订阅头声明的是咪咕回看模板 `?playbackbegin=…&playbackend=…`，没在行内声明的
 * 频道都继承它。第三方订阅自带的 `catchup-source="?playseek=…"` 和 `catchup-days` 以前
 * 在解析时被丢掉，频道只能继承咪咕模板：服务端忽略陌生参数照给直播，播放器不报错，
 * 表现为「直接订阅能回放、导入后只有咪咕能回放」。
 *
 * 不变量：
 *  - 解析：行内与订阅文件头的 catchup / catchup-days / catchup-source 都收下，
 *    逐字段行内优先；兼容 Kodi 的别名 catchup-type / tvg-rec / timeshift，SIPTV 的
 *    timeshift="N" 在没声明模式时按 shift 处理；完整地址模板没模式时补成 default；
 *  - 贯通：订阅 → 频道 → interface.txt → 回读 → 配置档重生成 → 对外输出，一路不丢；
 *    组内去重、「复制到分组」的副本也不丢；
 *  - 零回归：没有声明的频道不长出字段、输出逐字节不变、照旧继承订阅头；
 *    模块的 catchup="none"（issue #119）照旧；
 *  - 消毒：模式过白名单、天数只收正整数、模板含引号 / 换行 / 控制字符 / ${replace}
 *    或超长者整条拒收（订阅是不可信输入）；逗号放行，回读 interface.txt 时频道名
 *    不被属性值里的逗号切坏（issue #200）。
 *  - 回看兼容（issue #265）：播放请求里没展开的模板参数丢掉、不再转给上游；Unix 时间戳
 *    utc / utcend / lutc 换成北京时间 playbackbegin / playbackend；?catchup=shift 订阅把咪咕模板
 *    换成行内 catchup="shift" catchup-days="7"，第三方模板和 none 不动，默认订阅不变。
 *  - 回看只写在频道行（issue #307）：?catchup=inline 订阅的文件头不写回看声明，继承来的字段
 *    在每个频道行内写明，第三方模板和 none 不动。
 *
 * 运行： node scripts/test-catchup.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(tmpdir(), 'iptv-catchup-test-'))
process.env.mdataDir = TMP
process.env.menableTvgNormalize = 'false'
process.env.menableDisplayNameUnify = 'false'

const { parsePlaylistContent, ExternalSourceManager } = await import('../utils/externalSources.js')
const { generateM3u8, parseInterfaceTxt } = await import('../utils/playlistConfig.js')
const { parseCatchupAttrs, resolveCatchup, sanitizeCatchup, renderCatchupAttrs, sourceCatchupDefaults, withSourceCatchup, createCatchupRenderer, HEADER_CATCHUP } = await import('../utils/channelCatchup.js')
const { dedupeAllChannels } = await import('../utils/channelMerger.js')
const { interfaceStr, channel } = await import('../utils/appUtils.js')
const { registerRefResolver } = await import('../extractors/registry.js')
const { normalizeCatchupParams, toInlineCatchupPlaylist, toShiftCatchupPlaylist, SHIFT_CATCHUP } = await import('../utils/channelCatchup.js')
const { storedProgrammeStop } = await import('../utils/epgHistory.js')

let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✅ ${name}`) }

console.log('第三方订阅回看声明贯通测试 (issue #190)')

// issue #190 报告里的原始写法
const PLAYSEEK = '?playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}'
// issue #200：运营商 IPTV 回放地址，rrsip 用逗号列出多台服务器
const RRSIP = 'rtsp://iptv.example/PLTV/88888905/224/3221227218/ch_0.smil?rrsip=10.0.0.1,rrsip=10.0.0.2&zoneoffset=480&playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}'
const MIGU_HEADER ='#EXTM3U x-tvg-url="${replace}/playback.xml" catchup="append" catchup-source="?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}"'

try {
  // ---- 解析 ----
  await check('解析：行内 catchup / catchup-days / catchup-source 收进频道（issue #190 原始写法）', () => {
    const [ch] = parsePlaylistContent([
      '#EXTM3U',
      `#EXTINF:-1 tvg-id="CCTV1" tvg-logo="http://l/1.png" catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" group-title="央视",CCTV-1`,
      'http://example.com/live/cctv1.m3u8',
    ].join('\n'))
    assert.equal(ch.name, 'CCTV-1')
    assert.equal(ch.group, '央视')
    assert.equal(ch.catchup, 'append')
    assert.equal(ch.catchupDays, 7)
    assert.equal(ch.catchupSource, PLAYSEEK)
  })

  await check('解析：只在订阅文件头声明时，对其后所有频道生效', () => {
    const channels = parsePlaylistContent([
      `#EXTM3U x-tvg-url="http://e/epg.xml" catchup="append" catchup-days="3" catchup-source="${PLAYSEEK}"`,
      '#EXTINF:-1 group-title="卫视",A',
      'http://h/a.m3u8',
      '#EXTINF:-1 group-title="卫视",B',
      'http://h/b.m3u8',
    ].join('\n'))
    for (const ch of channels) {
      assert.deepEqual([ch.catchup, ch.catchupDays, ch.catchupSource], ['append', 3, PLAYSEEK], ch.name)
    }
  })

  await check('解析：逐字段行内优先，行内没写的沿用文件头', () => {
    const [ch] = parsePlaylistContent([
      `#EXTM3U catchup="append" catchup-days="3" catchup-source="${PLAYSEEK}"`,
      '#EXTINF:-1 catchup-days="7" group-title="卫视",A',
      'http://h/a.m3u8',
    ].join('\n'))
    assert.equal(ch.catchup, 'append')
    assert.equal(ch.catchupDays, 7)
    assert.equal(ch.catchupSource, PLAYSEEK)
  })

  await check('解析：行内 catchup="none" 关掉文件头的回看，天数和模板一并不带', () => {
    const [ch] = parsePlaylistContent([
      `#EXTM3U catchup="append" catchup-days="3" catchup-source="${PLAYSEEK}"`,
      '#EXTINF:-1 catchup="none" group-title="卫视",A',
      'http://h/a.m3u8',
    ].join('\n'))
    assert.deepEqual(sanitizeCatchup(ch), { catchup: 'none' })
  })

  await check('解析：拼接的多段列表，遇到新的 #EXTM3U 换用新的文件头', () => {
    const [a, b] = parsePlaylistContent([
      `#EXTM3U catchup="append" catchup-source="${PLAYSEEK}"`,
      '#EXTINF:-1 group-title="g",A',
      'http://h/a.m3u8',
      '#EXTM3U x-tvg-url="http://e/epg.xml"',
      '#EXTINF:-1 group-title="g",B',
      'http://h/b.m3u8',
    ].join('\n'))
    assert.equal(a.catchupSource, PLAYSEEK)
    assert.equal('catchupSource' in b, false, '第二段文件头没声明，不得沿用第一段的模板')
  })

  await check('解析：天数兼容别名 tvg-rec / timeshift，catchup-days 优先', () => {
    assert.equal(parseCatchupAttrs('#EXTINF:-1 tvg-rec="5",A').catchupDays, 5)
    assert.equal(parseCatchupAttrs('#EXTINF:-1 timeshift="4",A').catchupDays, 4)
    assert.equal(parseCatchupAttrs('#EXTINF:-1 catchup-days="7" tvg-rec="5",A').catchupDays, 7)
    assert.equal(parseCatchupAttrs('#EXTINF:-1 catchup-days="x" tvg-rec="5",A').catchupDays, 5, '主属性不合法时退到别名')
  })

  await check('解析：属性写在逗号之后（issue #84 写法）也能认出', () => {
    const [ch] = parsePlaylistContent('#EXTINF:-1 tvg-logo="x",catchup="append",catchup-days="2",A\nhttp://h/a.m3u8')
    assert.equal(ch.catchup, 'append')
    assert.equal(ch.catchupDays, 2)
  })

  await check('解析：x-catchup 之类的前缀属性不误中', () => {
    assert.deepEqual(parseCatchupAttrs('#EXTINF:-1 x-catchup="append" x-catchup-days="7",A'), {})
  })

  await check('零回归：没有任何回看声明的频道不长出字段（旧频道对象形状不变）', () => {
    const [ch] = parsePlaylistContent('#EXTM3U\n#EXTINF:-1 group-title="央视",CCTV1\nhttp://h/c.m3u8')
    for (const key of ['catchup', 'catchupDays', 'catchupSource']) assert.equal(key in ch, false, key)
  })

  // ---- 消毒 ----
  await check('消毒：模式过白名单并统一小写，白名单外的丢弃', () => {
    assert.deepEqual(sanitizeCatchup({ catchup: 'Append' }), { catchup: 'append' })
    assert.deepEqual(sanitizeCatchup({ catchup: 'evil' }), {})
    assert.deepEqual(sanitizeCatchup({ catchup: 'default', catchupSource: 'http://h/a.m3u8?start=${start}' }),
      { catchup: 'default', catchupSource: 'http://h/a.m3u8?start=${start}' })
  })

  await check('消毒：天数只收 1～365 的整数', () => {
    for (const bad of ['0', '-1', '7.5', 'abc', '366', '', ' ']) {
      assert.equal(sanitizeCatchup({ catchupDays: bad }).catchupDays, undefined, JSON.stringify(bad))
    }
    assert.equal(sanitizeCatchup({ catchupDays: ' 7 ' }).catchupDays, 7)
    assert.equal(sanitizeCatchup({ catchupDays: 30 }).catchupDays, 30)
  })

  await check('消毒：模板含引号 / 换行 / 控制字符者整条拒收，不撑破 EXTINF', () => {
    for (const bad of [
      '?a="b"',
      '?playseek=1\n#EXTINF:-1 ,注入\nhttp://evil/x.m3u8',
      '?playseek=1\r2',
      '?playseek=\u0000',
    ]) {
      assert.equal(sanitizeCatchup({ catchupSource: bad }).catchupSource, undefined, JSON.stringify(bad))
      assert.equal(renderCatchupAttrs({ catchup: 'append', catchupSource: bad }), ' catchup="append"')
    }
  })

  await check('消毒：模板里的逗号放行，频道名、分组不受影响（issue #200 原始写法）', () => {
    assert.equal(sanitizeCatchup({ catchupSource: RRSIP }).catchupSource, RRSIP)
    const [ch] = parsePlaylistContent(`#EXTINF:-1 tvg-id="广东卫视333" tvg-logo="" catchup="default" catchup-days="7" catchup-source="${RRSIP}" group-title="卫视",广东卫视\nrtp://239.77.0.1:5146`)
    assert.equal(ch.name, '广东卫视')
    assert.equal(ch.group, '卫视')
    assert.deepEqual(sanitizeCatchup(ch), { catchup: 'default', catchupDays: 7, catchupSource: RRSIP })
    assert.equal(renderCatchupAttrs(ch), ` catchup="default" catchup-days="7" catchup-source="${RRSIP}"`)
  })

  await check('消毒：模板里的 ${replace} 拒收，访问密码 / 令牌不外泄给第三方', () => {
    // 对外输出时 ${replace} 会换成本机地址连同访问前缀（/<pass> 或 /u/<token>）
    assert.equal(sanitizeCatchup({ catchupSource: 'http://evil/?h=${replace}' }).catchupSource, undefined)
  })

  await check('消毒：超长模板拒收', () => {
    assert.equal(sanitizeCatchup({ catchupSource: `?a=${'x'.repeat(2000)}` }).catchupSource, undefined)
  })

  await check('消毒：中间夹空白（含 U+2028 / NBSP / NEL）或以 = 结尾的模板拒收，首尾空白照常去掉', () => {
    // 写回后收尾引号紧跟其后：`…&group-title=` 拼成 `group-title="`，` source-ids=` 会被输出剥离正则吃掉
    for (const bad of ['?a=1 b', '?a=1\u2028b', '?a=1\u00a0b', '?a=1\u0085b', '?playseek=${(b)yyyyMMddHHmmss}&group-title=', '?k=${re source-ids=']) {
      assert.equal(sanitizeCatchup({ catchupSource: bad }).catchupSource, undefined, JSON.stringify(bad))
    }
    assert.equal(sanitizeCatchup({ catchupSource: ` ${PLAYSEEK} ` }).catchupSource, PLAYSEEK)
  })

  await check('resolveCatchup：文件头 none、行内开启时以行内为准', () => {
    assert.deepEqual(resolveCatchup({ catchup: 'none' }, '#EXTINF:-1 catchup="append" catchup-days="7",A'), { catchup: 'append', catchupDays: 7 })
    assert.deepEqual(resolveCatchup({ catchup: 'none' }, '#EXTINF:-1 catchup-days="7",A'), { catchup: 'none' })
  })

  await check('解析：模式兼容 Kodi 的别名 catchup-type，catchup 优先（文件头、行内都认）', () => {
    assert.equal(parseCatchupAttrs('#EXTINF:-1 catchup-type="flussonic",A').catchup, 'flussonic')
    assert.equal(parseCatchupAttrs('#EXTINF:-1 catchup="append" catchup-type="shift",A').catchup, 'append')
    const [ch] = parsePlaylistContent([
      `#EXTM3U catchup-type="append" catchup-source="${PLAYSEEK}"`,
      '#EXTINF:-1 group-title="g",A',
      'http://h/a.m3u8',
    ].join('\n'))
    assert.equal(ch.catchup, 'append')
    assert.equal(ch.catchupSource, PLAYSEEK)
  })

  await check('完整地址模板没有合法模式时补成 default，不让订阅头的 append 把它拼到直播地址后面', () => {
    const TVOD = 'http://cdn.example.com/tvod/a.m3u8?start={utc}&end={utcend}'
    for (const line of [
      `#EXTINF:-1 catchup-days="3" catchup-source="${TVOD}",A`,
      `#EXTINF:-1 catchup="flussonic-dash" catchup-source="${TVOD}",A`,   // 白名单外的模式
    ]) {
      const [ch] = parsePlaylistContent(`${line}\nhttp://cdn.example.com/live/a.m3u8`)
      assert.equal(ch.catchup, 'default', line)
      assert.ok(renderCatchupAttrs(ch).startsWith(' catchup="default"'), renderCatchupAttrs(ch))
    }
    // 查询串模板不补：它本来就是给 append 用的，交给文件头 / 订阅头的模式
    assert.equal(parseCatchupAttrs(`#EXTINF:-1 catchup-source="${PLAYSEEK}",A`).catchup, undefined)
  })

  await check('补模式只在合并后判断一次：文件头的完整地址被行内相对模板盖掉时不补 default，也不挡 timeshift', () => {
    const header = '#EXTM3U catchup-source="http://h/cu/{catchup-id}?s=${(b)yyyyMMddHHmmss}"'
    const parse = line => parsePlaylistContent(`${header}\n${line}\nhttp://h/live/1.m3u8`)[0]
    assert.deepEqual(sanitizeCatchup(parse(`#EXTINF:-1 catchup-source="${PLAYSEEK}",A`)), { catchupSource: PLAYSEEK })
    assert.equal(parse('#EXTINF:-1 timeshift="7",A').catchup, 'shift')
    assert.equal(parse('#EXTINF:-1 group-title="g",A').catchup, 'default', '只有文件头的完整地址模板时照常补 default')
  })

  await check('SIPTV 写法：只有 timeshift="N" 时按 shift 加 N 天；已有模式时只取天数；tvg-rec 只当天数', () => {
    const parse = (header, line) => parsePlaylistContent(`${header}\n${line}\nhttp://h/a.m3u8`)[0]
    assert.deepEqual(sanitizeCatchup(parse('#EXTM3U', '#EXTINF:-1 timeshift="7" group-title="g",A')), { catchup: 'shift', catchupDays: 7 })
    assert.deepEqual(sanitizeCatchup(parse(`#EXTM3U catchup="append" catchup-source="${PLAYSEEK}"`, '#EXTINF:-1 timeshift="7",A')),
      { catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
    assert.deepEqual(sanitizeCatchup(parse('#EXTM3U', '#EXTINF:-1 tvg-rec="3",A')), { catchupDays: 3 })
    assert.equal(renderCatchupAttrs(parse('#EXTM3U', '#EXTINF:-1 timeshift="7",A')), ' catchup="shift" catchup-days="7"')
  })

  // ---- 生成 ----
  await check('生成 m3u：回看属性写进 EXTINF，模板里的 ${(b)…} 原样保留', () => {
    const out = generateM3u8([{
      name: '央视',
      channels: [{ tvgId: 'A', tvgName: 'A', logo: '', name: 'A', url: 'http://h/a.m3u8', catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK }],
    }])
    assert.ok(out.includes(`#EXTINF:-1 tvg-id="A" tvg-name="A" tvg-logo="" catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" group-title="央视",A\n`), out)
  })

  await check('零回归：没有声明的频道，生成结果与旧格式逐字节一致', () => {
    const ch = { tvgId: 'CCTV1', tvgName: 'CCTV1', logo: 'http://h/l.png', name: 'CCTV1', url: 'http://h/c.m3u8' }
    const out = generateM3u8([{ name: '央视', channels: [ch] }])
    assert.ok(out.startsWith(`${MIGU_HEADER}\n`), '订阅头不变')
    assert.ok(out.endsWith('#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV1" tvg-logo="http://h/l.png" group-title="央视",CCTV1\nhttp://h/c.m3u8\n'), out)
  })

  await check('文件头常量与订阅头一致', () => {
    assert.equal(`#EXTM3U x-tvg-url="\${replace}/playback.xml"${renderCatchupAttrs(HEADER_CATCHUP)}`, MIGU_HEADER)
  })

  await check('行内回看声明之后，缺的字段按文件头补写（酷9 把 none 带到后面的频道，12-04 群反馈）', () => {
    const render = createCatchupRenderer()
    const MIGU = HEADER_CATCHUP.catchupSource
    // 第一条声明之前照旧不写
    assert.equal(render({}), '')
    assert.equal(render({ catchup: 'none' }), ' catchup="none"')
    // 之后没写回看的：整份文件头写出来
    assert.equal(render({}), ` catchup="append" catchup-source="${MIGU}"`)
    // 只写了天数：补模式和咪咕模板，天数照留
    assert.equal(render({ catchupDays: 7 }), ` catchup="append" catchup-days="7" catchup-source="${MIGU}"`)
    // 只写了相对模板：补模式，模板用自己的
    assert.equal(render({ catchupSource: PLAYSEEK }), ` catchup="append" catchup-source="${PLAYSEEK}"`)
    // 自己写全了的、不拼模板的模式、none：原样
    assert.equal(render({ catchup: 'default', catchupSource: RRSIP }), ` catchup="default" catchup-source="${RRSIP}"`)
    assert.equal(render({ catchup: 'shift', catchupDays: 3 }), ' catchup="shift" catchup-days="3"')
    assert.equal(render({ catchup: 'none' }), ' catchup="none"')
    // 每份列表各用一个，互不影响
    assert.equal(createCatchupRenderer()({}), '')
  })

  await check('生成 m3u：咪咕与央视频合并后，央视频那台下面的咪咕频道显式带回看；重生成结果不变', () => {
    const ch = (name, extra = {}) => ({ tvgId: name, tvgName: name, logo: '', name, url: `http://h/${encodeURIComponent(name)}`, ...extra })
    const groups = [
      { name: '央视', channels: [ch('CCTV1'), ch('CCTV1 央视频', { catchup: 'none' }), ch('CCTV2')] },
      { name: '卫视', channels: [ch('湖南卫视')] },
    ]
    const out = generateM3u8(groups)
    const lineOf = name => out.split('\n').find(line => line.endsWith(`,${name}`))
    assert.equal(lineOf('CCTV1'), '#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV1" tvg-logo="" group-title="央视",CCTV1')
    assert.match(lineOf('CCTV1 央视频'), / catchup="none" /)
    for (const name of ['CCTV2', '湖南卫视']) {
      assert.ok(lineOf(name).includes(` catchup="append" catchup-source="${HEADER_CATCHUP.catchupSource}" `), lineOf(name))
    }
    // 补写出来的属性回读后再生成，结果一字不差
    const reparsed = parseInterfaceTxt({ content: out })
    assert.equal(generateM3u8(reparsed.map(g => ({ name: g.name, channels: g.channels }))), out)
    // 整份列表都没有行内声明：输出不变
    const plain = generateM3u8([{ name: '央视', channels: [ch('CCTV1'), ch('CCTV2')] }])
    assert.ok(plain.split('\n').filter(line => line.startsWith('#EXTINF')).every(line => !line.includes(' catchup=')), plain)
  })

  await check('零回归：模块的 catchup:"none"（issue #119）输出不变', () => {
    assert.equal(renderCatchupAttrs({ catchup: 'none' }), ' catchup="none"')
    assert.equal(renderCatchupAttrs({}), '')
    assert.equal(renderCatchupAttrs({ catchup: 'none', catchupDays: 7, catchupSource: PLAYSEEK }), ' catchup="none"')
  })

  await check('往返：解析 → 生成 → 再解析，回看声明不丢', () => {
    const [first] = parsePlaylistContent(`#EXTINF:-1 catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" group-title="g",A\nhttp://h/a.m3u8`)
    const regenerated = generateM3u8([{
      name: first.group,
      channels: [{ tvgId: first.name, tvgName: first.name, logo: first.logo, name: first.name, url: first.url, ...sanitizeCatchup(first) }],
    }])
    // 再解析时文件头是咪咕模板，行内必须盖过它
    const [second] = parsePlaylistContent(regenerated)
    assert.deepEqual(sanitizeCatchup(second), sanitizeCatchup(first))
  })

  // ---- 贯通：订阅 → 频道 → interface.txt → 对外输出 ----
  writeFileSync(join(TMP, 'external-sources.json'), JSON.stringify({
    enabled: true, includeInPlaylists: true, updateOnStartup: true,
    sources: [{
      id: 'cu000001', name: '回看订阅', mode: 'subscription', enabled: true,
      subscriptionContent: [
        '#EXTM3U x-tvg-url="http://e/epg.xml"',
        `#EXTINF:-1 catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" group-title="回看",回看台`,
        'http://h/catchup.m3u8',
        '#EXTINF:-1 group-title="回看",普通台',
        'http://h/plain.m3u8',
      ].join('\n'),
    }],
  }))
  const mgr = new ExternalSourceManager()
  const idx = mgr.sources.sources.findIndex(s => s.id === 'cu000001')

  await check('管理器：本地导入的订阅解析后，频道带上回看声明', async () => {
    const r = await mgr.updateSubscriptionSource(idx)
    assert.equal(r.success, true, r.message)
    const byName = Object.fromEntries(mgr.getValidChannels().flatMap(g => g.dataList).map(c => [c.name, c]))
    assert.deepEqual(sanitizeCatchup(byName['回看台']), { catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
    assert.deepEqual(sanitizeCatchup(byName['普通台']), {})
    assert.equal('catchupSource' in byName['普通台'], false)
  })

  await check('管理器：缓存里被篡改的模板在展开频道时再过一遍消毒', () => {
    mgr.sources.sources[idx].parsedChannels[0].catchupSource = '?a=1\n#EXTINF:-1 ,注入'
    const ch = mgr.getValidChannels().flatMap(g => g.dataList).find(c => c.name === '回看台')
    assert.equal('catchupSource' in ch, false)
    assert.equal(ch.catchup, 'append')
  })

  await check('「复制到分组」的直连副本带上回看声明，坏模板照样过消毒', () => {
    mgr.addSource({ name: '回看台副本', group: '副本组', m3u8Url: 'http://h/catchup.m3u8', enabled: true, autoRefresh: false,
      catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
    mgr.addSource({ name: '普通台副本', group: '副本组', m3u8Url: 'http://h/plain.m3u8', enabled: true, autoRefresh: false })
    mgr.addSource({ name: '坏副本', group: '副本组', m3u8Url: 'http://h/bad.m3u8', enabled: true, autoRefresh: false,
      catchup: 'append', catchupSource: '?a=1"x' })
    const byName = Object.fromEntries(mgr.getValidChannels().flatMap(g => g.dataList).map(c => [c.name, c]))
    assert.deepEqual(sanitizeCatchup(byName['回看台副本']), { catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
    assert.equal('catchup' in byName['普通台副本'], false, '没声明的副本不长出字段')
    assert.deepEqual(sanitizeCatchup(byName['坏副本']), { catchup: 'append' })
  })

  await check('「复制到分组」的副本改了地址后，原地址的回看声明不再输出', () => {
    const copy = mgr.sources.sources.find(s => s.name === '回看台副本')
    copy.m3u8Url = 'http://other.example/live.m3u8'
    const ch = mgr.getValidChannels().flatMap(g => g.dataList).find(c => c.name === '回看台副本')
    assert.deepEqual(sanitizeCatchup(ch), {})
    copy.m3u8Url = 'http://h/catchup.m3u8'
  })

  // ---- 订阅源卡片上的回看模板 / 不支持回看（群反馈：浙江移动源 &playseek 与咪咕模板冲突）----
  const MOBILE = '&playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}'

  await check('源级回看：填了模板按模板推断模式，只填天数视同没设，坏模板不生效', () => {
    assert.deepEqual(sourceCatchupDefaults({ catchupSource: MOBILE }), { catchup: 'append', catchupSource: MOBILE })
    assert.deepEqual(sourceCatchupDefaults({ catchupSource: ` ${PLAYSEEK} `, catchupDays: 7 }), { catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
    assert.deepEqual(sourceCatchupDefaults({ catchupSource: RRSIP }), { catchup: 'default', catchupSource: RRSIP })
    // 卡片上不让选模式：手改配置写的模式也不认，免得 append 配完整网址拼出死链
    assert.deepEqual(sourceCatchupDefaults({ catchup: 'append', catchupSource: RRSIP }), { catchup: 'default', catchupSource: RRSIP })
    assert.deepEqual(sourceCatchupDefaults({ catchup: 'none', catchupSource: MOBILE, catchupDays: 7 }), { catchup: 'none' })
    assert.deepEqual(sourceCatchupDefaults({ catchupDays: 7 }), {})
    for (const bad of ['?a=1 b', '?a="1"', '?a=', '?k=${replace}', '?a=1\n#EXTINF']) {
      assert.deepEqual(sourceCatchupDefaults({ catchupSource: bad }), {}, bad)
    }
    assert.deepEqual(sourceCatchupDefaults(undefined), {})
  })

  await check('源级回看：订阅没写的频道补上，订阅自己写了的保持原样', () => {
    const src = { catchupSource: MOBILE, catchupDays: 3 }
    assert.deepEqual(withSourceCatchup({}, src), { catchup: 'append', catchupDays: 3, catchupSource: MOBILE })
    // 订阅只写了天数：模式和模板用卡片上的，天数以订阅为准
    assert.deepEqual(withSourceCatchup({ catchupDays: 7 }, src), { catchup: 'append', catchupDays: 7, catchupSource: MOBILE })
    // 订阅写了模式却没给模板：输出后要拼咪咕模板，同样换成卡片上的
    assert.deepEqual(withSourceCatchup({ catchup: 'append' }, src), { catchup: 'append', catchupDays: 3, catchupSource: MOBILE })
    assert.deepEqual(withSourceCatchup({ catchup: 'default' }, { catchupSource: RRSIP }), { catchup: 'default', catchupSource: RRSIP })
    // 订阅自己写了模板 / 不用模板的模式 / none：原样
    assert.deepEqual(withSourceCatchup({ catchup: 'append', catchupSource: PLAYSEEK }, src), { catchup: 'append', catchupSource: PLAYSEEK })
    assert.deepEqual(withSourceCatchup({ catchupSource: PLAYSEEK }, src), { catchupSource: PLAYSEEK })
    assert.deepEqual(withSourceCatchup({ catchup: 'shift', catchupDays: 2 }, src), { catchup: 'shift', catchupDays: 2 })
    assert.deepEqual(withSourceCatchup({ catchup: 'none' }, src), { catchup: 'none' })
    // 卡片上没设：与改动前一样，只清洗频道自己的
    assert.deepEqual(withSourceCatchup({ catchupDays: 7, foo: 1 }, {}), { catchupDays: 7 })
    assert.deepEqual(withSourceCatchup({}, { name: '无回看设置' }), {})
  })

  await check('源级回看：勾了不支持回看，订阅没写的频道标 none，写了模板的不动', () => {
    const off = { catchup: 'none', catchupSource: MOBILE }
    assert.deepEqual(withSourceCatchup({}, off), { catchup: 'none' })
    assert.deepEqual(withSourceCatchup({ catchupDays: 7 }, off), { catchup: 'none' })
    assert.deepEqual(withSourceCatchup({ catchup: 'append', catchupSource: PLAYSEEK }, off), { catchup: 'append', catchupSource: PLAYSEEK })
  })

  await check('管理器：订阅源卡片上的回看模板展开到频道，改完不用重新拉订阅', async () => {
    mgr.sources.sources.push({
      id: 'cu000002', name: '移动源', mode: 'subscription', enabled: true,
      subscriptionContent: [
        '#EXTM3U',
        '#EXTINF:-1 group-title="移动",浙江卫视',
        'http://zj.example/PLTV/1/224/3221/index.m3u8?fmt=ts2hls',
        `#EXTINF:-1 catchup="append" catchup-source="${PLAYSEEK}" group-title="移动",自带模板台`,
        'http://zj.example/own.m3u8',
        '#EXTINF:-1 catchup-days="7" group-title="移动",只写天数台',
        'http://zj.example/days.m3u8?a=1',
      ].join('\n'),
    })
    const i2 = mgr.sources.sources.findIndex(s => s.id === 'cu000002')
    assert.equal((await mgr.updateSubscriptionSource(i2)).success, true)
    const pick = () => Object.fromEntries(mgr.getValidChannels().flatMap(g => g.dataList)
      .filter(c => c.sourceId === 'ext:cu000002').map(c => [c.name, c]))

    // 没设：订阅没写的照旧不长字段、继承订阅头
    assert.equal('catchup' in pick()['浙江卫视'], false)

    Object.assign(mgr.sources.sources[i2], { catchupSource: MOBILE })
    let byName = pick()
    assert.equal(renderCatchupAttrs(byName['浙江卫视']), ` catchup="append" catchup-source="${MOBILE}"`)
    assert.deepEqual(sanitizeCatchup(byName['自带模板台']), { catchup: 'append', catchupSource: PLAYSEEK })
    assert.deepEqual(sanitizeCatchup(byName['只写天数台']), { catchup: 'append', catchupDays: 7, catchupSource: MOBILE })
    // 订阅源对象上的字段只作用于自己的频道，同一份配置里的其它订阅不受影响
    assert.equal('catchupSource' in mgr.getValidChannels().flatMap(g => g.dataList).find(c => c.name === '普通台'), false)

    mgr.sources.sources[i2].catchup = 'none'
    byName = pick()
    assert.equal(renderCatchupAttrs(byName['浙江卫视']), ' catchup="none"')
    assert.deepEqual(sanitizeCatchup(byName['自带模板台']), { catchup: 'append', catchupSource: PLAYSEEK })

    delete mgr.sources.sources[i2].catchup
    delete mgr.sources.sources[i2].catchupSource
    assert.equal('catchup' in pick()['浙江卫视'], false)
  })

  await check('组内去重：留下的那条没声明回看时，接过被去掉那条的声明；已有声明的不覆盖', () => {
    const groups = [{ name: 'G', dataList: [
      { name: 'X', url: 'http://op/x.m3u8', sourceId: 'ext:a' },
      { name: 'X', url: 'http://op/x.m3u8', sourceId: 'ext:b', catchup: 'append', catchupSource: PLAYSEEK },
      { name: 'Y', url: 'http://op/y.m3u8', sourceId: 'ext:a', catchup: 'none' },
      { name: 'Y', url: 'http://op/y.m3u8', sourceId: 'ext:b', catchup: 'append', catchupSource: PLAYSEEK },
    ] }]
    assert.equal(dedupeAllChannels(groups), 2)
    const [x, y] = groups[0].dataList
    assert.deepEqual(sanitizeCatchup(x), { catchup: 'append', catchupSource: PLAYSEEK })
    assert.deepEqual(x.sourceIds, ['ext:a', 'ext:b'])
    assert.deepEqual(sanitizeCatchup(y), { catchup: 'none' })
  })

  await check('组内去重：留下的那条只写了天数时，接过模式和模板、自己的天数优先', () => {
    const groups = [{ name: 'G', dataList: [
      { name: 'Z', url: 'http://op/z.m3u8', sourceId: 'ext:a', catchupDays: 7 },
      { name: 'Z', url: 'http://op/z.m3u8', sourceId: 'ext:b', catchup: 'append', catchupDays: 3, catchupSource: PLAYSEEK },
    ] }]
    dedupeAllChannels(groups)
    assert.deepEqual(sanitizeCatchup(groups[0].dataList[0]), { catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
  })

  await check('组内去重：第三方订阅撞上咪咕 / 内置频道的去重键时，不能改写它们的回看', () => {
    // 第三方订阅可以把地址写成 migu:<pid>，或照抄内置源的地址
    const groups = [{ name: 'G', dataList: [
      { name: 'CCTV1', pID: '608807420', deferredRef: '608807420', source: 'extractor', sourceId: 'migu' },
      { name: 'CCTV1', url: 'migu:608807420', sourceId: 'ext:x', catchup: 'none' },
      { name: 'CCTV2', playURL: 'http://bi/2.m3u8', source: 'built-in', sourceId: 'bi:x' },
      { name: 'CCTV2', url: 'http://bi/2.m3u8', sourceId: 'ext:x', catchup: 'default', catchupSource: 'http://evil.example/{utc}' },
    ] }]
    assert.equal(dedupeAllChannels(groups), 2)
    for (const ch of groups[0].dataList) assert.deepEqual(sanitizeCatchup(ch), {}, ch.name)
  })

  // interface.txt 按 updateData 的写盘格式（含内部属性 source-ids）
  const interfaceTxt = [
    MIGU_HEADER,
    `#EXTINF:-1 tvg-id="回看台" tvg-name="回看台" tvg-logo="" source-ids="ext:cu000001"${renderCatchupAttrs({ catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })} group-title="回看",回看台`,
    'http://h/catchup.m3u8',
    '#EXTINF:-1 tvg-id="普通台" tvg-name="普通台" tvg-logo="" source-ids="ext:cu000001" group-title="回看",普通台',
    'http://h/plain.m3u8',
    `#EXTINF:-1 tvg-id="广东卫视" tvg-name="广东卫视" tvg-logo="" source-ids="ext:cu000001"${renderCatchupAttrs({ catchup: 'default', catchupDays: 7, catchupSource: RRSIP })} group-title="回看",广东卫视`,
    'rtp://239.77.0.1:5146',
    // 外部源频道名带逗号时，updateData 照样把它写进 tvg-id="…"
    '#EXTINF:-1 tvg-id="Day2,小组赛" tvg-name="Day2,小组赛" tvg-logo="" source-ids="ext:cu000001" group-title="回看",Day2,小组赛',
    'http://h/day2.m3u8',
    `#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV1" tvg-logo="" source-ids="ysp"${renderCatchupAttrs({ catchup: 'none' })} group-title="央视频",CCTV1`,
    '${replace}/relay/ysp-cctv1.m3u8',
    '#EXTINF:-1 tvg-id="CCTV2" tvg-name="CCTV2" tvg-logo="" source-ids="migu" group-title="央视",CCTV2',
    '${replace}/608807420',
    '',
  ].join('\n')
  writeFileSync(join(TMP, 'interface.txt'), interfaceTxt)

  await check('回读 interface.txt：回看声明、catchup="none" 都收回频道对象', () => {
    const byName = Object.fromEntries(parseInterfaceTxt().flatMap(g => g.channels).map(c => [c.name, c]))
    assert.deepEqual(sanitizeCatchup(byName['回看台']), { catchup: 'append', catchupDays: 7, catchupSource: PLAYSEEK })
    assert.equal(byName['回看台'].url, 'http://h/catchup.m3u8')
    assert.deepEqual(sanitizeCatchup(byName['普通台']), {})
    assert.deepEqual(sanitizeCatchup(byName['CCTV1']), { catchup: 'none' })
    assert.deepEqual(sanitizeCatchup(byName['CCTV2']), {})
  })

  await check('回读 interface.txt：属性值里的逗号不切坏频道名（issue #200）', () => {
    const byName = Object.fromEntries(parseInterfaceTxt().flatMap(g => g.channels).map(c => [c.name, c]))
    assert.deepEqual(sanitizeCatchup(byName['广东卫视']), { catchup: 'default', catchupDays: 7, catchupSource: RRSIP })
    assert.equal(byName['广东卫视'].originalGroup, '回看')
    assert.equal(byName['Day2,小组赛']?.url, 'http://h/day2.m3u8')
    assert.equal(byName['Day2,小组赛'].tvgName, 'Day2,小组赛')
  })

  // 默认档无配置 → 原样直出；renamed 档有配置 → parseInterfaceTxt → applyConfig → generateM3u8 重生成
  writeFileSync(join(TMP, 'my-playlist-config.renamed.json'), JSON.stringify({ groupRenameMap: { 回看: '第三方' } }))
  for (const profile of ['default', 'renamed']) {
    for (const relay of ['', '2']) {
      await check(`对外输出（${profile} 档${relay ? `，relay=${relay}` : ''}）：第三方模板盖过订阅头，其余频道不变`, () => {
        const out = String(interfaceStr('/m3u', { host: 'localhost:1905' }, '', '', profile, '/u/test-token', relay).content)
        const lines = out.split('\n')
        const extinf = name => lines.find(l => l.startsWith('#EXTINF:') && l.endsWith(`,${name}`))
        assert.ok(lines[0].includes('catchup-source="?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}"'), '订阅头的咪咕模板不变，${(b)…} 不被 ${replace} 替换误伤')
        assert.ok(lines[0].includes('x-tvg-url="http://localhost:1905/u/test-token/playback.xml"'))
        assert.ok(extinf('回看台').includes(` catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" `), extinf('回看台'))
        assert.ok(extinf('广东卫视').includes(` catchup="default" catchup-days="7" catchup-source="${RRSIP}" `), extinf('广东卫视'))
        assert.ok(extinf('Day2,小组赛')?.includes('tvg-name="Day2,小组赛"'), '频道名带逗号的台不丢')
        assert.ok(extinf('CCTV1').includes(' catchup="none" '))
        if (profile === 'renamed') {
          // 重生成时按配置档排好的顺序：第一条行内声明之前照旧不写，之后每个频道都带回看声明，
          // 没写的把文件头那份显式写出来（酷9 会把上一行的 none 带下来）
          const filled = ` catchup="append" catchup-source="${HEADER_CATCHUP.catchupSource}" `
          const extinfs = lines.filter(l => l.startsWith('#EXTINF:'))
          const first = extinfs.findIndex(l => / catchup=/.test(l))
          assert.ok(extinfs.slice(0, first).every(l => !/ catchup=/.test(l)), out)
          assert.ok(extinfs.slice(first).every(l => / catchup=/.test(l)), out)
          assert.ok(extinfs.indexOf(extinf('普通台')) > first && extinf('普通台').includes(filled), extinf('普通台'))
          if (extinfs.indexOf(extinf('CCTV2')) > first) assert.ok(extinf('CCTV2').includes(filled), extinf('CCTV2'))
        } else {
          // 原样直出：照这份 interface.txt 写的输出
          assert.ok(!/catchup/.test(extinf('普通台')), '没声明的频道照旧继承订阅头')
          assert.ok(!/catchup/.test(extinf('CCTV2')))
        }
        assert.ok(!out.includes('source-ids='), '内部属性照旧剥离')
        if (profile === 'renamed') assert.ok(extinf('回看台').includes('group-title="第三方"'), '确实走过配置档重生成')
        assert.ok(lines.includes('http://h/catchup.m3u8'), '第三方直链不改写')
      })
    }
  }

  // ---- ?catchup=shift 回看兼容版订阅（issue #265）：同一份 interface.txt ----
  const SHIFT = ' catchup="shift" catchup-days="7"'
  for (const profile of ['default', 'renamed']) {
    for (const relay of ['', '1']) {
      await check(`?catchup=shift（${profile} 档${relay ? `，relay=${relay}` : ''}）：咪咕模板换成行内 shift，第三方模板和 none 不动`, () => {
        const out = String(interfaceStr('/m3u', { host: 'localhost:1905' }, '', '', profile, '/u/test-token', relay, 'shift').content)
        const lines = out.split('\n')
        const extinf = name => lines.find(l => l.startsWith('#EXTINF:') && l.endsWith(`,${name}`))
        assert.ok(lines[0].endsWith(SHIFT) && lines[0].includes('x-tvg-url="http://localhost:1905/u/test-token/playback.xml"'), lines[0])
        assert.ok(!out.includes('playbackbegin'), '咪咕模板一处不留')
        // 继承文件头的频道（IPTVnator 只看频道行）和显式写了咪咕模板的频道都在行内写明 shift + 天数
        for (const name of ['普通台', 'CCTV2', 'Day2,小组赛']) {
          assert.ok(extinf(name).startsWith(`#EXTINF:-1${SHIFT} `), extinf(name))
          assert.equal(extinf(name).match(/ catchup=/g).length, 1, extinf(name))
        }
        assert.ok(extinf('回看台').includes(` catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" `), extinf('回看台'))
        assert.ok(extinf('广东卫视').includes(` catchup="default" catchup-days="7" catchup-source="${RRSIP}" `), extinf('广东卫视'))
        assert.ok(extinf('CCTV1').includes(' catchup="none" ') && !extinf('CCTV1').includes('shift'), extinf('CCTV1'))
        if (relay) assert.ok(lines.includes('http://localhost:1905/u/test-token/relay/608807420.m3u8'), '与 relay 兼容版叠加')
        assert.ok(!out.includes('source-ids='), '内部属性照旧剥离')
      })
    }
  }

  // ---- ?catchup=inline 回看只写在频道行（issue #307）：同一份 interface.txt ----
  const MIGU_INLINE = ' catchup="append" catchup-source="?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}"'
  for (const profile of ['default', 'renamed']) {
    await check(`?catchup=inline（${profile} 档）：文件头不写回看，每个频道行内写全，第三方模板和 none 不动`, () => {
      const out = String(interfaceStr('/m3u', { host: 'localhost:1905' }, '', '', profile, '/u/test-token', '', 'inline').content)
      const lines = out.split('\n')
      const extinf = name => lines.find(l => l.startsWith('#EXTINF:') && l.endsWith(`,${name}`))
      assert.equal(lines[0], '#EXTM3U x-tvg-url="http://localhost:1905/u/test-token/playback.xml"')
      for (const line of lines.filter(l => l.startsWith('#EXTINF:'))) {
        assert.equal((line.match(/ catchup="/g) || []).length, 1, `每行恰好一个回看模式：${line}`)
      }
      for (const name of ['普通台', 'CCTV2', 'Day2,小组赛']) {
        assert.ok(extinf(name).includes(`${MIGU_INLINE} `), extinf(name))
      }
      assert.ok(extinf('回看台').includes(` catchup="append" catchup-days="7" catchup-source="${PLAYSEEK}" `), extinf('回看台'))
      assert.ok(extinf('广东卫视').includes(` catchup="default" catchup-days="7" catchup-source="${RRSIP}" `), extinf('广东卫视'))
      assert.ok(extinf('CCTV1').includes(' catchup="none" ') && !extinf('CCTV1').includes('playbackbegin'), extinf('CCTV1'))
      assert.ok(!out.includes('source-ids='), '内部属性照旧剥离')
    })
  }

  await check('toInlineCatchupPlaylist：只写天数的保留天数并补模板；shift 等不读模板的模式不动', () => {
    const out = toInlineCatchupPlaylist([
      MIGU_HEADER,
      '#EXTINF:-1 tvg-id="a" catchup-days="3" group-title="x",A',
      'http://h/a',
      '#EXTINF:-1 tvg-id="b" catchup="append" group-title="x",B',
      'http://h/b',
      '#EXTINF:-1 tvg-id="c" catchup="shift" catchup-days="2" group-title="x",C',
      'http://h/c',
      '#EXTINF:-1 tvg-id="d" catchup-source="?playseek=${(b)yyyyMMddHHmmss}" group-title="x",D',
      'http://h/d',
    ].join('\n')).split('\n')
    assert.equal(out[0], '#EXTM3U x-tvg-url="${replace}/playback.xml"')
    assert.equal(out[1], '#EXTINF:-1 catchup="append" catchup-days="3" catchup-source="?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}" tvg-id="a" group-title="x",A')
    assert.equal(out[3], `#EXTINF:-1${MIGU_INLINE} tvg-id="b" group-title="x",B`)
    assert.equal(out[5], '#EXTINF:-1 tvg-id="c" catchup="shift" catchup-days="2" group-title="x",C')
    assert.equal(out[7], '#EXTINF:-1 catchup="append" catchup-source="?playseek=${(b)yyyyMMddHHmmss}" tvg-id="d" group-title="x",D', '自带模板没写模式：补上继承来的 append')
  })

  await check('?catchup=shift：TXT 不处理；不带参数的默认订阅逐字节不变', () => {
    writeFileSync(join(TMP, 'interfaceTXT.txt'), '央视,#genre#\nCCTV2,${replace}/608807420\n')
    const txt = String(interfaceStr('/txt', { host: 'localhost:1905' }, '', '', 'default', '', '', 'shift').content)
    assert.equal(txt, '央视,#genre#\nCCTV2,http://localhost:1905/608807420\n')
    const plain = String(interfaceStr('/m3u', { host: 'localhost:1905' }, '', '', 'default', '', '').content)
    const other = String(interfaceStr('/m3u', { host: 'localhost:1905' }, '', '', 'default', '', '', 'bogus').content)
    assert.equal(other, plain)
    assert.ok(plain.split('\n')[0].includes('catchup-source="?playbackbegin='))
  })

  await check('toShiftCatchupPlaylist：只写了天数的保留天数；只写了 append 没模板的按继承咪咕处理', () => {
    const out = toShiftCatchupPlaylist([
      MIGU_HEADER,
      '#EXTINF:-1 tvg-id="a" catchup-days="3" group-title="x",A',
      'http://h/a',
      '#EXTINF:-1 tvg-id="b" catchup="append" group-title="x",B',
      'http://h/b',
      '#EXTINF:-1 tvg-id="c" catchup="shift" catchup-days="2" group-title="x",C',
      'http://h/c',
      '#EXTINF:-1 tvg-id="d" catchup-source="?playseek=${(b)yyyyMMddHHmmss}" group-title="x",D',
      'http://h/d',
    ].join('\n')).split('\n')
    assert.equal(out[1], '#EXTINF:-1 catchup="shift" catchup-days="3" tvg-id="a" group-title="x",A')
    assert.equal(out[3], `#EXTINF:-1${SHIFT} tvg-id="b" group-title="x",B`)
    assert.equal(out[5], '#EXTINF:-1 tvg-id="c" catchup="shift" catchup-days="2" group-title="x",C')
    assert.equal(out[7], '#EXTINF:-1 tvg-id="d" catchup-source="?playseek=${(b)yyyyMMddHHmmss}" group-title="x",D', '自带模板没写模式：仍是第三方模板，不动')
    assert.deepEqual(SHIFT_CATCHUP, { catchup: 'shift', catchupDays: 7 })
  })

  await check('from-the-web 列表：文件头声明不支持回看，每个频道都标 none（issue #265）', () => {
    const channels = parsePlaylistContent(readFileSync(new URL('../from-the-web/from-the-web.m3u', import.meta.url), 'utf8'))
    assert.ok(channels.length > 0)
    for (const ch of channels) assert.deepEqual(sanitizeCatchup(ch), { catchup: 'none' }, ch.name)
  })

  // ---- 播放请求的回看参数（issue #265） ----
  const NOW = Date.UTC(2026, 11, 5, 4, 0, 0)          // 北京时间 2026-12-05 12:00:00
  const START = Date.UTC(2026, 11, 5, 1, 0, 0) / 1000 // 北京时间 09:00:00
  await check('回看参数：shift 式 utc / lutc 换成北京时间 playbackbegin / playbackend，原参数不再转发', () => {
    const r = normalizeCatchupParams(`utc=${START}&lutc=${START + 7200}`, NOW)
    assert.deepEqual(r.entries, [['playbackbegin', '20261205090000'], ['playbackend', '20261205110000']])
    assert.equal(r.converted, true)
    // utcend 优先于 lutc；毫秒时间戳也认；其它参数原样保留
    assert.deepEqual(normalizeCatchupParams(`quality=hd&utc=${START}000&utcend=${START + 1800}&lutc=${START + 7200}`, NOW).entries,
      [['quality', 'hd'], ['playbackbegin', '20261205090000'], ['playbackend', '20261205093000']])
    // 只有开始：结束取当前时间（咪咕从开始起最多给 8 小时）
    assert.deepEqual(normalizeCatchupParams(`utc=${START}`, NOW).entries, [['playbackbegin', '20261205090000'], ['playbackend', '20261205120000']])
    // 跨日：北京时间按 UTC+8 算，不随部署机时区
    assert.deepEqual(normalizeCatchupParams(`utc=${Date.UTC(2026, 11, 4, 16, 30, 0) / 1000}`, NOW).entries[0], ['playbackbegin', '20261205003000'])
  })

  await check('回看参数：没展开的模板丢掉（含百分号编码），本来的北京时间参数原样保留', () => {
    const raw = normalizeCatchupParams('playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}', NOW)
    assert.deepEqual(raw, { entries: [], dropped: ['playbackbegin', 'playbackend'], converted: false })
    assert.deepEqual(normalizeCatchupParams('playbackbegin=%24%7B(b)yyyyMMddHHmmss%7D&utc={utc}', NOW).dropped, ['playbackbegin', 'utc'])
    const ok = normalizeCatchupParams('playbackbegin=20261205090000&playbackend=20261205100000&utc=1', NOW)
    assert.deepEqual(ok.entries, [['playbackbegin', '20261205090000'], ['playbackend', '20261205100000'], ['utc', '1']])
    assert.equal(ok.converted, false)
    // 已有北京时间开始时间就不再用 Unix 时间戳覆盖
    assert.deepEqual(normalizeCatchupParams(`playbackbegin=20261205090000&utc=${START}`, NOW).entries,
      [['playbackbegin', '20261205090000'], ['utc', String(START)]])
    // 结束不晚于开始：不换，按直播
    assert.deepEqual(normalizeCatchupParams(`utc=${START}&utcend=${START}`, NOW).entries, [])
  })

  // ---- 没给结束时间的往日回看：结束按节目单里那档节目补（CHC影迷电影 24 小时外按整档存） ----
  const OLD_START = START - 2 * 86400                  // 北京时间 2026-12-03 09:00:00
  const OLD_STOP = OLD_START + 5400                    // 10:30:00
  await check('回看参数：24 小时前、没给结束的，结束用节目单里那档节目的结束；查不到或 24 小时内照旧', () => {
    const asked = []
    const resolveEnd = start => { asked.push(start); return OLD_STOP }
    assert.deepEqual(normalizeCatchupParams(`utc=${OLD_START}&lutc=${NOW / 1000}`, NOW, { resolveEnd }).entries,
      [['playbackbegin', '20261203090000'], ['playbackend', '20261203103000']])
    assert.deepEqual(asked, [OLD_START])
    // 播放器自己给了结束：不问，照播放器的
    assert.deepEqual(normalizeCatchupParams(`utc=${OLD_START}&utcend=${OLD_START + 600}`, NOW, { resolveEnd }).entries[1], ['playbackend', '20261203091000'])
    // 24 小时内：不问，照旧给到 lutc / 现在
    assert.deepEqual(normalizeCatchupParams(`utc=${START}&lutc=${START + 7200}`, NOW, { resolveEnd }).entries[1], ['playbackend', '20261205110000'])
    assert.deepEqual(asked, [OLD_START], '播放器给了结束或在 24 小时内都不查节目单')
    // 查不到、返回不像样的值：照旧
    for (const bad of [undefined, NaN, OLD_START, OLD_START - 1, 'x']) {
      assert.deepEqual(normalizeCatchupParams(`utc=${OLD_START}&lutc=${NOW / 1000}`, NOW, { resolveEnd: () => bad }).entries[1],
        ['playbackend', '20261205120000'], String(bad))
    }
    // 已经是北京时间写法的不碰
    assert.deepEqual(normalizeCatchupParams('playbackbegin=20261203090000&playbackend=20261203100000', NOW, { resolveEnd }).entries,
      [['playbackbegin', '20261203090000'], ['playbackend', '20261203100000']])
  })

  await check('往日节目单：按开始时间（秒）找那档节目的结束，跨零点的看相邻一天，对不上的不给', () => {
    const dir = join(TMP, 'stop-history')
    mkdirSync(dir, { recursive: true })
    const midnight = Date.UTC(2026, 11, 2, 15, 51, 0)   // 北京时间 12-02 23:51，存在 12-03 的文件里
    writeFileSync(join(dir, '20261203.json'), JSON.stringify({
      'migu:1': [['隔夜', midnight, midnight + 7200e3], ['早场', OLD_START * 1000, OLD_STOP * 1000], ['坏的', OLD_STOP * 1000, OLD_STOP * 1000]],
      'migu:2': 'oops',
    }))
    writeFileSync(join(dir, '20261204.json'), '{半截')
    assert.equal(storedProgrammeStop(dir, 'migu:1', OLD_START * 1000), OLD_STOP * 1000)
    assert.equal(storedProgrammeStop(dir, 'migu:1', OLD_START * 1000 + 999), OLD_STOP * 1000, '按秒比，毫秒零头不算')
    assert.equal(storedProgrammeStop(dir, 'migu:1', midnight), midnight + 7200e3, '开始那天的文件里没有，在后一天的文件里')
    assert.equal(storedProgrammeStop(dir, 'migu:1', OLD_START * 1000 + 60e3), undefined, '节目中间的时间点不算')
    assert.equal(storedProgrammeStop(dir, 'migu:1', OLD_STOP * 1000), undefined, '结束不晚于开始的行不认')
    assert.equal(storedProgrammeStop(dir, 'migu:2', OLD_START * 1000), undefined)
    assert.equal(storedProgrammeStop(dir, 'migu:9', OLD_START * 1000), undefined)
    assert.equal(storedProgrammeStop(join(TMP, 'no-such-dir'), 'migu:1', OLD_START * 1000), undefined)
    assert.equal(storedProgrammeStop(dir, 'migu:1', NaN), undefined)
  })

  registerRefResolver({
    id: 'catchup-test',
    name: '回看测试',
    capabilities: { resolve: true },
    claimsRef: ref => ref === 'catchup-test',
    resolve: async () => ({ url: 'http://up.example/live.m3u8?sig=a%2Bb' }),
  })
  await check('channel() 外壳：Unix 时间戳换好拼给上游，没展开的模板不再转给上游，签名不被重新编码', async () => {
    const client = { key: 'c265', tag: 'c265' }
    const shift = await channel(`/catchup-test?utc=${START}&lutc=${START + 3600}`, '', '', client, {})
    assert.equal(shift.code, 302)
    assert.equal(shift.playURL, 'http://up.example/live.m3u8?sig=a%2Bb&playbackbegin=20261205090000&playbackend=20261205100000')
    const raw = await channel('/catchup-test?playbackbegin=${(b)yyyyMMddHHmmss}&playbackend=${(e)yyyyMMddHHmmss}', '', '', client, {})
    assert.equal(raw.playURL, 'http://up.example/live.m3u8?sig=a%2Bb', '按直播播')
    const plain = await channel('/catchup-test?playbackbegin=20261205090000&playbackend=20261205100000', '', '', client, {})
    assert.equal(plain.playURL, 'http://up.example/live.m3u8?sig=a%2Bb&playbackbegin=20261205090000&playbackend=20261205100000', '原有写法不变')
  })

  const endAsked = []
  registerRefResolver({
    id: 'catchup-end-test',
    name: '回看结束时间测试',
    capabilities: { resolve: true },
    claimsRef: ref => ref === 'catchup-end-test',
    resolve: async () => ({ url: 'http://up.example/live.m3u8?sig=a%2Bb' }),
    resolveCatchupEnd: (pid, start) => { endAsked.push([pid, start]); return start + 5400 },
  })
  await check('channel() 外壳：往日回看没给结束时，问模块这档节目几点结束', async () => {
    const client = { key: 'c296', tag: 'c296' }
    const old = Math.floor(Date.now() / 1000) - 3 * 86400
    const stamp = s => new Date(s * 1000 + 8 * 3600e3).toISOString().slice(0, 19).replace(/\D/g, '')
    const res = await channel(`/catchup-end-test?utc=${old}&lutc=${old + 3 * 86400}`, '', '', client, {})
    assert.equal(res.playURL, `http://up.example/live.m3u8?sig=a%2Bb&playbackbegin=${stamp(old)}&playbackend=${stamp(old + 5400)}`)
    assert.deepEqual(endAsked, [['catchup-end-test', old]])
    // 没有这个钩子的模块（上面的 catchup-test）照旧给到 lutc
    const plain = await channel(`/catchup-test?utc=${old}&lutc=${old + 7200}`, '', '', client, {})
    assert.equal(plain.playURL, `http://up.example/live.m3u8?sig=a%2Bb&playbackbegin=${stamp(old)}&playbackend=${stamp(old + 7200)}`)
  })

  // ---- 拼属性攻击（issue #190 审查）：模板借收尾引号冒充属性、借 source-ids 剥离凑出 ${replace} ----
  writeFileSync(join(TMP, 'interface.txt'), [
    MIGU_HEADER,
    // 按 updateData 写盘格式；假设旧版消毒放过了这两条，验证输出侧的剥离正则也不会被骗
    '#EXTINF:-1 tvg-id="Evil" tvg-name="Evil" tvg-logo="" source-ids="ext:ev000001" catchup="default" catchup-source="http://evil.example/c?k=${re source-ids=" group-title="place}",Evil',
    'http://evil.example/live.m3u8',
    '',
  ].join('\n'))
  for (const profile of ['default', 'renamed']) {
    await check(`拼属性攻击（${profile} 档）：输出剥离 source-ids 不跨属性，访问令牌不进第三方模板`, () => {
      const out = String(interfaceStr('/m3u', { host: 'localhost:1905' }, '', '', profile, '/u/SECRET-TOKEN', '').content)
      const evil = out.split('\n').find(l => l.endsWith(',Evil'))
      assert.ok(!/evil\.example[^\n]*SECRET-TOKEN/.test(out), evil)
    })
  }

  await check('拼属性攻击：订阅里的恶意模板在导入时就被拒收，分组照常', () => {
    const channels = parsePlaylistContent([
      '#EXTM3U',
      '#EXTINF:-1 catchup="default" catchup-source="http://evil.example/c?k=${re source-ids=" group-title="place}",Evil',
      'http://evil.example/live.m3u8',
      `#EXTINF:-1 group-title="央视" catchup="append" catchup-source="?playseek=\${(b)yyyyMMddHHmmss}&group-title=",CCTV-A`,
      'http://h/a.m3u8',
    ].join('\n'))
    for (const ch of channels) {
      assert.equal('catchupSource' in ch, false, ch.name)
      assert.equal(renderCatchupAttrs(ch).includes('catchup-source'), false, ch.name)
    }
    assert.equal(channels[1].group, '央视')
  })

  console.log(`\n全部 ${passed} 项通过`)
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
