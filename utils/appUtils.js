import externalSourceManager from "./externalSources.js";
import { proxyRefFor, serverRelayRef } from "./customSourceProxy.js";
import { readFileSync } from "./fileUtil.js";
import { dataPath } from "./paths.js";
import { host, pass, enableTvgNormalize, enableDisplayNameUnify } from "../config.js";
import { printDebug, printGreen, printGrey, printYellow } from "./colorOut.js";
import { readConfig, parseInterfaceTxt, extinfName, applyConfig, generateM3u8, generateTxt } from "./playlistConfig.js";
import { getKeywordGroupRules } from "./groupRulesAPI.js";
import { getNameSuffixRules } from "./nameSuffixAPI.js";
import { hasSourceFallbackGroups } from "./sourceGroupFallback.js";
import { resolverFor, listModules, hasModule } from "../extractors/registry.js";
import { getExtractorManager, getModuleConfig } from "./extractorManager.js";
import { collectOptsUntilUrl, omitPlayerOnlyOpts } from "./channelOpts.js";
import { HEADER_CATCHUP, normalizeCatchupParams, renderCatchupAttrs, toInlineCatchupPlaylist, toShiftCatchupPlaylist } from "./channelCatchup.js";
import { fetchUpstreamResponse } from "./hlsProxy.js";
import { checkModuleBurst } from "./clientScanGuard.js";
import { isLanHostHeader, proxiedPublicBase } from "./publicOrigin.js";
import miguDanmaku from "../extractors/migu/danmaku.js";
import { CHANNELS as phoenixChannels, channelRef, markFengshowsLiveUrls, replayRef, REPLAY_DAYS } from "../extractors/fengshows/channels.js";

/**
 * 清空各模块的解析缓存。
 *
 * 名字保持不变：utils/systemConfigAPI.js:5 与 utils/configBackupAPI.js:17 都在
 * import 它，改名要同步两处。画质/编码改动后必须调，否则三小时内继续下发旧
 * 编码的流（issue #60）。
 */
function clearUrlCache() {
  for (const module of listModules()) {
    if (typeof module.clearResolveCache === 'function') module.clearResolveCache()
  }
}

// 把 HLS 清单里的相对路径改写为绝对地址（issue #98 清单直出用）。
// 覆盖两类位置：URI 行（非 # 开头的行）与标签内的 URI="..." 属性（EXT-X-KEY/MEDIA/MAP 等）。
// 纯字符串处理、无副作用，便于单测。
function rewriteManifest(text, finalUrl) {
  // 行尾/BOM 归一化：上游若是 \r\n，按 \n 切分后 # 标签行会保留 \r 而 URI 行被 trim 成
  // 裸 \n——混合行尾清单会让严格按 \r\n 分行的播放器拿到脏 URI（issue #98）。
  // 这里是 relay/proxy 全部清单的必经点，归一次即可覆盖所有下发路径。
  text = text.replace(/^\uFEFF/, '').replace(/\r/g, '')
  return text.split('\n').map(line => {
    const t = line.trim()
    if (!t) return line
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]*)"/g, (whole, uri) => {
        try { return `URI="${new URL(uri, finalUrl).href}"` } catch { return whole }
      })
    }
    try { return new URL(t, finalUrl).href } catch { return line }
  }).join('\n')
}

// 个别 CDN 只向真实 Chromium 返回清单。对应模块可在 resolve() 中直接交回本轮
// manifestText + manifestUrl；这里仍统一做相对地址绝对化，后续 relay/proxy 逻辑无需分叉。
function inlineResolvedManifest(result) {
  const text = typeof result?.manifestText === 'string' ? result.manifestText : ''
  const base = String(result?.manifestUrl || result?.playURL || '')
  if (!text.trimStart().startsWith('#EXTM3U') || text.length > 2 * 1024 * 1024) return null
  try {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol)) return null
    return rewriteManifest(text, url.href)
  } catch {
    return null
  }
}

// 日志里只留主机 + 路径：query 里通常是签名/令牌，落日志等于泄露可播地址
function urlForLog(url) {
  try {
    const u = new URL(url)
    return `${u.host}${u.pathname}`
  } catch {
    return String(url).split('?')[0]
  }
}

