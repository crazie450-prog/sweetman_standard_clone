/* ===== Old Excel workbooks (.xls, BIFF8 and BIFF5) =====
 *
 * Kitchens keep recipes in workbooks saved long before .xlsx. exceljs reads only .xlsx, so an .xls used to reach the
 * model as the raw bytes of the file: names without their amounts, in no order. This reads the cells themselves:
 * an OLE compound file holds a "Workbook" (or, before Excel 97, "Book") stream of BIFF records, and only the records
 * that carry cell values are read: shared strings, labels, numbers, RK numbers, formula results. Formatting, charts
 * and macros are skipped. No dependency: the format is public ([MS-CFB], [MS-XLS]) and the part needed is small.
 */

export interface XlsSheet {
  name: string
  rows: unknown[][]
}

export class XlsUnreadable extends Error {}

const SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const END_OF_CHAIN = 0xfffffffe
const FREE = 0xffffffff
const MAX_SECTORS = 1 << 20

export const isCompoundFile = (buffer: Buffer) =>
  buffer.length >= 512 && buffer.subarray(0, 8).equals(SIGNATURE)

/* ----- [MS-CFB] compound file ----- */

function streamsOf(buffer: Buffer): Map<string, Buffer> {
  if (!isCompoundFile(buffer)) throw new XlsUnreadable('it is not an Excel 97-2003 workbook')
  const sectorSize = 1 << buffer.readUInt16LE(0x1e)
  const miniSize = 1 << buffer.readUInt16LE(0x20)
  if (sectorSize !== 512 && sectorSize !== 4096)
    throw new XlsUnreadable('its file header is damaged')
  const sector = (id: number) => {
    const start = (id + 1) * sectorSize
    if (start + sectorSize > buffer.length) throw new XlsUnreadable('the file is cut short')
    return buffer.subarray(start, start + sectorSize)
  }
  const perSector = sectorSize / 4

  const fatSectors: number[] = []
  for (let i = 0; i < 109; i++) {
    const id = buffer.readUInt32LE(0x4c + i * 4)
    if (id !== FREE && id !== END_OF_CHAIN) fatSectors.push(id)
  }
  let difat = buffer.readUInt32LE(0x44)
  for (let guard = 0; difat !== END_OF_CHAIN && difat !== FREE && guard < MAX_SECTORS; guard++) {
    const block = sector(difat)
    for (let i = 0; i < perSector - 1; i++) {
      const id = block.readUInt32LE(i * 4)
      if (id !== FREE && id !== END_OF_CHAIN) fatSectors.push(id)
    }
    difat = block.readUInt32LE((perSector - 1) * 4)
  }
  const fat: number[] = []
  for (const id of fatSectors) {
    const block = sector(id)
    for (let i = 0; i < perSector; i++) fat.push(block.readUInt32LE(i * 4))
  }

  const chain = (start: number, table: number[]): number[] => {
    const ids: number[] = []
    const seen = new Set<number>()
    for (let id = start; id !== END_OF_CHAIN && id !== FREE; id = table[id]) {
      if (id === undefined || seen.has(id) || ids.length > MAX_SECTORS)
        throw new XlsUnreadable('its sector chain is damaged')
      seen.add(id)
      ids.push(id)
    }
    return ids
  }
  const read = (start: number, size: number) =>
    Buffer.concat(chain(start, fat).map(sector)).subarray(0, size)

  const directory = Buffer.concat(chain(buffer.readUInt32LE(0x30), fat).map(sector))
  type Entry = { name: string; type: number; start: number; size: number }
  const entries: Entry[] = []
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const nameBytes = Math.min(64, directory.readUInt16LE(at + 0x40))
    const name = directory.subarray(at, at + Math.max(0, nameBytes - 2)).toString('utf16le')
    entries.push({
      name,
      type: directory[at + 0x42],
      start: directory.readUInt32LE(at + 0x74),
      size: directory.readUInt32LE(at + 0x78),
    })
  }
  const root = entries.find((e) => e.type === 5)
  if (!root) throw new XlsUnreadable('it has no root storage')
  const cutoff = buffer.readUInt32LE(0x38) || 4096

  let miniFat: number[] | null = null
  let miniStream: Buffer | null = null
  const mini = () => {
    if (!miniFat) {
      miniFat = []
      for (const id of chain(buffer.readUInt32LE(0x3c), fat)) {
        const block = sector(id)
        for (let i = 0; i < perSector; i++) miniFat.push(block.readUInt32LE(i * 4))
      }
      miniStream = read(root.start, root.size)
    }
    return { table: miniFat, data: miniStream as unknown as Buffer }
  }

  const out = new Map<string, Buffer>()
  for (const e of entries) {
    if (e.type !== 2) continue
    if (e.size < cutoff) {
      const { table, data } = mini()
      const parts = chain(e.start, table).map((id) =>
        data.subarray(id * miniSize, (id + 1) * miniSize),
      )
      out.set(e.name, Buffer.concat(parts).subarray(0, e.size))
    } else {
      out.set(e.name, read(e.start, e.size))
    }
  }
  return out
}

