import {randomUUID} from 'node:crypto'
import {unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

export const maxImageBytes = 5 * 1024 * 1024

export function imageType(bytes:Buffer) {
  const header = bytes.subarray(0,12).toString('hex')
  if (header.startsWith('89504e470d0a1a0a')) return 'png'
  if (header.startsWith('ffd8ff')) return 'jpeg'
  if (/^47494638(37|39)61/u.test(header)) return 'gif'
  if (/^52494646.{8}57454250/u.test(header)) return 'webp'
}

// Only accept clipboard bytes. Names and directories are never supplied by the browser.
export function validPictures(input:unknown): input is string[] {
  if (!Array.isArray(input) || !input.length || input.length > 4) return false
  let size = 0
  return input.every(encoded => {
    if (typeof encoded !== 'string') return false
    const bytes = Buffer.from(encoded,'base64')
    size += bytes.length
    return size <= maxImageBytes && !!imageType(bytes) && bytes.toString('base64') === encoded
  })
}

// Keep failed transactions from leaving unattached files behind.
export function withPictures<T>(home:string, save:(write:(pictures:string[])=>string[])=>T) {
  const names:string[] = []
  try {
    return save(pictures => {
      for (const encoded of pictures) {
        const bytes = Buffer.from(encoded,'base64')
        const name = 'paste-' + randomUUID() + '.' + imageType(bytes)
        writeFileSync(join(home,name),bytes,{mode:0o600,flag:'wx'})
        names.push(name)
      }
      return names
    })
  } catch (error) {
    for (const name of names) unlinkSync(join(home,name))
    throw error
  }
}
