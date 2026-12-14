import { isCompoundFile, readXls, XlsUnreadable } from './xls'

/* A minimal Excel 97 workbook, written byte by byte from [MS-CFB] and [MS-XLS], so the reader is tested on the
 * format itself and no customer file is kept in the repository. */

const record = (type: number, data: Buffer) => {
  const head = Buffer.alloc(4)
  head.writeUInt16LE(type, 0)
  head.writeUInt16LE(data.length, 2)
  return Buffer.concat([head, data])
}
const u16 = (...values: number[]) => {
  const b = Buffer.alloc(values.length * 2)
  values.forEach((v, i) => b.writeUInt16LE(v, i * 2))
  return b
}
const u32 = (v: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(v, 0)
  return b
}
const bof = (kind: number) => record(0x0809, Buffer.concat([u16(0x0600, kind), Buffer.alloc(12)]))
const eof = () => record(0x000a, Buffer.alloc(0))
const sstString = (text: string) =>
  Buffer.concat([u16(text.length), Buffer.from([0]), Buffer.from(text, 'latin1')])
const number = (row: number, col: number, value: number) => {
  const b = Buffer.alloc(8)
  b.writeDoubleLE(value, 0)
  return record(0x0203, Buffer.concat([u16(row, col, 0), b]))
}
const rk = (row: number, col: number, integer: number) =>
  record(0x027e, Buffer.concat([u16(row, col, 0), u32(((integer << 2) | 2) >>> 0)]))
const labelSst = (row: number, col: number, index: number) =>
  record(0x00fd, Buffer.concat([u16(row, col, 0), u32(index)]))
const formulaText = (row: number, col: number, text: string) => [
  record(
    0x0006,
    Buffer.concat([u16(row, col, 0), Buffer.from([0, 0, 0, 0, 0, 0, 0xff, 0xff]), Buffer.alloc(6)]),
  ),
  record(0x0207, Buffer.concat([u16(text.length), Buffer.from([1]), Buffer.from(text, 'utf16le')])),
]

function workbookStream(
  sheets: { name: string; cells: Buffer[] }[],
  strings: string[],
  protectedFile = false,
): Buffer {
  const sst = record(
    0x00fc,
    Buffer.concat([u32(strings.length), u32(strings.length), ...strings.map(sstString)]),
  )
  const bound = (name: string, offset: number) =>
    record(
      0x0085,
      Buffer.concat([
        u32(offset),
        Buffer.from([0, 0, name.length, 0]),
        Buffer.from(name, 'latin1'),
      ]),
    )
  const globalsWith = (offsets: number[]) =>
    Buffer.concat([
      bof(0x0005),
      ...(protectedFile ? [record(0x002f, Buffer.alloc(6))] : []),
      ...sheets.map((s, i) => bound(s.name, offsets[i])),
      sst,
      eof(),
    ])
  const bodies = sheets.map((s) => Buffer.concat([bof(0x0010), ...s.cells, eof()]))
  let offsets = sheets.map(() => 0)
  const globalsLength = globalsWith(offsets).length
  let at = globalsLength
  offsets = bodies.map((b) => {
    const here = at
    at += b.length
    return here
  })
  return Buffer.concat([globalsWith(offsets), ...bodies])
}

function compoundFile(streamName: string, stream: Buffer): Buffer {
  const S = 512
  const padded = Buffer.concat([
    stream,
    Buffer.alloc(Math.max(4096, Math.ceil(stream.length / S) * S) - stream.length),
  ])
  const streamSectors = padded.length / S
  // sector 0: FAT, sector 1: directory, sectors 2..: the stream
  const fat = Buffer.alloc(S, 0xff)
  fat.writeUInt32LE(0xfffffffd, 0)
  fat.writeUInt32LE(0xfffffffe, 4)
  for (let i = 0; i < streamSectors; i++)
    fat.writeUInt32LE(i === streamSectors - 1 ? 0xfffffffe : 3 + i, (2 + i) * 4)
  const entry = (name: string, type: number, start: number, size: number) => {
    const e = Buffer.alloc(128)
    e.write(name, 0, 'utf16le')
    e.writeUInt16LE((name.length + 1) * 2, 0x40)
    e[0x42] = type
    e.writeUInt32LE(0xffffffff, 0x44)
    e.writeUInt32LE(0xffffffff, 0x48)
    e.writeUInt32LE(type === 5 ? 1 : 0xffffffff, 0x4c)
    e.writeUInt32LE(start, 0x74)
    e.writeUInt32LE(size, 0x78)
    return e
  }
  const directory = Buffer.concat([
    entry('Root Entry', 5, 0xfffffffe, 0),
    entry(streamName, 2, 2, padded.length),
    Buffer.alloc(256),
  ])
  const header = Buffer.alloc(S)
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0)
  header.writeUInt16LE(0x003e, 0x18)
  header.writeUInt16LE(0x0003, 0x1a)
  header.writeUInt16LE(0xfffe, 0x1c)
  header.writeUInt16LE(9, 0x1e)
  header.writeUInt16LE(6, 0x20)
  header.writeUInt32LE(1, 0x2c)
  header.writeUInt32LE(1, 0x30)
  header.writeUInt32LE(4096, 0x38)
  header.writeUInt32LE(0xfffffffe, 0x3c)
  header.writeUInt32LE(0xfffffffe, 0x44)
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i === 0 ? 0 : 0xffffffff, 0x4c + i * 4)
  return Buffer.concat([header, fat, directory, padded])
}

describe('reading an Excel 97-2003 workbook', () => {
  const strings = ['qty.', 'product', 'egg yolks', '3 1/2 c', 'lemon juice', 'Summer']
  const book = compoundFile(
    'Workbook',
    workbookStream(
      [
        {
          name: 'Caesar',
          cells: [
            labelSst(0, 0, 0),
            labelSst(0, 1, 1),
            rk(1, 0, 4),
            labelSst(1, 1, 2),
            labelSst(2, 0, 3),
            labelSst(2, 1, 4),
            number(4, 2, 224.5),
          ],
        },
        { name: 'Notes', cells: formulaText(0, 0, 'Season: Sommer') },
      ],
      strings,
    ),
  )

  it('reads the cells of every sheet in place: shared strings, numbers and the text a formula shows', () => {
    expect(isCompoundFile(book)).toBe(true)
    expect(readXls(book)).toEqual([
      {
        name: 'Caesar',
        rows: [
          ['qty.', 'product'],
          [4, 'egg yolks'],
          ['3 1/2 c', 'lemon juice'],
          [null, null, 224.5],
        ],
      },
      { name: 'Notes', rows: [['Season: Sommer']] },
    ])
  })

  it('refuses a file that is not a workbook, or one protected with a password, with the reason', () => {
    expect(() => readXls(Buffer.from('<html><table></table></html>'))).toThrow(XlsUnreadable)
    const locked = compoundFile('Workbook', workbookStream([{ name: 'S', cells: [] }], [], true))
    expect(() => readXls(locked)).toThrow('it is protected with a password')
    const empty = compoundFile('Other', Buffer.from('x'))
    expect(() => readXls(empty)).toThrow('it holds no workbook')
  })
})
