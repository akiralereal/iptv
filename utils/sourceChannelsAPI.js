import externalSourceManager, { isBuiltInSubscriptionSource, resolveSubscriptionGroup } from './externalSources.js'
import update from './updateData.js'

function sourceOf(id) {
  const source = externalSourceManager.sources.sources.find(s => s.id === id)
  if (!source) throw new Error('源不存在，请先保存或刷新源列表')
  if (isBuiltInSubscriptionSource(source) || source.mode !== 'subscription') throw new Error('此入口仅管理自定义订阅源频道')
  return source
}
const resolve = source => channel => resolveSubscriptionGroup(channel, source)
function number(value, fallback) { const n = Number(value); return Number.isInteger(n) && n > 0 ? n : fallback }
export function getSourceChannelsAPI(query) {
  const source = sourceOf(query.get('sourceId'))
  const store = externalSourceManager.sourceChannelEdits, state = store.read()
  const rows = store.rows(source, { state, resolveGroup: resolve(source) })
  const entries = state.sources[source.id] || {}, matched = new Set(rows.filter(r => r.edited).map(r => r.key))
  const q = (query.get('q') || '').trim().toLocaleLowerCase(), group = query.get('group'), status = query.get('status') || 'all'
  let filtered = rows.filter(row => (!group || row.channel.group === group)
    && (status === 'all' || (status === 'hidden' ? row.hidden : status === 'edited' ? row.edited : !row.hidden))
    && (!q || [row.channel.name, row.channel.group, row.channel.url, row.channel.tvgId, row.channel.tvgName, row.original.name].some(v => String(v || '').toLocaleLowerCase().includes(q))))
  if (query.has('key')) filtered = rows.filter(row => row.key === query.get('key'))
  const size = Math.min(100, number(query.get('pageSize'), 50)), total = filtered.length
  const pages = Math.max(1, Math.ceil(total / size)), page = Math.min(pages, number(query.get('page'), 1))
  return { success: true, data: {
    source: { id: source.id, name: source.name, enabled: source.enabled, lastUpdated: source.lastUpdated },
    count: rows.length, hiddenCount: rows.filter(r => r.hidden).length, editedCount: rows.filter(r => r.edited).length,
    unmatchedCount: Object.keys(entries).filter(key => !matched.has(key)).length,
    groups: [...new Set(rows.map(r => r.channel.group))].sort((a, b) => a.localeCompare(b, 'zh', { numeric: true })),
    page, pageSize: size, pages, total,
    channels: filtered.slice((page - 1) * size, page * size).map(({ key, channel, original, raw, fields, edited, hidden }) => ({ key, channel, original, upstream: raw, fields, edited, hidden })),
  } }
}
export async function mutateSourceChannelsAPI(operation) {
  const source = sourceOf(operation.sourceId)
  if (operation.action === 'resetAll') {
    const state = externalSourceManager.sourceChannelEdits.read()
    operation = { ...operation, action: 'reset', keys: Object.keys(state.sources[source.id] || {}) }
    if (!operation.keys.length) return { success: true, changed: 0 }
  }
  const result = externalSourceManager.sourceChannelEdits.mutate(source, operation, resolve(source))
  let warning
  try { await update(1, { regenerateOnly: true }) }
  catch { warning = '修改已保存，但播放列表生成失败，请稍后重新生成' }
  return { success: true, ...result, ...(warning ? { warning } : {}) }
}
