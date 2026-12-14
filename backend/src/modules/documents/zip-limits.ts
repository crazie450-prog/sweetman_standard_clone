import { inflateRawSync } from 'node:zlib'

/**
 * An .xlsx or .docx is a zip archive. Fifteen megabytes of upload can inflate to many gigabytes, and the
 * libraries that read them (exceljs, JSZip) inflate every part in memory, so one crafted file would take the
 * API process down — and the queue retries it. Before either library sees an archive, every part is inflated
 * here once with a ceiling: zlib stops at the remaining budget instead of trusting the sizes the archive
 * declares about itself. A real workbook or Word file stays far below these limits.
 */
export const ZIP_LIMITS = {
  /** Uncompressed bytes of all parts together. */
  totalBytes: 256 * 1024 * 1024,
  /** Parts in one archive. */
  entries: 10_000,
}

export class ZipTooLarge extends Error {}

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_OF_DIRECTORY = 0x06054b50
const ZIP64_END_LOCATOR = 0x07064b50
const ZIP64_END = 0x06064b50
const STORED = 0
const DEFLATED = 8

export function isZip(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === LOCAL_HEADER
}

function endOfDirectory(buffer: Buffer): number {
  // The record sits in the last 22 bytes plus a comment of at most 64 KB.
  const lowest = Math.max(0, buffer.length - 22 - 0xffff)
  for (let at = buffer.length - 22; at >= lowest; at--) {
    if (buffer.readUInt32LE(at) === END_OF_DIRECTORY) return at
  }
  return -1
}

interface Directory {
  entries: number
  offset: number
}

function directoryOf(buffer: Buffer): Directory | null {
  const end = endOfDirectory(buffer)
  if (end < 0) return null
  let entries = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  const locator = end - 20
  if (
    (entries === 0xffff || offset === 0xffffffff) &&
    locator >= 0 &&
    buffer.readUInt32LE(locator) === ZIP64_END_LOCATOR
  ) {
    const zip64 = Number(buffer.readBigUInt64LE(locator + 8))
    if (zip64 + 56 > buffer.length || buffer.readUInt32LE(zip64) !== ZIP64_END) return null
    entries = Number(buffer.readBigUInt64LE(zip64 + 32))
    offset = Number(buffer.readBigUInt64LE(zip64 + 48))
  }
  return { entries, offset }
}

/** Sizes and offset of one part; a value of 0xffffffff is carried in the zip64 extra field. */
function zip64Values(
  extra: Buffer,
  wanted: { uncompressed: boolean; compressed: boolean; offset: boolean },
) {
  const values: { uncompressed?: number; compressed?: number; offset?: number } = {}
  for (let at = 0; at + 4 <= extra.length;) {
    const id = extra.readUInt16LE(at)
    const size = extra.readUInt16LE(at + 2)
    if (id === 0x0001) {
      let field = at + 4
      for (const key of ['uncompressed', 'compressed', 'offset'] as const) {
        if (!wanted[key]) continue
        if (field + 8 > at + 4 + size) break
        values[key] = Number(extra.readBigUInt64LE(field))
        field += 8
      }
      return values
    }
    at += 4 + size
  }
  return values
}

/**
 * Throws ZipTooLarge when the archive has more parts, or inflates to more bytes, than ZIP_LIMITS allows.
 * Anything that is not a well-formed zip is left alone: the library that reads it reports that itself.
 */
export function assertZipWithinLimits(buffer: Buffer, limits = ZIP_LIMITS): void {
  if (!isZip(buffer)) return
  const directory = directoryOf(buffer)
  if (!directory) return
  if (directory.entries > limits.entries) {
    throw new ZipTooLarge(`the archive has more than ${limits.entries} parts`)
  }

  let budget = limits.totalBytes
  let at = directory.offset
  for (let n = 0; n < directory.entries; n++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL_HEADER) return
    const method = buffer.readUInt16LE(at + 10)
    let compressed = buffer.readUInt32LE(at + 20)
    const nameLength = buffer.readUInt16LE(at + 28)
    const extraLength = buffer.readUInt16LE(at + 30)
    const commentLength = buffer.readUInt16LE(at + 32)
    let local = buffer.readUInt32LE(at + 42)
    const uncompressed = buffer.readUInt32LE(at + 24)
    const extra = buffer.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength)
    const wide = zip64Values(extra, {
      uncompressed: uncompressed === 0xffffffff,
      compressed: compressed === 0xffffffff,
      offset: local === 0xffffffff,
    })
    compressed = wide.compressed ?? compressed
    local = wide.offset ?? local
    at += 46 + nameLength + extraLength + commentLength

    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== LOCAL_HEADER) return
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
    const data = buffer.subarray(start, Math.min(buffer.length, start + compressed))

    let inflated: number
    if (method === STORED) {
      inflated = data.length
    } else if (method === DEFLATED) {
      try {
        inflated = inflateRawSync(data, { maxOutputLength: budget + 1 }).length
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') inflated = budget + 1
        else continue // a damaged part: the reading library reports it in its own words
      }
    } else {
      continue // a method the reading library does not know either
    }
    budget -= inflated
    if (budget < 0) {
      throw new ZipTooLarge(
        `it unpacks to more than ${Math.round(limits.totalBytes / 1024 / 1024)} MB`,
      )
    }
  }
}