// 上游拒绝时把正文头部带进日志：403 的正文往往直接写着 CDN 的拒绝理由（防盗链 / 令牌过期 / 地区限制）
function bodySnippet(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    // 个别 CDN 的错误页会把请求地址连同令牌一起回显，落日志前抹掉
    .replace(/\b(token|sign|auth|key)=[^&\s"'<]+/gi, '$1=<已隐藏>')
    .trim()
    .slice(0, 120)
}

// 取回一份 HLS 清单文本（跟随 302），非 200 或非 HLS 内容返回 null。
// 失败时把原因写进 diag.reason：此前这里静默返回 null，用户日志只剩一行「取回失败」，
// CDN 到底回了 403 还是回了一页 HTML，排查者对着日志猜不出来（北京时间电视台就卡在这一步）。
async function fetchHls(url, signal, upstreamHeaders = {}, diag = {}, upstreamFamily, fetchMedia = fetchUpstreamResponse) {
  const resp = await fetchMedia(url, {
    signal,
    upstreamHeaders,
    upstreamFamily,
  })
  const type = resp.headers.get('content-type') || '未知类型'
  const text = await resp.text()
  if (!resp.ok) {
    diag.status = resp.status
    diag.reason = `上游 ${urlForLog(resp.url || url)} 回 HTTP ${resp.status}（${type}）${text.trim() ? ` 正文: ${bodySnippet(text)}` : ''}`
    return null
  }
  if (!text.trimStart().startsWith('#EXTM3U')) {
    diag.reason = `上游 ${urlForLog(resp.url || url)} 回 HTTP ${resp.status} 但不是 HLS 清单（${type}）${text.trim() ? ` 正文: ${bodySnippet(text)}` : ' 正文为空'}`
    return null
  }
  return { text, finalUrl: resp.url || url }
}

// master（多码率）清单里第一条子清单地址；不是 master 则返回 null。
// 咪咕的 master 只有一条子清单，取第一条即全部。
function firstVariantUrl(text, base) {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('#EXT-X-STREAM-INF')) continue
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim()
      if (!t || t.startsWith('#')) continue
      try { return new URL(t, base).href } catch { return null }
    }
  }
  return null
}

// 清单直出（issue #98）：极空间极影视等播放器不跟随 302 跳转，播放一直转圈。
// 此模式由服务端替播放器取回 HLS 清单，相对路径改写成绝对地址后直接 200 返回。
//
// 咪咕返回的是 master（多码率）清单，里面还嵌着一层子清单地址——对严格按 HLS 规范
// 实现的播放器没问题，但兼容模式面向的正是「实现不完整」的播放器：它们要么不跟随跳转，
// 要么处理不了「清单里再跳一层、且跳到另一个主机」。故这里多走一跳，把 master 拍平成
// 播放器直接能用的媒体清单（分片列表）——媒体清单是最基础的 HLS 形态，兼容面最广；
// 咪咕 master 只有单条码率，拍平不损失任何画质选择。
// 视频分片仍由播放器直连 CDN，服务器只经手清单文本，不占带宽。
//
// 注意：清单由服务端取回，节点由服务端网络选择，与「客户端就近取流」语义互斥——
// 兼容模式面向 NAS 与播放设备同一网络的家庭场景，正好不需要就近取流。
// 返回 null 表示取清单失败或内容不是 HLS，调用方应回退 302；失败原因写进 diag.reason，
// 由调用方拼进它自己那行限流过的「取回失败」日志，不在这里另起一行。
async function fetchManifestDirect(playURL, upstreamHeaders = {}, diag = {}, upstreamFamily, fetchMedia, retryManifestOn) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10000)   // 两跳及可选的一次重试共用
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const failure = {}
      const master = await fetchHls(playURL, ctrl.signal, upstreamHeaders, failure, upstreamFamily, fetchMedia)
      const variantUrl = master && firstVariantUrl(master.text, master.finalUrl)
      if (variantUrl) {
        const media = await fetchHls(variantUrl, ctrl.signal, upstreamHeaders, failure, upstreamFamily, fetchMedia)
        if (media) return rewriteManifest(media.text, media.finalUrl)
      }
      // 已失效的子地址不能交还播放器，需从总清单重新取。其他模块保留原有 master 回退。
      const retryStatus = variantUrl ? retryManifestOn?.variant : retryManifestOn?.master
      if (failure.status && failure.status === retryStatus) {
        if (attempt === 0 && !ctrl.signal.aborted) continue
      } else if (master) {
        if (variantUrl) printDebug(`子清单取回失败，退回 master 清单: ${urlForLog(variantUrl)}`)
        return rewriteManifest(master.text, master.finalUrl)
      }
      diag.reason = failure.reason
      return null
    }
  } catch (error) {
    diag.reason = error?.name === 'AbortError'
      ? `上游 ${urlForLog(playURL)} 10 秒内没有回清单（超时）`
      : `上游 ${urlForLog(playURL)} 请求出错: ${error?.message || error}`
    return null
  } finally {
    clearTimeout(timer)
  }
}

