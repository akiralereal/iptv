// 只保留最近一次路由和最近一次故障。按频道汇总，不记录用户、请求地址或错误原文。
const recent = new Map()
const ttl = 24 * 60 * 60 * 1000
export function playbackRef(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}(?:\.(?:flv|m3u8|mp3|aac|mp4))?$/i.test(value)
    ? value.replace(/\.m3u8$/i, '').replace(/^(radio-[\w-]+)\.(?:mp3|aac)$/i, '$1') : ''
}

function reasonFor(message) {
  const status = /\bHTTP(?:\/[\d.]+)?\s*[:：]?\s*([45]\d\d)\b/i.exec(message)
  if (status) return 'HTTP ' + status[1]
  if (/收到网页|不是 HLS|清单无效/.test(message)) return '上游返回格式异常'
  // FLV 转发开播后上游停了（flvProxy.js）：没新数据、中途断开、关连接，和连不上分开
  if (/没有新数据|中途断开|结束了直播/.test(message)) return '播放中途中断'
  // 上游还在发、播放器不读了（flvProxy.js）：问题在播放端，不算上游中断
  if (/播放器 \d+ 秒没有读取/.test(message)) return '播放器停止读取'
  if (/超时|ETIMEDOUT|timeout/i.test(message)) return '连接超时'
  if (/熔断|限流|过于频繁|批量探测/.test(message)) return '请求受限'
  if (/停用|未启用/.test(message)) return '来源已停用'
  if (/登录|账号|凭据|会员|权益/.test(message)) return '账号或观看权限异常'
  if (/DNS|ENOTFOUND|EAI_AGAIN|域名解析/i.test(message)) return '域名解析异常'
  if (/ECONN|网络|不可达|连不上|fetch failed/i.test(message)) return '网络连接异常'
  return '未取得有效媒体'
}

function remember(value, field, details) {
  const ref = playbackRef(value)
  if (!ref) return
  const record = recent.get(ref) || {}
  record[field] = { time: Date.now(), ...details }
  recent.delete(ref)
  recent.set(ref, record)
  if (recent.size > 1000) recent.delete(recent.keys().next().value)
}

export function recordRoute(ref, mode) {
  remember(ref, 'route', { mode })
}
export function recordFailure(ref, stage, message) {
  // 取流阶段可能有多个接口。只保留固定步骤名，不带回上游响应或任何 URL。
  const step = stage === '取流' && /(频道详情|直播取址|地区识别|频道目录|直播清单)(?:接口|：)/.exec(message)
  remember(ref, 'failure', { stage: step ? step[1] : stage, reason: reasonFor(message) })
}

export function playbackSnapshot(ref, owner, config = {}) {
  const record = recent.get(ref)
  const since = Date.now() - ttl
  const secrets = owner?.configSchema?.filter(field => field.secret) || []
  let account = ''
  if (owner?.credentialRejected?.(config)) {
    account = '凭据异常'
  } else if (secrets.length) {
    const configured = secrets.some(field => config[field.key]) && (owner.id !== 'migu' || config.userId)
    account = configured ? '已配置，登录状态待确认' : '未配置凭据'
  }
  const stream = owner?.cachedStreamInfo?.(ref)
  return {
    source: owner?.name || '自定义或本机来源',
    account,
    login: stream?.login || '',
    quality: stream?.quality || '',
    route: record?.route?.time > since ? record.route : null,
    failure: record?.failure?.time > since ? record.failure : null,
  }
}
