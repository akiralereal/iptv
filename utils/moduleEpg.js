// 模块自带的官方节目单（extractors/<id>/epg.js，契约见 extractors/registry.js 的 epg）。
//
// 顺序：咪咕（playback.js）→ 这里 → 外部 XMLTV 聚合（epgAggregator.js）。咪咕已覆盖的频道
// 不再取；这里写成的频道记进 coveredKeys，外部源不会重复补。用户勾了「优先于官方节目单」
// 的外部源此刻有节目的频道（skipKeys）也让出来，交给外部聚合。
//
// 频道按 ref 找到自己的模块，再由模块的频道表换成平台内部 key，不按名字模糊配对。
// 直链频道（黑龙江这类不走延迟解析的）没有 ref，按来源模块 + 频道名精确对上该模块登记的频道。
// 取数、合并、序列化在零依赖的 epgXmltv.js，这里只管 iptv 这一侧的衔接。

import { appendFileSync } from './fileUtil.js'
import { listModules, resolverFor, sourceIdOf } from '../extractors/registry.js'
import { getCanonicalMap, normalizeKey } from './channelNormalize.js'
import { enableTvgNormalize } from '../config.js'
import { epgChannelId } from './epgAggregator.js'
import { createEpgHistory } from './epgHistory.js'
import { dataPath } from './paths.js'
import { channelXml, mapSettled, providerProgrammes, shanghaiDays } from './epgXmltv.js'
import { proxyAwareFetch } from './systemProxy.js'
import { printGreen, printYellow } from './colorOut.js'

// 静态小文件，并发 4 足够快，也不至于对官方接口扎堆
const CONCURRENCY = 4

/**
 * 把模块节目单追加进正在写的 playback.xml.bak。
 *
 * @param {string} playbackBakPath
 * @param {{ref?: string, sourceId?: string, name: string}[]} channels - 播放列表里实际写出的模块频道
 * @param {Set<string>} coveredKeys - 已有节目单的频道归一 key；本函数会把自己写成的加进去
 * @returns {Promise<{appended: number, failed: number}>}
 */
