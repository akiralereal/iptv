import { getStringMD5 } from "../../utils/EncryUtils.js";
import { getddCalcuURL, getddCalcuURL720p } from "./ddCalcuURL.js";
import { printDebug, printGreen, printRed, printYellow } from "../../utils/colorOut.js";
import { fetchUrl } from "../../utils/net.js";
import { delay } from "../../utils/fetchList.js";
// 画质开关的默认来源。模块化之后它们由 migu 模块的 configSchema 提供、经 opts 传进来；
// 这里保留 import 作为默认值，让根目录那个一次性脚本 fetchURLByAndroid720p.js
// （直接调 getAndroidURL720p(pid)、不传 opts）继续可用，也便于回滚。
import { enableH265, enableHDR } from "../../config.js";
import fetch from 'node-fetch';

/**
 * @typedef {object} SaltSign
 * @property {string} salt 盐值
 * @property {string} sign 签名
 */

/**
 * @param {string} md5 - md5字符串
 * @returns {SaltSign} - 
 */
function getSaltAndSign(md5) {

  const salt = 1230024
  const suffix = "3ce941cc3cbc40528bfd1c64f9fdf6c0migu0123"
  const sign = getStringMD5(md5 + suffix)
  return {
    salt: salt,
    sign: sign
  }
}

/**
 * @param {string} userId - 用户ID
 * @param {string} token - 用户token
 * @param {string} pid - 节目ID
 * @param {number} rateType - 清晰度
 * @returns {} - 
 */
// 咪咕 playurl 接口请求失败的统一收敛（用户日志截图反馈）：
// fetchUrl 在超时/网络不通/非 JSON 响应时返回 undefined，部分风控/限流响应则没有 body 字段——
// 此前直接读 respData.rid / respData.body 会抛 "Cannot read properties of undefined" 刷日志。
// 统一返回干净的失败结果：channel() 会把 message 展示出来并按 1 分钟短缓存自动重试。
// 海外部署不会走到这句：咪咕在海外照样回应，只是回「不可在当前地区播放」。咪咕会按单个
// 服务器 IP 拒绝连接（issue #171，两位用户同机房换公网 IP 即恢复），所以提示里给出换 IP。
function miguFetchFail(respData) {
  const message = (respData && (respData.message || respData.desc))
    || "咪咕接口请求失败：网络超时或不可达（服务器挂代理、DNS 异常最常见；也可能是服务器 IP 被咪咕拒绝，换个公网 IP 试试），请检查服务器到 miguvideo.com 的网络"
  return { url: "", rateType: 0, content: { message, raw: respData } }
}

// playurl 各档位的文案，用于日志和播放诊断。与 extractors/migu/index.js 的画质选项一致；
// 咪咕回应里出现的档位以外的数字兜底按数字打印。
const RATE_LABELS = { 1: '流畅', 2: '标清 540P', 3: '高清 720P', 4: '蓝光 1080P', 7: '原画', 8: '超清4K (投屏专享)', 9: '4K 臻享超高清' }
export function rateLabel(rt) { return RATE_LABELS[rt] || `档位 ${rt}` }

// 把咪咕拒绝时的原话带进日志。此前拒绝一律打「该账号没有会员」，可用户明明有会员、
// 只是档位不含所请求的画质 / 终端权益，被这句话带着去纠结账号本身（issue #117）。
function serverHint(respData) {
  const msg = respData?.message
  return msg && msg !== 'SUCCESS' ? `（咪咕：${msg}）` : ''
}

/**
 * 手机端回应里列着的「投屏专享」档（issue #117）。
 *
 * 咪咕赛事流除了手机端档位表（mediaFiles），还在 ottMediaFiles 里列着 rateType 8「超清4K
 * (投屏专享)」——手机 App 投屏到电视时要的那条：3840×2160 HEVC 50 帧、约 26M，比手机端顶档
 * （原画 1080p 约 6M、臻享 超高清 约 10M）高一大截，只给含电视端权益的会员。普通频道没有这一档。
 *
 * 只认 rateType 8，或同时带「投屏」和 4K 字样的项：档位表是升序的，只按「投屏」匹配会先撞上
 * 将来可能出现的「蓝光 (投屏)」之类的低档。多项命中取表末尾的那项。
 */
function castTier(respData) {
  const got = parseInt(respData?.body?.urlInfo?.rateType)
  const list = respData?.body?.ottMediaFiles
  if (!Array.isArray(list)) return null
  const hits = list.filter(f => {
    const rt = parseInt(f?.rateType)
    const desc = String(f?.rateDesc || '')
    return rt !== got && /投屏/.test(desc) && (rt === 8 || /4K|2160|超清/i.test(desc))
  })
  const hit = hits[hits.length - 1]
  return hit ? { rateType: parseInt(hit.rateType), rateDesc: hit.rateDesc || rateLabel(parseInt(hit.rateType)) } : null
}

