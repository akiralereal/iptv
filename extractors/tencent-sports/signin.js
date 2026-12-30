import { setTimeout as sleep } from 'node:timers/promises'

const schedule = 'https://sports.qq.com/kbsweb/index.htm'
const terms = 'https://rule.tencent.com/rule/878a0ecb-6f4a-473c-a168-c1f0420b958f'
const privacy = 'https://privacy.qq.com/document/priview/adba5cb338074e70a0d54cbf777ce2b7'

export async function openSchedule(browser) {
  const page = (await browser.pages())[0] || await browser.newPage()
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 })
  await page.goto(schedule, { waitUntil: 'domcontentloaded', timeout: 15000 })
  if (new URL(page.url()).origin !== 'https://sports.qq.com') throw Error('官网跳转异常')
  return page
}

export async function signedIn(page) {
  if (!page || page.isClosed() || new URL(page.url()).origin !== 'https://sports.qq.com') return false
  return page.evaluate(() => Boolean(document.querySelector('.user-avatar.logined'))).catch(() => false)
}

// The administrator must accept the same two documents before this path is called.
// Only the official QR element may be returned, never the entire login frame.
export async function loginCode(page, provider) {
  await page.waitForSelector('.user-avatar.not-login', { visible: true, timeout: 8000 })
  // The header may re-render as the initial login check finishes.
  await page.waitForNetworkIdle({ idleTime: 300, timeout: 1800 }).catch(() => {})
  await page.$eval('.user-avatar.not-login', el => el.click())
  await page.waitForSelector('.policy-wrap button.select-box', { visible: true, timeout: 4000 })
  const links = await page.$$eval('.policy-wrap a', nodes => nodes.map(a => a.href))
  if (links.length !== 2 || !links.includes(terms) || !links.includes(privacy)) throw Error('官网协议已变更')
  await page.click('.policy-wrap button.select-box')
  const label = provider === 'qq' ? 'QQ登录' : '微信登录'
  const buttons = await page.$$('.login-entry .button-wrap')
  const button = await Promise.all(buttons.map(el => el.evaluate(node => node.innerText.trim())))
  if (!button.includes(label)) throw Error('登录方式不可用')
  await buttons[button.indexOf(label)].click()
  for (let i = 0; i < 55; i++) {
    const host = provider === 'qq' ? 'xui.ptlogin2.qq.com' : 'open.weixin.qq.com'
    const selector = provider === 'qq' ? 'img#qrlogin_img' : 'img.qrcode.js_qrcode_img'
    for (const frame of page.frames()) {
      if (!frame.url().startsWith('https://' + host + '/')) continue
      const qr = await frame.$(selector).catch(() => null)
      if (!qr) continue
      const ready = await qr.evaluate(el => el.offsetWidth >= 80 && el.offsetHeight >= 80 &&
        Math.abs(el.offsetWidth - el.offsetHeight) < 8 && el.complete && el.naturalWidth >= 90).catch(() => false)
      if (ready) {
        await sleep(400)
        const png = await qr.screenshot({ encoding: 'base64' }).catch(() => null)
        if (png) return 'data:image/png;base64,' + png
      }
    }
    await sleep(200)
  }
  throw Error('登录码加载超时')
}
