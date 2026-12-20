/**
 * 咪咕 6.8.10 新式 ddCalcu（libmgsc.so::PlayUrlProcess）。
 *
 * 从原始 URL 的 query 取 puData / userid / timestamp / ProgramID / Channel_ID，
 * 按首尾交错重排并在 i=1..4 插入 4 个特征字符，最后以裸字符串追加 `&ddCalcu=...`
 * （不经 URL 重新序列化，也不再附带旧版 `&sv=10004&ct=android`）。
 */

function getddCalcuPayload(puData, userId = "", timestamp = "", programId = "", channelId = "") {
  if (!puData) return ""
  const a = userId.length >= 3 ? userId[2] : "e"
  const b = timestamp.length >= 7 ? timestamp[6] : "t"
  const c = programId.length >= 3 ? programId[2] : "c"
  const d = channelId.length > 3 ? channelId[channelId.length - 4] : "n"
  const extras = [a, b, c, d]

  const n = puData.length
  const half = Math.ceil(n / 2)
  const mid = Math.floor(n / 2)
  const out = []
  for (let i = 0; i < half; i++) {
    if (n % 2 === 1 && i === mid) {
      out.push(puData[i])
      continue
    }
    out.push(puData[n - 1 - i], puData[i])
    if (i >= 1 && i <= 4) out.push(extras[i - 1])
  }
  return out.join("")
}

/**
 * 为携带 puData 的咪咕 CDN URL 追加 6.8.10 新式 ddCalcu；
 * 无 puData 或已有 ddCalcu 时原样返回。
 */
function getddCalcuURL(puDataURL) {
  if (typeof puDataURL !== "string" || !puDataURL) return ""
  const qIdx = puDataURL.indexOf("?")
  if (qIdx < 0 || !puDataURL.includes("puData=") || puDataURL.includes("ddCalcu=")) {
    return puDataURL
  }
  const q = new URLSearchParams(puDataURL.slice(qIdx + 1))
  const puData = q.get("puData") || ""
  if (!puData) return puDataURL
  const payload = getddCalcuPayload(
    puData,
    q.get("userid") || "",
    q.get("timestamp") || "",
    q.get("ProgramID") || "",
    q.get("Channel_ID") || "",
  )
  return `${puDataURL}&ddCalcu=${payload}`
}

// 兼容既有调用方（旧版 720p 已并入 6.8.10 同一套算法）
const getddCalcuURL720p = getddCalcuURL

export { getddCalcuPayload, getddCalcuURL, getddCalcuURL720p }