/**
 * 投屏档那一次请求算不算拿到了。咪咕拿不到所请求档位时不一定拒绝：会以 SUCCESS 回一条
 * 更低档的流，没权益时也可能只给几分钟试看。这两种都不能拿去顶掉手机端已经拿到的完整流——
 * 顶掉了会按 pid 缓存 3 小时，用户体感就是「开了会员反而更差」。
 */
function castAccepted(castResp, cast) {
  const info = castResp?.body?.urlInfo
  if (castResp?.rid != 'SUCCESS' || !info?.url) return { ok: false, why: serverHint(castResp) }
  if (parseInt(info.rateType) !== cast.rateType) return { ok: false, why: `（咪咕实际给的是 ${info.rateDesc || rateLabel(parseInt(info.rateType))}）` }
  if ((parseInt(info.trySeeDuration) || 0) > 0) return { ok: false, why: `（只给试看 ${parseInt(info.trySeeDuration)} 秒）` }
  return { ok: true, why: '' }
}

/**
 * 这次取流带不带账号请求头。标清（rateType 2）一律按游客要——回应里的 auth.logined=false
 * 就不能拿来判 Token 失效（resolve.js 的 noteAuth 据此跳过）。
 */
// 账号走请求头发给咪咕。换行、中文这类字符进不了请求头，fetch 当场抛错、请求根本发不出去，
// 全部频道都会秒失败（2026-11-01 作者 NAS）。发不出去的账号等于没填，按未登录走，提醒见 account.js
const isHeaderValue = value => /^[\x21-\x7e]+$/.test(value)

function accountHasBadChars(userId, token) {
  return [userId, token].some(value => {
    const text = String(value ?? '').trim()
    return text !== '' && !isHeaderValue(text)
  })
}

function cleanAccount(userId, token) {
  if (accountHasBadChars(userId, token)) return { userId: '', token: '' }
  return { userId: String(userId ?? '').trim(), token: String(token ?? '').trim() }
}

function sendsAccount(userId, token, rateType) {
  return rateType != 2 && userId != "" && token != ""
}

// 2026-12-15 实测：带 appCode 会被拒，默认沿用 CCTV5 / CCTV5+ 的无 appCode 请求。
// 只记确实拿到地址的旧方式，跨过一次 3 小时的播放地址缓存。键不含账号或 Token。
const appCodeUntil = new Map()
const APP_CODE_TTL = 6 * 60 * 60 * 1000

function createPlayurlRequest(pid, headers, doFetch) {
  const baseKey = `${pid}:${headers.AppVersion}:${headers.UserId ? 'login' : 'guest'}`
  let switchedKey
  let switchedMode

  // 整次取流（含会员降档、投屏）最多额外请求一次。只换请求头，保留原签名和账号。
  return async (url, cast = false) => {
    // 降档沿用刚切换的方式。投屏和手机端分别记忆，避免投屏的结果影响普通播放。
    const key = cast ? baseKey + ':cast' : baseKey
    let useAppCode = switchedKey === key ? switchedMode : appCodeUntil.get(key) > Date.now()
    const send = () => doFetch(url, {
      headers: useAppCode ? { ...headers, appCode: 'miguvideo_default_android' } : headers,
    })
    let resp = await send()
    if (!switchedKey && resp?.rid === 'BLACK_APP_OR_TERMINAL') {
      if (useAppCode) appCodeUntil.delete(key)
      useAppCode = !useAppCode
      switchedKey = key
      switchedMode = useAppCode
      printDebug(`咪咕 ${pid} 返回 BLACK_APP_OR_TERMINAL，改为${useAppCode ? '携带' : '省略'} appCode 重试一次`)
      resp = await send()
    }
    if (switchedKey === key && useAppCode && resp?.body?.urlInfo?.url && (!resp.rid || resp.rid === 'SUCCESS')) {
      appCodeUntil.set(key, Date.now() + APP_CODE_TTL)
      if (appCodeUntil.size > 512) appCodeUntil.delete(appCodeUntil.keys().next().value)
    }
    return resp
  }
}