/* ----- [MS-XLS] BIFF records ----- */

const BOF = 0x0809
const EOF = 0x000a
const BOUNDSHEET = 0x0085
const SST = 0x00fc
const CONTINUE = 0x003c
const LABELSST = 0x00fd
const LABEL = 0x0204
const RSTRING = 0x00d6
const NUMBER = 0x0203
const RK = 0x027e
const MULRK = 0x00bd
const FORMULA = 0x0006
const STRING = 0x0207
const BOOLERR = 0x0205
const FILEPASS = 0x002f
const CODEPAGE = 0x0042

interface Rec {
  type: number
  at: number
  data: Buffer
}

function recordsOf(stream: Buffer): Rec[] {
  const out: Rec[] = []
  for (let at = 0; at + 4 <= stream.length;) {
    const type = stream.readUInt16LE(at)
    const size = stream.readUInt16LE(at + 2)
    out.push({ type, at, data: stream.subarray(at + 4, at + 4 + size) })
    at += 4 + size
  }
  return out
}

function rkValue(rk: number): number {
  const hundredths = (rk & 1) !== 0
  let value: number
  if (rk & 2) {
    value = rk >> 2
  } else {
    const bytes = Buffer.alloc(8)
    bytes.writeInt32LE(rk & 0xfffffffc, 4)
    value = bytes.readDoubleLE(0)
  }
  return hundredths ? value / 100 : value
}

const latin1 = (bytes: Buffer, codepage: number) =>
  codepage === 65001
    ? bytes.toString('utf8')
    : new TextDecoder(codepage === 1252 || !codepage ? 'windows-1252' : 'latin1').decode(bytes)

/* A Unicode string that may run on into CONTINUE records: each continuation restarts with its own width flag. */
class Cursor {
  private part = 0
  private at = 0
  constructor(private readonly parts: Buffer[]) {}

  get done() {
    return (
      this.part >= this.parts.length ||
      (this.part === this.parts.length - 1 && this.at >= this.parts[this.part].length)
    )
  }

  private here(): Buffer {
    while (this.part < this.parts.length && this.at >= this.parts[this.part].length) {
      this.part++
      this.at = 0
    }
    if (this.part >= this.parts.length) throw new XlsUnreadable('a text cell is cut short')
    return this.parts[this.part]
  }

  byte(): number {
    const b = this.here()
    return b[this.at++]
  }

  u16(): number {
    return this.byte() | (this.byte() << 8)
  }

  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0
  }

  skip(n: number) {
    for (let left = n; left > 0;) {
      const b = this.here()
      const take = Math.min(left, b.length - this.at)
      this.at += take
      left -= take
    }
  }

  /* cch characters; a continuation boundary inside the characters carries a fresh flag byte */
  chars(cch: number, wide: boolean): string {
    let text = ''
    let left = cch
    let isWide = wide
    while (left > 0) {
      const b = this.here()
      const width = isWide ? 2 : 1
      const fit = Math.min(left, Math.floor((b.length - this.at) / width))
      if (fit > 0) {
        const slice = b.subarray(this.at, this.at + fit * width)
        text += isWide ? slice.toString('utf16le') : slice.toString('latin1')
        this.at += fit * width
        left -= fit
      }
      if (left > 0) {
        // the characters run on into the next CONTINUE record, which starts with its own width flag
        this.part++
        this.at = 0
        isWide = (this.byte() & 1) === 1
      }
    }
    return text
  }

  /* XLUnicodeRichExtendedString (SST entries) */
  rich(): string {
    const cch = this.u16()
    const flags = this.byte()
    const runs = flags & 0x08 ? this.u16() : 0
    const ext = flags & 0x04 ? this.u32() : 0
    const text = this.chars(cch, (flags & 1) === 1)
    this.skip(runs * 4 + ext)
    return text
  }
}

function unicodeString(data: Buffer, at: number, biff8: boolean, codepage: number): string {
  const cch = data.readUInt16LE(at)
  if (!biff8) return latin1(data.subarray(at + 2, at + 2 + cch), codepage)
  const flags = data[at + 2]
  let start = at + 3
  if (flags & 0x08) start += 2
  if (flags & 0x04) start += 4
  return flags & 1
    ? data.subarray(start, start + cch * 2).toString('utf16le')
    : data.subarray(start, start + cch).toString('latin1')
}