export async function appendModuleEpg(playbackBakPath, channels, coveredKeys, {
  now = Date.now(),
  fetchImpl,
  timeoutMs = 10000,
  // 让给「优先于官方节目单」外部源的频道归一 key
  skipKeys = new Set(),
  // 用户单独保留的官方节目单只匹配实际输出的频道，不需要启用或抓取直播模块
  officialModuleIds = [],
  playlistChannelNames = [],
  sourceById,
  // 按 ref / 来源找模块；测试注入假模块用
  resolveModule = resolverFor,
  moduleForSource = sourceId => listModules().find(module => sourceIdOf(module.id) === sourceId),
} = {}) {
  const keysByProvider = new Map()
  // 同名频道在播放器里是同一个 tvg-id，只写一份节目单。但同名的可能来自不同模块：
  // 按播放列表顺序逐个试，前一个官方没发或没取到才轮到下一个
  //（央视频的国学频道没有节目单文件，河南模块的有）
  const groups = new Map()
  // 仅在用户开启独立匹配时读一次别名表。按输出 tvg-id 分组，避免别名和本名各抓一遍。
  const selected = officialModuleIds.length
    ? listModules().filter(m => m.epg && officialModuleIds.includes(m.id)) : []
  const aliases = selected.length && enableTvgNormalize ? getCanonicalMap() : null
  const canonicalKey = key => aliases?.has(key) ? normalizeKey(aliases.get(key)) : key
  const covered = aliases ? new Set([...coveredKeys].map(canonicalKey)) : coveredKeys
  function addCandidate(module, key, name) {
    const rawKey = normalizeKey(name)
    const normKey = canonicalKey(rawKey)
    if (key == null || !normKey || covered.has(normKey) || skipKeys.has(normKey) || skipKeys.has(rawKey)) return
    if (skipKeys.size && skipKeys.has(normalizeKey(epgChannelId(name)))) return
    let group = groups.get(normKey)
    if (!group) {
      group = { normKey, names: new Set(), candidates: [] }
      groups.set(normKey, group)
    }
    group.names.add(name)
    // 同一个模块既开着直播又保留了节目单时也只取一次
    const provider = module.epg
    if (!group.candidates.some(c => c.provider === provider && c.key === key)) {
      group.candidates.push({ module, provider, key })
    }
  }
  for (const { ref, sourceId, name } of channels) {
    const module = ref != null ? resolveModule(ref) : moduleForSource(sourceId)
    const provider = module?.epg
    if (!provider) continue
    let keys = keysByProvider.get(provider)
    if (!keys) {
      const listed = provider.channels()
      keys = {
        byRef: new Map(listed.map(channel => [channel.ref, channel.key])),
        byName: new Map(listed.map(channel => [channel.name, channel.key])),
      }
      keysByProvider.set(provider, keys)
    }
    const key = ref != null ? keys.byRef.get(ref) : keys.byName.get(name)
    addCandidate(module, key, name)
  }
  // 先试频道自身的来源。其余按注册顺序逐个补，只读静态频道表，不走直播模块的 extract / resolve。
  if (selected.length && playlistChannelNames.length) {
    const namesByKey = new Map()
    for (const name of new Set(playlistChannelNames)) {
      const k = canonicalKey(normalizeKey(name))
      if (!k || covered.has(k) || skipKeys.has(k)) continue
      if (!namesByKey.has(k)) namesByKey.set(k, [])
      namesByKey.get(k).push(name)
    }
    for (const module of selected) {
      try {
        const matches = new Map()
        for (const channel of module.epg.channels()) {
          const k = canonicalKey(normalizeKey(channel.name))
          if (!namesByKey.has(k)) continue
          if (!matches.has(k)) matches.set(k, [])
          matches.get(k).push(channel)
        }
        for (const [k, channels] of matches) {
          const names = namesByKey.get(k)
          // 「广东移动」和「广东4K超高清」会归一成同一个 key。能精确命中时只认该频道。
          const exact = channels.find(ch => names.includes(ch.name)) || channels.find(ch => aliases?.get(k) === ch.name)
          for (const channel of (exact ? [exact] : channels)) {
            for (const name of names) addCandidate(module, channel.key, name)
          }
        }
      } catch (error) {
        printYellow(`模块「${module.name}」独立节目单频道表读取失败：${error.message}`)
      }
    }
  }
  const jobs = [...groups.values()]
  if (!jobs.length) return { appended: 0, failed: 0 }

  const histories = new Map()
  const results = await mapSettled(jobs, CONCURRENCY, async job => {
    let lastFailure = null
    for (const candidate of job.candidates) {
      try {
        const { provider, module, key } = candidate
        if (provider.pastDays && !histories.has(provider)) {
          histories.set(provider, createEpgHistory(dataPath(`epg-cache/${module.id}-history`)))
        }
        const programmes = await providerProgrammes(provider, key, {
          now, fetchImpl: fetchImpl || module.epgFetch || proxyAwareFetch, timeoutMs, history: histories.get(provider),
        })
        if (programmes.length) return { module: candidate.module, programmes }
      } catch (error) {
        lastFailure = error
      }
    }
    if (lastFailure) throw lastFailure
    return null
  })

  for (const [provider, history] of histories) {
    try {
      history.flush(shanghaiDays(Number(now) - provider.pastDays * 86400000, provider.pastDays))
    } catch {
      printYellow(`模块 ${provider.id} 往日节目单存盘失败，下轮重取`)
    }
  }

  let appended = 0
  let failed = 0
  let lastError = ''
  const perModule = new Map()
  results.forEach((result, index) => {
    const job = jobs[index]
    if (result.status === 'rejected') {
      failed++
      lastError = result.reason?.name === 'AbortError'
        ? `超时 ${timeoutMs}ms`
        : (result.reason?.message || String(result.reason))
      return
    }
    // 官方当天都没发节目单的留给外部源
    if (!result.value) return
    // 同组各名字的 tvg-id 一般归一成同一个；关了归一时（江苏卫视 / 江苏卫视4K）各写一份，都对得上
    for (const id of new Set([...job.names].map(epgChannelId))) {
      appendFileSync(playbackBakPath, channelXml(id, result.value.programmes))
      sourceById?.set(id, result.value.module.name)
    }
    coveredKeys.add(job.normKey)
    appended++
    perModule.set(result.value.module, (perModule.get(result.value.module) || 0) + 1)
  })

  for (const [module, count] of perModule) printGreen(`模块节目单「${module.name}」补充 ${count} 个频道`)
  if (failed) printYellow(`模块节目单 ${failed} 个频道本轮没取到（不影响播放，外部 EPG 源会尝试补）：${lastError}`)
  return { appended, failed }
}
