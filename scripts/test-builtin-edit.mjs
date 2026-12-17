import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, unlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'iptv-builtin-edit-'))
process.env.mdataDir = dir
process.env.mblank = 'true'
process.env.menableBuiltInSources = 'true'
const localFile = join(dir, 'built-in-sources-local.json')
// 上游 v5.6.0 起镜像内置清单为空（2026-11-24 起纬来体育固定地址已在 IPTV.m3u）。
// 本地编辑功能仍要可用：先放一条本地定义，验证编辑/持久化/竞态，而不是依赖已清空的镜像清单。
writeFileSync(localFile, JSON.stringify({ version: 1, enabled: true, sources: [
  { id: 'test001', name: '纬来体育', group: '体育', mode: 'fetch', webUrl: 'https://example.test/live.html',
    webUrls: [], enabled: true, autoRefresh: false, updateOnStartup: false, refreshInterval: 60 },
] }))
let passed = 0
const check = async (name, fn) => { await fn(); passed++; console.log('  ✅ ' + name) }

try {
  const { default: manager } = await import('../utils/builtInSources.js')
  const { validateBuiltInLocalConfig } = await import('../utils/builtInSourceConfig.js')
  const original = structuredClone(manager.sources)
  const id = original.sources[0].id
  await check('已有本地配置时只读保留，不被空的上游清单覆盖', () => {
    assert.equal(existsSync(localFile), true)
    assert.deepEqual(manager.sources, original)
    assert.equal(manager.getSourceList().locallyManaged, true)
  })
  await check('编辑保留 ID、抓取选项、源数和全局开关；改名不清取流缓存', () => {
    manager.cache[id] = { m3u8Url: 'https://example.test/old.m3u8' }
    manager.editSource(id, { name: '我的纬来', group: '自选体育', logo: 'https://example.test/logo.png' })
    const saved = JSON.parse(readFileSync(localFile))
    assert.equal(saved.enabled, original.enabled)
    assert.equal(saved.sources.length, original.sources.length)
    assert.equal(saved.sources[0].id, id)
    assert.deepEqual(saved.sources[0].extractOptions, original.sources[0].extractOptions)
    assert.equal(manager.getM3u8Url(saved.sources[0]), 'https://example.test/old.m3u8')
    assert.equal(manager.getSourceList().locallyManaged, true)
  })
  await check('重启加载编辑结果，上游刷新不发请求且不覆盖', async () => {
    const reloaded = new manager.constructor()
    reloaded.fetchRemoteText = () => { throw new Error('不应请求上游') }
    await reloaded.refreshRemoteConfig()
    assert.equal(reloaded.sources.sources[0].name, '我的纬来')
  })
  await check('改为固定地址后清旧缓存，输出新名称/分组/台标', () => {
    manager.editSource(id, { mode: 'direct', m3u8Url: 'https://example.test/direct.m3u8' })
    assert.equal(manager.cache[id], undefined)
    const channel = manager.getValidChannels()[0].dataList[0]
    assert.equal(channel.playURL, 'https://example.test/direct.m3u8')
    assert.equal(channel.name, '我的纬来')
    assert.equal(channel.logo, 'https://example.test/logo.png')
    assert.equal(channel.sourceId, 'bi:' + id)
  })
  await check('逐条保存不覆盖此前字段；关闭源只暂停输出', () => {
    manager.editSource(id, { enabled: false })
    assert.deepEqual(manager.getValidChannels(), [])
    manager.editSource(id, { enabled: true, description: '保留说明' })
    assert.equal(manager.sources.sources[0].m3u8Url, 'https://example.test/direct.m3u8')
  })
  await check('非法字段/地址/名称/开关/间隔/未知 ID 不落盘', () => {
    const before = readFileSync(localFile, 'utf8')
    for (const patch of [{ id: 'changed' }, { mode: 'other' }, { m3u8Url: 'file:///etc/passwd' }, { webUrl: 'https://example.test/\ninject' }, { name: '' }, { group: 'bad" group' }, { enabled: 'false' }, { refreshInterval: 0 }, { webUrls: ['javascript:alert(1)'] }]) {
      assert.throws(() => manager.editSource(id, patch))
      assert.equal(readFileSync(localFile, 'utf8'), before)
    }
    assert.throws(() => manager.editSource('not-found', { name: '不存在' }))
    assert.equal(readFileSync(localFile, 'utf8'), before)
  })
  await check('全局关闭状态原样保存，编辑不启用输出', () => {
    const config = JSON.parse(readFileSync(localFile)); config.enabled = false
    writeFileSync(localFile, JSON.stringify(config)); manager.loadConfig()
    manager.editSource(id, { name: '仍关闭' })
    assert.equal(manager.sources.enabled, false)
    assert.deepEqual(manager.getValidChannels(), [])
  })
  await check('在途上游响应不能覆盖刚保存的配置', async () => {
    unlinkSync(localFile); manager.sources = structuredClone(original)
    let release
    manager.fetchRemoteText = () => new Promise(resolve => { release = resolve })
    const pending = manager.refreshRemoteConfig()
    manager.editSource(id, { name: '等待期间编辑', enabled: false })
    const remote = structuredClone(original); remote.sources[0].name = '过时的上游'
    release(JSON.stringify(remote)); await pending
    assert.equal(manager.sources.sources[0].name, '等待期间编辑')
    assert.equal(manager.sources.sources[0].enabled, false)
  })
  await check('抓取期间切换固定地址，旧结果不能写回缓存', async () => {
    manager.editSource(id, { mode: 'fetch', enabled: true, webUrl: 'https://example.test/live.html', webUrls: [], autoRefresh: true })
    let release, started
    const began = new Promise(resolve => { started = resolve })
    manager.extractWithFallback = () => new Promise(resolve => { release = resolve; started() })
    const pending = manager.updateFetchSources({ forceAll: true })
    await began
    manager.editSource(id, { mode: 'direct', m3u8Url: 'https://example.test/new.m3u8' })
    release({ m3u8Url: 'https://example.test/stale.m3u8' }); await pending
    assert.equal(manager.getM3u8Url(manager.sources.sources[0]), 'https://example.test/new.m3u8')
    assert.equal(manager.cache[id], undefined)
  })
  await check('旧缓存校验期间更新配置，不删除后来写入的缓存', async () => {
    manager.cache[id] = { m3u8Url: 'https://example.test/stale.m3u8' }
    let release
    const pending = manager.dropCacheUnlessStillValid({ id, name: '旧源' }, () => new Promise(resolve => { release = resolve }))
    manager.editSource(id, { name: '新名字' })
    manager.cache[id] = { m3u8Url: 'https://example.test/new-cache.m3u8' }
    release(false); await pending
    assert.equal(manager.cache[id].m3u8Url, 'https://example.test/new-cache.m3u8')
  })
  await check('配置损坏保留原文件，不能自动退回程序清单', () => {
    const good = readFileSync(localFile, 'utf8')
    writeFileSync(localFile, '{broken')
    assert.throws(() => manager.loadConfig())
    assert.equal(readFileSync(localFile, 'utf8'), '{broken')
    writeFileSync(localFile, good); manager.loadConfig()
    const duplicate = JSON.parse(good); duplicate.sources.push(duplicate.sources[0])
    assert.throws(() => validateBuiltInLocalConfig(duplicate))
  })
  await check('配置备份导出/导入覆盖本地定义，导入非法内容前拒绝', async () => {
    const { exportConfigAPI, importConfigAPI } = await import('../utils/configBackupAPI.js')
    const backup = exportConfigAPI().data
    assert.ok(backup.files['built-in-sources-local.json'])
    const saved = readFileSync(localFile, 'utf8')
    assert.equal(importConfigAPI({ ...backup, files: { 'built-in-sources-local.json': { version: 1, enabled: true, sources: [{ id: 'x', name: '坏数据' }] } } }).success, false)
    assert.equal(readFileSync(localFile, 'utf8'), saved)
    manager.editSource(id, { name: '临时改动' })
    assert.equal(importConfigAPI({ ...backup, files: { 'built-in-sources-local.json': backup.files['built-in-sources-local.json'] } }).success, true)
    assert.equal(manager.sources.sources[0].name, backup.files['built-in-sources-local.json'].sources[0].name)
    // 导入后的重生成在后台排队；清理临时目录前等队列完成。
    const { default: update } = await import('../utils/updateData.js')
    await update(0, { regenerateOnly: true })
  })
  console.log(`内置频道编辑通过：${passed}/12`)
} finally { rmSync(dir, { recursive: true, force: true }) }