function sheetName(data: Buffer, biff8: boolean, codepage: number): string {
  const cch = data[6]
  if (!biff8) return latin1(data.subarray(7, 7 + cch), codepage)
  const wide = data[7] & 1
  return wide
    ? data.subarray(8, 8 + cch * 2).toString('utf16le')
    : data.subarray(8, 8 + cch).toString('latin1')
}

const ROW_LIMIT = 65536
const COL_LIMIT = 256

export function readXls(buffer: Buffer): XlsSheet[] {
  const streams = streamsOf(buffer)
  const stream = streams.get('Workbook') ?? streams.get('Book')
  if (!stream) throw new XlsUnreadable('it holds no workbook')
  const records = recordsOf(stream)
  const firstBof = records.find((r) => r.type === BOF)
  if (!firstBof) throw new XlsUnreadable('it holds no workbook')
  const biff8 = firstBof.data.length >= 2 && firstBof.data.readUInt16LE(0) >= 0x0600
  let codepage = 1252

  const names = new Map<number, string>()
  const strings: string[] = []
  let i = 0
  for (; i < records.length; i++) {
    const r = records[i]
    if (r.type === FILEPASS) throw new XlsUnreadable('it is protected with a password')
    if (r.type === CODEPAGE && r.data.length >= 2) codepage = r.data.readUInt16LE(0)
    if (r.type === BOUNDSHEET && r.data.length >= 8) {
      const kind = r.data[5]
      if (kind === 0) names.set(r.data.readUInt32LE(0), sheetName(r.data, biff8, codepage))
    }
    if (r.type === SST && biff8) {
      const parts = [r.data]
      while (records[i + 1]?.type === CONTINUE) parts.push(records[++i].data)
      const cur = new Cursor(parts)
      cur.skip(4)
      const unique = cur.u32()
      for (let n = 0; n < unique && !cur.done; n++) strings.push(cur.rich())
    }
    if (r.type === EOF) break
  }

  const sheets: XlsSheet[] = []
  for (; i < records.length; i++) {
    const bof = records[i]
    if (bof.type !== BOF) continue
    const name = names.get(bof.at)
    const cells = new Map<number, Map<number, unknown>>()
    const put = (row: number, col: number, value: unknown) => {
      if (row >= ROW_LIMIT || col >= COL_LIMIT) return
      if (!cells.has(row)) cells.set(row, new Map())
      cells.get(row)!.set(col, value)
    }
    let pendingString: [number, number] | null = null
    for (i++; i < records.length && records[i].type !== EOF; i++) {
      const { type, data } = records[i]
      if (name === undefined) continue
      if (type === BOF) {
        // an embedded chart or other substream: skip to its own EOF
        let depth = 1
        while (depth > 0 && ++i < records.length) {
          if (records[i].type === BOF) depth++
          if (records[i].type === EOF) depth--
        }
        continue
      }
      if (data.length < 6) continue
      const row = data.readUInt16LE(0)
      const col = data.readUInt16LE(2)
      if (type === LABELSST && data.length >= 10) put(row, col, strings[data.readUInt32LE(6)] ?? '')
      else if ((type === LABEL || type === RSTRING) && data.length >= 8)
        put(row, col, unicodeString(data, 6, biff8, codepage))
      else if (type === NUMBER && data.length >= 14) put(row, col, data.readDoubleLE(6))
      else if (type === RK && data.length >= 10) put(row, col, rkValue(data.readInt32LE(6)))
      else if (type === MULRK) {
        const last = data.readUInt16LE(data.length - 2)
        for (let c = col, at = 4; c <= last && at + 6 <= data.length - 2; c++, at += 6)
          put(row, c, rkValue(data.readInt32LE(at + 2)))
      } else if (type === FORMULA && data.length >= 14) {
        if (data.readUInt16LE(12) === 0xffff) {
          const kind = data[6]
          if (kind === 0) pendingString = [row, col]
          else if (kind === 1) put(row, col, data[8] !== 0)
        } else put(row, col, data.readDoubleLE(6))
      } else if (type === STRING && pendingString) {
        put(pendingString[0], pendingString[1], unicodeString(data, 0, biff8, codepage))
        pendingString = null
      } else if (type === BOOLERR && data.length >= 8 && data[7] === 0) put(row, col, data[6] !== 0)
    }
    if (name === undefined) continue
    const rowIds = [...cells.keys()].sort((a, b) => a - b)
    const rows: unknown[][] = []
    for (const r of rowIds) {
      const line = cells.get(r)!
      const width = Math.max(...line.keys()) + 1
      rows.push(Array.from({ length: width }, (_, c) => line.get(c) ?? null))
    }
    sheets.push({ name, rows })
  }
  return sheets
}
