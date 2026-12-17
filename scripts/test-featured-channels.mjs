import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'iptv-featured-'))
process.env.mdataDir = dir
process.env.mblank = 'true'
process.env.menableBuiltInSubscriptions = 'true'

try {
  const { ExternalSourceManager, BUILT_IN_SUBSCRIPTIONS, parsePlaylistContent } = await import('../utils/externalSources.js')
  const { FeaturedChannelStore } = await import('../utils/featuredChannels.js')
  const path = join(dir, 'featured-channels.json')
  const seed = parsePlaylistContent(readFileSync(new URL('../IPTV.m3u', import.meta.url), 'utf8'))
  assert.ok(seed.length > 0, '镜像内精选清单非空')
  const manager = new ExternalSourceManager()
  const initial = manager.getFeaturedChannels()
  assert.equal(initial.length, seed.length, '首次初始化保留镜像内全部精选条目')
  assert.deepEqual(initial.map(({ id, ...ch }) => ch), seed)
  assert.equal(new Set(initial.map(ch => ch.id)).size, seed.length)

  const stale = structuredClone(manager.sources)
  const added = manager.mutateFeaturedChannels({ action: 'add', channel: { name: '本地测试', group: '测试组', url: 'https://example.test/live.m3u8' } })
  const id = added.at(-1).id
  manager.mutateFeaturedChannels({ action: 'update', id, channel: { name: '改名测试', logo: 'https://example.test/logo.png' } })
  assert.equal(manager.getFeaturedChannels().at(-1).name, '改名测试')
  assert.equal(manager.getFeaturedChannels().at(-1).group, '测试组')
  manager.mutateFeaturedChannels({ action: 'remove', id: initial[0].id })
  assert.equal(manager.getFeaturedChannels().length, seed.length)
  assert.ok(!manager.getFeaturedChannels().some(ch => ch.id === initial[0].id))

  // 上游缓存和后台旧整份副本都不能覆盖本地增删改。
  manager.saveSources(stale)
  const idx = manager.sources.sources.findIndex(s => s.subscriptionUrl === BUILT_IN_SUBSCRIPTIONS[0].subscriptionUrl)
  assert.equal(manager.needsRefresh(manager.sources.sources[idx]), false)
  assert.equal((await manager.updateSubscriptionSource(idx)).skipped, true)
  // 上游 v5.6.0 会播种一条普通自定义订阅「网络分享」，启动模式下它也会被刷新；
  // 这里只要求精选频道这张本地管理的订阅不进入远程刷新，不再假设全网零次刷新。
  const refreshed = []
  manager.updateSource = index => { refreshed.push(manager.sources.sources[index]?.name); return { skipped: true, success: true } }
  await manager.updateAllSources({ forceAll: true, startupMode: true })
  assert.ok(!refreshed.includes(BUILT_IN_SUBSCRIPTIONS[0].name), '精选频道不应进入远程刷新')
  const afterRestart = new ExternalSourceManager()
  assert.equal(afterRestart.getFeaturedChannels().at(-1).name, '改名测试')
  const valid = afterRestart.getValidChannels().flatMap(g => g.dataList)
  assert.ok(valid.some(ch => ch.name === '改名测试' && ch.groupTitle === '测试组'))
  assert.ok(!valid.find(ch => ch.name === '改名测试').builtInSubscription, '自定义频道不应被官方模块替换')

  const beforeInvalid = readFileSync(path, 'utf8')
  for (const channel of [
    { name: '', url: 'https://example.test/x' },
    { name: '坏协议', url: 'javascript:alert(1)' },
    { name: '注入\n#EXTINF', url: 'https://example.test/x' },
    { name: '坏台标', url: 'https://example.test/x', logo: 'file:///etc/passwd' },
    { name: '占位符', url: 'https://example.test/${replace}' },
    { name: '${replace}', url: 'https://example.test/x' },
  ]) assert.throws(() => manager.mutateFeaturedChannels({ action: 'add', channel }))
  assert.throws(() => manager.mutateFeaturedChannels({ action: 'update', id: 'gone', channel: { name: 'x' } }))
  assert.throws(() => manager.mutateFeaturedChannels({ action: 'replace', channels: [] }))
  assert.equal(readFileSync(path, 'utf8'), beforeInvalid, '校验失败不改配置')

  // 编辑换地址时，原地址的请求头与回看元数据不能沿用。
  const customPath = join(dir, 'metadata.json')
  const store = new FeaturedChannelStore(customPath, () => [{ ...seed[0], opts: ['http-referrer=https://old.test/'], catchup: 'append', catchupSource: '?x=1', catchupDays: 2, topFirst: true }])
  const first = store.read()[0]
  store.mutate({ action: 'update', id: first.id, channel: { url: 'https://example.test/new.m3u8' } })
  const changed = store.read()[0]
  assert.equal(changed.opts, undefined)
  assert.equal(changed.catchup, undefined)
  assert.equal(changed.catchupSource, undefined)
  assert.equal(changed.catchupDays, undefined)
  assert.equal(changed.topFirst, undefined)

  // 删除到空列表仍是持久化状态，重启不能重新播种 30 条。
  for (const ch of afterRestart.getFeaturedChannels()) afterRestart.mutateFeaturedChannels({ action: 'remove', id: ch.id })
  assert.deepEqual(new ExternalSourceManager().getFeaturedChannels(), [])

  // 初次接管优先保留现有订阅缓存；已损坏的本地文件必须保留并报错。
  rmSync(path)
  const cached = new ExternalSourceManager()
  cached.sources.sources[idx].parsedChannels = [{ name: '已有频道', group: '已有组', logo: '', url: 'https://existing.test/live' }]
  assert.equal(cached.getFeaturedChannels()[0].name, '已有频道')
  writeFileSync(path, '{broken')
  assert.throws(() => cached.getFeaturedChannels(), /精选频道/)
  assert.equal(readFileSync(path, 'utf8'), '{broken')
  console.log('精选频道：30 条初始化、缓存迁移、增删改、刷新隔离、旧副本、持久化、输入校验与损坏保护通过')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
