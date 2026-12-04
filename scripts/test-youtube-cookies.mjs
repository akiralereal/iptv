import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const dir = mkdtempSync(join(tmpdir(), 'iptv-youtube-test-'))
process.env.mdataDir = dir
process.env.mblank = 'true'

try {
  const { youtubeSubscriptionAPI } = await import('../utils/extractorsAPI.js')
  const { exportConfigAPI } = await import('../utils/configBackupAPI.js')
  const cookies = await import('../extractors/youtube-live/cookies.js')
  const { liveInfo, inspect } = await import('../extractors/youtube-live/api.js')
  const update = (op, payload) => youtubeSubscriptionAPI({ action:'youtubeCookies', op, payload })
  // 登录状态和 yt-dlp 的判断一致：LOGIN_INFO 加一个 SAPISID
  const login = '#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tLOGIN_INFO\tlogin\r\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tsapisid\r\n'
  const jar = (value, tail = login) => '# Netscape HTTP Cookie File\r\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t' + value + '\r\n' + tail
  const saved = join(dir, 'youtube-account', 'cookies.txt')
  const item = { channelId:'UC' + 'a'.repeat(22), videoId:'abcdefghijk' }

  // Exercise the real execFile invocation without upstream traffic or an account.
  // Only the cookie file supplied to the child determines what it can see.
  process.env.YTDLP_BIN = join(dir, 'parser.cjs')
  writeFileSync(process.env.YTDLP_BIN, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2), index = args.indexOf('--cookies')
const jar = index < 0 ? '' : fs.readFileSync(args[index + 1], 'utf8')
// 真实 yt-dlp 在 YouTube 不认账号 Cookie 时的表现：stderr 留一句警告，照常按匿名解析
if (jar && fs.existsSync(__dirname + '/revoked')) console.error('WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.')
if (fs.existsSync(__dirname + '/timeout')) { console.error('ERROR: [youtube] abcdefghijk: Read timed out. (read timeout=12.0)'); process.exit(1) }
const account = (jar.match(/\\tSID\\t(account-[AB])/) || [])[1] || 'anonymous'
const video = { id:'abcdefghijk', channel_id:'${item.channelId}', title:account, live_status:'is_live',
  availability:'subscriber_only', formats:[{ protocol:'m3u8_native', vcodec:'avc1', manifest_url:
    'https://manifest.googlevideo.com/api/manifest/hls_variant/expire/' + (Math.floor(Date.now()/1000)+3600) + '/' + account + '/index.m3u8',
    http_headers: { Cookie:'private', Authorization:'private' } }] }
console.log(JSON.stringify(args.includes('--flat-playlist') ? { channel_id:video.channel_id, channel:'Channel', entries:[video] } : video))
`, { mode:0o700 })

  assert.deepEqual(await update('status'), { success:true, configured:false, rejected:'' })
  assert.equal((await inspect(item.channelId)).events.length, 0)
  await assert.rejects(liveInfo(item, item.videoId), /会员权限/)

  const result = await update('import', jar('account-A') + [
    'www.youtube.com\tFALSE\t/watch\tTRUE\t\tWATCH\tscoped',
    'music.youtube.com\tFALSE\t/\tTRUE\t0\tOTHER\tscope',
    '.youtube.com\tTRUE\t/studio\tTRUE\t0\tSTUDIO\tscope',
    '.youtube.com\tTRUE\t/\tTRUE\t1\tEXPIRED\told',
  ].join('\n'))
  assert.deepEqual(result, { success:true, configured:true, rejected:'' })
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  assert.equal(cookies.watchCookieHeader(), 'WATCH=scoped; SID=account-A; LOGIN_INFO=login; SAPISID=sapisid')
  const reopened = await import('../extractors/youtube-live/cookies.js?restart')
  assert.equal(reopened.watchCookieHeader(), cookies.watchCookieHeader())
  assert.doesNotMatch(JSON.stringify(exportConfigAPI()), /account-A|cookies\.txt/)
  assert.equal((await inspect(item.channelId)).events[0].name, 'account-A')
  const live = await liveInfo(item, item.videoId)
  assert.match(live.url, /account-A/)
  assert.deepEqual(live.upstreamHeaders(live.url), {})

  for (const invalid of ['bad-account-A', jar('account-A').replace('.youtube.com', '.example.com'),
    jar('account-A').replaceAll('\t0\t', '\t1\t'), 'x'.repeat(65537),
    // 没登录就导出的、登录 Cookie 已到期的：导进来也只是匿名，直接拒收
    jar('account-A', ''), jar('account-A', login.replace('\t0\tLOGIN_INFO', '\t1\tLOGIN_INFO')), jar('account-A', login.split('\r\n')[0] + '\r\n')]) {
    const failed = await update('import', invalid)
    assert.equal(failed.success, false)
    assert.doesNotMatch(JSON.stringify(failed), /account-A/)
    assert.match(cookies.watchCookieHeader(), /SID=account-A/)
  }
  const version = cookies.cookieVersion
  let snapshot
  await cookies.withCookieFile(async ([arg, filename]) => {
    snapshot = filename
    assert.equal(arg, '--cookies')
    assert.equal(statSync(filename).mode & 0o777, 0o600)
    assert.equal((await update('import', jar('account-B'))).configured, true)
    assert.throws(() => cookies.checkCookieVersion(version), /账号已变更/)
    assert.match(readFileSync(filename, 'utf8'), /account-A/)
    writeFileSync(filename, jar('late-process-write'))
    assert.match(readFileSync(saved, 'utf8'), /account-B/)
    assert.equal((await inspect(item.channelId)).events[0].name, 'account-B')
    assert.match((await liveInfo(item, item.videoId)).url, /account-B/)
    assert.deepEqual(await update('clear'), { success:true, configured:false, rejected:'' })
  })
  assert.equal(existsSync(snapshot), false)
  assert.equal(existsSync(saved), false)
  assert.equal(cookies.watchCookieHeader(), '')
  assert.equal((await inspect(item.channelId)).events.length, 0)
  await assert.rejects(liveInfo(item, item.videoId), /会员权限/)
  console.log('✅ YouTube Cookie 导入、替换、清除、会话隔离、账号场次与播放解析')

  // ---- Cookie 失效要进后台提醒中心（ADD-CHANNELS.md「登录凭证」）----
  const { default: youtube } = await import('../extractors/youtube-live/index.js')
  const { getExtractorManager } = await import('../utils/extractorManager.js')
  const NOTICE = cookies.COOKIE_REJECTED_NOTICE
  const flag = name => join(dir, name)
  const health = () => getExtractorManager().getState().modules.find(m => m.id === 'youtube-live').health
  const marker = join(dir, 'youtube-account', 'rejected')
  // 重启 = 重新加载模块，只剩数据目录里的东西
  const restart = async name => (await import('../extractors/youtube-live/cookies.js?' + name)).credentialRejected()
  assert.equal(youtube.credentialCheck.playback, true)
  assert.equal(youtube.credentialRejected({}), '', '没导入账号时没有可失效的东西')

  await update('import', jar('account-A'))
  await inspect(item.channelId)
  assert.equal(cookies.credentialRejected(), '', '解析成功、yt-dlp 没报失效 = 还认')

  // 解析超时、连不上说明不了账号的事，不能冤枉成 Cookie 失效
  writeFileSync(flag('timeout'), '')
  await assert.rejects(inspect(item.channelId))
  assert.equal(cookies.credentialRejected(), '')
  rmSync(flag('timeout'))

  // YouTube 不认了：公开内容照常按匿名解析（降级），同时记下结论交给后台
  writeFileSync(flag('revoked'), '')
  assert.ok((await inspect(item.channelId)).item.channelId, '失效不影响解析本身')
  assert.equal(cookies.credentialRejected(), NOTICE)
  assert.equal(youtube.credentialRejected({}), NOTICE)
  assert.equal(health().credentialRejected, NOTICE, '后台模块状态（提醒中心读的就是它）')
  assert.deepEqual(await update('status'), { success:true, configured:true, rejected:NOTICE })
  // 结论落盘：重启后不用等下一次用到账号，提醒还在（不然提醒先消失、推一条「已恢复」，之后又报一次）。存的只是摘要
  assert.equal(statSync(marker).mode & 0o777, 0o600)
  assert.doesNotMatch(readFileSync(marker, 'utf8'), /account-A|login|sapisid/)
  assert.equal(await restart('rejected'), NOTICE)
  // 失效之后连解析都失败了（比如同时被限流），结论照留
  writeFileSync(flag('timeout'), '')
  await assert.rejects(inspect(item.channelId))
  assert.equal(cookies.credentialRejected(), NOTICE)
  rmSync(flag('timeout'))

  // 重新检查通过，提醒消失
  rmSync(flag('revoked'))
  await inspect(item.channelId)
  assert.equal(cookies.credentialRejected(), '')
  assert.equal(health().credentialRejected, '')
  assert.equal(existsSync(marker), false)
  assert.equal(await restart('passed'), '')

  // 换了 Cookie，旧结论立刻作废；旧 Cookie 迟到的结论也不能记到新 Cookie 头上
  writeFileSync(flag('revoked'), '')
  await inspect(item.channelId)
  assert.equal(cookies.credentialRejected(), NOTICE)
  const stale = cookies.cookieVersion
  rmSync(flag('revoked'))
  assert.equal(existsSync(marker), true)
  assert.deepEqual(await update('import', jar('account-B')), { success:true, configured:true, rejected:'' })
  assert.equal(existsSync(marker), false, '换了 Cookie，落盘的结论一起清掉')
  cookies.noteLogin(stale, false)
  assert.equal(cookies.credentialRejected(), '')
  assert.equal(existsSync(marker), false)
  cookies.noteLogin(cookies.cookieVersion, false)
  assert.equal(cookies.credentialRejected(), NOTICE)
  assert.equal(await restart('rejected-b'), NOTICE)
  // cookies.txt 被手工换成了别的（没经后台）：落盘的结论对不上这份 Cookie，不认
  const jarB = readFileSync(saved, 'utf8')
  writeFileSync(saved, jar('account-A'))
  assert.equal(await restart('manual'), '')
  writeFileSync(saved, jarB)
  assert.deepEqual(await update('clear'), { success:true, configured:false, rejected:'' })
  assert.equal(existsSync(marker), false)
  assert.equal(await restart('cleared'), '')

  // v5.7.0 存下的文件可能本来就没有登录 Cookie，或登录 Cookie 自己到期了：不用问 YouTube 也报
  for (const [name, text] of [['legacy', jar('account-A', '')], ['expired', jar('account-A', login.replace('\t0\tLOGIN_INFO', '\t1\tLOGIN_INFO'))]]) {
    mkdirSync(join(dir, 'youtube-account'), { recursive:true })
    writeFileSync(saved, text)
    const restarted = await import('../extractors/youtube-live/cookies.js?' + name)
    assert.equal(restarted.hasCookies(), true)
    assert.equal(restarted.hasLogin(), false)
    assert.equal(restarted.credentialRejected(), NOTICE, name)
  }
  rmSync(saved)
  console.log('✅ YouTube Cookie 失效：进提醒中心、解析失败不冤枉、公开内容照常解析、换 Cookie 或重新通过后提醒消失、重启后结论还在')
} finally { rmSync(dir, { recursive:true, force:true }) }
