import {crc32} from 'node:zlib'

export const pngData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFz0AAAAASUVORK5CYII='
export const bluePng = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEklEQVR4nGNkYPjHwMDAwgAGAAsiAQRmV5cZAAAAAElFTkSuQmCC'
export const jpegData = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAA//2Q=='
export const gifData = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
export const webpData = 'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoCAAIAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA=='
export const png = Buffer.from(pngData,'base64')

// Insert an ancillary chunk before IEND to exercise the byte cap without
// pretending that an arbitrary zero-padded upload is a valid PNG container.
export function pngWithSize(size) {
  const chunk=Buffer.alloc(size-png.length)
  chunk.writeUInt32BE(chunk.length-12)
  chunk.write('tEXt',4)
  chunk.write('Fixture',8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4,-4)),chunk.length-4)
  return Buffer.concat([png.subarray(0,-12),chunk,png.subarray(-12)])
}
