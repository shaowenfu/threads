import {randomUUID} from 'node:crypto'
import {closeSync, constants, fstatSync, openSync, readSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {imageType, maxImageBytes} from '../../../packages/adapters/src/image-input.ts'

export {imageType, maxImageBytes, pictureInputs} from '../../../packages/adapters/src/image-input.ts'

// Keep failed transactions from leaving unattached files behind.
export type PictureWriter = (pictures:string[])=>string[]

export function withPictures<T>(home:string, save:(write:PictureWriter)=>T) {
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
    for (const name of names) {
      try { unlinkSync(join(home,name)) } catch { /* Preserve the original failure. */ }
    }
    throw error
  }
}

export const pictureName=/^paste-[a-f0-9-]{36}\.(png|jpeg|gif|webp)$/u

export function storedPicture(home:string,name:string) {
  if (!pictureName.test(name)) throw Error('Invalid attachment')
  const fd=openSync(join(home,name),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 ||
        (info.mode & 0o077) || info.size > maxImageBytes) throw Error('Invalid attachment')
    const data=Buffer.alloc(info.size)
    let offset=0
    while (offset<data.length) {
      const read=readSync(fd,data,offset,data.length-offset,null)
      if (!read) throw Error('Invalid attachment')
      offset+=read
    }
    return data
  } finally { closeSync(fd) }
}