async function getAndroidURL(userId, token, pid, rateType, opts = {}) {
  ({ userId, token } = cleanAccount(userId, token))
  const useHDR = opts.enableHDR ?? enableHDR
  const useH265 = opts.enableH265 ?? enableH265

  if (rateType <= 1) {
    return {
      url: "",
      rateType: 0,
      content: null
    }
  }
  // 获取url
  const timestramp = Date.now()
  const appVersion = "26000370"
  const headers = {
    AppVersion: 2600037000,
    TerminalId: "android",
    "X-UP-CLIENT-CHANNEL-ID": "2600037000-99000-200300220100002",
  }

  if (sendsAccount(userId, token, rateType)) {
    headers.UserId = userId
    headers.UserToken = token
  }
  const request = createPlayurlRequest(pid, headers, opts.fetchUrl ?? fetchUrl)
  const str = timestramp + pid + appVersion
  const md5 = getStringMD5(str)
  const result = getSaltAndSign(md5)

  let enableHDRStr = ""
  if (useHDR) {
    enableHDRStr = "&4kvivid=true&2Kvivid=true&vivid=2"
  }
  let enableH265Str = ""
  if (useH265) {
    enableH265Str = "&h265N=true"
  }
  // 请求
  const baseURL = "https://play.miguvideo.com/playurl/v1/play/playurl"
  const requestPlayurl = async (rt, cast = false) => {
    const extra = cast ? "&ott=true&ottPrior=mp4" : ""
    const params = "?sign=" + result.sign + "&rateType=" + rt
      + "&contId=" + pid + "&timestamp=" + timestramp + "&salt=" + result.salt
      + "&flvEnable=true&super4k=true" + enableH265Str + enableHDRStr + extra
    printDebug(`请求链接: ${baseURL + params}`)
    const resp = await request(baseURL + params, cast)
    printDebug(resp)
    return resp
  }

  // 先按手机端策略要，不带 ott=true。单带 ott 咪咕会把这次当成电视盒子：无视 h265N / vivid，
  // 档位表整张换成 H.264 那套（原画 901 而非 221306），四屏账号反而拿到 1080p H.264 SDR、
  // HDR 开关失灵（issue #117，2026-10-06 同场对照）。手机策略本身就列着 rateType 9「臻享 超高清」。
  let respData = await requestPlayurl(rateType)
  if (!respData) return miguFetchFail(respData)

  // 画质选 4K、手机端回应里又列着「投屏专享」时，按 App 投屏的取法再要一次：ott=true 加
  // ottPrior=mp4、rateType 8（2026-10-06 抓 iOS App 投屏请求得到；少了 ottPrior 就退回上面
  // 那套 H.264）。没有电视端权益的账号拿不到，沿用手机端的流；普通频道没有这一档，不多请求。
  if (rateType == 9 && respData.rid == 'SUCCESS' && respData.body?.urlInfo?.url) {
    const cast = castTier(respData)
    if (cast) {
      const gotDesc = respData.body.urlInfo.rateDesc || rateLabel(parseInt(respData.body.urlInfo.rateType))
      const castResp = await requestPlayurl(cast.rateType, true)
      const verdict = castAccepted(castResp, cast)
      if (verdict.ok) respData = castResp
      else printDebug(`「${cast.rateDesc}」没拿到${verdict.why}，沿用 ${gotDesc}`)
    }
  }

  if (respData.rid == 'TIPS_NEED_MEMBER') {
    // 拒绝回应的 urlInfo.rateType 是咪咕愿意给的档位（同一字段在游客被拒时就是它降到的
    // 540P）。它给到蓝光或更高就先要蓝光，否则直接高清；再被拒一次兜底到高清。
    const offered = parseInt(respData.body?.urlInfo?.rateType)
    const fallback = offered >= 4 ? 4 : 3
    printYellow(`${rateLabel(rateType)} 超出账号权益${serverHint(respData)}，已降到 ${rateLabel(fallback)}`)
    respData = await requestPlayurl(fallback)
    if (!respData) return miguFetchFail(respData)
    if (respData.rid == 'TIPS_NEED_MEMBER' && fallback != 3) {
      printYellow(`${rateLabel(fallback)} 仍超出账号权益${serverHint(respData)}，已降到 ${rateLabel(3)}`)
      respData = await requestPlayurl(3)
    }
  }
  // console.log(respData)
  if (!respData || !respData.body) return miguFetchFail(respData)
  const url = respData.body.urlInfo?.url
  // console.log(rateType)
  // console.log(url)
  if (!url) {
    return {
      url: "",
      rateType: 0,
      content: respData
    }
  }
  pid = respData.body.content?.contId || pid

  // 将URL加密
  const resURL = getddCalcuURL(url, pid, "android", rateType, userId)

  rateType = respData.body.urlInfo?.rateType
  // console.log("清晰度" + rateType)
  return {
    url: resURL,
    rateType: parseInt(rateType),
    content: respData
  }

}


/**
 * 旧版高清画质
 * @param {string} pid - 节目ID
 * @returns {} - 
 */
