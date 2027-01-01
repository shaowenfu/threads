// Clipboard images have separate limits from text and model tool payloads.
export const maxImageCount = 4
export const maxImageBytes = 5 * 1024 * 1024
export const maxImageEdge = 8192
export const maxImagePixels = 16 * 1024 * 1024
export const imageMimeTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const
export type ImageMime = typeof imageMimeTypes[number]

export function imageType(bytes: Buffer): 'png' | 'jpeg' | 'gif' | 'webp' | undefined {
  const header = bytes.subarray(0, 12).toString('hex')
  if (header.startsWith('89504e470d0a1a0a')) return 'png'
  if (header.startsWith('ffd8ff')) return 'jpeg'
  if (/^47494638(37|39)61/u.test(header)) return 'gif'
  if (/^52494646.{8}57454250/u.test(header)) return 'webp'
}

function pngDimensions(bytes: Buffer) {
  if (bytes.length < 57 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return
  let hasData = false
  let offset = 33
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const kind = bytes.toString('ascii', offset + 4, offset + 8)
    offset += length + 12
    if (kind === 'IDAT' && length) hasData = true
    if (kind === 'IEND' && hasData && !length && offset === bytes.length) {
      return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
    }
  }
}

function jpegDimensions(bytes: Buffer) {
  if (bytes.length < 17 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return
  // A frame header follows the application, quantization and other segments.
  let offset = 2
  while (offset + 4 <= bytes.length && bytes[offset++] === 0xff) {
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)]
    }
    offset += length
  }
}

function webpDimensions(bytes: Buffer) {
  if (bytes.length < 30 || bytes.readUInt32LE(4) + 8 !== bytes.length) return
  const length = bytes.readUInt32LE(16)
  if (20 + length + (length % 2) > bytes.length) return
  const fourcc = bytes.toString('ascii', 12, 16)
  if (fourcc === 'VP8X' && length === 10) {
    return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1]
  }
  if (fourcc === 'VP8L' && length >= 5 && bytes[20] === 0x2f) {
    const packed = bytes.readUInt32LE(21)
    return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1]
  }
  if (fourcc === 'VP8 ' && length >= 10 && bytes.readUIntBE(23, 3) === 0x9d012a) {
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
  }
}

function dimensions(type: ReturnType<typeof imageType>, bytes: Buffer) {
  if (type === 'png') return pngDimensions(bytes)
  if (type === 'gif' && bytes.length >= 26 && bytes.at(-1) === 0x3b) {
    return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)]
  }
  if (type === 'jpeg') return jpegDimensions(bytes)
  if (type === 'webp') return webpDimensions(bytes)
}

export function imageMime(bytes: Buffer): ImageMime | undefined {
  if (bytes.length > maxImageBytes) return
  const type = imageType(bytes)
  const size = dimensions(type, bytes)
  if (!type || !size) return
  const [width, height] = size
  if (!width || !height || Math.max(width, height) > maxImageEdge || width * height > maxImagePixels) return
  return 'image/' + type as ImageMime
}

function canonicalPicture(encoded: unknown) {
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(maxImageBytes / 3) * 4) return
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) return
  const mime = imageMime(bytes)
  if (mime) return {bytes, mime}
}

// Accept only bounded, canonical clipboard bytes. The browser never supplies
// names, paths or MIME declarations. Exact duplicates share one attachment.
export function pictureInputs(input: unknown) {
  if (!Array.isArray(input) || !input.length || input.length > maxImageCount) return
  const unique = new Set<string>()
  let size = 0
  for (const encoded of input) {
    const picture = canonicalPicture(encoded)
    if (!picture || (size += picture.bytes.length) > maxImageBytes) return
    unique.add(encoded)
  }
  return [...unique]
}

export function decodePicture(mime: unknown, encoded: unknown): Buffer | undefined {
  const actual = canonicalPicture(encoded)
  if (actual && actual.mime === mime) return actual.bytes
}
