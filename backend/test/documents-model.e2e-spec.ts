import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import sharp from 'sharp'
import { AppModule } from '../src/app.module'
import { configureApp } from '../src/app-setup'
import { PrismaService } from '../src/prisma/prisma.service'
import {
  DOCUMENT_EXTRACTOR,
  GeminiExtractor,
  PROMPT_VERSION,
} from '../src/modules/documents/extraction'

jest.setTimeout(60000)

describe('Documents read by a model that answers through a stand-in fetch (e2e)', () => {
  let app: INestApplication
  let http: ReturnType<INestApplication['getHttpServer']>
  let prisma: PrismaService
  let owner = ''
  let locationId = ''
  let png: Buffer = Buffer.alloc(0)
  let answer: unknown = {}
  const made: string[] = []

  const fake = (async () =>
    new Response(JSON.stringify(answer), { status: 200 })) as unknown as typeof fetch

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DOCUMENT_EXTRACTOR)
      .useValue(new GeminiExtractor({ apiKey: 'k', model: 'gemini-3.8-flash', fetch: fake }))
      .compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.init()
    http = app.getHttpServer()
    prisma = app.get(PrismaService)
    const res = await request(http)
      .post('/api/auth/login')
      .send({ email: 'owner@goldenfork.com', password: 'Nexus_dev1' })
      .expect(200)
    owner = (res.headers['set-cookie'] as unknown as string[])
      .map((c) => c.split(';')[0])
      .join('; ')
    locationId = (
      await prisma.system.location.findFirstOrThrow({ where: { name: 'Golden Fork — Downtown' } })
    ).id
    png = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .png()
      .toBuffer()
  })

  afterAll(async () => {
    const fileKeys = (
      await prisma.system.document.findMany({
        where: { id: { in: made } },
        select: { fileKey: true },
      })
    ).map((d) => d.fileKey)
    await prisma.system.document.deleteMany({ where: { fileKey: { in: fileKeys } } })
    await app.close()
  })

  const uploaded = async (type: string, fileName: string) => {
    const res = await request(http)
      .post('/api/documents')
      .set('Cookie', owner)
      .set('X-Location-Id', locationId)
      .field('type', type)
      .attach('file', png, { filename: fileName, contentType: 'image/png' })
      .expect(201)
    const id = (res.body as { id: string }).id
    made.push(id)
    return id
  }

  const settled = async (id: string) => {
    for (let i = 0; i < 80; i++) {
      const doc = await prisma.system.document.findUniqueOrThrow({ where: { id } })
      if (doc.status !== 'queued' && doc.status !== 'processing') return doc
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error(`document ${id} was never read`)
  }

  test('a file the model says is not an invoice fails with that reason on the document row', async () => {
    answer = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({ documentKind: 'recipe', invoices: [] }),
              },
            ],
          },
        },
      ],
    }
    const doc = await settled(await uploaded('invoice', 'soup.png'))
    expect(doc.status).toBe('failed')
    expect(doc.error).toBe('This file is not an invoice: it reads as a recipe')
  })

  test('a model reading records the model, the prompt version and the tokens on every document it found', async () => {
    const stamp = Date.now()
    const invoice = (number: string) => ({
      vendorText: 'Dairy Direct',
      invoiceNumberText: number,
      invoiceDateText: null,
      rows: [
        {
          evidence: 'Unsalted Butter 4 kg 9.50 38.00',
          kind: 'item',
          itemCodeText: null,
          descriptionText: 'Unsalted Butter',
          qtyOrderedText: null,
          qtyShippedText: '4',
          unitText: 'kg',
          packText: null,
          unitPriceText: '9.50',
          priceUnitText: null,
          weightText: null,
          extendedPriceText: '38.00',
          legibility: 'clear',
        },
      ],
      subtotalText: null,
      taxText: null,
      otherChargesText: null,
      totalText: '38.00',
    })
    answer = {
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  documentKind: 'invoice',
                  invoices: [invoice(`TOK-A-${stamp}`), invoice(`TOK-B-${stamp}`)],
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 250, thoughtsTokenCount: 50 },
    }
    const doc = await settled(await uploaded('invoice', 'two.png'))
    expect(doc.status).toBe('requires_review')
    const rows = await prisma.system.extraction.findMany({
      where: { document: { fileKey: doc.fileKey } },
    })
    expect(rows).toHaveLength(2)
    for (const row of rows)
      expect(row).toMatchObject({
        model: 'gemini-3.8-flash',
        promptVersion: PROMPT_VERSION,
        inputTokens: 1200,
        outputTokens: 300,
      })
  })
})
