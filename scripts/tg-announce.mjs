#!/usr/bin/env node
/**
 * 发版公告：用机器人往公告频道 @iFansClub 发帖（频道帖子会自动转进交流群 @iFansClubChat）。
 * 维护者本机用。Token 不进仓库：读环境变量 IPTV_TG_BOT_TOKEN，没有就读 ~/.config/iptv/telegram-bot-token。
 *
 *   node scripts/tg-announce.mjs check                    核对 Token、webhook、机器人在频道里能不能发帖
 *   node scripts/tg-announce.mjs send 公告.txt --dry-run   只做检查、打印正文，不发
 *   node scripts/tg-announce.mjs send 公告.txt             发出
 *
 * 公告第一行写「iPTV vX.Y.Z 已发布」，版本号从第一行认，用来查重：这个机器人发过的、
 * 或者频道里别人（作者手动）发过的同版本公告都会拦下，--force 跳过查重。
 * 机器人当上频道管理员后，频道里每条帖子都会进它的更新队列（只留 24 小时，它自己发的不进），
 * 每次运行都把队列里的频道帖子记进 ~/.config/iptv/telegram-announcements.json 再确认掉。
 * 走本机系统代理 / HTTPS_PROXY（proxyAwareFetch），大陆网络也能连 api.telegram.org。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { proxyAwareFetch } from '../utils/systemProxy.js'

const CONFIG_DIR = process.env.IPTV_TG_CONFIG_DIR || join(homedir(), '.config', 'iptv')
const TOKEN_FILE = join(CONFIG_DIR, 'telegram-bot-token')
const RECORD_FILE = join(CONFIG_DIR, 'telegram-announcements.json')
const API_BASE = (process.env.IPTV_TG_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')
const DEFAULT_CHAT = '@iFansClub'
const MAX_TEXT = 4096
const KEEP_SEEN = 50

function readToken() {
  const raw = process.env.IPTV_TG_BOT_TOKEN || (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8') : '')
  const token = raw.trim()
  // 运行后在提示符处粘贴：不经剪贴板命令，免得把复制来的命令本身写进去
  const save = `mkdir -p ${CONFIG_DIR} && read -rs "t?粘贴 Bot Token 后回车：" && echo && printf '%s' "$t" > ${TOKEN_FILE} && chmod 600 ${TOKEN_FILE} && echo 已保存`
  if (!token) throw new Error(`没有 Bot Token：在终端（zsh）运行下面这条，再粘贴 @BotFather 给的 Token\n  ${save}`)
  if (!/^\d+:[\w-]{20,}$/.test(token)) throw new Error(`${TOKEN_FILE} 里的内容不像 Bot Token（应为「数字:一串字母数字」，现在是 ${token.length} 个字符），重新保存：\n  ${save}`)
  return token
}

function makeApi(token) {
  return async (method, params = {}) => {
    let res, data
    try {
      res = await proxyAwareFetch(`${API_BASE}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(20_000),
      })
      data = await res.json().catch(() => null)
    } catch (error) {
      const cause = [error?.cause?.code, error?.cause?.message].filter(Boolean).join(' ')
      throw new Error(`${method}：连不上 Telegram（${cause || error.message}）`.split(token).join('<Token>'))
    }
    if (!data?.ok) {
      const detail = res.status === 401 ? `Token 不对或已在 @BotFather 重置过，把新的存进 ${TOKEN_FILE}` : (data?.description || `HTTP ${res.status}`)
      const error = new Error(`${method}：${detail}`.split(token).join('<Token>'))
      error.code = data?.error_code ?? res.status
      throw error
    }
    return data.result
  }
}

function loadRecord() {
  try {
    const record = JSON.parse(readFileSync(RECORD_FILE, 'utf8'))
    return { updateOffset: record.updateOffset || 0, sent: record.sent || [], seen: record.seen || [] }
  } catch {
    return { updateOffset: 0, sent: [], seen: [] }
  }
}

function saveRecord(record) {
  mkdirSync(CONFIG_DIR, { recursive: true })
  record.seen = record.seen.slice(-KEEP_SEEN)
  writeFileSync(RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`)
}

const firstLine = text => String(text || '').split('\n', 1)[0]
const versionsIn = line => [...line.matchAll(/v(\d+\.\d+\.\d+)/g)].map(match => match[1])

function sameChat(chat, target) {
  return target.startsWith('@')
    ? chat.username?.toLowerCase() === target.slice(1).toLowerCase()
    : String(chat.id) === target
}

/** 把更新队列里目标频道的帖子记下来（只记第一行和版本号），再确认掉。webhook 还在时查不了，返回 false。 */
async function syncChannelPosts(api, chat, record) {
  for (let page = 0; page < 20; page++) {
    let updates
    try {
      updates = await api('getUpdates', { offset: record.updateOffset || undefined, limit: 100, timeout: 0 })
    } catch (error) {
      if (error.code === 409) return false
      throw error
    }
    if (!updates.length) return true
    for (const update of updates) {
      const post = update.channel_post || update.edited_channel_post
      if (!post || !sameChat(post.chat, chat)) continue
      const line = firstLine(post.text || post.caption)
      record.seen.push({ chat, messageId: post.message_id, date: post.date, firstLine: line.slice(0, 120), versions: versionsIn(line) })
    }
    record.updateOffset = updates.at(-1).update_id + 1
  }
  return true
}

