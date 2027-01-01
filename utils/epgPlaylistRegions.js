// 播放列表的节目单在配置档分组、改名之前生成。按同一轮的频道来源和原始分组判断地区。
import { getModule, moduleRegion, REGION_NAMES } from '../extractors/registry.js'
import { getCanonicalMap, normalizeKey, toSimplified } from './channelNormalize.js'
import { enableTvgNormalize } from '../config.js'
import { regionFromCode } from './epgRegions.js'

// 注册表在启动时也会加载更新模块，等到生成列表时再读取。
function mainlandPrefix(text) {
  for (const area of REGION_NAMES) {
    if (text.startsWith(area) && !['香港', '澳门', '台湾'].includes(area)) return true
  }
  return false
}
const overseasGroups = /海外|国外|境外|国际|欧美|日韩|东南亚|北美|欧洲|美国|英国|日本|韩国|新加坡|马来西亚|泰国|越南|印度|加拿大|澳大利亚|澳洲|德国|法国|俄罗斯|意大利|西班牙|菲律宾|印尼|新西兰|\b(?:USA|UK|Japan|Korea|Singapore|Malaysia|International|Overseas)\b/i
const hmtGroups = /港澳|港台|香港|澳门|台湾|\b(?:Hong Kong|Macau|Macao|Taiwan)\b/i

function groupRegion(group) {
  const text = toSimplified(String(group || '').trim()).replaceAll('陸', '陆').replaceAll('際', '际')
  if (hmtGroups.test(text)) return 'hmt'
  if (overseasGroups.test(text)) return 'overseas'
  if (/大陆|国内|中国|央视|卫视|全国|省级|地方台/.test(text) || mainlandPrefix(text)) return 'mainland'
  return regionFromCode(text.match(/^([a-z]{2})(?:$|[\s|:/_-])/i)?.[1])
}

function channelRegion(ch, group, name) {
  const source = String(ch.sourceId || '')
  const mod = source.startsWith('xt:') ? getModule(source.slice(3)) : null
  if (mod) {
    const area = moduleRegion(mod)
    if (REGION_NAMES.has(area)) return groupRegion(area)
    if (mod.directoryCode) return regionFromCode(mod.directoryCode)
    if (['asian-live', 'redbull', 'xumo', 'overseas', 'radio-korea'].includes(mod.id)) return 'overseas'
    if (['yangshipin', 'beijing', 'bestv-fj', 'tencent-sports'].includes(mod.id)) return 'mainland'
  }
  if (source === 'migu' || ch.wantsPlayback === true) return 'mainland'
  const country = regionFromCode(ch.tvgCountry)
  if (country) return country
  const key = normalizeKey(name)
  if (/^(CCTV|CGTN|央视频)/.test(key)) return 'mainland'
  if (/^(TVB|RTHK|VIUTV|翡翠台|明珠台|凤凰卫视|凤凰中文|凤凰资讯|凤凰香港|澳门|香港|台湾|台视|民视|华视|中视)/.test(key)) return 'hmt'
  if (/^(NHK|YTN|KBS|BBC|CNN|ESPN|SKYSPORTS|FRANCE24)/.test(key)) return 'overseas'
  return group || (mainlandPrefix(key) || key.endsWith('卫视') ? 'mainland' : '')
}

export function playlistEpgRegions(groups, includeExternal) {
  const regions = new Map()
  const aliases = enableTvgNormalize ? getCanonicalMap() : null
  for (const group of groups) {
    const area = groupRegion(group.name)
    for (const ch of group.dataList) {
      if (!includeExternal && ch.source !== 'extractor' && (ch.source === 'external' || ch.url)) continue
      const name = aliases?.get(normalizeKey(ch.name)) || ch.name
      const region = channelRegion(ch, area, name)
      // 同一输出 id 只能有一份节目单，地区相互矛盾时，局部适用的源不参与。
      const key = normalizeKey(name)
      if (!key) continue
      const old = regions.get(key)
      regions.set(key, old && region && old !== region ? 'conflict' : old || region)
    }
  }
  return regions
}
