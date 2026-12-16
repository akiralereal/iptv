/**
 * 访问密码拒绝时给浏览器看的提示页（#281）。
 *
 * 设了访问密码 mpass 后，不带密码打开首页 / 订阅地址只回 403 和一行「身份认证失败」，
 * 后台、播放器页也只是一段没样式的 HTML。浏览器打开时换成一张简洁的提示页，写明地址格式。
 *
 * 只给「要网页」的请求（GET 且 Accept 里有 text/html，即浏览器地址栏打开）回这张页：
 * 播放器拿到的仍是纯文字「身份认证失败」——它们会把这句话当失败说明显示，换成 HTML 就成了一串标签。
 * 状态码保持 403；页面只写地址格式，不写密码本身。
 *
 * 配色照后台：只用黑白灰，深浅两套跟随后台的外观设置（同源 localStorage「iptv-theme」，没有就跟随系统）。
 */

/** 这次请求要不要网页（浏览器地址栏打开）。 */
export function wantsHtml(method, headers = {}) {
  if (method !== 'GET') return false
  return /text\/html/i.test(String(headers.accept || ''))
}

// 地址格式里要用户换掉的那段，页面上加粗
const PLACEHOLDER = '你的密码'

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch])
}

/**
 * @param {object} opts
 * @param {Array<{label: string, path: string}>} opts.formats  地址格式，path 以 / 开头（如 /你的密码/m3u）
 * @param {string} [opts.lead]  标题下的一句说明
 */
export function renderAccessDeniedPage({ formats = [], lead = '' } = {}) {
  const rows = formats.map(({ label, path }) => `
      <div class="row">
        <span class="label">${escapeHtml(label)}</span>
        <code data-path>${escapeHtml(path).split(PLACEHOLDER).join(`<strong>${PLACEHOLDER}</strong>`)}</code>
      </div>`).join('')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <meta name="referrer" content="no-referrer">
  <title>需要访问密码</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <script>
    (function () {
      var pref = 'system';
      try { var v = localStorage.getItem('iptv-theme'); if (v === 'light' || v === 'dark') pref = v; } catch (e) {}
      var dark = pref === 'dark' || (pref === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    })();
  </script>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f6f4;
      --surface: #fff;
      --soft: #f6f6f4;
      --line: #e8e9e5;
      --text: #191b19;
      --secondary: #565c57;
      --subtle: #8b908c;
    }
    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #131513;
      --surface: #1c1f1c;
      --soft: #131513;
      --line: #2b2f2b;
      --text: #e6e9e5;
      --secondary: #b2b8b3;
      --subtle: #7f8680;
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Microsoft YaHei', sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 440px;
      padding: 36px 32px 28px;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 24px;
    }
    .logo { display: block; width: 48px; height: 48px; margin-bottom: 20px; }
    h1 { margin: 0 0 8px; font-size: 22px; font-weight: 600; letter-spacing: .01em; }
    .lead { margin: 0 0 24px; font-size: 14px; line-height: 1.7; color: var(--secondary); }
    .formats { display: grid; gap: 10px; }
    .row {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 12px 14px;
      background: var(--soft);
      border: 1px solid var(--line);
      border-radius: 12px;
    }
    .label { font-size: 12px; color: var(--subtle); }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      line-height: 1.5;
      word-break: break-all;
      color: var(--text);
    }
    code strong { font-weight: 700; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--subtle); }
    .foot { margin: 24px 0 0; font-size: 12px; color: var(--subtle); }
  </style>
</head>
<body>
  <main class="card">
    <img class="logo" src="/favicon.svg" alt="" width="48" height="48">
    <h1>需要访问密码</h1>
    <p class="lead">${escapeHtml(lead || '这个服务设了访问密码，要在地址里带上密码才能打开。')}</p>
    <div class="formats">${rows}
    </div>
    <p class="foot">403 · 身份认证失败</p>
  </main>
  <script>
    // 地址格式前面补上当前的 http://IP:端口，用户照着改一段就行
    (function () {
      var origin = location.origin;
      if (!origin || origin === 'null') return;
      var codes = document.querySelectorAll('code[data-path]');
      for (var i = 0; i < codes.length; i++) codes[i].insertBefore(document.createTextNode(origin), codes[i].firstChild);
    })();
  </script>
</body>
</html>
`
}
