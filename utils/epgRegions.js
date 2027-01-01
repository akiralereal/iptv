// EPG 适用地区只控制外部源。旧配置没有 regions 等同全选，未知地区也照常匹配。
export const EPG_REGIONS = ['mainland', 'hmt', 'overseas']

export function validateEpgRegions(value) {
  if (value === undefined) return [...EPG_REGIONS]
  if (!Array.isArray(value) || !value.length || !value.every(r => EPG_REGIONS.includes(r))) {
    throw new Error('请至少选择一个有效的 EPG 适用地区')
  }
  return EPG_REGIONS.filter(r => value.includes(r))
}

const countryNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' })

// 只解释明确的国家/地区码。普通 XMLTV 中的 lang 是语言，不能把中文直接算成大陆。
export function regionFromCode(code) {
  const value = String(code || '').trim().toUpperCase()
  if (value === 'CN') return 'mainland'
  if (['HK', 'MO', 'TW'].includes(value)) return 'hmt'
  if (/^[A-Z]{2}$/.test(value) && value !== 'ZZ' && countryNames.of(value)) return 'overseas'
  return ''
}

export function regionFromId(id) {
  return regionFromCode(/\.([a-z]{2})(?:@[^.]+)?$/i.exec(id)?.[1])
}

// 只在缩小范围后要求能判断地区。播放列表优先，外部表标出的地区用于兜底和区分同名台。
export function epgRegionFilter(source, playlistRegions) {
  const regions = source.regions === undefined ? EPG_REGIONS : source.regions
  const all = Array.isArray(regions) && EPG_REGIONS.every(r => regions.includes(r))
  return (key, feedRegion) => {
    const playlistRegion = playlistRegions?.get(key)
    if (all) return true
    if (!Array.isArray(regions) || playlistRegion === 'conflict') return false
    const region = playlistRegion || feedRegion
    return !!region && regions.includes(region) && (!feedRegion || feedRegion === region)
  }
}
