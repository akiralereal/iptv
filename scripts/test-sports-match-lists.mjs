#!/usr/bin/env node
/**
 * 体育赛事：basic-data 缺 multiPlayList 时不算抓取失败（issue #222 日志）。
 *
 * 还没排好转播、或咪咕没挂播放清单的场次，basic-data 里没有 multiPlayList。原本裸取
 * `.multiPlayList.liveList` 直接抛，日志里出现
 * 「体育赛事有 1 场抓取失败：Cannot read properties of undefined (reading 'liveList')」，
 * 而这场其实只是暂时没东西可放。
 *
 * 赛事行的回看声明（TG 群反馈）：已结束的比赛是完整点播，标 catchup="none"；没结束的写明咪咕模板。
 * 用离线赛事数据跑真实的 updatePE，再查标准订阅、配置档订阅、?catchup=shift 三种输出。
 *
 * 运行： node scripts/test-sports-match-lists.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(tmpdir(), 'iptv-sports-lists-'))
process.env.mdataDir = TMP
process.env.menableTvgNormalize = 'false'
process.env.menableDisplayNameUnify = 'false'

const { matchLiveList, matchReplayList, updatePE } = await import('../utils/updateData.js')
const { HEADER_CATCHUP, SHIFT_CATCHUP, parseCatchupAttrs, renderCatchupAttrs } = await import('../utils/channelCatchup.js')
const { interfaceStr } = await import('../utils/appUtils.js')
const { getDateString } = await import('../utils/time.js')

let passed = 0
const check = (name, fn) => { fn(); passed++; console.log(`  ✅ ${name}`) }

console.log('体育赛事直播 / 回放条目测试')

const live = [{ name: '直播', pID: 'p1', startTimeStr: '2026-11-01 20:00:00' }]
const replay = [{ name: '全场回放', pID: 'r1' }]

try {
  check('直播：basic-data 没有 multiPlayList → 空列表，不抛', () => {
    assert.deepEqual(matchLiveList({ endTime: Date.now() + 3600_000 }), [])
    assert.deepEqual(matchLiveList({ multiPlayList: {} }), [], 'multiPlayList 在但没有 liveList')
    assert.deepEqual(matchLiveList({ multiPlayList: { liveList: null } }), [])
    assert.deepEqual(matchLiveList(undefined), [])
  })

  check('直播：有 liveList 时原样返回', () => {
    assert.equal(matchLiveList({ multiPlayList: { liveList: live } }), live)
  })

  check('回放：优先回放接口；为空时回落 basic-data 的 replayList', () => {
    const other = [{ name: '另一路回放', pID: 'r2' }]
    assert.equal(matchReplayList({ replayList: replay }, { multiPlayList: { replayList: other } }), replay)
    assert.equal(matchReplayList({}, { multiPlayList: { replayList: other } }), other)
    // 回放接口抖动（fetchUrl 返回 undefined）也要走到兜底
    assert.equal(matchReplayList(undefined, { multiPlayList: { replayList: other } }), other)
    // 回放接口明确给了空数组：就是空，不回落（与原逻辑一致，只在 null/undefined 时回落）
    assert.deepEqual(matchReplayList({ replayList: [] }, { multiPlayList: { replayList: other } }), [])
  })

  check('回放：两处都没有、basic-data 缺 multiPlayList → null（按「无回放」处理），不抛', () => {
    assert.equal(matchReplayList(undefined, {}), null)
    assert.equal(matchReplayList({}, { endTime: 0 }), null)
    assert.equal(matchReplayList({ replayList: '坏数据' }, {}), null, '不是数组的不能拿去 for…of')
  })
  // ---- 赛事行的回看声明 ----
  const HOUR = 3600_000
  const [yesterday, today, tomorrow] = [-24, 0, 24].map(h => getDateString(new Date(Date.now() + h * HOUR)))
  const match = (mgdbId, home) => ({ mgdbId, competitionName: '测试杯', competitionLogo: 'http://x/l.png', confrontTeams: [{ name: home }, { name: '客队' }] })
  const liveItem = pID => [{ name: '解说', pID, startTimeStr: '2026-12-27 20:00:00' }]
  const replayItem = pID => ({ replayList: [{ name: '全场回放', pID }] })
  const details = {
    m1: { endTime: Date.now() - 20 * HOUR },
    m2: { endTime: Date.now() - HOUR },
    m3: { endTime: Date.now() + HOUR, multiPlayList: { liveList: liveItem('900003') } },
    m4: { endTime: Date.now() + 26 * HOUR, multiPlayList: { liveList: liveItem('900004') } },
  }
  const replays = { m1: replayItem('900001'), m2: replayItem('900002') }
  const fetchJson = async url => {
    if (url.includes('/match-list/')) {
      return { body: {
        days: ['19700101', yesterday, today, tomorrow],
        // 今天这组里，已结束的排在没结束的前面：直播那行不写明就可能被前一行的 none 带跑
        matchList: { [yesterday]: [match('m1', '昨天完场')], [today]: [match('m2', '今天完场'), match('m3', '正在直播')], [tomorrow]: [match('m4', '明天开赛')] },
      } }
    }
    const id = url.match(/\/(m\d)\//)[1]
    return { body: url.includes('/all-view-list/') ? replays[id] : details[id] }
  }
  const HEADER = `#EXTM3U x-tvg-url="\${replace}/playback.xml"${renderCatchupAttrs(HEADER_CATCHUP)}\n`
  const CCTV = '#EXTINF:-1 tvg-id="CCTV1" tvg-name="CCTV1" tvg-logo="" source-ids="migu" group-title="央视",CCTV1\n${replace}/608807420\n'
  writeFileSync(join(TMP, 'interface.txt'), HEADER + CCTV)
  writeFileSync(join(TMP, 'interfaceTXT.txt'), '央视,#genre#\nCCTV1,${replace}/608807420\n')
  await updatePE(8, { fetchJson })

  const REPLAYS = { 900001: '体育-昨天', 900002: '体育-今天' }
  const LIVES = { 900003: '体育-今天', 900004: '体育-明天' }
  /** 逐场核对：地址行的上一行就是它的 EXTINF */
  const verify = (text, liveCatchup, groupOf = group => group) => {
    const lines = String(text).split('\n')
    for (const [ids, expected] of [[REPLAYS, { catchup: 'none' }], [LIVES, liveCatchup]]) {
      for (const [pID, group] of Object.entries(ids)) {
        const at = lines.findIndex(line => line.endsWith(`/${pID}`))
        assert.ok(at > 0, `${pID} 应在播放列表里`)
        assert.ok(lines[at - 1].includes(` group-title="${groupOf(group)}",测试杯 `), lines[at - 1])
        assert.deepEqual(parseCatchupAttrs(lines[at - 1]), expected, lines[at - 1])
      }
    }
  }
  const output = (profile, catchup = '') =>
    interfaceStr('/interface.m3u', { host: '127.0.0.1:1905' }, '', '', profile, '', '', catchup).content

  check('赛事回看：已结束的写 none，没结束的写明咪咕模板；赛事缓存同样带上', () => {
    verify(readFileSync(join(TMP, 'interface.txt'), 'utf8'), { ...HEADER_CATCHUP })
    verify(JSON.parse(readFileSync(join(TMP, 'pe-cache.json'), 'utf8')).m3u, { ...HEADER_CATCHUP })
    assert.ok(!readFileSync(join(TMP, 'interfaceTXT.txt'), 'utf8').includes('catchup'), 'TXT 没有属性位，不受影响')
  })

  check('赛事回看：标准订阅', () => verify(output('default'), { ...HEADER_CATCHUP }))

  // 有改动的配置档会解析总表再整份重写。改分组名既触发重写，也能证明确实走了那条路
  writeFileSync(join(TMP, 'my-playlist-config.json'), JSON.stringify({ groupRenameMap: { '体育-今天': '今日赛事' } }))
  const renamed = group => group === '体育-今天' ? '今日赛事' : group
  check('赛事回看：配置档重写后的订阅', () => verify(output('default'), { ...HEADER_CATCHUP }, renamed))
  check('赛事回看：?catchup=shift 兼容版，直播换成 shift，录像仍是 none', () => {
    verify(output('default', 'shift'), { ...SHIFT_CATCHUP }, renamed)
  })
} finally {
  rmSync(TMP, { recursive: true, force: true })
}

console.log(`\n全部通过：${passed} 项`)