async function check(api, chat) {
  let ok = true
  const me = await api('getMe')
  console.log(`机器人：@${me.username}（ID ${me.id}）`)
  const hook = await api('getWebhookInfo')
  if (hook.url) {
    ok = false
    console.log(`✗ webhook 还指向 ${new URL(hook.url).host}：发给机器人的消息会转去那边，也查不了频道近况。`)
    console.log(`  浏览器打开 ${API_BASE}/bot<Token>/deleteWebhook 清掉`)
  } else {
    console.log('✓ webhook 未设置')
  }
  const target = await api('getChat', { chat_id: chat })
  try {
    const member = await api('getChatMember', { chat_id: chat, user_id: me.id })
    const canPost = member.status === 'creator'
      || (member.status === 'administrator' && (target.type !== 'channel' || member.can_post_messages))
      || (member.status === 'member' && target.type !== 'channel')
    if (!canPost) ok = false
    console.log(canPost
      ? `✓ 「${target.title}」（${chat}）能发帖`
      : `✗ 「${target.title}」（${chat}）里身份是 ${member.status}，发不了帖：在频道「管理员」里加上机器人并打开「发布消息」`)
  } catch (error) {
    ok = false
    console.log(`✗ 「${target.title}」（${chat}）：机器人还不是管理员，发不了帖（${error.message}）`)
  }
  return ok
}

async function send(api, chat, file, { dryRun, force }) {
  const text = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  if (!text) throw new Error(`${file} 是空的`)
  if (text.length > MAX_TEXT) throw new Error(`正文 ${text.length} 字，超过 Telegram 单条上限 ${MAX_TEXT}`)
  const version = /^iPTV v(\d+\.\d+\.\d+)/.exec(firstLine(text))?.[1]
  if (!version) throw new Error('第一行要以「iPTV vX.Y.Z」开头，版本号从这里认、用来查重')

  // Check the draft before touching the bot update queue, including on --dry-run.
  const bodyLines = text.split('\n').slice(1)
  let next = 1
  for (const line of bodyLines) {
    if (/^\s*(?:[•·*\-]|\d+[、.．)）])/.test(line)) {
      if (!line.startsWith(next + '、') || !/^\d+、(?![•·*\-]|\d+、)\S/.test(line)) {
        throw new Error('更新内容请从 1、开始逐行连续编号，顿号后直接写正文')
      }
      next++
    }
  }
  if (next === 1) throw new Error('缺少按 1、2、3、编号的更新内容')

  const record = loadRecord()
  const synced = await syncChannelPosts(api, chat, record)
  saveRecord(record)
  if (!force) {
    const mine = record.sent.find(item => item.version === version && item.chat === chat)
    if (mine) throw new Error(`v${version} 已经由机器人发过（${mine.link}），确定要再发加 --force`)
    const theirs = record.seen.find(item => item.chat === chat && item.versions.includes(version))
    if (theirs) throw new Error(`频道里已有 v${version} 的公告（「${theirs.firstLine}」），确定要再发加 --force`)
    if (!synced) throw new Error('webhook 还在，查不了频道里有没有人已经发过；先 deleteWebhook，或确认没发过后加 --force')
  }

  const lines = text.split('\n').length
  console.log(`—— 正文（${lines} 行，${text.length} 字）——\n${text}\n——————`)
  if (dryRun) {
    console.log(`检查通过，没有发出（--dry-run）。频道近 24 小时没有 v${version} 的公告${synced ? '' : '（未能查询）'}。`)
    return
  }
  const message = await api('sendMessage', { chat_id: chat, text })
  const link = message.chat?.username ? `https://t.me/${message.chat.username}/${message.message_id}` : `消息 ${message.message_id}`
  record.sent.push({ version, chat, messageId: message.message_id, date: message.date, link })
  saveRecord(record)
  console.log(`已发出：${link}`)
}

async function main() {
  const args = process.argv.slice(2)
  const flags = new Set(args.filter(arg => arg.startsWith('--') && !arg.includes('=')))
  const chat = args.find(arg => arg.startsWith('--chat='))?.slice('--chat='.length) || DEFAULT_CHAT
  const [command, file] = args.filter(arg => !arg.startsWith('--'))
  if (command === 'check') {
    const ok = await check(makeApi(readToken()), chat)
    process.exitCode = ok ? 0 : 1
    return
  }
  if (command === 'send' && file) {
    await send(makeApi(readToken()), chat, file, { dryRun: flags.has('--dry-run'), force: flags.has('--force') })
    return
  }
  console.log('用法：node scripts/tg-announce.mjs check | send <公告.txt> [--dry-run] [--force] [--chat=@频道]')
  process.exitCode = 2
}

main().catch(error => {
  console.error(`✗ ${error.message}`)
  process.exitCode = 1
})