function radioModeUrl(channel, mode) {
  const local = channel.url.match(/^\$\{replace\}\/(radio-[\w-]+)$/)
  const base = '${replace}/' + (String(mode) === '2' ? 'proxy/' : 'relay/')
  const web = channel.url.match(/^\$\{replace\}\/proxy\/(cr-[0-9a-f]{16}(?:\.[a-z0-9]+)?)$/)
  if (web) return base + web[1]
  const builtinRef = local?.[1]
  if (builtinRef) {
    const extension = resolverFor(builtinRef)?.radioExtension?.(builtinRef)
    if (typeof extension === 'string') return base + builtinRef + (extension ? '.' + extension : '')
  }
  const proxyId = channel.url.match(/^\$\{replace\}\/(?:proxy|relay)\/cp-([0-9a-f]{16})\.m3u8$/)?.[1]
  for (const sourceId of channel.sourceIds || []) {
    if (!sourceId.startsWith('ext:')) continue
    const ref = 'cr-' + (proxyId || proxyRefFor(sourceId.slice(4), channel.name, channel.url).slice(3))
    const source = externalSourceManager.radioSource(ref)
    if (!source) continue
    const ext = new URL(source.url).pathname.match(/\.(m3u8|mp3|aac|m4a|ogg|opus|wav|flac)$/i)?.[1]?.toLowerCase() || ''
    return base + ref + (ext ? '.' + ext : '')
  }
  return channel.url
}

// 全代理版（relay=2，issue #271）里用户自己加的源的电视频道：原地址、或「经网络代理转发」/最高画质起播
// 写下的 /proxy|relay/cp-… 入口，一律换成 /proxy/cs-…，由服务器取清单、转发分片（customSourceProxy.js 文件头）。
// 内置精选频道、局域网、非 HTTP、FLV 对不上名单，照旧原样输出。
function relayCustomTvUrl(channel) {
  const own = channel.url.match(/^\$\{replace\}\/(?:proxy|relay)\/(cp-[0-9a-f]{16})\.m3u8$/)?.[1]
  if (own) return '${replace}/proxy/' + serverRelayRef(own) + '.m3u8'
  if (!/^https?:\/\//i.test(channel.url)) return channel.url
  const ref = externalSourceManager.serverRelayChannelRef(channel.sourceIds, channel.name, channel.url)
  return ref ? '${replace}/proxy/' + serverRelayRef(ref) + '.m3u8' : channel.url
}

// 兼容版、全代理版的广播媒体地址，以及全代理版里自定义源电视频道的地址；其余条目、原始顺序、播放器选项按原样保留。
// identity-url 让配置档仍用原频道 ID 做移动、重命名和排序，分发前会统一移除。
function rewriteCustomPlaylistUrls(content, mode) {
  const relayTv = String(mode) === '2'
  if (!relayTv && !content.includes(' radio="true"')) return content
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.startsWith('#EXTINF:')) continue
    if (!relayTv && !line.includes(' radio="true"')) continue
    const name = extinfName(line)
    const attrs = line.slice(0, line.length - name.length)
    const radio = attrs.includes(' radio="true"')
    if (!radio && !relayTv) continue
    const sourceIds = attrs.match(/ source-ids="([^"]*)"/)?.[1].split(';') || []
    // 电视频道只看用户自己的源（ext:）；咪咕、模块的行在下面 interfaceStr 的 relay 段处理
    if (!radio && !sourceIds.some(id => id.startsWith('ext:'))) continue
    const { urlIndex } = collectOptsUntilUrl(lines, i)
    if (urlIndex < 0) continue
    const url = lines[urlIndex].trim()
    const channel = { url, name: name.trim(), sourceIds }
    const next = radio ? radioModeUrl(channel, mode) : relayCustomTvUrl(channel)
    if (next !== url) {
      let head = attrs
      if (!head.includes(' identity-url="')) {
        head = head.replace(/^(#EXTINF:[^\s,]+)/, '$1 identity-url="' + encodeURIComponent(url) + '"')
      }
      // 本机入口不带 ?：& 开头的回看模板改成 ? 开头，参数到了解析器再按原地址接回（同 catchupForProxyEntry）
      if (!radio) head = head.replace(' catchup-source="&', ' catchup-source="?')
      lines[i] = head + name
      lines[urlIndex] = next
    }
    i = urlIndex
  }
  return lines.join('\n')
}

