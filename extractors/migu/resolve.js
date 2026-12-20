/**
 * 咪咕的播放时解析：pID → 签名地址。
 *
 * 从 utils/appUtils.js 的 channel() 原样搬来，**刻意不做任何"顺手优化"**——
 * 这段代码在所有用户的播放器订阅里跑，每一个可观察行为都被存量地址锁死：
 *
 * - 缓存键只含 pid，与账号/画质/回看参数无关。站长用 /<userId>/<token>/<pid>
 *   注入 VIP 账号时，若同一 pid 三小时内已被游客路径缓存过，拿到的就是游客画质
 *   地址。这看着像 bug，其实是存量行为——把账号加进键是行为变更，不是修 bug。
 * - 缓存 3 小时、节目调整时 1 分钟，两档都不能动。
 * - 失败返回 { url: '' } 而不是抛异常：app.js 的请求 handler 整段没有顶层 try，
 *   一个未捕获的异常 = 请求永远不 res.end()、客户端挂死到超时。
 * - 地址一律裸字符串拼接。用 new URL() / URLSearchParams 统一构造会把 puData
 *   与 ddCalcu 里的原始字符重新编码，签名当场失效。
 *
 * 缓存放在模块里而不是外壳里：它缓存的 content 是咪咕的响应体（登录态信息由此
 * 而来），3 小时也是签名有效期这个平台属性，不是通用的 HTTP 缓存策略。
 */
import { cleanAccount, get302URL, getAndroidURL, getAndroidURL720p, printStreamInfo, rateLabel, sendsAccount } from "./androidURL.js"
import { noteAuth } from "./account.js"
import { clearCatchupCache } from "./catchup.js"
import { printDebug } from "../../utils/colorOut.js"

// 键是裸 pid。过期条目只是不命中、不回收——这是搬家前的行为，不加 LRU/上限，
// 那会改变「重启前一直命中」这个存量特性。
const urlCache = {}

// 只读取仍在生效的取流结果，绝不把上游文案、签名 URL 或账号信息交给诊断页。
export function cachedStreamInfo(pid) {
  const entry = urlCache[pid]
  if (!entry?.url || entry.valTime <= Date.now()) return null
  const body = entry.content?.body
  const rate = Number(body?.urlInfo?.rateType)
  const login = body?.auth?.logined
  return {
    quality: Number.isInteger(rate) && rate > 0 && rate < 100 ? rateLabel(rate) : '',
    login: login === true ? '已登录' : login === false ? '游客' : '',
  }
}

/** 画质/编码等参数改动后必须清空，否则三小时内继续下发旧编码的流（issue #60）。 */
export function clearCache() {
  for (const key of Object.keys(urlCache)) delete urlCache[key]
  clearCatchupCache()
}

// 咪咕拒绝时的原话太含糊：版权屏蔽给的是「节目播出调整，换个内容看看吧！」，用户看不出
// 是上游按节目屏蔽，会去排查账号、画质和频道 ID（issue #131：亚运会期间 CCTV5 / CCTV5+
// 播到相关赛事就整条屏蔽，节目结束自动放开）。只对认得出的 rid 补一句人话，其余原样透传。
const RID_HINTS = {
  COPYRIGHT_SHIELD_INVALID: "（咪咕版权屏蔽：当前节目在咪咕没有版权，通常节目结束后自动恢复，可先切到其他源的同名频道）",
}

// 游客被拒（rid=TIPS_NEED_LOGIN）：咪咕原话只有「由于版权原因，请登录后观看」，没说去哪登录，
// 播放器上看到的又只是「不是视频数据」。2026-11-14 游客逐台实测 127 台，只有 CHC动作电影、
// CHC家庭影院两台如此，回应里都标着 tip=VIP、fee=1；作者的会员账号能看，免费账号没测过，
// 所以只说「会员账号可看」，不替免费账号打包票。
function loginHint(content) {
  if (content?.rid !== "TIPS_NEED_LOGIN") return ""
  const vip = content?.body?.content?.tip?.code === "VIP"
  return `（游客看不了这个频道：到后台「源管理 → 咪咕视频」填上咪咕账号${vip ? "；这是咪咕的 VIP 频道，会员账号可看" : ""}）`
}

