// 外部 EPG（XMLTV）解析与频道配对（issue #38）
//
// 从 epgAggregator 拆出的纯解析逻辑：不依赖网络，便于单测，也把「下载」与「解析」职责分开。
//
// 关键修复（issue #38 反馈「加了很多源一个都匹配不上」）：
//   XMLTV 里 <programme channel="ID"> 的 ID 是「频道 id」，现实中常是数字 / 拼音 / 不透明串，
//   真正的频道名在 <channel id="ID"><display-name>名字</display-name></channel> 里。
//   原实现直接拿 programme 的 channel 属性（= id）归一比对，遇到这类源永远 0 命中。
//   现改为先建立 id → display-name 映射，用 display-name（并保留 id 本身）归一后比对。

import { regionFromCode, regionFromId } from './epgRegions.js'
import { normalizeKey } from './channelNormalize.js'
import { escapeXml, parseXmltvTime } from './epgXmltv.js'

const PROG_RE = /<programme\b([^>]*)>[\s\S]*?<\/programme>/g
const CH_ATTR_RE = /channel="([^"]*)"/
const STOP_ATTR_RE = /stop="([^"]*)"/
const CHANNEL_RE = /<channel\b([^>]*)>([\s\S]*?)<\/channel>/g
const ID_ATTR_RE = /id="([^"]*)"/
const DISPLAY_NAME_RE = /<display-name\b[^>]*>([\s\S]*?)<\/display-name>/g

// XML 实体反转义（配对前还原频道名里的 &amp; 等）
export function decodeXml(s) {
  return String(s)
    .replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"').replaceAll('&apos;', "'")
}

// XML 实体转义放在零依赖的 epgXmltv.js，模块节目单与外部聚合共用同一份
export { escapeXml, parseXmltvTime }

// 解析 <channel> 元素，建立「EPG 频道 id → 归一 key 集合」映射。
// key 集合 = 该频道每个 <display-name> 的归一 key + id 本身的归一 key（兼容「id 即频道名」的源）。
export function buildChannelKeyMap(xml, map = new Map(), regions, countryInLang = false) {
  CHANNEL_RE.lastIndex = 0
  let m
  while ((m = CHANNEL_RE.exec(xml)) !== null) {
    const idm = ID_ATTR_RE.exec(m[1])
    if (!idm) continue
    const id = Buffer.from(decodeXml(idm[1])).toString()
    if (regions) {
      // 仅明确用地区码标注 display-name 的聚合表允许从 lang 读取地区。
      const code = /\bcountry="([a-z]{2})"/i.exec(m[1])?.[1]
        || (countryInLang && /<display-name\b[^>]*\blang="([A-Z]{2})"/.exec(m[2])?.[1])
      const region = regionFromCode(code) || regionFromId(id)
      if (region) regions.set(id, region)
    }
    const keys = new Set()
    const idKey = normalizeKey(id)
    if (idKey) keys.add(idKey)
    DISPLAY_NAME_RE.lastIndex = 0
    let dn
    while ((dn = DISPLAY_NAME_RE.exec(m[2])) !== null) {
      const nk = normalizeKey(decodeXml(dn[1].trim()))
      if (nk) keys.add(nk)
    }
    if (keys.size) map.set(id, keys)
  }
  return map
}

// xml 可以是整份 XMLTV，也可以是按完整元素切分的一段。回调只在本段内持有原始节目文本。
export function visitProgrammes(xml, visit) {
  for (const m of xml.matchAll(PROG_RE)) {
    const cm = CH_ATTR_RE.exec(m[1])
    if (cm) visit(decodeXml(cm[1]), m[1], m[0])
  }
}