// 直播是 FLV，回看是 HLS。仅在最终分发时为本机凤凰台构造同源完整模板，
// 不让外部源的模板携带访问前缀。兼顾升级前 catchup="none" 的缓存与配置档重排。
function phoenixCatchup(content, shift) {
  if (!content.includes('${replace}/fengshows-')) return content
  const lines = content.split('\n')
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].startsWith('${replace}/fengshows-') || !lines[i - 1].startsWith('#EXTINF:')) continue
    const channel = phoenixChannels.find(c => lines[i].trim() === '${replace}/' + channelRef(c) + '?live=1')
    if (!channel) continue
    const attrs = renderCatchupAttrs({ catchup: shift ? 'shift' : 'default', catchupDays: REPLAY_DAYS })
    // sanitizeCatchup 禁止模板里出现 ${replace}，这里的路径完全由内置频道表生成。
    const source = shift ? '' : ' catchup-source="${replace}/proxy/' + replayRef(channel) + '.m3u8' + HEADER_CATCHUP.catchupSource + '"'
    const name = extinfName(lines[i - 1])
    const head = lines[i - 1].slice(0, -name.length).replace(/ catchup(?:-source|-days)?="[^"]*"/g, '')
    lines[i - 1] = head.replace(/^(#EXTINF:[^\s,]+)/, first => first + attrs + source) + name
  }
  return lines.join('\n')
}

