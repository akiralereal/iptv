/**
 * 首次更新进度（后台「我的频道」空白时显示的那一行）。
 *
 * 新部署的第一轮更新要把所有模块抓一遍才生成订阅文件，网络不好时每个模块等满超时，
 * 一轮能拖一个多小时；这期间后台只有「共 0 个频道 / 暂无频道」，用户分不清是在跑还是卡死
 * （2027-01-01 TG 群：容器出不了网，等了很久以为程序坏了）。
 *
 * 这里只记几个数：这一轮要抓几个模块、抓完几个、失败几个（其中几个是连不上），外加已拿到的频道数。
 * 只在「启动时订阅文件还不存在」的那一次更新里记，首轮结束就定格——之后的定时刷新、
 * 后台手动刷新都不碰它。哪些模块失败、为什么失败仍归提醒中心（utils/alerts.js）。
 *
 * 失败的模块大多是「连不上」时另给一句「可能是容器无法访问外网」：互不相干的多个官网同时
 * 连不上，几乎只可能是自己这边出不去（issue #148）。不能按「失败占全部模块的比例」判——
 * 有四十多个模块的频道表是写在代码里的，断网也算抓取成功（实测断网时 73 个里只失败 25 个）。
 */

/** 连不上的模块至少这么多个才提示，免得两三个官网碰巧超时就吓人 */
export const NETWORK_HINT_MIN_UNREACHABLE = 6
/** 连不上的占失败模块的比例达到这个数才提示（失败多是 HTTP 403 这类的，不是网络不通） */
export const NETWORK_HINT_UNREACHABLE_RATIO = 0.8

/**
 * 这条失败原因是不是「连不上」：DNS 解析不了、连接被拒 / 被断、超时、没有响应。
 * 对方回了 HTTP 状态码的不算——能收到回应说明网络是通的。
 */
export function isUnreachableError(message) {
  const text = String(message || '')
  if (/HTTP\s*[1-5]\d\d\b/.test(text)) return false
  return /ENOTFOUND|EAI_AGAIN|getaddrinfo|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|fetch failed|socket hang up|timed?\s*out|aborted|超时|无响应|未返回/i.test(text)
}

/**
 * 由计数算出给后台显示的内容。纯函数。
 * @param {{active: boolean, round: {total: number, done: number, failed: number, unreachable: number, channels: number}|null}} state
 * @returns {{initializing: boolean, total: number, done: number, failed: number, unreachable: number, channels: number,
 *            networkSuspect: boolean, text: string, hint: string}}
 */
export function describeStartupProgress({ active = false, round = null } = {}) {
  const total = Math.max(0, Number(round?.total) || 0)
  const done = Math.min(total, Math.max(0, Number(round?.done) || 0))
  const failed = Math.min(done, Math.max(0, Number(round?.failed) || 0))
  const channels = Math.max(0, Number(round?.channels) || 0)
  const unreachable = Math.min(failed, Math.max(0, Number(round?.unreachable) || 0))
  const networkSuspect = unreachable >= NETWORK_HINT_MIN_UNREACHABLE
    && unreachable / failed >= NETWORK_HINT_UNREACHABLE_RATIO

  let text = ''
  if (active) {
    // 模块抓完后还要生成频道列表和节目单（实测一分多钟），这时再写「已完成 73/73」像是卡住了
    if (!total) text = '首次更新进行中，请稍候…'
    else if (done < total) text = `首次更新进行中：已完成 ${done}/${total} 个模块，已获取 ${channels} 个频道`
    else text = `首次更新进行中：${total} 个模块已抓完，已获取 ${channels} 个频道，正在生成频道列表和节目单…`
  } else if (networkSuspect) {
    // 首轮跑完了页面却还是空的：得告诉用户不是还在跑
    text = `首次更新已结束：${total} 个模块里有 ${failed} 个失败`
  }
  const hint = networkSuspect
    ? `有 ${unreachable} 个模块连不上官方服务，可能是容器无法访问外网，请检查容器网络（Docker 可把网络从 bridge 改成 host 后重建容器）。`
    : ''
  return { initializing: !!active, total, done, failed, unreachable, channels, networkSuspect, text, hint }
}

export class StartupProgress {
  constructor() {
    this.active = false
    this.round = null
  }

  /** 启动时发现订阅文件还不存在：开始记首次更新 */
  start() {
    this.active = true
    this.round = null
  }

  /**
   * 一轮模块抓取开跑。只有首次更新期间的第一轮才记，返回是否在记这一轮。
   * @param {number} total 这一轮要抓的模块数
   */
  beginRound(total) {
    if (!this.active || this.round) return false
    this.round = { total: Math.max(0, Number(total) || 0), done: 0, failed: 0, unreachable: 0, channels: 0 }
    return true
  }

  /**
   * 一个模块抓完（成功或失败）
   * @param {boolean} success
   * @param {number} [channels] 成功时抓到的频道数
   * @param {string} [message]  失败原因，用来分辨是不是连不上
   */
  record(success, channels = 0, message = '') {
    if (!this.active || !this.round) return
    this.round.done++
    if (success) {
      this.round.channels += Math.max(0, Number(channels) || 0)
      return
    }
    this.round.failed++
    if (isUnreachableError(message)) this.round.unreachable++
  }

  /** 首次更新结束（成功、失败、跳过都算）：计数定格 */
  finish() {
    this.active = false
  }

  snapshot() {
    return describeStartupProgress({ active: this.active, round: this.round })
  }
}

let instance = null
export function getStartupProgress() {
  if (!instance) instance = new StartupProgress()
  return instance
}