async function getAndroidURL720p(pid, opts = {}) {
  const useHDR = opts.enableHDR ?? enableHDR
  const useH265 = opts.enableH265 ?? enableH265
  // 获取url
  const timestramp = Math.round(Date.now()).toString()
  const appVersion = "2600034600"
  const appVersionID = appVersion + "-99000-201600010010028"
  const headers = {
    AppVersion: `${appVersion}`,
    TerminalId: "android",
    "X-UP-CLIENT-CHANNEL-ID": `${appVersionID}`,
  }
  const request = createPlayurlRequest(pid, headers, opts.fetchUrl ?? fetchUrl)
  const str = timestramp + pid + appVersion.substring(0, 8)
  const md5 = getStringMD5(str)

  const salt = String(Math.floor(Math.random() * 1000000)).padStart(6, '0') + '25'
  const suffix = "2cac4f2c6c3346a5b34e085725ef7e33migu" + salt.substring(0, 4)
  const sign = getStringMD5(md5 + suffix)

  let rateType = 3
  let enableHDRStr = ""
  if (useHDR) {
    enableHDRStr = "&4kvivid=true&2Kvivid=true&vivid=2"
  }
  let enableH265Str = ""
  if (useH265) {
    enableH265Str = "&h265N=true"
  }
  // 请求
  const baseURL = "https://play.miguvideo.com/playurl/v1/play/playurl"
  const params = "?sign=" + sign + "&rateType=" + rateType
    + "&contId=" + pid + "&timestamp=" + timestramp + "&salt=" + salt
    + "&flvEnable=true&super4k=true" + enableH265Str + enableHDRStr
  printDebug(`请求链接: ${baseURL + params}`)
  const respData = await request(baseURL + params)

  printDebug(respData)
  // console.dir(respData, { depth: null })
  if (!respData || !respData.body) return miguFetchFail(respData)
  const url = respData.body.urlInfo?.url
  // console.log(rateType)
  // console.log(url)
  if (!url) {
    return {
      url: "",
      rateType: 0,
      content: respData
    }
  }

  rateType = respData.body.urlInfo?.rateType
  pid = respData.body.content?.contId || pid

  // 将URL加密
  const resURL = getddCalcuURL720p(url, pid)

  return {
    url: resURL,
    rateType: parseInt(rateType),
    content: respData
  }

}

async function get302URL(resObj) {
  try {
    let z = 1
    while (z <= 6) {
      if (z >= 2) {
        printYellow(`获取失败,正在第${z - 1}次重试`)
      }
      const controller = new AbortController()
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort()
        // 只在最后一次才打印红字
        if (z === 6) {
          printRed("请求超时（最终失败）")
        } else {
          printYellow("请求超时，准备重试")
        }
      }, 6000);
      const obj = await fetch(`${resObj.url}`, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal
      }).catch(err => {
        clearTimeout(timeoutId);
        if (!timedOut) {
          console.log(err)
        }
      })
      clearTimeout(timeoutId);
      const location = obj?.headers?.get("Location")

      if (location != "" && location != undefined && location != null) {
        if (!location.startsWith("http://bofang")) {
          return location
        }
      }
      if (z != 6) {
        await delay(150)
      }
      z++
    }
  } catch (error) {
    console.log(error)
  }
  printRed(`获取失败,返回原链接`)
  return ""
}

/**
 * 取流成功后打一行摘要：拿到的档位、是否游客、是否只给了试看。
 *
 * 此前这里打「登录认证成功」，鉴权字段为 FAIL 时再打一行红字「认证失败 视频内容不完整
 * 可能缺少相关VIP」。可那行红字在流已经正常下发时也会打——账号没订购该内容的产品但内容
 * 本身允许播放、或者咪咕只给了几分钟试看——看着像出了错，其实什么都没坏；真正要紧的
 * 「拿到哪一档、试看多少秒」反而不打，issue #117 排查时全靠播放器截图。现在：完整播放绿字，
 * 只给试看黄字，红字只留给拿不到地址的情况（由调用方按 desc 报）。
 *
 * content 可能是 null——rateType <= 1 时 getAndroidURL 直接返回 {url:"", content:null}；
 * 调用点在 try 之外，这里抛 TypeError 会让请求永远不 end，所以一律可选链。
 */
function printStreamInfo(resObj, { cached = false } = {}) {
  const body = resObj?.content?.body
  if (!resObj?.url || !body) return
  const info = body.urlInfo || {}
  const rate = info.rateDesc || rateLabel(parseInt(info.rateType))
  const who = body.auth?.logined ? '' : '游客 · '
  const trySee = parseInt(info.trySeeDuration) || 0
  const head = `咪咕取流${cached ? '（缓存）' : ''}：${who}${rate}`
  if (trySee > 0) {
    printYellow(`${head} · 仅试看 ${trySee} 秒（账号没有这条内容的观看权益）`)
  } else {
    printGreen(head)
  }
}

export { accountHasBadChars, cleanAccount, getAndroidURL, getAndroidURL720p, get302URL, printStreamInfo, sendsAccount }
