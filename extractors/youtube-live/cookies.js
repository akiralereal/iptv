import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { dataPath } from '../../utils/paths.js'
import { printYellow } from '../../utils/colorOut.js'

const directory = dataPath('youtube-account')
const file = join(directory, 'cookies.txt')
const marker = join(directory, 'rejected')
const limit = 64 * 1024
const host = 'www.youtube.com'
let current
export let cookieVersion = 0

export const COOKIE_REJECTED_NOTICE = 'YouTube 账号 Cookie 已失效：这份 cookies.txt 的登录状态已过期，或已被 YouTube 作废（常见于在浏览器里退出了登录）。'
  + '公开直播照常按匿名播放，要账号权限的直播看不了；请重新导出，到「源管理 → YouTube 直播」点「替换 cookies.txt」'
// YouTube 明确不认当前这份 Cookie 的登录状态。换了 Cookie（cookieVersion 变）即作废。
// 结论同时落盘（marker 文件）：只留在内存里的话，重启后提醒先消失，开了推送的还会收到一条「已恢复」，
// 等下一次用到账号又报一次失效。
let rejected = false

// Keep only validated YouTube rows. Never include user-supplied values in errors.
function parse(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > limit) throw new Error('请选择 64 KB 以内的 cookies.txt')
  const [header, ...lines] = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (!/^# (?:Netscape HTTP Cookie File|HTTP Cookie File)\s*$/.test(header)) throw new Error('需要 Netscape 格式的 cookies.txt')
  const rows = []
  for (const line of lines) {
    if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue
    const fields = line.replace(/^#HttpOnly_/, '').split('\t')
    const [domain, subdomains, path, secure, expires, name, value] = fields
    if (!/^\.?(?:[a-z0-9-]+\.)*youtube\.com$/i.test(domain)) throw new Error('请仅导出 youtube.com 的 Cookie')
    // Exporters use either zero or an empty expiry for a session cookie.
    const expiry = Math.floor(Number(expires))
    if (fields.length !== 7 || !['TRUE','FALSE'].includes(subdomains) || !['TRUE','FALSE'].includes(secure)
        || !path.startsWith('/') || !/^(?:\d+(?:\.\d+)?)?$/.test(expires) || !Number.isSafeInteger(expiry)
        || !/^[!#$%&'*+.^_`|~A-Za-z0-9-]+$/.test(name) || !/^[\x21-\x3a\x3c-\x7e]*$/.test(value)
        || /[\x00-\x1f\x7f]/.test(path) || domain.startsWith('.') !== (subdomains === 'TRUE')) {
      throw new Error('cookies.txt 含有无效的 Cookie 记录')
    }
    fields[4] = String(expiry)
    rows.push({
      domain: domain.replace(/^\./, '').toLowerCase(), subdomains: subdomains === 'TRUE',
      path, expires: expiry, name, value, line: fields.join('\t'),
    })
  }
  if (!rows.length) throw new Error('文件中没有 YouTube Cookie')
  return rows
}

function cookies() {
  if (current === undefined) {
    try { current = parse(readFileSync(file, 'utf8')) }
    catch (err) {
      if (err.code !== 'ENOENT') throw err
      current = []
    }
    // 上次运行记下的失效结论，对得上这份 Cookie 才算数：cookies.txt 被手工换过就不认
    try { rejected = current.length > 0 && readFileSync(marker, 'utf8').trim() === fingerprint(current) } catch { rejected = false }
  }
  return current
}

export const hasCookies = () => cookies().length > 0

// 当前有效、会随 www.youtube.com 的请求发出去的 Cookie
const sent = rows => rows.filter(row => (row.domain === host || (row.subdomains && host.endsWith('.' + row.domain)))
  && (row.path === '/' || row.path === '/watch') && (!row.expires || row.expires > Date.now() / 1000))

// 带不带登录状态，和 yt-dlp 的判断一致：LOGIN_INFO 加任意一个 SAPISID。
// 缺了它 yt-dlp 就按匿名解析，也不会报 Cookie 失效。
function signedIn(rows) {
  const names = new Set(sent(rows).map(row => row.name))
  return names.has('LOGIN_INFO') && ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'].some(name => names.has(name))
}

/** 当前这份 Cookie 带着登录状态：带账号的请求据此决定要不要下「登录还认不认」的结论。 */
export const hasLogin = () => signedIn(cookies())

/**
 * 一次带账号的请求看到的结论：YouTube 还认不认这份 Cookie 的登录状态。
 * version 是发请求前的 cookieVersion，对不上说明期间换过 Cookie，这条结论不算数。
 * 网络失败、超时什么都看不出来，调用方不该调用。
 */
export function noteLogin(version, valid) {
  if (version !== cookieVersion || rejected === !valid) return
  rejected = !valid
  if (!rejected) return forget()
  // 只存这份 Cookie 的摘要，不存 Cookie 本身；数据目录写不了时结论照样留在内存里
  try { writeFileSync(marker, fingerprint(cookies()), { mode:0o600 }) } catch {}
  printYellow(COOKIE_REJECTED_NOTICE)
}

function forget() {
  rejected = false
  try { rmSync(marker, { force:true }) } catch {}
}

/** 后台状态接口用：当前这份 Cookie 是否已经用不了账号（见 registry.js 的 credentialRejected）。没导入返回空串。 */
export function credentialRejected() {
  let rows
  try { rows = cookies() } catch { return '' }
  if (!rows.length) return ''
  // 登录 Cookie 自己到期（或文件里本来就没有）不用问 YouTube 也知道
  return rejected || !signedIn(rows) ? COOKIE_REJECTED_NOTICE : ''
}

const serialize = rows => '# Netscape HTTP Cookie File\n' + rows.map(row => row.line).join('\n') + '\n'
const fingerprint = rows => createHash('sha256').update(serialize(rows)).digest('hex').slice(0, 16)

export function saveCookies(text) {
  const rows = parse(text)
  if (!rows.some(row => !row.expires || row.expires > Date.now() / 1000)) throw new Error('文件中的 Cookie 均已过期，请重新导出')
  if (!signedIn(rows)) throw new Error('文件里没有 YouTube 的登录信息：请先在浏览器里登录 YouTube，再按「如何导出 cookies.txt？」的步骤导出')
  mkdirSync(directory, { recursive:true, mode:0o700 })
  const temp = join(directory, randomUUID())
  try {
    writeFileSync(temp, serialize(rows), { flag:'wx', mode:0o600 })
    renameSync(temp, file)
  } finally { rmSync(temp, { force:true }) }
  current = rows
  cookieVersion++
  forget()
}

export function removeCookies() {
  rmSync(file, { force:true })
  current = []
  cookieVersion++
  forget()
}

// Only used for the fixed HTTPS watch page. Redirects are disabled by the caller.
export function watchCookieHeader() {
  return sent(cookies()).sort((a,b) => b.path.length - a.path.length).map(row => row.name + '=' + row.value).join('; ')
}

// yt-dlp writes its jar on exit. Each process gets a private snapshot so it
// cannot overwrite a replacement, resurrect a cleared account or race a peer.
export async function withCookieFile(run) {
  const rows = cookies()
  if (!rows.length) return run([])
  const temp = join(tmpdir(), 'iptv-youtube-' + randomUUID())
  try {
    writeFileSync(temp, serialize(rows), { flag:'wx', mode:0o600 })
    return await run(['--cookies', temp])
  } finally { rmSync(temp, { force:true }) }
}

export function checkCookieVersion(version) {
  if (version !== cookieVersion) throw new Error('YouTube 账号已变更，请重新打开频道')
}
