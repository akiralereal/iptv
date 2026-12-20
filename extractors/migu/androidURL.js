import { randomInt } from "node:crypto";
import { getStringMD5 } from "../../utils/EncryUtils.js";
import { getddCalcuURL } from "./ddCalcuURL.js";
import { printDebug, printGreen, printRed, printYellow } from "../../utils/colorOut.js";
import { fetchUrl } from "../../utils/net.js";
import { delay } from "../../utils/fetchList.js";
// 画质开关的默认来源。模块化之后它们由 migu 模块的 configSchema 提供、经 opts 传进来；
// 这里保留 import 作为默认值，让根目录那个一次性脚本 fetchURLByAndroid720p.js
// （直接调 getAndroidURL720p(pid)、不传 opts）继续可用，也便于回滚。
import { enableH265, enableHDR } from "../../config.js";
import fetch from 'node-fetch';

const MG_COMPAT_VERSION = "26000810"
const MG_APP_VERSION = "2600081000"
const MG_CHANNEL_ID = "2600081000-99000-200300220100002"
const MG_USER_AGENT = "MiguVideo/6.8.10 (Linux; Android 15; OnePlus7) okhttp/4.12.0"

// 咪咕视频 6.8.10 libmgencryptor.so 100 组签名密钥表（下标对应 salt 末两位 00..99）
const MG_ENCRYPTOR_KEYS = [
  "8ab61bdf590c45b89544cefa1a613b1f", "298b160a160e4440b2b76351a5d99103", "c74b44bbd5fb4085996ef6e4cc1b3b83", "591ea43e430c445db0e1bdeb1ac69787",
  "8530690145cb4d07abc6e9b9784c8e95", "c0ed68385c544d77a22771cfd9b9f3f8", "e9f9be95d52946f096fb5cf4b8e400a3", "16382e852a4b4eb99d4d5ce2b8933ccb",
  "19dbc42760a346f5ad657ce01004dd83", "6c9adaa19a7d442f927146605dc878c9", "0d0c3c49e7c74bb3b61dd7e525c6476f", "522b0b9297b143f1841c0175b9fd5b82",
  "8d54be597ce143ff8ef171da816f5840", "39808619c43b40a788e91e7949c7f5db", "199e29b0ad2c457f99ac3cf0f14eebd6", "f0d42586fbb242faa1c3591fde1d0203",
  "ff9fff728ea04ba5b3689821eacebdef", "f10cb237fcc546068d6336e02473467f", "27539ba25e1b4bbd945962d62e0428aa", "0276d8256044401f97f4aa47f1e6e510",
  "3e4250b8f6ea431e81c706f20e860604", "a9be090a449f4624952a64c66b00cb87", "364080414ed0420f80c328e777793d67", "debb0baebcc0409593ebd2b6a0c94117",
  "50567ec3cbdb459fb5bbed6d622d38e2", "0f4fd5c9992d4d3eaea56f344ac75438", "22f93975bd6d41dab851c765e87f48f8", "d8d02eeb036147129ed32a1eab9e6f0b",
  "8088c784c34b4c6ab4310aa005556da1", "37892fd72d824d8fbd00eca75fb0486f", "bd4892b5b23a4a00a1474dcd8b13774d", "9aa7a2da767c4c2fab990854612213f6",
  "b166322cdb334756836a0a3418faf068", "ccc2a8e72c7a40c691319fa8a777f204", "1153916510c94691ba5d72aef69d4b18", "be6f35f7e6d44c03ae3f4f7c16bb1421",
  "0bdf31dc8a674ba991fe9c4b8505c1da", "39ed03d1b46e48ee83fb04d0badc0cdf", "7b088b378acb48cbb87032c3d2a81fc0", "a4debdc7ec8f474796dac3e1b31c1a25",
  "298bbb39380243e59dfc911edae9e4c1", "ac66d7fe4512421d8813d17d664776e9", "9288cc179b82481da7f04ee211e2f0f6", "80c2ff429c3044338388f2273b4c5184",
  "a3c2e4ee411f489ea0525edc891903f5", "e3ea3efe4c9e444d9c7144486ae03b79", "d11c0fc27a254ebb83c3842e352de34d", "f812df8ce5b5469a8673d00327688e7a",
  "d78f530cf5ae4530bc1f0c53c3b42f16", "86c64465c4b64addb8033cf22b1718f5", "860b2f6fc7c04a87be635723bd54b7a1", "2bf510c9f635495d8b6a86c612047228",
  "b505a59eaed345eab8f67e13870dc7e5", "0fc5c9b646c54dcca0698385f0466021", "9fe2981e40c041a7a40c2240bb30e95c", "8522ae9e1e9e438d8aed20a2b836560a",
  "ee4d0c1244da4db0bb7ca424f4e0f9ce", "c2277776cb9145929be865fc18787388", "8d6b6be0ce0447c7aa737046b0f4ad66", "15e5129367c243919f8fe899f51d586b",
  "040daae76b7c46659905f0397354870d", "3aad750a3608402b8598df314d624b9c", "50976f5acce44e3883066bb647cbc4d7", "e379acf4ad8346adb53d807aa512e5fd",
  "de33fa5b4e6f4b8f86d53cc260ae0370", "862d19f30c9e4e6f800c65a02fe33d81", "34a5ae0e5a23489ba2d688a3708ea10f", "537b484277a5440b9db9447123c0b9bf",
  "9ae07c9547f2493f89a50d063ee5956d", "3539439f009e497387a2a68f6b9204ef", "a982620e16a44a7280f147b05fc75ab4", "9b4b774fbc364d8788a4c5c1b2fb1376",
  "505835f3bd4d41e79e513ffb78119f20", "37903262361b4738a253b68f43295610", "bf59104e58724655b48dd181a4a6e7f5", "c7a0955586e74b978048b333df2c5d9a",
  "699af20f532b4744a046b8d92c24180c", "ad3ed18dc55f479bad771b8ba6a85d3f", "3e0cb66252744949a4748b40b1e3163e", "c5f8bd9b48cf4131b2a3eb80cced78b9",
  "ce3ed1cc9ae544b4bf4a2c5d06652962", "2ea86a880f2d4e86bedfc7dff34c04e0", "2dacaa403a2e4680bc2463ab08b99aa7", "ebdb877c0e2849f69dd2448a1905f7ba",
  "da874c8a1e7349edbb576bbdf5f0ddbf", "0bdbb40e4ebc4b69864a3d8a505665c9", "3d169fafa66f4383898260c05aa849ba", "bcdc4509635843d89e85dc14d4634547",
  "e7c324372cb84d7e9540b4ad9885b75b", "533280297b4f44798a13bdb9a7b6a9cc", "1772689b408e478aa6997cbb90333f0c", "8b28a89bc12a458aba67fa057c5e5b4d",
  "2cc85b5652b24bd28b663839db2786a1", "55599031d9c54f1e80d53b34ad3a4487", "ac045bdc363d4c74a6933ab4f746b1f8", "7be3f9f8d0b64bcd9bc8ec4a15e1a50b",
  "cc68a29cb029455b925384a4274ac40b", "46d6c5982a2d4e5ca09ddc69d3a60d10", "ad0d86bdc0cf48deacd79a4985a07cd3", "097b5c9e00964120ab109dc7b6131423",
]

