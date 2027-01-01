// XMLTV 按元素分批处理。第一遍收集频道与节目索引，第二遍只输出命中的节目。
// 原始缓存保留全表，改频道或别名后仍能重新配对，不用把节目正文全部留在内存。
import fetch from 'node-fetch'
import { createReadStream, createWriteStream, appendFileSync, statSync, truncateSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import { createGzip, createGunzip } from 'node:zlib'
import { createEpgIndex, visitProgrammes, stripNoticeDesc, rewriteChannel, escapeXml } from './epgParse.js'

const MAX_BYTES = 1024 ** 3
const MAX_TAIL = 4 * 1024 ** 2
const IDLE_TIMEOUT = 60000
const DOWNLOAD_TIMEOUT = 10 * 60000

// 看实际文件头。URL 后缀不可靠，HTTP 层有时已解压；兼容旧版明文缓存。
async function isGzip(input) {
  let head = Buffer.alloc(0)
  for await (const chunk of input.iterator({ destroyOnReturn: false })) {
    head = head.length ? Buffer.concat([head, chunk]) : chunk
    if (head.length >= 2) {
      input.unshift(head)
      return head[0] === 0x1f && head[1] === 0x8b
    }
  }
  throw new Error('EPG 数据为空或不完整')
}

// 已经是 gzip 的文件直接存盘，明文才需要压缩。保持背压，慢速下载有进度就续期。
async function download(url, tmp) {
  const controller = new AbortController()
  const idle = setTimeout(() => controller.abort(), IDLE_TIMEOUT)
  const total = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT)
  let body
  try {
    const res = await fetch(url, { signal: controller.signal })
    body = res.body
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const gzip = await isGzip(body)
    await pipeline(body, async function* (chunks) {
      let bytes = 0
      for await (const chunk of chunks) {
        idle.refresh()
        bytes += chunk.length
        if (bytes > MAX_BYTES) throw new Error('EPG 下载超过 1 GiB')
        yield chunk
      }
    }, ...(gzip ? [] : [createGzip({ level: 1 })]), createWriteStream(tmp, { flags: 'wx' }))
  } finally {
    clearTimeout(idle)
    clearTimeout(total)
    body?.destroy()
  }
}

async function scan(path, visit) {
  const input = createReadStream(path)
  const gzip = await isGzip(input)
  const decoder = new StringDecoder('utf8')
  let bytes = 0
  let tail = ''
  let started = false
  await pipeline(input, ...(gzip ? [createGunzip({ chunkSize: 128 * 1024 })] : []), async chunks => {
    for await (const chunk of chunks) {
      bytes += chunk.length
      if (bytes > MAX_BYTES) throw new Error('EPG 解压后超过 1 GiB')
      const xml = tail + decoder.write(chunk)
      // 以最后一个完整频道/节目为界，跨块的 UTF-8、起止标签及正文留到下一批。
      const end = Math.max(xml.lastIndexOf('</programme>'), xml.lastIndexOf('</channel>'))
      if (end < 0) {
        tail = xml
      } else {
        const cut = xml.indexOf('>', end) + 1
        if (!started) started = /<tv(?:\s|>)/.test(xml.slice(0, cut))
        visit(xml.slice(0, cut))
        tail = xml.slice(cut)
      }
      if (tail.length > MAX_TAIL) throw new Error('EPG 单条记录过大或标签不完整')
    }
    tail += decoder.end()
    if (!started || !/<\/tv\s*>/.test(tail)) throw new Error('XMLTV 数据为空或不完整')
  })
}

export async function indexCachedEpg(path, now) {
  const index = createEpgIndex(now)
  await scan(path, xml => index.add(xml))
  return index.finish()
}

// 新文件解压和索引都成功才替换旧缓存。断流、错误页、截断的 gzip 均不影响上次结果。
export async function refreshEpgCache(url, path, now) {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    await download(url, tmp)
    const index = await indexCachedEpg(tmp, now)
    await rename(tmp, path)
    return index
  } finally {
    await rm(tmp, { force: true })
  }
}

export async function appendSelectedEpg(path, playbackPath, outputs) {
  const before = statSync(playbackPath).size
  try {
    let out = ''
    for (const id of new Set(outputs.values())) {
      const name = escapeXml(id)
      out += `    <channel id="${name}">\n        <display-name lang="zh">${name}</display-name>\n    </channel>\n`
    }
    await scan(path, xml => {
      visitProgrammes(xml, (id, attrs, block) => {
        const outputId = outputs.get(id)
        if (outputId) out += rewriteChannel(stripNoticeDesc(block), outputId) + '\n'
      })
      if (out) appendFileSync(playbackPath, out)
      out = ''
    })
  } catch (e) {
    // 本源读写中断时撤回已追加的部分，避免后续源补齐时留下半截或重复节目。
    truncateSync(playbackPath, before)
    throw e
  }
}
