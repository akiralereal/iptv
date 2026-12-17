// 内置单频道源的本地编辑配置。只允许改可视字段，保留稳定 ID 和抓取选项。
const EDITABLE = new Set(['name', 'group', 'mode', 'm3u8Url', 'webUrl', 'webUrls', 'logo', 'description', 'enabled', 'autoRefresh', 'updateOnStartup', 'refreshInterval'])

function text(value, label, max = 200, required = false) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f"]/.test(value) || value.length > max || value.includes('${replace}')) throw new Error(`${label}格式无效`)
  const result = value.trim()
  if (required && !result) throw new Error(`请填写${label}`)
  return result
}

function url(value, label, required = false) {
  const result = text(value, label, 8192, required)
  if (!result) return ''
  let parsed
  try { parsed = new URL(result) } catch { throw new Error(`${label}必须是完整 HTTP/HTTPS 地址`) }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${label}仅支持 HTTP/HTTPS`)
  return result
}

export function editBuiltInSource(existing, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('编辑内容无效')
  if (Object.keys(patch).some(key => !EDITABLE.has(key))) throw new Error('包含不可编辑的字段')
  const next = { ...existing }
  for (const [key, value] of Object.entries(patch)) {
    if (['name', 'group', 'description'].includes(key)) next[key] = text(value, key === 'name' ? '频道名称' : key === 'group' ? '分组' : '说明', key === 'description' ? 1000 : 200, key === 'name')
    else if (['m3u8Url', 'webUrl', 'logo'].includes(key)) next[key] = url(value, key === 'webUrl' ? '抓取网址' : key === 'logo' ? '台标地址' : '播放地址')
    else if (key === 'webUrls') {
      if (!Array.isArray(value) || value.length > 30) throw new Error('备用抓取网址格式无效')
      next[key] = [...new Set(value.map(v => url(v, '备用抓取网址', true)))]
    } else if (['enabled', 'autoRefresh', 'updateOnStartup'].includes(key)) {
      if (typeof value !== 'boolean') throw new Error('开关必须是布尔值')
      next[key] = value
    } else if (key === 'refreshInterval') {
      if (!Number.isInteger(value) || value < 1 || value > 10080) throw new Error('刷新间隔须为 1 到 10080 分钟')
      next[key] = value
    } else next[key] = value
  }
  text(next.name, '频道名称', 200, true)
  if (!['direct', 'fetch', undefined].includes(next.mode)) throw new Error('取流方式无效')
  if (next.mode === 'fetch') url(next.webUrl, '抓取网址', true)
  else url(next.m3u8Url, '播放地址', true)
  return next
}

export function validateBuiltInLocalConfig(config) {
  if (!config || config.version !== 1 || typeof config.enabled !== 'boolean' || !Array.isArray(config.sources)) throw new Error('内置源本地配置格式无效')
  const ids = new Set()
  for (const source of config.sources) {
    if (!source || !/^[\w.-]{1,64}$/.test(source.id || '') || ids.has(source.id)) throw new Error('内置源 ID 无效或重复')
    ids.add(source.id)
    // 校验可编辑字段的每一项，但不改写非编辑字段或原始配置形态。
    editBuiltInSource(source, Object.fromEntries(Object.entries(source).filter(([key]) => EDITABLE.has(key))))
  }
  return config
}
