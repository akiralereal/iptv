import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { dataPath } from '../../utils/paths.js'

const directory = dataPath('youtube-account')
const file = join(directory, 'cookies.txt')
const limit = 64 * 1024
let current
export let cookieVersion = 0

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
  }
  return current
}

export const hasCookies = () => cookies().length > 0
const serialize = rows => '# Netscape HTTP Cookie File\n' + rows.map(row => row.line).join('\n') + '\n'

export function saveCookies(text) {
  const rows = parse(text)
  if (!rows.some(row => !row.expires || row.expires > Date.now() / 1000)) throw new Error('文件中的 Cookie 均已过期，请重新导出')
  mkdirSync(directory, { recursive:true, mode:0o700 })
  const temp = join(directory, randomUUID())
  try {
    writeFileSync(temp, serialize(rows), { flag:'wx', mode:0o600 })
    renameSync(temp, file)
  } finally { rmSync(temp, { force:true }) }
  current = rows
  cookieVersion++
}

export function removeCookies() {
  rmSync(file, { force:true })
  current = []
  cookieVersion++
}

// Only used for the fixed HTTPS watch page. Redirects are disabled by the caller.
export function watchCookieHeader() {
  const host = 'www.youtube.com'
  return cookies().filter(row => (row.domain === host || (row.subdomains && host.endsWith('.' + row.domain)))
    && (row.path === '/' || row.path === '/watch') && (!row.expires || row.expires > Date.now() / 1000))
    .sort((a,b) => b.path.length - a.path.length).map(row => row.name + '=' + row.value).join('; ')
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