function interfaceStr(url, headers, urlUserId, urlToken, profile, accessPrefix, relay, catchupMode = '') {

  let result = {
    content: null,
    contentType: 'text/plain;charset=UTF-8'
  }
  const radioMode = url !== '/txt' && url !== '/playback.xml' && ['1', '2'].includes(String(relay))
  // 兼容版、全代理版的 TXT 改从 M3U 总表生成：interfaceTXT.txt 没有源归属和广播标记，
  // 认不出哪些是自己加的源、哪些是广播，下面的改写就漏了它们（#271 只修了 M3U）
  const txtFromM3u = url === '/txt' && ['1', '2'].includes(String(relay))
  let fileName = dataPath("interface.txt")
  switch (url) {
    case "/playback.xml":
      fileName = dataPath("playback.xml")
      result.contentType = "text/xml;charset=UTF-8"
      break;

    case "/txt":
      if (!txtFromM3u) fileName = dataPath("interfaceTXT.txt")
      break;

    case "/m3u":
    case "/interface.m3u":
      // 必须用 text/plain，不能用 audio/x-mpegurl。
      // audio/x-mpegurl 是“可播放的 HLS 媒体”类型，浏览器和飞牛(fnOS)订阅会把它当成一个视频去播放，
      // 而不是当成订阅文本去解析，导致飞牛无法订阅、浏览器直接弹出播放器。
      // GitHub raw 提供的 .m3u 就是 text/plain，飞牛能正常订阅——这里与之对齐。
      // 普通播放器按正文(#EXTM3U)解析、忽略 Content-Type，所以改成 text/plain 对它们零影响。
      result.contentType = "text/plain;charset=UTF-8"
      break;

    default:
      break;
  }
  try {
    result.content = readFileSync(fileName)
    if (url !== "/txt" && url !== "/playback.xml") {
      result.content = markFengshowsLiveUrls(String(result.content))
      if (radioMode) result.content = rewriteCustomPlaylistUrls(result.content, relay)
    } else if (txtFromM3u) {
      // 凤凰台的 ?live=1 只给 M3U（TiviMate 按后缀认片），TXT 不加
      result.content = rewriteCustomPlaylistUrls(String(result.content), relay)
    }
  } catch (error) {
    // 由 HTTP 入口按启动进度区分首次生成和实际读取失败。
    return { ...result, error }
  }
  if (url == "/playback.xml") {
    return result
  }
  
  // 对于播放列表，应用用户配置
  let txtBuilt = false
  if (url === "/" || url === "/m3u" || url === "/interface.m3u" || url === "/interface.txt" || url === "/txt") {
    try {
      const config = readConfig(profile)

      // 只有存在任意自定义配置时才应用（避免首次访问解析失败）
      // 注意：旧写法 `config.channelGroupMap` 恒真（{} 也为真），会导致始终套用配置；
      // 这里改为按内容判断，并补上 groupRenameMap / customGroups / groupSortMode
      // 另外：EPG 名称规整（issue #39）/ 统一显示名（issue #56）默认对所有人生效，故开关开启时也要走 applyConfig（即使无任何自定义配置）
      // 关键字自动分组（issue #69）与「忽略源自带分组」的默认分组兜底（issue #110）
      // 同为全局配置、不落在任何配置档里，存在时零个性化配置的档也必须走 applyConfig
      if (config && (
        enableTvgNormalize ||
        enableDisplayNameUnify ||
        Object.keys(config.channelGroupMap || {}).length > 0 ||
        Object.keys(config.channelRenameMap || {}).length > 0 ||
        Object.keys(config.channelOrder || {}).length > 0 ||
        Object.keys(config.groupRenameMap || {}).length > 0 ||
        Object.keys(config.groupSortMode || {}).length > 0 ||
        config.hiddenChannels?.length > 0 ||
        config.deletedGroups?.length > 0 ||
        config.customGroups?.length > 0 ||
        config.groupOrder?.length > 0 ||
        config.disabledSources?.length > 0 ||    // 按档禁用源（issue #29/#68）也需触发 applyConfig
        config.hiddenRules?.length > 0 ||        // 按名字长期屏蔽（issue #123）：只配了规则、没有任何其它自定义的档也必须走 applyConfig
        (config.keepRules?.length > 0 && config.keepRuleSources?.length > 0) ||   // 只保留匹配项：同上
        getKeywordGroupRules().length > 0 ||
        getNameSuffixRules().length > 0 ||       // 去掉名称后缀：同为全局规则
        hasSourceFallbackGroups())) {
        printGrey("应用播放列表自定义配置")
        const groups = parseInterfaceTxt({ forTxt: url === "/txt", content: url === "/txt" && !txtFromM3u ? undefined : result.content, withStatus: false })
        const configuredGroups = applyConfig(groups, config)
        result.content = url === "/txt" ? generateTxt(configuredGroups) : generateM3u8(configuredGroups)
        txtBuilt = txtFromM3u
      }
    } catch (error) {
      printYellow(`应用配置失败，使用原始播放列表: ${error.message}`)
      // 失败时继续使用原始content
    }
  }
  // 从 M3U 总表读进来的 TXT 没走上面的配置（或配置失败），手上还是 M3U，转成 TXT 再发
  if (txtFromM3u && !txtBuilt) {
    result.content = generateTxt(parseInterfaceTxt({ forTxt: true, content: `${result.content}`, withStatus: false }))
  }

  // 生成频道 URL 前缀（根据访问来源自动适配，内网/外网互不影响）
  // 优先使用反向代理转发的原始 host（x-forwarded-host），否则用直接请求的 host
  const forwardedHost = headers["x-forwarded-host"]?.split(",")[0]?.trim()
  const actualHost = forwardedHost || headers.host || ""
  // Host 是内网地址也可能是反代改写的（Lucky 等不带 X-Forwarded-Host）：访问者来自公网且填了公网地址时
  // 不算内网，走下面的公网地址分支，否则外网播放器拿到的频道地址是 192.168.x.x（见 utils/publicOrigin.js）
  const isLocal = !forwardedHost && isLanHostHeader(actualHost) && !proxiedPublicBase(headers, host)
  let replaceHost

  if (isLocal) {
    // 内网/本地直接访问（非代理）：用本地地址，不走外网
    replaceHost = `http://${headers.host}`
  } else if (host != "") {
    // 配置了自定义域名：使用配置的地址
    replaceHost = host
  } else {
    // 外网访问（NAS转发等）：从请求头自动检测协议和域名
    let proto = "http"
    if (headers["x-forwarded-proto"]) {
      proto = headers["x-forwarded-proto"].split(",")[0].trim()
    } else if (forwardedHost) {
      proto = "https"
    }
    replaceHost = `${proto}://${actualHost}`
  }

  // 访问前缀：调用方传入（用户令牌 `/u/<token>` 或站长 `/<pass>`）。
  // 兼容旧调用：未传时回退到原 pass 逻辑。让令牌/密码贯穿分发出去的每个频道与 EPG 地址。
  if (accessPrefix !== undefined) {
    if (accessPrefix) replaceHost = `${replaceHost}${accessPrefix}`
  } else if (pass != "") {
    replaceHost = `${replaceHost}/${pass}`
  }

  // 咪咕 VIP 账号经 URL 注入（站长用 /<pass>/<userId>/<token>/m3u 的场景）；用户令牌请求已剥离成无账号段，不触发
  // 「默认账号」现在来自咪咕模块的配置（原先是 config.js 的全局导出）
  const miguAccount = getModuleConfig('migu')
  if (urlUserId != (miguAccount.userId || "") && urlToken != (miguAccount.token || "")) {
    replaceHost = `${replaceHost}/${urlUserId}/${urlToken}`
  }

  // 体育赛事直播弹幕（DANMAKU.md）：有聊天室的赛事条目补 danmaku-url="${replace}/danmaku/migu/<pID>"。
  // 必须在下面 relay/proxy 改写之前（它只认 ${replace}/纯数字 的地址行），也在 ${replace} 展开之前，
  // 这样弹幕地址与频道地址同源、同访问前缀——Ceau 只认同源的弹幕地址。TXT 没有属性位，不处理。
  if (url !== '/txt') result.content = miguDanmaku.decorateM3u(`${result.content}`)

  // 兼容版订阅（?relay=1，issue #98）：频道地址改为 /relay/<pid> 清单直出路径，
  // 供不跟随 302 跳转的播放器（极空间极影视、部分老电视盒）使用；
  // ?relay=2 为全代理版：频道地址改为 /proxy/<pid>，连分片也经服务器转发。
  // 只匹配「${replace}/纯数字」的咪咕频道地址；x-tvg-url 的 playback.xml 不受影响。
  // 用户自己加的源的直链在读文件时已由 rewriteCustomPlaylistUrls 处理（全代理版改成 /proxy/cs-…，兼容版不动）。
  // 用路径前缀而非 query 参数：m3u 头的 catchup-source 以 "?" 开头直接拼在频道地址后，
  // query 方案会拼出双问号破坏回看，路径方案天然兼容。
  // relay=2（全代理版）再进一步：清单里的分片地址也改回本机，由服务器转发——
  // 给「兼容版清单完全合法却仍播不了、同一条 CDN 地址直接填却能播」的播放器（极影视，issue #98）
  if (relay) {
    // 带 .m3u8 后缀：极影视等播放器按 URL 后缀识别流格式，无后缀会被判定不可播（issue #98 追踪）
    const seg = String(relay) === '2' ? 'proxy' : 'relay'
    result.content = `${result.content}`.replace(/\$\{replace\}\/(\d+)/g, '${replace}/' + seg + '/$1.m3u8')
    // 平时 302、由播放器自己取清单的模块（斗鱼，issue #260），声明了 compatRelay 的在这里改回
    // /relay/ 清单直出；relay=2 是否再升级成全代理，交给下面 relayProxyCompatible 判断。
    // 只认整行地址（后面是行尾、空白或 ?），/relay/、/proxy/、属性值里的本机地址都不动。
    result.content = `${result.content}`.replace(
      /\$\{replace\}\/([a-z][a-z0-9_-]{0,63})(?=[\s?]|$)/gm,
      (whole, ref) => resolverFor(ref)?.compatRelay === true ? `\${replace}/relay/${ref}.m3u8` : whole,
    )
    // 标准版只转清单、兼容版和全代理版要服务器整条转发的模块（虎牙，issue #269）：两版都改成 /proxy/
    result.content = `${result.content}`.replace(
      /\$\{replace\}\/relay\/([a-z0-9][a-z0-9_-]{0,63})\.m3u8/gi,
      (whole, ref) => resolverFor(ref)?.compatProxy === true ? `\${replace}/proxy/${ref}.m3u8` : whole,
    )
    if (String(relay) === '2') {
      // 命名空间模块通常已经把地址写成 /relay/<ref>.m3u8。只有模块明确确认
      // 服务端也能拉取其分片时才升级，避免破坏央视频等拒绝服务端分片的 CDN。
      result.content = `${result.content}`.replace(
        /\$\{replace\}\/relay\/([a-z0-9][a-z0-9_-]{0,63})\.m3u8/gi,
        (whole, ref) => resolverFor(ref)?.relayProxyCompatible === true
          ? `\${replace}/proxy/${ref}.m3u8`
          : whole,
      )
    }
  }

  // 保留缓存中的房间身份和后台 HLS 预览地址，仅在分发普通版 M3U / TXT 时切换。
  // 显式带画质等参数的旧 HLS 入口仍按原方式处理。
  if (!relay && String(result.content).includes('/relay/huya-') && getModuleConfig('huya-live').format !== 'hls') {
    result.content = String(result.content).replace(
      /(^|,)\$\{replace\}\/relay\/(huya-[a-z0-9_-]{1,64})\.m3u8(?=[ \t]*\r?$)/gim,
      '$1${replace}/$2.flv',
    )
  }

  // 回看兼容版订阅（?catchup=shift，issue #265）：给不认 ${(b)…} 模板的 Kodi、IPTVnator，
  // 咪咕模板换成 SIPTV 式 shift + 天数，播放器拼回来的 Unix 时间戳由 channel() 换成北京时间。
  // 第三方订阅自带的模板、none 不动；默认订阅不受影响。
  if (url !== '/txt' && catchupMode === 'shift') result.content = toShiftCatchupPlaylist(result.content)
  // 回看只写在频道行的订阅（?catchup=inline，issue #307）：文件头不写回看声明，给不认行内 none 的播放器（酷9）
  if (url !== '/txt' && catchupMode === 'inline') result.content = toInlineCatchupPlaylist(result.content)

  if (url !== '/txt') result.content = phoenixCatchup(result.content, catchupMode === 'shift')

  // 剥离内部属性 source-ids（源归属）与 identity-url / identity-ref（频道身份）后再输出给播放器：
  // 覆盖两条路径——原始 interface.txt 直出 与 applyConfig 重生成（generateM3u8 不写该属性，正则兜底无副作用）
  // 值里不许有空白：真正的源归属（migu / ext:<id> / bi:<id> / xt:<id>，分号分隔）从不含空白，
  // 放宽成 [^"]* 的话，第三方属性值里伪造的 ` source-ids=` 能跨到下一个属性。
  // 必须先展开占位符再剥离：反过来的话，第三方地址行 / #EXTVLCOPT 里可以写
  // `${re source-ids="x"place}`，剥掉中间一段正好拼出 `${replace}`，紧接着被换成带访问密码 /
  // 令牌的本机地址发给第三方——汇总时只拦得住字面量（见 replaceToken.js）。
  result.content = `${result.content}`.replaceAll("${replace}", replaceHost).replace(/ (?:source-ids|identity-url|identity-ref)="[^"\s]*"/g, "");

  // 原始缓存直出和配置档重生成都在这里处理；TXT 没有 M3U 选项，EPG 已提前返回。
  if (url !== '/txt') result.content = omitPlayerOnlyOpts(result.content)

  return result
}

