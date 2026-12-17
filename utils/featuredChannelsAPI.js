import externalSourceManager from './externalSources.js'
import { enableBuiltInSubscriptions } from '../config.js'
import update from './updateData.js'

export function getFeaturedChannelsAPI() {
  return { success: true, data: { channels: externalSourceManager.getFeaturedChannels(), enabled: enableBuiltInSubscriptions } }
}

export async function mutateFeaturedChannelsAPI(operation) {
  externalSourceManager.mutateFeaturedChannels(operation)
  let warning
  try {
    await update(1, { regenerateOnly: true })
  } catch {
    warning = '频道已保存，但播放列表生成失败，请稍后重新生成播放列表'
  }
  return { ...getFeaturedChannelsAPI(), ...(warning ? { warning } : {}) }
}