/**
 * 复现 6.8.10 MGEncryptor.getMiGuSign(Context, md5Input)。
 * salt 为 8 位数字字符串（末两位是密钥表下标 00..99，前四位参与拼接签名）。
 */
function makeMiguSign(md5Input, salt) {
  const saltStr = salt == null
    ? `${randomInt(100000, 1000000)}${String(randomInt(0, 100)).padStart(2, "0")}`
    : String(salt)
  const salt8 = saltStr.padStart(8, "0")
  const index = parseInt(salt8.slice(-2), 10)
  const aux = salt8.slice(0, 4)
  const sign = getStringMD5(md5Input + MG_ENCRYPTOR_KEYS[index] + "migu" + aux)
  return { salt: saltStr, sign, index }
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

function createPlayurlRequest(pid, headers, doFetch, rateType) {
  // 游客标清（rateType 2）与游客默认（rateType 3）分开记，避免互相污染 appCode 切换状态
  const scope = headers.UserId ? 'login' : `guest:${rateType}`
  const baseKey = `${pid}:${headers.AppVersion}:${scope}`
  let switchedKey
  let switchedMode

  // 整次取流（含会员降档、投屏）最多额外请求一次。只换请求头，保留原签名和账号。
  return async (url, cast = false) => {
    // 降档沿用刚切换的方式。投屏和手机端分别记忆，避免投屏的结果影响普通播放。
    const key = cast ? baseKey + ':cast' : baseKey
    let useAppCode = switchedKey === key ? switchedMode : appCodeUntil.get(key) > Date.now()
    const send = () => doFetch(url, {
      method: 'POST',
      body: '{}',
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
  const timestramp = Date.now()
  const headers = {
    "User-Agent": MG_USER_AGENT,
    AppVersion: MG_APP_VERSION,
    TerminalId: "android",
    "X-UP-CLIENT-CHANNEL-ID": MG_CHANNEL_ID,
    "Content-Type": "application/json",
  }

  if (sendsAccount(userId, token, rateType)) {
    headers.UserId = userId
    headers.UserToken = token
  }
  const request = createPlayurlRequest(pid, headers, opts.fetchUrl ?? fetchUrl, rateType)
  const md5 = getStringMD5(timestramp + pid + MG_COMPAT_VERSION)
  const result = makeMiguSign(md5, opts.salt)

  const enableHDRStr = useHDR
    ? "&4kvivid=true&2Kvivid=true&vivid=2"
    : "&4kvivid=false&2Kvivid=false&vivid=0"
  const enableH265Str = useH265 ? "&xh265=true&h265N=true" : "&xh265=false"

  const baseURL = "https://play.miguvideo.com/playurl/v1/play/playurl"
  const requestPlayurl = async (rt, cast = false) => {
    const extra = cast ? "&ott=true&ottPrior=mp4" : ""
    // 不传 drm=true / xavs2=true：避免咪咕向普通 IPTV 播放器下发 DRM 加密或 AVS2 编码流
    const params = "?sign=" + result.sign + "&rateType=" + rt
      + "&contId=" + pid + "&timestamp=" + timestramp + "&salt=" + result.salt
      + "&flvEnable=true&super4k=true" + enableH265Str + enableHDRStr
      + "&vr=true&isMultiView=true" + extra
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
  // 追加 6.8.10 新式 ddCalcu
  const resURL = getddCalcuURL(url)

  rateType = respData.body.urlInfo?.rateType
  // console.log("清晰度" + rateType)
  return {
    url: resURL,
    rateType: parseInt(rateType),
    content: respData
  }

}


/**
 * 未登录游客高清入口：直接复用 6.8.10 主算法（保留函数名兼容旧调用方）。
 * @param {string} pid - 节目ID
 * @returns {Promise<{url: string, rateType: number, content: any}>}
 */
async function getAndroidURL720p(pid, opts = {}) {
  return getAndroidURL("", "", pid, 3, opts)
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

export { MG_COMPAT_VERSION, accountHasBadChars, cleanAccount, getAndroidURL, getAndroidURL720p, get302URL, makeMiguSign, printStreamInfo, sendsAccount }