/** 拿不到地址时的原因。desc 既进日志也是响应正文，新取与缓存命中两条路必须一致。 */
export function failDesc(pid, content) {
  const msg = content != null ? content.message : "节目调整，暂不提供服务"
  return `${pid} ${msg}${RID_HINTS[content?.rid] || loginHint(content)}`
}

/** 读缓存。命中返回 { url, desc }，未命中返回 null。 */
function readCache(pid) {
  if (typeof urlCache[pid] !== "object") return null
  if (urlCache[pid].valTime - Date.now() < 0) return null

  const url = urlCache[pid].url
  // 节目调整
  if (url == "") return { url: "", desc: failDesc(pid, urlCache[pid].content) }

  // 一行「咪咕取流（缓存）：档位」替代原来的「登录认证成功」+「使用缓存数据」两行
  printStreamInfo(urlCache[pid], { cached: true })
  return { url, gslbUrl: urlCache[pid].gslbUrl || "", desc: "缓存获取成功" }
}

/**
 * 解析一个 ref（咪咕的 pID）成可播地址。
 *
 * @param {string} ref  裸 pid
 * @param {object} ctx  { account: { userId, token } }
 * @returns {Promise<{url: string, desc: string}>} url 为空串表示不可用，desc 是原因
 */
export async function resolve(ref, ctx = {}) {
  const pid = ref
  const { userId, token } = cleanAccount(ctx.account?.userId, ctx.account?.token)
  // 画质参数来自模块自己的 configSchema（经 extractorManager.effectiveConfig →
  // appUtils 的路由外壳传进来），不再直接 import 全局 config.js。
  const config = ctx.config || {}
  const rateType = config.rateType ?? 3
  const enableClientDispatch = config.enableClientDispatch === true
  const qualityOpts = { enableHDR: config.enableHDR, enableH265: config.enableH265 }
  // 可注入的取流请求函数，只给回归测试用（scripts/test-migu-account.mjs）；正常播放不带
  if (ctx.fetchUrl) qualityOpts.fetchUrl = ctx.fetchUrl

  const cached = readCache(pid)
  if (cached) return cached

  let resObj = {}
  try {
    // 未登录请求720p
    if (rateType >= 3 && (userId == "" || token == "")) {
      resObj = await getAndroidURL720p(pid, qualityOpts)
    } else {
      resObj = await getAndroidURL(userId, token, pid, rateType, qualityOpts)
      // 账号失效时咪咕照样给流、只是按游客给：记下来让后台提醒（见 account.js）。
      // 标清不带账号去要，回的必然是未登录，不算数
      if (sendsAccount(userId, token, rateType)) noteAuth(userId, token, config, resObj?.content)
    }
  } catch (error) {
    console.log(error)
    return { url: "", desc: "链接请求出错" }
  }
  printDebug(`添加加密字段后链接 ${resObj.url}`)

  const gslbUrl = resObj.url || ""
  if (resObj.url != "") {
    // 客户端就近取流（issue #82）：不在服务端解析调度地址，直接把 gslbmgsplive 调度地址 302 给播放器，
    // 由观看设备的网络就近分配 CDN 节点——服务器与观看设备运营商不同时，服务端解析会拿到「服务器侧运营商」
    // 的节点，跨网访问卡顿/播不了。调度地址与解析后节点地址携带同一组鉴权参数，时效一致，缓存逻辑照用。
    if (enableClientDispatch) {
      printDebug("客户端就近取流：跳过服务端节点解析，直接下发调度地址")
    } else {
      const location = await get302URL(resObj)
      if (location != "") {
        resObj.url = location
      }
    }
  }
  printStreamInfo(resObj)

  // 缓存有效时长
  let addTime = 3 * 60 * 60 * 1000
  // 节目调整
  if (resObj.url == "") {
    addTime = 1 * 60 * 1000
  }
  // 加入缓存
  urlCache[pid] = {
    // 有效期3小时 节目调整时改为1分钟
    valTime: Date.now() + addTime,
    url: resObj.url,
    gslbUrl,
    content: resObj.content,
  }

  if (resObj.url == "") return { url: "", desc: failDesc(pid, resObj.content) }

  return { url: resObj.url, gslbUrl, desc: "链接获取成功" }
}