/**
 * 播放请求的解析外壳。
 *
 * 平台知识（签名、缓存、画质档位）已搬进 extractors/<id>/；这里只剩三件事：
 * 解析地址里的 ref 与回看参数、按 ref 路由到模块、把模块结果拼成 HTTP 响应。
 * 外加一道客户端批量探测防护（checkModuleBurst），在路由到模块之后、调 resolve 之前：只对声明了
 * resolveBurstGuard 的模块生效，按「模块｜客户端」计数，没声明的模块连账都不记。规则与依据见
 * utils/clientScanGuard.js；同一模块的本地媒体入口（handleLocalRequest）与这里共用一本账。
 *
 * 旧模块失败时保留 200 + 中文正文。新模块可显式返回上游失败或未开播状态。
 *
 * client 可选：{ key, tag }，来自 app.js 的 clientOf(req)。不传就不计不拦（测试、旧调用方）。
 */
async function channel(url, urlUserId, urlToken, client, request = {}) {

  let result = {
    code: 200,
    pID: "",
    desc: "服务异常",
    playURL: ""
  }
  // 处理频道ID
  let urlSplit = url.split("/")[1]
  let pid = urlSplit
  let params = ""

  // 处理回放参数
  if (urlSplit.match(/\?/)) {
    printGreen("处理传入参数")

    const urlSplit1 = urlSplit.split("?")
    pid = urlSplit1[0]
    params = urlSplit1[1]
  } else {
    // printGrey("无参数传入")
  }

  // 按 ref 路由到模块。认不出来 = 收编前 isNaN(pid) 那条分支，措辞保持一致。
  const module = resolverFor(pid)
  if (!module) {
    result.desc = "地址格式错误"
    return result
  }

  if (module.playbackRequiresEnabled && !getExtractorManager().isModuleEnabled(module)) {
    return { ...result, code: 404, desc: '此来源已停用' }
  }

  // 播放器「刷新预览图 / 检测可用性 / 失败自动换台」式的批量探测：本地拒绝，一枪不打上游。
  // 拒绝也走 code=200 + 中文正文，播放器看到的与普通解析失败无异。红字由 app.js 按 silent
  // 跳过，这里按客户端每 10 秒归并成一行黄字，免得一次扫描刷出几十行。
  if (module.resolveBurstGuard === true && client?.key) {
    const verdict = checkModuleBurst({ moduleId: module.id, moduleName: module.name, client, channelKey: pid })
    if (!verdict.allowed) {
      if (verdict.logLine) printYellow(verdict.logLine)
      result.desc = verdict.desc
      result.silent = true
      return result
    }
  }

  let resolved
  try {
    // ctx 带三样：账号（来自地址里的 /userId/token 段）、模块自己的生效配置
    // （画质等，effectiveConfig 是纯内存计算，不碰磁盘）、以及回看参数由外壳处理。
    // 另带客户端身份和 selfBase（这位客户端访问本实例用的地址前缀，仅清单直出时有）：
    // 模块要按播放器下发不同清单、或在清单里引用本机地址时用，用不上的模块不必理会。
    // query 是播放地址「?」后的参数，模块可据此按频道覆盖配置（如 ?quality= 画质，issue #185）。
    // 挂上来的非模块解析者（自定义源经代理转发）没有模块配置；effectiveConfig 会给它在模块缓存里建条目
    const config = hasModule(module.id) ? getExtractorManager().effectiveConfig(module) : {}
    resolved = await module.resolve(pid, {
      account: { userId: urlUserId, token: urlToken },
      config,
      query: Object.fromEntries(new URLSearchParams(params)),
      client,
      selfBase: request.selfBase || '',
      // 后台网页播放（app.js 的 /proxy/web.m3u8 入口）：只有自定义源的解析者用得上
      web: request.web === true,
    })
  } catch (error) {
    // 模块契约要求 resolve 不抛。万一抛了也绝不能让异常冒出去——app.js 的
    // 请求 handler 没有顶层 try，未捕获异常等于请求永远不 end、客户端挂死。
    console.log(error)
    result.desc = "链接请求出错"
    return result
  }

  if (!resolved || resolved.url == "") {
    result.desc = resolved?.desc || "服务异常"
    if ([404, 502, 503].includes(resolved?.status)) result.code = resolved.status
    // 模块自己按实例归并打过黄字的拒绝（央视频取票预算）同样不逐条刷红
    if (resolved?.silent === true) result.silent = true
    return result
  }

  let playURL = resolved.url

  // 添加回放参数。必须是裸字符串拼接——统一用 new URL()/URLSearchParams 构造
  // 会把 puData / ddCalcu 里的原始字符重新编码，签名当场失效。
  // 拼之前先整理（issue #265）：没展开的模板丢掉、Unix 时间戳换成北京时间 playbackbegin/playbackend
  if (params != "" && module.capabilities?.catchup == null) {
    // 模块可选钩子 resolveCatchupEnd(pid, 开始秒)：播放器没给结束时间时，按节目单补这档节目的结束
    const catchup = normalizeCatchupParams(params, Date.now(), {
      resolveEnd: module.resolveCatchupEnd ? start => module.resolveCatchupEnd(pid, start) : undefined,
    })
    if (catchup.dropped.length > 0) {
      printYellow(`回看参数 ${catchup.dropped.join('、')} 是没展开的模板，播放器不认这种写法，按直播播放；`
        + `Kodi、IPTVnator 请改用订阅地址 /interface.m3u?catchup=shift｜${client?.tag || '未知客户端'}`)
    }
    for (const [key, value] of catchup.entries) {
      playURL = `${playURL}&${key}=${value}`
    }
  }

  result.code = 302
  result.playURL = playURL
  // 仅在 /proxy/ 全代理链里消费；普通 302/relay 不会执行平台分片变换。
  result.segmentTransform = resolved.segmentTransform
  // 平台要求的上游请求头只在服务端媒体转发时消费，不下发给客户端。
  result.upstreamHeaders = resolved.upstreamHeaders
  // 个别平台要求每一条子清单/分片路径分别签名；仅全代理登记上游地址时调用。
  result.upstreamUrlTransform = resolved.upstreamUrlTransform
  // 浏览器指纹保护平台可直接交回已经读取到的 HLS；只在清单代理链消费。
  result.manifestText = resolved.manifestText
  result.manifestUrl = resolved.manifestUrl
  // 平台可要求旧的无后缀入口也直出动态 HLS 清单；用于兼容已收藏/已下发的旧地址。
  result.relayHls = resolved.relayHls === true
  result.proxyHls = resolved.proxyHls === true
  // 自定义源「经网络代理转发」交回原地址（'no-proxy' 没有生效代理 / 'not-hls' 不是 HLS）：app.js 直接 302
  result.directRedirect = resolved.directRedirect === 'no-proxy' || resolved.directRedirect === 'not-hls'
    ? resolved.directRedirect : ''
  result.retryManifestOn = resolved.retryManifestOn
  result.upstreamFamily = resolved.upstreamFamily === 4 || resolved.upstreamFamily === 6 ? resolved.upstreamFamily : undefined
  result.streamType = resolved.streamType || module.streamType || 'hls'
  result.validateMediaUrl = resolved.validateMediaUrl
  result.flvOptions = resolved.flvOptions
  return result
}

export { interfaceStr, channel, clearUrlCache, fetchManifestDirect, rewriteManifest, firstVariantUrl, inlineResolvedManifest }
