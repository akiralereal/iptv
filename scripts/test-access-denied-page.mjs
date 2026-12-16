#!/usr/bin/env node
/**
 * 不带访问密码时的 403 提示页（#281）：
 *
 *   1) 只有浏览器打开（GET + Accept 带 text/html）才给网页；播放器常见的 Accept（*\/*、空、HEAD）不给，
 *      它们拿纯文字「身份认证失败」当失败说明显示；
 *   2) 页面写地址格式、带 noindex，传进来的值都转义。
 *
 * 运行： node scripts/test-access-denied-page.mjs
 */
import assert from 'node:assert/strict'
import { wantsHtml, renderAccessDeniedPage } from '../utils/accessDeniedPage.js'

const CHROME_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'

assert.equal(wantsHtml('GET', { accept: CHROME_ACCEPT }), true, '浏览器地址栏打开给网页')
assert.equal(wantsHtml('HEAD', { accept: CHROME_ACCEPT }), false, 'HEAD 不给网页')
assert.equal(wantsHtml('GET', { accept: '*/*' }), false, '播放器 */* 不给网页')
assert.equal(wantsHtml('GET', {}), false, '没 Accept（OkHttp 等）不给网页')
assert.equal(wantsHtml('GET', { accept: 'application/vnd.apple.mpegurl' }), false, '要清单的不给网页')

const html = renderAccessDeniedPage({ formats: [
  { label: '订阅地址', path: '/你的密码/m3u' },
  { label: '<b>后台</b>', path: '/你的密码/"><script>x</script>' },
] })
assert.ok(html.startsWith('<!DOCTYPE html>'), '完整网页')
assert.ok(html.includes('需要访问密码'), '标题')
assert.ok(html.includes('403 · 身份认证失败'), '保留原来的失败说明')
assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'), '不让搜索引擎收录')
assert.ok(html.includes('<code data-path>/<strong>你的密码</strong>/m3u</code>'), '地址格式，要换的那段加粗')
assert.ok(html.includes('&lt;b&gt;后台&lt;/b&gt;'), '标签转义')
assert.ok(!html.includes('<script>x</script>'), '路径转义')
assert.ok(html.includes('/&quot;&gt;&lt;script&gt;x&lt;/script&gt;'), '路径转义')

console.log('test-access-denied-page: ok')
