import {translate} from './localization.js'
// Files come only from a user paste event. Keep image drafts and preview URLs
// in this tab, under the exact destination key supplied by the composer.
export const pictureLimits = Object.freeze({
  count: 4,
  bytes: 5 * 1024 * 1024,
  types: Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
})
export const pictureLimitMessage = translate("最多 4 张 PNG、JPEG、GIF 或 WebP 图片，合计不超过 5 MiB。")

export function clipboardImages(clipboard) {
  return [...clipboard?.files ?? []].filter(file => file.type?.startsWith('image/'))
}

export function encodePicture(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(Error(translate("无法读取图片，请重新粘贴。")))
    reader.onabort = reader.onerror
    reader.readAsDataURL(file)
  })
}

export function allowedPictures(files) {
  return files.length <= pictureLimits.count &&
    files.every(file => pictureLimits.types.includes(file.type) && file.size > 0) &&
    files.reduce((sum, file) => sum + file.size, 0) <= pictureLimits.bytes
}

export function createPictureDrafts({createUrl, revokeUrl}) {
  const drafts = new Map()
  const list = key => drafts.get(key) ?? []
  function release(entries) {
    for (const entry of entries) {
      if (entry.url) revokeUrl(entry.url)
      entry.url = ''
    }
  }
  function take(key) {
    const entries = list(key)
    drafts.delete(key)
    return entries
  }
  function drop(key) { release(take(key)) }
  return {
    list,
    count: key => list(key).length,
    hasImages: () => drafts.size>0,
    add(key, entries) {
      const current = list(key)
      const seen = new Set(current.map(entry => entry.encoded))
      const added = []
      for (const entry of entries) {
        if (seen.has(entry.encoded)) continue
        seen.add(entry.encoded)
        added.push(entry)
      }
      if (!allowedPictures([...current, ...added].map(entry => entry.file))) return pictureLimitMessage
      if (added.length) drafts.set(key, [...current, ...added.map(entry => ({...entry, url:createUrl(entry.file)}))])
      return ''
    },
    remove(key, index) {
      const entries = list(key)
      const [removed] = entries.splice(index, 1)
      if (removed) release([removed])
      if (!entries.length) drafts.delete(key)
      return removed
    },
    take,
    restore(key, entries) {
      drop(key)
      if (entries.length) drafts.set(key,entries)
    },
    release,
    drop,
    dropPrefix(prefix) {
      for (const key of drafts.keys()) if (key.startsWith(prefix)) drop(key)
    },
  }
}
