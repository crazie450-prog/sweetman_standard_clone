import JSZip from 'jszip'
import { Workbook } from 'exceljs'
import { assertZipWithinLimits, ZipTooLarge, ZIP_LIMITS } from './zip-limits'
import { docxToText, parseInvoiceTable } from './extraction'

const zipOf = async (files: Record<string, string | Buffer>) => {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(files)) zip.file(name, content)
  return Buffer.from(
    await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    }),
  )
}

/** Rewrites the uncompressed size every header declares, the way a crafted archive lies about itself. */
function lyingAboutSizes(buffer: Buffer): Buffer {
  const out = Buffer.from(buffer)
  for (let at = 0; at + 4 <= out.length; at++) {
    const signature = out.readUInt32LE(at)
    if (signature === 0x04034b50) out.writeUInt32LE(10, at + 22)
    if (signature === 0x02014b50) out.writeUInt32LE(10, at + 24)
  }
  return out
}

describe('zip archives inside uploaded documents', () => {
  const small = { totalBytes: 1024 * 1024, entries: 50 }

  test('a real workbook and a real Word file pass', async () => {
    const wb = new Workbook()
    wb.addWorksheet('Invoice').addRows([
      ['Item', 'Qty', 'Price'],
      ['Tomatoes', 2, 3.5],
    ])
    const xlsx = Buffer.from(await wb.xlsx.writeBuffer())
    expect(() => assertZipWithinLimits(xlsx)).not.toThrow()
    const docx = await zipOf({
      'word/document.xml': '<w:document><w:p><w:t>Hi</w:t></w:p></w:document>',
    })
    expect(() => assertZipWithinLimits(docx)).not.toThrow()
  })

  test('an archive that unpacks past the limit is refused, even when its headers claim it is small', async () => {
    const bomb = await zipOf({ 'word/document.xml': Buffer.alloc(2 * 1024 * 1024, 0x41) })
    expect(bomb.length).toBeLessThan(20 * 1024)
    expect(() => assertZipWithinLimits(bomb, small)).toThrow(ZipTooLarge)
    expect(() => assertZipWithinLimits(lyingAboutSizes(bomb), small)).toThrow(
      /unpacks to more than/,
    )
  })

  test('the limit counts every part together', async () => {
    const parts = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`xl/part${i}.xml`, Buffer.alloc(300 * 1024, 0x42)]),
    )
    const archive = await zipOf(parts)
    expect(() => assertZipWithinLimits(archive, small)).toThrow(ZipTooLarge)
  })

  test('an archive with too many parts is refused', async () => {
    const parts = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`p${i}.xml`, 'x']))
    const archive = await zipOf(parts)
    expect(() => assertZipWithinLimits(archive, small)).toThrow(/more than 50 parts/)
  })

  test('what is not a zip is left to the reader', () => {
    expect(() => assertZipWithinLimits(Buffer.from('Item,Qty\nTomatoes,2\n'))).not.toThrow()
    expect(() =>
      assertZipWithinLimits(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])),
    ).not.toThrow()
  })

  test('a bomb uploaded as .xlsx or .docx is refused as unreadable, before the reader inflates it', async () => {
    const huge = ZIP_LIMITS.totalBytes + 1024 * 1024
    // One part of zeros a little past the limit: about 260 KB on disk.
    const bomb = await zipOf({ 'xl/worksheets/sheet1.xml': Buffer.alloc(huge, 0) })
    await expect(
      parseInvoiceTable({
        buffer: bomb,
        fileName: 'invoice.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        type: 'invoice',
      }),
    ).rejects.toThrow(/Could not read invoice\.xlsx: it unpacks to more than 256 MB/)
    await expect(
      docxToText({
        buffer: bomb,
        fileName: 'recipe.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        type: 'recipe',
      }),
    ).rejects.toThrow(/Could not read recipe\.docx: it unpacks to more than 256 MB/)
  }, 60_000)
})
