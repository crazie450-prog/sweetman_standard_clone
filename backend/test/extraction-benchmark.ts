import 'dotenv/config'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractorChoice } from '../src/config/integrations'
import {
  StubExtractor,
  GeminiExtractor,
  ClaudeExtractor,
  NotThisType,
  type DocumentExtractor,
  type ExtractInput,
  type InvoicePayload,
  type RecipePayload,
} from '../src/modules/documents/extraction'
import {
  nestSubRecipes,
  readExtracted,
  withUnitCodes,
} from '../src/modules/documents/payload.schema'
import {
  scoreExtraction,
  scoreRecipeFile,
  accuracy,
  precision,
  inventionRate,
  shown,
  type FieldScore,
} from '../src/modules/documents/extraction-score'
import { FIXTURES } from './extraction-fixtures'
import { configWith } from './config'

function buildExtractor(): { mode: string; extractor: DocumentExtractor } {
  const config = configWith()
  const mode = extractorChoice(config)
  const gemini = config.get('GEMINI_API_KEY', { infer: true })
  const claude = config.get('ANTHROPIC_API_KEY', { infer: true })
  if (mode === 'gemini' && gemini) {
    return {
      mode,
      extractor: new GeminiExtractor({
        apiKey: gemini,
        model: config.getOrThrow('GEMINI_MODEL', { infer: true }),
      }),
    }
  }
  if (mode === 'claude' && claude) {
    return {
      mode,
      extractor: new ClaudeExtractor({
        apiKey: claude,
        model: config.getOrThrow('ANTHROPIC_MODEL', { infer: true }),
        effort: config.getOrThrow('ANTHROPIC_EFFORT', { infer: true }),
      }),
    }
  }
  return { mode: 'stub', extractor: new StubExtractor() }
}

const CARDS = process.env.BENCHMARK_CARDS ?? join(__dirname, 'fixtures', 'recipe-cards')
const INVOICES = process.env.BENCHMARK_INVOICES ?? join(__dirname, 'fixtures', 'invoice-cards')
const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  jpeg: 'image/jpeg',
}

type Expected = { notThisType?: true; recipes?: RecipePayload[] }
type ExpectedInvoice = { notThisType?: true; invoice?: InvoicePayload }

function add(into: FieldScore, from: FieldScore) {
  into.total += from.total
  into.correct += from.correct
  into.returned += from.returned
  into.invented += from.invented
}

async function readCard(extractor: DocumentExtractor, input: ExtractInput) {
  try {
    const results = await extractor.extract(input)
    const read = results
      .filter((r) => !r.refused)
      .map((r) => withUnitCodes(readExtracted(r.payload, 'recipe')) as RecipePayload)
    return { recipes: nestSubRecipes(read), refused: false }
  } catch (e) {
    if (e instanceof NotThisType) return { recipes: [], refused: true }
    throw e
  }
}

async function cards(extractor: DocumentExtractor, totals: FieldScore) {
  const files = readdirSync(CARDS)
    .filter((f) => !f.endsWith('.expected.json'))
    .sort()
  console.log(`\n  recipe cards (${files.length}):`)
  for (const file of files) {
    const expected = JSON.parse(
      readFileSync(join(CARDS, `${file}.expected.json`), 'utf8'),
    ) as Expected
    const input: ExtractInput = {
      type: 'recipe',
      fileName: file,
      mimeType: MIME[file.split('.').pop()!.toLowerCase()],
      buffer: readFileSync(join(CARDS, file)),
    }
    try {
      const { recipes, refused } = await readCard(extractor, input)
      const keep = process.env.BENCHMARK_READINGS
      if (keep) {
        mkdirSync(keep, { recursive: true })
        writeFileSync(join(keep, `${file}.json`), JSON.stringify({ refused, recipes }, null, 2))
      }
      const score: FieldScore = expected.notThisType
        ? { total: 1, correct: refused ? 1 : 0, returned: 0, invented: 0 }
        : scoreRecipeFile(expected.recipes ?? [], recipes)
      if (expected.notThisType) {
        const lines = recipes.reduce(
          (n, r) =>
            n + r.items.length + (r.subRecipes ?? []).reduce((m, s) => m + s.items.length, 0),
          0,
        )
        score.returned += lines
        score.invented += lines
      }
      add(totals, score)
      console.log(
        `  ${shown(accuracy(score)).padStart(6)}  ${file}  (${score.correct}/${score.total} fields, ${score.invented}/${score.returned} lines invented)`,
      )
    } catch (err) {
      const missed = expected.notThisType
        ? { total: 1 }
        : scoreRecipeFile(expected.recipes ?? [], [])
      totals.total += missed.total
      console.log(`    0.0%  ${file}  (0/${missed.total})  — ${(err as Error).message}`)
    }
  }
}

