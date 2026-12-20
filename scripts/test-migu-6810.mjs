#!/usr/bin/env node
/**
 * 咪咕视频 6.8.10 移动端取流签名与新式 ddCalcu 回归测试。
 *
 * 覆盖：
 *  1. libmgencryptor.so 5 组动态抓取签名向量 + 随机 salt 格式
 *  2. libmgsc.so 新式 ddCalcu 合成向量、奇偶边界、缺省字符与幂等性
 *  3. getAndroidURL / getAndroidURL720p 的 POST 请求头、参数与 6.8.10 签名校验
 *
 * 运行：node scripts/test-migu-6810.mjs   （或 npm test）
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.mdataDir = mkdtempSync(join(tmpdir(), 'iptv-migu-6810-test-'))
const { getStringMD5 } = await import('../utils/EncryUtils.js')
const { MG_COMPAT_VERSION, getAndroidURL, getAndroidURL720p, makeMiguSign } = await import('../extractors/migu/androidURL.js')
const { getddCalcuPayload, getddCalcuURL, getddCalcuURL720p } = await import('../extractors/migu/ddCalcuURL.js')

let passed = 0
async function test(name, fn) {
  await fn()
  passed++
  console.log(`  ✓ ${name}`)
}

await test('MGEncryptor 5 组动态抓取向量完全一致', () => {
  const vectors = [
    ['89392645', 45, '63fd85f3ac0bddf09492a5e4d10db3ee', '834c485f2e2ff15d579a88c1fa97a2e5'],
    ['89392645', 45, '543be1147a605f32a6133012a25e3578', '9feb1edf945fa7841c210fb76b4262a6'],
    ['67841120', 20, '63fd85f3ac0bddf09492a5e4d10db3ee', 'd4da73e6b267dc6a7b336604daa957a2'],
    ['46553107', 7, '63fd85f3ac0bddf09492a5e4d10db3ee', '17ca7fc70042456edef9e65551d81a4a'],
    ['51664875', 75, '63fd85f3ac0bddf09492a5e4d10db3ee', '78a8ce4fa07f5f3f9a4ce98d46e4841a'],
  ]
  for (const [salt, idx, input, expected] of vectors) {
    const got = makeMiguSign(input, salt)
    assert.equal(got.salt, salt)
    assert.equal(got.index, idx)
    assert.equal(got.sign, expected)
  }
  // 随机 salt 固定 8 位数字且下标合法
  for (let i = 0; i < 20; i++) {
    const got = makeMiguSign('63fd85f3ac0bddf09492a5e4d10db3ee')
    assert.match(got.salt, /^\d{8}$/)
    assert.equal(got.index, Number(got.salt.slice(-2)))
    assert.match(got.sign, /^[0-9a-f]{32}$/)
  }
})

await test('libmgsc 新式 ddCalcu：实测向量、合成向量、边界、缺省字符与幂等性', () => {
  // 真实直播 URL 实测向量
  assert.equal(
    getddCalcuPayload('a91020bb15e653bda5e83371eb6836c5', '', '20261220115944', '641886683', '0116_2600081000-99000-200300220100002'),
    '5ac9e61230182060bbeb11753e3685e35bad',
  )
  // 合成向量与奇偶短串边界
  assert.equal(
    getddCalcuPayload('ABCDEFGHIJKLMNOPQRSTUV', '12345678', '20261220104530', 'P1234567890', 'CH12345678'),
    'VAUB3TC2SD2RE5QFPGOHNIMJLK',
  )
  assert.equal(getddCalcuPayload('ABCDE', '12345678', '20261220104530', 'P1234567890', 'CH12345678'), 'EADB3C')
  assert.equal(getddCalcuPayload('ABCDEF', '12345678', '20261220104530', 'P1234567890', 'CH12345678'), 'FAEB3DC2')
  assert.equal(getddCalcuPayload('AB', '12345678', '20261220104530', 'P1234567890', 'CH12345678'), 'BA')
  // 缺失参数回落 e/t/c/n
  assert.equal(getddCalcuPayload('ABCDEFGHIJ', '', '', '', ''), 'JAIBeHCtGDcFEn')

  const raw = 'http://gslbmgsplive.miguvideo.com/x.m3u8?puData=ABCDEFGHIJKLMNOPQRSTUV&userid=12345678&timestamp=20261220104530&ProgramID=P1234567890&Channel_ID=CH12345678'
  const signed = getddCalcuURL(raw)
  assert.equal(signed, `${raw}&ddCalcu=VAUB3TC2SD2RE5QFPGOHNIMJLK`)
  assert.equal(signed.includes('&sv=10004'), false, '6.8.10 不再附带旧版 &sv=10004&ct=android')
  assert.equal(getddCalcuURL(signed), signed, '已带 ddCalcu 的链接保持幂等')
  assert.equal(getddCalcuURL('http://x/y.m3u8'), 'http://x/y.m3u8', '不含 puData 时原样返回')
  assert.equal(getddCalcuURL720p(raw), signed)
})

await test('getAndroidURL / getAndroidURL720p 走 6.8.10 POST、正确请求头与签名', async () => {
  const calls = []
  const rawUrl = 'http://gslbmgsplive.miguvideo.com/wd_r2/cctv/cctv5hdnew/600/index.m3u8?timestamp=20261220115944&Channel_ID=0116_2600081000-99000-200300220100002&ProgramID=641886683&userid=&puData=a91020bb15e653bda5e83371eb6836c5'
  const fetchUrl = async (url, opts) => {
    calls.push({ url, opts })
    return {
      rid: 'SUCCESS',
      message: 'SUCCESS',
      body: { urlInfo: { url: rawUrl, rateType: '2', rateDesc: '标清 540P' }, content: { contId: '641886683' } },
    }
  }

  const res = await getAndroidURL('', '', '641886683', 3, { enableHDR: false, enableH265: true, fetchUrl })
  assert.equal(calls.length, 1)
  const { url, opts } = calls[0]
  assert.equal(opts.method, 'POST')
  assert.equal(opts.body, '{}')
  assert.equal(opts.headers.AppVersion, '2600081000')
  assert.equal(opts.headers['X-UP-CLIENT-CHANNEL-ID'], '2600081000-99000-200300220100002')
  assert.equal(opts.headers['Content-Type'], 'application/json')
  assert.match(opts.headers['User-Agent'], /^MiguVideo\/6\.8\.10/)

  const q = new URL(url).searchParams
  assert.equal(q.get('contId'), '641886683')
  assert.equal(q.get('xh265'), 'true')
  assert.equal(q.get('h265N'), 'true')
  assert.equal(q.get('4kvivid'), 'false')
  assert.equal(q.get('2Kvivid'), 'false')
  assert.equal(q.get('vivid'), '0')
  assert.equal(q.get('drm'), null)
  assert.equal(q.get('xavs2'), null)
  assert.equal(q.get('vr'), 'true')
  assert.equal(q.get('isMultiView'), 'true')

  const expectedSig = makeMiguSign(getStringMD5(q.get('timestamp') + '641886683' + MG_COMPAT_VERSION), q.get('salt'))
  assert.equal(q.get('sign'), expectedSig.sign)
  assert.equal(res.url, `${rawUrl}&ddCalcu=5ac9e61230182060bbeb11753e3685e35bad`)

  // getAndroidURL720p 走同一套 6.8.10 POST 算法
  const guestRes = await getAndroidURL720p('641886683', { enableHDR: false, enableH265: false, fetchUrl })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].opts.method, 'POST')
  assert.equal(calls[1].opts.headers.AppVersion, '2600081000')
  assert.equal(new URL(calls[1].url).searchParams.get('xh265'), 'false')
  assert.equal(guestRes.url, `${rawUrl}&ddCalcu=5ac9e61230182060bbeb11753e3685e35bad`)
})

console.log(`\n全部通过：${passed} ✓`)
