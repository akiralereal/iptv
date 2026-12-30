import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dataPath } from '../../utils/paths.js'
import { launchBrowser, closeBrowser } from '../../utils/browserLauncher.js'
import { loginCode, signedIn, openSchedule } from './signin.js'

const root = dataPath('tencent-sports')
const profile = join(root, 'profile')
const label = '腾讯体育'
const marker = join(profile, '.signed-in')
export const hasLogin = () => existsSync(marker)

let running = false, scan, activeBrowser, revision = 0
export const accountVersion = () => revision
let checked = null
export function noteLogin(valid) {
  checked = { valid, at: Date.now(), revision }
}
export function loginStatus() {
  const saved = hasLogin()
  const recent = checked?.revision === revision && Date.now() - checked.at < 300000
  const status = scan ? 'pending' : !saved ? 'idle' : !recent ? 'saved' : checked.valid ? 'verified' : 'expired'
  const message = {
    pending: '等待扫码', idle: '未登录，仅列免费场次',
    saved: '本机已有登录资料，点击检查登录态可向官网确认',
    verified: '官网已确认登录，具体场次以播放授权为准',
    expired: '官网当前显示未登录，请重新扫码',
  }[status]
  return { authenticated: status === 'verified', active: Boolean(scan), running, status, message }
}

export async function checkLogin() {
  if (!hasLogin() || running) return loginStatus()
  const valid = await withBrowser(true, async browser => {
    const page = await openSchedule(browser)
    await page.waitForSelector('.user-avatar.logined', { timeout: 6500 }).catch(() => {})
    if (await signedIn(page)) return true
    if (await page.$('.user-avatar.not-login')) return false
    throw Error('官网未能确认登录状态，请稍后重试')
  })
  noteLogin(valid)
  return loginStatus()
}

async function launch(dir, allowGpu = false) {
  return launchBrowser({ label, allowGpu, waitMs: 8000, launchOptions: {
    ...(dir ? { userDataDir: dir } : {}), pipe: true, timeout: 12000,
    defaultViewport: dir ? { width: 1280, height: 800 } : { width: 640, height: 360 },
    args: ['--renderer-process-limit=1', ...(dir ? ['--restore-last-session'] : [])],
  } })
}

async function close() {
  const browser = activeBrowser
  activeBrowser = undefined
  if (browser) {
    // Restore only the dedicated browser session, never a previous player page.
    await Promise.allSettled((await browser.pages().catch(() => [])).map(p =>
      p.goto('about:blank', { timeout: 1200, waitUntil: 'domcontentloaded' })))
    await closeBrowser(browser, { label })
  }
}

// A module instance owns at most one global pool slot. Identical playback requests
// are coalesced in the provider. Other cold starts fail fast instead of queuing Chrome processes.
export async function withBrowser(member, fn, { allowGpu = false } = {}) {
  if (running) throw Error('腾讯体育正在登录或解析，请稍后再试')
  if (member && !hasLogin()) throw Error('请先扫码登录腾讯体育')
  running = true
  try {
    activeBrowser = await launch(member ? profile : undefined, allowGpu)
    return await fn(activeBrowser)
  } finally {
    await close()
    running = false
  }
}

async function finish(s, save = false) {
  if (s !== scan) return
  scan = undefined
  clearTimeout(s.timer)
  try {
    await close()
    if (save) {
      // Test a fresh browser before replacing a working login. No credentials
      // are exported to Node or returned by the management API.
      try {
        activeBrowser = await launch(s.dir)
        const page = await openSchedule(activeBrowser)
        await page.waitForSelector('.user-avatar.logined', { timeout: 10000 })
        if (!await signedIn(page)) throw Error()
      } catch { throw Error('官网未保留本次登录，请重新扫码，原登录已保留') }
      finally { await close() }
      await writeFile(join(s.dir, '.signed-in'), '', { mode: 0o600 })
      const backup = s.dir + '-old'
      if (existsSync(profile)) await rename(profile, backup)
      try { await rename(s.dir, profile) }
      catch (err) {
        if (existsSync(backup)) await rename(backup, profile)
        throw err
      }
      revision++
      noteLogin(true)
      await rm(backup, { recursive: true, force: true })
    }
  } finally {
    await rm(s.dir, { recursive: true, force: true }).catch(() => {})
    running = false
  }
}

export async function start({ provider, accepted } = {}) {
  if (accepted !== true || !['qq', 'wechat'].includes(provider)) throw Error('请先阅读并同意腾讯体育用户协议及隐私保护指引')
  if (running) throw Error('腾讯体育正在登录或解析，请稍后再试')
  running = true
  let s
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    s = { key: randomUUID(), dir: await mkdtemp(join(root, 'signin-')) }
    scan = s
    activeBrowser = await launch(s.dir)
    s.page = await openSchedule(activeBrowser)
    const image = await loginCode(s.page, provider)
    s.timer = setTimeout(() => finish(s).catch(() => {}), 120000)
    s.timer.unref()
    return { key: s.key, image }
  } catch {
    if (s) await finish(s)
    else running = false
    throw Error('腾讯体育官方登录码获取失败，请检查 Chrome 和网络，稍后重试')
  }
}

export async function poll(key) {
  const s = scan
  if (!s?.timer || s.key !== key) return { status: 'expired', message: '二维码已失效，请重新获取' }
  if (!await signedIn(s.page)) return { status: 'pending', message: '请扫码并在手机上确认登录' }
  if (scan !== s) return { status: 'expired', message: '登录已取消' }
  await finish(s, true)
  return { status: 'ok', message: '已登录，请刷新频道列表' }
}

export async function cancel(key) {
  if (scan?.timer && scan.key === key) await finish(scan)
  return loginStatus()
}

export async function logout() {
  if (running) throw Error('请先结束登录或等待解析完成')
  running = true
  try {
    await rm(profile, { recursive: true, force: true })
    revision++
    return loginStatus()
  } finally { running = false }
}
export async function shutdown() {
  if (scan) await finish(scan)
  else await close()
}
