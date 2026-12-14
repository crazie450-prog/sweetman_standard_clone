import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import sharp from 'sharp'
import { pdfOf } from '../../../test/pdf-fixture'
import { pdfPhotos, type Run } from './pdf-photos'

const jpeg = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 } } })
    .jpeg()
    .toBuffer()

type Listed = {
  num: number
  type: string
  width: number
  height: number
  ext?: string
  data?: Buffer
}

const poppler = (images: Listed[], text = '') => {
  const dirs: string[] = []
  const run: Run = async (command, args) => {
    if (command === 'pdfimages' && args[0] === '-list') {
      dirs.push(dirname(args[1]))
      return [
        'page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio',
        '--------------------------------------------------------------------------------------------',
        ...images.map(
          (i) =>
            `   1 ${String(i.num).padStart(5)} ${i.type.padEnd(7)} ${i.width} ${i.height}  rgb     3   8  jpeg   no   ${i.num + 4}  0    72    72 10.0K 1.0%`,
        ),
      ].join('\n')
    }
    if (command === 'pdfimages') {
      for (const i of images)
        if (i.ext && i.data)
          await writeFile(
            `${args[args.length - 1]}-${String(i.num).padStart(3, '0')}.${i.ext}`,
            i.data,
          )
      return ''
    }
    if (command === 'pdftotext') {
      await writeFile(args[2], text)
      return ''
    }
    throw new Error(`unexpected ${command}`)
  }
  return { run, dirs }
}

describe('pdfPhotos', () => {
  it('takes a photo out of the PDF with the bytes it was stored in, and cleans up after itself', async () => {
    const photo = await jpeg(1200, 900)
    const { run, dirs } = poppler([
      { num: 0, type: 'image', width: 1200, height: 900, ext: 'jpg', data: photo },
    ])
    const read = await pdfPhotos(Buffer.from('%PDF'), run, () => {})
    expect(read).toEqual({ text: false, photos: [{ mimeType: 'image/jpeg', data: photo }] })
    expect(read?.photos[0].data.equals(photo)).toBe(true)
    expect(dirs).toHaveLength(1)
    expect(existsSync(dirs[0])).toBe(false)
  })

  it('says the PDF has text when the page carries any', async () => {
    const { run } = poppler([], 'Butter 4 kg 38.00\n')
    expect(await pdfPhotos(Buffer.from('%PDF'), run, () => {})).toEqual({ text: true, photos: [] })
  })

  it('leaves out a picture under 200 pixels on a side, a mask, a format no model reads and a picture already taken', async () => {
    const big = await jpeg(1200, 900)
    const narrow = await jpeg(150, 900)
    const { run } = poppler([
      { num: 0, type: 'image', width: 150, height: 900, ext: 'jpg', data: narrow },
      { num: 1, type: 'smask', width: 1200, height: 900, ext: 'png', data: Buffer.from('mask') },
      { num: 2, type: 'image', width: 1200, height: 900, ext: 'jp2', data: Buffer.from('jp2') },
      { num: 3, type: 'image', width: 1200, height: 900, ext: 'jpg', data: big },
      { num: 4, type: 'image', width: 1200, height: 900, ext: 'jpg', data: big },
      { num: 5, type: 'image', width: 800, height: 600, ext: 'png', data: Buffer.from('png') },
    ])
    expect((await pdfPhotos(Buffer.from('%PDF'), run, () => {}))?.photos).toEqual([
      { mimeType: 'image/jpeg', data: big },
      { mimeType: 'image/png', data: Buffer.from('png') },
    ])
  })

  it('asks pdfimages for JPEG as stored and every other encoding as PNG, so a scanned page beside a logo is not lost', async () => {
    const logo = await jpeg(300, 300)
    const page = await sharp({
      create: { width: 1700, height: 2200, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer()
    const { run } = poppler([
      { num: 0, type: 'image', width: 300, height: 300, ext: 'jpg', data: logo },
      { num: 1, type: 'image', width: 1700, height: 2200, ext: 'png', data: page },
    ])
    const calls: string[][] = []
    const spy: Run = (command, args) => {
      calls.push([command, ...args])
      return run(command, args)
    }
    expect((await pdfPhotos(Buffer.from('%PDF'), spy, () => {}))?.photos).toEqual([
      { mimeType: 'image/jpeg', data: logo },
      { mimeType: 'image/png', data: page },
    ])
    expect(calls[1].slice(0, 3)).toEqual(['pdfimages', '-png', '-j'])
  })

  it('warns once and reads nothing when pdfimages is not installed', async () => {
    const warn = jest.fn()
    const missing: Run = async () => {
      throw Object.assign(new Error('spawn pdfimages ENOENT'), { code: 'ENOENT' })
    }
    expect(await pdfPhotos(Buffer.from('%PDF'), missing, warn)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(
      'pdfimages is not installed (poppler-utils), so the PDF is sent whole',
    )
  })

  it('warns once and reads nothing when poppler cannot read the file', async () => {
    const warn = jest.fn()
    const broken: Run = async () => {
      throw Object.assign(new Error('Command failed: Syntax Error: Couldn’t read xref table'), {
        code: 1,
      })
    }
    expect(await pdfPhotos(Buffer.from('not a pdf'), broken, warn)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/^the photos in the PDF could not be read/)
  })

  const withPoppler = spawnSync('pdfimages', ['-v']).error ? it.skip : it

  withPoppler(
    'reads a real PDF: the embedded JPEG byte for byte, and whether the page has text',
    async () => {
      const photo = await jpeg(1200, 900)
      const scan = { jpeg: photo, width: 1200, height: 900 }
      expect(await pdfPhotos(pdfOf({ photo: scan }), undefined, () => {})).toEqual({
        text: false,
        photos: [{ mimeType: 'image/jpeg', data: photo }],
      })
      expect(await pdfPhotos(pdfOf({ text: 'Butter 4 kg 38.00' }), undefined, () => {})).toEqual({
        text: true,
        photos: [],
      })
      expect(
        await pdfPhotos(pdfOf({ text: 'Butter 4 kg 38.00', photo: scan }), undefined, () => {}),
      ).toEqual({ text: true, photos: [{ mimeType: 'image/jpeg', data: photo }] })
    },
  )
})
