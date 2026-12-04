import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
  const jar = value => '# Netscape HTTP Cookie File\r\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t' + value + '\r\n'
  const saved = join(dir, 'youtube-account', 'cookies.txt')
  const item = { channelId:'UC' + 'a'.repeat(22), videoId:'abcdefghijk' }

  // Exercise the real execFile invocation without upstream traffic or an account.
  // Only the cookie file supplied to the child determines what it can see.
  process.env.YTDLP_BIN = join(dir, 'parser.cjs')
  writeFileSync(process.env.YTDLP_BIN, `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2), index = args.indexOf('--cookies')
const jar = index < 0 ? '' : fs.readFileSync(args[index + 1], 'utf8')
const account = (jar.match(/\\tSID\\t(account-[AB])/) || [])[1] || 'anonymous'
const video = { id:'abcdefghijk', channel_id:'${item.channelId}', title:account, live_status:'is_live',
  availability:'subscriber_only', formats:[{ protocol:'m3u8_native', vcodec:'avc1', manifest_url:
    'https://manifest.googlevideo.com/api/manifest/hls_variant/expire/' + (Math.floor(Date.now()/1000)+3600) + '/' + account + '/index.m3u8',
    http_headers: { Cookie:'private', Authorization:'private' } }] }
console.log(JSON.stringify(args.includes('--flat-playlist') ? { channel_id:video.channel_id, channel:'Channel', entries:[video] } : video))
`, { mode:0o700 })

  assert.deepEqual(await update('status'), { success:true, configured:false })
  assert.equal((await inspect(item.channelId)).events.length, 0)
  await assert.rejects(liveInfo(item, item.videoId), /会员权限/)

  const result = await update('import', jar('account-A') + [
    'www.youtube.com\tFALSE\t/watch\tTRUE\t\tWATCH\tscoped',
    'music.youtube.com\tFALSE\t/\tTRUE\t0\tOTHER\tscope',
    '.youtube.com\tTRUE\t/studio\tTRUE\t0\tSTUDIO\tscope',
    '.youtube.com\tTRUE\t/\tTRUE\t1\tEXPIRED\told',
  ].join('\n'))
  assert.deepEqual(result, { success:true, configured:true })
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  assert.equal(cookies.watchCookieHeader(), 'WATCH=scoped; SID=account-A')
  const reopened = await import('../extractors/youtube-live/cookies.js?restart')
  assert.equal(reopened.watchCookieHeader(), cookies.watchCookieHeader())
  assert.doesNotMatch(JSON.stringify(exportConfigAPI()), /account-A|cookies\.txt/)
  assert.equal((await inspect(item.channelId)).events[0].name, 'account-A')
  const live = await liveInfo(item, item.videoId)
  assert.match(live.url, /account-A/)
  assert.deepEqual(live.upstreamHeaders(live.url), {})

  for (const invalid of ['bad-account-A', jar('account-A').replace('.youtube.com', '.example.com'),
    jar('account-A').replace('\t0\tSID', '\t1\tSID'), 'x'.repeat(65537)]) {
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
    assert.deepEqual(await update('clear'), { success:true, configured:false })
  })
  assert.equal(existsSync(snapshot), false)
  assert.equal(existsSync(saved), false)
  assert.equal(cookies.watchCookieHeader(), '')
  assert.equal((await inspect(item.channelId)).events.length, 0)
  await assert.rejects(liveInfo(item, item.videoId), /会员权限/)
  console.log('✅ YouTube Cookie 导入、替换、清除、会话隔离、账号场次与播放解析')
} finally { rmSync(dir, { recursive:true, force:true }) }
