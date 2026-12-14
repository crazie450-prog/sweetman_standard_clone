import { Logger } from '@nestjs/common'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

/* ===== Photos a PDF holds ===== */

export interface Photo {
  mimeType: 'image/jpeg' | 'image/png'
  data: Buffer
}

export interface PdfContent {
  text: boolean
  photos: Photo[]
}

export type PdfReader = (buffer: Buffer) => Promise<PdfContent | null>

export type Run = (command: string, args: string[]) => Promise<string>

export const MIN_PHOTO_SIDE = 200
const TOOL_TIMEOUT_MS = 60_000

const MIME: Record<string, Photo['mimeType']> = { jpg: 'image/jpeg', png: 'image/png' }

const exec = promisify(execFile)

const poppler: Run = async (command, args) =>
  (await exec(command, args, { timeout: TOOL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 })).stdout

interface Listed {
  num: number
  type: string
  width: number
  height: number
}

function listed(listing: string): Listed[] {
  return listing
    .split('\n')
    .slice(2)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 5 && /^\d+$/.test(cols[1]))
    .map(([, num, type, width, height]) => ({
      num: Number(num),
      type,
      width: Number(width),
      height: Number(height),
    }))
}

const logger = new Logger('PdfPhotos')

export async function pdfPhotos(
  buffer: Buffer,
  run: Run = poppler,
  warn: (message: string) => void = (message) => logger.warn(message),
): Promise<PdfContent | null> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-pdf-'))
  try {
    const file = join(dir, 'in.pdf')
    await writeFile(file, buffer)
    const images = listed(await run('pdfimages', ['-list', file]))
    await run('pdfimages', ['-png', '-j', file, join(dir, 'photo')])
    await run('pdftotext', ['-q', file, join(dir, 'text.txt')])
    const text = /\S/.test(await readFile(join(dir, 'text.txt'), 'utf8').catch(() => ''))
    const written = (await readdir(dir))
      .map((name) => /^photo-(\d+)\.(jpg|png)$/.exec(name))
      .filter((found): found is RegExpExecArray => found !== null)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
    const photos: Photo[] = []
    for (const [name, num, ext] of written) {
      const image = images.find((i) => i.num === Number(num))
      if (!image || image.type !== 'image') continue
      if (image.width < MIN_PHOTO_SIDE || image.height < MIN_PHOTO_SIDE) continue
      const data = await readFile(join(dir, name))
      if (photos.some((photo) => photo.data.equals(data))) continue
      photos.push({ mimeType: MIME[ext], data })
    }
    return { text, photos }
  } catch (e) {
    const error = e as NodeJS.ErrnoException
    warn(
      error.code === 'ENOENT'
        ? 'pdfimages is not installed (poppler-utils), so the PDF is sent whole'
        : `the photos in the PDF could not be read, so it is sent whole: ${error.message}`,
    )
    return null
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/* ===== The text a PDF prints, laid out as on the page ===== */

export async function pdfLines(pdf: Buffer, run: Run = poppler): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-pdf-text-'))
  try {
    const file = join(dir, 'in.pdf')
    await writeFile(file, pdf)
    await run('pdftotext', ['-q', '-layout', file, join(dir, 'text.txt')])
    const text = await readFile(join(dir, 'text.txt'), 'utf8')
    return /\S/.test(text) ? text.replace(/\f/g, '\n') : null
  } catch {
    return null
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