async function readInvoice(extractor: DocumentExtractor, input: ExtractInput) {
  try {
    const results = await extractor.extract(input)
    const first = results.find((r) => !r.refused)
    const invoice = first
      ? (withUnitCodes(readExtracted(first.payload, 'invoice')) as InvoicePayload)
      : undefined
    return { invoice, refused: false }
  } catch (e) {
    if (e instanceof NotThisType) return { invoice: undefined, refused: true }
    throw e
  }
}

async function invoices(extractor: DocumentExtractor, totals: FieldScore) {
  const files = readdirSync(INVOICES)
    .filter((f) => !f.endsWith('.expected.json'))
    .sort()
  console.log(`\n  invoice cards (${files.length}):`)
  for (const file of files) {
    const expected = JSON.parse(
      readFileSync(join(INVOICES, `${file}.expected.json`), 'utf8'),
    ) as ExpectedInvoice
    const input: ExtractInput = {
      type: 'invoice',
      fileName: file,
      mimeType: MIME[file.split('.').pop()!.toLowerCase()],
      buffer: readFileSync(join(INVOICES, file)),
    }
    try {
      const { invoice, refused } = await readInvoice(extractor, input)
      const keep = process.env.BENCHMARK_READINGS
      if (keep) {
        mkdirSync(keep, { recursive: true })
        writeFileSync(join(keep, `${file}.json`), JSON.stringify({ refused, invoice }, null, 2))
      }
      const score: FieldScore = expected.notThisType
        ? { total: 1, correct: refused ? 1 : 0, returned: 0, invented: 0 }
        : scoreExtraction(expected.invoice!, invoice)
      if (expected.notThisType && invoice) {
        score.returned += invoice.items.length
        score.invented += invoice.items.length
      }
      add(totals, score)
      console.log(
        `  ${shown(accuracy(score)).padStart(6)}  ${file}  (${score.correct}/${score.total} fields, ${score.invented}/${score.returned} lines invented)`,
      )
    } catch (err) {
      const missed = expected.notThisType
        ? { total: 1 }
        : scoreExtraction(expected.invoice!, undefined)
      totals.total += missed.total
      console.log(`    0.0%  ${file}  (0/${missed.total})  — ${(err as Error).message}`)
    }
  }
}

async function main() {
  const { mode, extractor } = buildExtractor()
  console.log(`\nExtraction benchmark — extractor: ${mode}\n`)

  const totals: FieldScore = { total: 0, correct: 0, returned: 0, invented: 0 }
  const onlyCards = process.argv.includes('cards')
  const onlyInvoices = process.argv.includes('invoices')
  for (const fx of onlyCards || onlyInvoices ? [] : FIXTURES) {
    try {
      const results = await extractor.extract(fx.input)
      const score = scoreExtraction(fx.expected, results[0]?.payload)
      totals.total += score.total
      totals.correct += score.correct
      totals.returned += score.returned
      totals.invented += score.invented
      console.log(
        `  ${shown(accuracy(score)).padStart(6)}  ${fx.name}  (${score.correct}/${score.total} fields, ${score.invented}/${score.returned} lines invented)`,
      )
    } catch (err) {
      const missed = scoreExtraction(fx.expected, undefined)
      totals.total += missed.total
      console.log(`    0.0%  ${fx.name}  (0/${missed.total})  — ${(err as Error).message}`)
    }
  }

  if (onlyInvoices) await invoices(extractor, totals)
  else await cards(extractor, totals)

  console.log(
    `\n  overall: recall ${shown(accuracy(totals))} (${totals.correct}/${totals.total} fields), precision ${shown(precision(totals))}, invented ${shown(inventionRate(totals))} (${totals.invented}/${totals.returned} lines)\n`,
  )
}

void main()