// 只保留频道索引和有节目的 id。最后再配对，兼容 <channel> 出现在 <programme> 后面的源。
export function createEpgIndex(now = Date.now()) {
  const keyMap = new Map()
  const regions = new Map()
  let countryInLang
  const ids = new Set()
  const currentIds = new Set()
  let channelCount = 0
  return {
    add(xml) {
      channelCount += xml.match(/<channel\b/g)?.length || 0
      countryInLang ??= /<tv\b[^>]*generator-info-name="epg\.pw"/i.test(xml)
      buildChannelKeyMap(xml, keyMap, regions, countryInLang)
      visitProgrammes(xml, (id, attrs) => {
        // 长 id 的子串可能连带保留整段 XML，首次存入索引时单独复制。
        if (!ids.has(id)) ids.add(Buffer.from(id).toString())
        if (!currentIds.has(id) && parseXmltvTime(STOP_ATTR_RE.exec(attrs)?.[1]) > now) {
          currentIds.add(Buffer.from(id).toString())
        }
      })
      if (ids.size > 100000 || channelCount > 100000) throw new Error('单个 EPG 源超过 10 万个频道')
    },
    finish() {
      // 优先沿用 <channel> 的声明顺序。只有节目没有频道定义时仍可按 id 匹配。
      for (const id of ids) {
        if (!keyMap.has(id)) {
          keyMap.set(id, [normalizeKey(id)])
          const region = regionFromId(id)
          if (region) regions.set(id, region)
        }
      }
      const channels = new Map()
      const current = new Map()
      for (const [id, names] of keyMap) {
        if (!ids.has(id)) continue
        const keys = [...names].filter(Boolean)
        channels.set(id, keys)
        if (currentIds.has(id)) current.set(id, keys)
      }
      return { channelCount, channels, current, regions }
    }
  }
}

// 全球表里同名频道可能对应多套地区排期。只取一个 id，优先还有节目的、再优先 id
// 本身匹配的，同等条件按上游声明顺序。一个 id 也只归到一个目标，避免别名重复写入。
export function matchProgrammeKeys({ channels, current, regions }, wantedKeys, allow) {
  const selected = new Map()
  for (const [id, keys] of channels) {
    const key = keys.find(k => wantedKeys.has(k) && (!allow || allow(k, regions.get(id))))
    if (!key) continue
    const rank = (current.has(id) ? 2 : 0) + (normalizeKey(id) === key ? 1 : 0)
    if (!selected.has(key) || selected.get(key).rank < rank) selected.set(key, { id, rank })
  }
  const matches = new Map()
  for (const [key, { id }] of selected) matches.set(id, key)
  return matches
}

export function parseProgrammes(xml, wantedKeys) {
  const index = createEpgIndex()
  index.add(xml)
  const matches = matchProgrammeKeys(index.finish(), wantedKeys)
  const byKey = new Map()
  visitProgrammes(xml, (id, attrs, block) => {
    const key = matches.get(id)
    if (!key) return
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(block)
  })
  return byKey
}

// 上游塞进 <desc> 的站务公告不是节目简介：erw 2026-09 起把每条节目的简介都换成同一句
// 关站通知，播放器里点开哪个节目都是它。只认这几个字眼，真正的节目简介一律不碰。
const NOTICE_DESC_RE = /<desc\b[^>]*>[^<]*(?:域名头关闭|不在支持xml下载)[^<]*<\/desc>\s*/g

export function stripNoticeDesc(block) {
  return block.replace(NOTICE_DESC_RE, '')
}

// 源里「还有没播完的节目」的频道：频道 id → 它的归一 key（display-name 与 id 本身，与配对一致）。
// 判断一个源此刻是否真能替某频道出节目单；只剩过期缓存的源不算，免得拿旧节目单占着频道。
export function channelsWithCurrentProgrammes(xml, now = Date.now()) {
  const index = createEpgIndex(now)
  index.add(xml)
  return index.finish().current
}

export function channelKeysWithCurrentProgrammes(xml, now = Date.now()) {
  return new Set([...channelsWithCurrentProgrammes(xml, now).values()].flat())
}

// 把 programme 块里的 channel 属性改写为合并后输出用的频道 id
export function rewriteChannel(block, outputId) {
  return block.replace(CH_ATTR_RE, `channel="${escapeXml(outputId)}"`)
}
