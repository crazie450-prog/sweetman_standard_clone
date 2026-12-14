import { invoiceUnit } from './invoice-units'
import {
  amountsPrinted,
  costable,
  flat,
  holdsSeveral,
  inBase,
  lineCheck,
  nameInSource,
  parseAmount,
  printedSum,
  REASON,
  unitCode,
  unitOutOfName,
  type TranscribedLine,
} from './line-checks'

/* ===== Reading recipes and invoices as a transcriber =====
 *
 * The model copies what is printed: names, amounts and units as text, never a number it worked out. For a file the
 * application can read as text (Word, workbooks, a PDF with a text layer) every printed line is numbered and the model
 * answers with the numbers of the lines it read, so each entry is tied to its printed line exactly. A photo, a scan or
 * a PDF that only holds photos is read from the image, and the model copies each printed line beside the entry.
 * Code (line-checks.ts) turns the text into quantities and checks every entry against its printed line; an entry
 * that fails a check carries the reason in `check`, which the review screen shows on the line.
 */

export type Piece =
  { kind: 'text'; text: string } | { kind: 'file' | 'photo'; mimeType: string; data: Buffer }

export interface Answer {
  parsed: unknown
  inputTokens: number
  outputTokens: number
}

/* One model call: instructions, the document pieces, the JSON schema (Gemini dialect), how hard to think. */
export type Ask = (
  system: string,
  pieces: Piece[],
  schema: object,
  thinking: 'low',
) => Promise<Answer>

export type Source =
  /* typed text the application read from the file; `typed` false for a PDF text layer */
  | { route: 'lines'; texts: string[]; typed: boolean }
  /* images or a PDF the model reads itself; `layer` is the PDF's text, if it has a usable one */
  | { route: 'image'; pieces: Piece[]; layer: string | null }

/* ----- instructions ----- */

const RECIPE_RULES = `You transcribe restaurant recipe documents into JSON. You are a transcriber, not a cook:
never add, complete, correct, convert or standardise anything.

1. ONLY WHAT IS PRINTED. Return a line only for a line printed in an ingredient list of the
   document. Do not add ingredients that appear only in the method or instructions, in a photo,
   in a note, or that recipes like this usually contain. If the document shows no ingredient
   list, return an empty "lines" list. An empty answer is correct; an invented line is a
   serious error.
2. %SOURCE%
   ONE INGREDIENT PER ENTRY. When one printed line or sentence lists several ingredients
   (separated by commas, "and", "+" or a colon after a component name, for example
   "Sauce: 1 cup soy, 2 tbsp honey, 1 tsp salt"), return one entry for each ingredient, each
   with its own name, amount and unit, and %SHARED%.
3. VERBATIM FIELDS, NOT NUMBERS.
   - "nameText": the ingredient words exactly as printed ("shallots, minced"), without the
     amount, the unit or any price or cost printed beside it.
   - "quantityText": the amount exactly as printed ("1 1/2", "1/2", "2-3", "200"), or null.
   - "unitText": the unit exactly as printed ("c", "T", "tbsp", "g", "#10 can", "ea"), or null.
   - "amountNote": a printed phrase used instead of an amount ("to taste", "for frying",
     "as needed", "for garnish"), or null.
   Never turn fractions into decimals, never convert units, never compute.
4. NULL, NEVER A GUESS. When something is not printed, return null. Never return 0, 1 or any
   default amount, unit, yield or portion count.
5. SECTIONS AND COMPONENTS. Give each line the heading it is printed under, exactly as printed,
   in "section" (null if none). In "components", list every heading that has its own
   ingredient list: "nameText" as printed, "yieldText" as printed or null, and "usedAsText":
   the exact words of the line in another list that uses this component, or null if no
   printed line uses it. Never move a line to another section, never merge or split sections,
   never invent a line for a component.
6. TITLE AND YIELD. "titleText" is the recipe title as printed. "yieldText" and "portionsText"
   are copied exactly as printed, or null. Do not estimate either.
7. SEVERAL RECIPES. Return one entry in "recipes" per separately titled recipe with its own
   ingredient list. A component used by another recipe in the same file is not a separate recipe.
8. LEGIBILITY. If any character of a line is hard to read, still copy your best reading, and
   set "legibility" to "unclear" for that line; otherwise "clear".
9. WRONG DOCUMENT. Set "documentKind" to what the file mainly is. Return an empty "recipes"
   list only when the file contains no ingredient list at all (for example an invoice, a
   schedule, or a menu that only names dishes and prices). A menu, event sheet, prep sheet or
   book chapter that also gives ingredient lists is read as recipes: return every one of them.
10. WORKBOOKS. Text that comes from a workbook arrives one sheet after another under "Sheet:"
   headings. Sheets that hold no recipe (order guides, price lists, tables of contents, prep or
   par sheets, schedules) produce no entry, but every recipe on the other sheets is returned,
   and "documentKind" is "recipe" when any sheet holds one. In a table, take the amount and
   unit from the amount column only; cost and price columns are never amounts.`

const BY_NUMBER = `LINE NUMBERS. The document arrives with a number in square brackets before each printed line
   ("[12] 2 cups sugar"). For every entry give in "lines" the number of the printed line it comes
   from; if its name and its amount are printed on different lines (a table read column by
   column), give both numbers. Never copy the line itself.`

const BY_COPY = `EVIDENCE. For every line, copy into "evidence" the exact characters of that printed line,
   including its amount, unit and any notes. Do not fix spelling and do not join two printed lines.`

export const RECIPE_BY_NUMBER = `${RECIPE_RULES.replace('%SOURCE%', BY_NUMBER).replace('%SHARED%', 'the same line number')}

OUTPUT KEYS. To keep the answer short, the JSON uses one-letter keys: k = documentKind, r = recipes;
in a recipe t = titleText, y = yieldText, p = portionsText, c = components, i = its ingredient entries;
in a component n = nameText, y = yieldText, w = usedAsText; in an ingredient entry l = lines, s = section,
n = nameText, q = quantityText, u = unitText, a = amountNote, g = legibility ("c" clear, "u" unclear).`

export const RECIPE_BY_COPY = RECIPE_RULES.replace('%SOURCE%', BY_COPY).replace(
  '%SHARED%',
  'the whole printed line as the evidence of each',
)

const INVOICE_RULES = `You transcribe vendor invoices into JSON. You are a transcriber, not an accountant: copy what is
printed; never calculate, convert, normalise, reorder or fill in.

1. ENTRIES. Return one entry per invoice (vendor + invoice number). A continuation page of the
   same invoice belongs to the same entry.
2. HEADER, VERBATIM. "vendorText", "invoiceNumberText", "invoiceDateText" exactly as printed
   (for example "03/04/26"), or null.
3. ROWS. Return every printed row of the item table, in printed order, including fees,
   surcharges, deposits, credits, returns and discounts. For each row:
   - %SOURCE%
   - "kind": item | fee | deposit | credit | discount | other.
   - "itemCodeText", "descriptionText" exactly as printed.
   - "qtyOrderedText", "qtyShippedText": as printed, or null.
   - "unitText": the unit-of-measure column as printed ("CS", "EA", "LB", "BX"), or null.
   - "packText": the pack/size as printed ("6/#10", "4/5 LB", "12/1 QT", "25 LB"), or null.
   - "unitPriceText": the per-unit price as printed, or null if the row prints none.
   - "priceUnitText": what the price is per, if printed ("/LB", "per CS"), or null.
   - "weightText": a printed catch weight ("41.6 LB"), or null.
   - "extendedPriceText": the row total as printed, or null.
   - "legibility": "unclear" if any character of the row is hard to read, else "clear".
4. NEVER COMPUTE. If a row prints only a total, unitPriceText is null. Never move a number to
   another column. Keep minus signs, brackets and "CR" exactly as printed.
5. TOTALS, VERBATIM. "subtotalText", "taxText", "otherChargesText", "totalText", or null.
   Subtotal, tax and total rows are not item rows.
6. WRONG DOCUMENT. Set "documentKind" to what the file is; if it is not an invoice, return no
   invoices.`

export const INVOICE_BY_NUMBER = INVOICE_RULES.replace(
  '%SOURCE%',
  '"lines": the number(s) of the printed line(s) the row comes from (never copy the row).',
)
export const INVOICE_BY_COPY = INVOICE_RULES.replace(
  '%SOURCE%',
  '"evidence": the whole printed row exactly as on the page.',
)

const OUTLINE = `The document arrives with a number in square brackets before each printed line. Give the number
of the line where each recipe begins: the dish's title line (or its first line when it has no title). A step,
part or component inside a recipe ("Step 2", "For the sauce") is not a new recipe. Give the numbers in order.`

/* ----- schemas (Gemini dialect; jsonSchema() lowers them for Claude) ----- */

const S = (nullable = false) => ({ type: 'STRING', ...(nullable ? { nullable: true } : {}) })
const INTS = { type: 'ARRAY', items: { type: 'INTEGER' } }
const obj = (props: Record<string, unknown>) => ({
  type: 'OBJECT',
  properties: props,
  required: Object.keys(props),
  propertyOrdering: Object.keys(props),
})
const KINDS = ['recipe', 'invoice', 'menu', 'sales_report', 'other']
const LEGIBLE = { type: 'STRING', enum: ['clear', 'unclear'] }

const RECIPE_BY_NUMBER_SCHEMA = obj({
  k: { type: 'STRING', enum: KINDS },
  r: {
    type: 'ARRAY',
    items: obj({
      t: S(true),
      y: S(true),
      p: S(true),
      c: { type: 'ARRAY', items: obj({ n: S(), y: S(true), w: S(true) }) },
      i: {
        type: 'ARRAY',
        items: obj({
          l: INTS,
          s: S(true),
          n: S(),
          q: S(true),
          u: S(true),
          a: S(true),
          g: { type: 'STRING', enum: ['c', 'u'] },
        }),
      },
    }),
  },
})

const RECIPE_BY_COPY_SCHEMA = obj({
  documentKind: { type: 'STRING', enum: KINDS },
  recipes: {
    type: 'ARRAY',
    items: obj({
      titleText: S(true),
      yieldText: S(true),
      portionsText: S(true),
      components: {
        type: 'ARRAY',
        items: obj({ nameText: S(), yieldText: S(true), usedAsText: S(true) }),
      },
      lines: {
        type: 'ARRAY',
        items: obj({
          evidence: S(),
          section: S(true),
          nameText: S(),
          quantityText: S(true),
          unitText: S(true),
          amountNote: S(true),
          legibility: LEGIBLE,
        }),
      },
    }),
  },
})

const invoiceRow = (source: Record<string, unknown>) =>
  obj({
    ...source,
    kind: { type: 'STRING', enum: ['item', 'fee', 'deposit', 'credit', 'discount', 'other'] },
    itemCodeText: S(true),
    descriptionText: S(),
    qtyOrderedText: S(true),
    qtyShippedText: S(true),
    unitText: S(true),
    packText: S(true),
    unitPriceText: S(true),
    priceUnitText: S(true),
    weightText: S(true),
    extendedPriceText: S(true),
    legibility: LEGIBLE,
  })

const invoiceSchema = (source: Record<string, unknown>) =>
  obj({
    documentKind: { type: 'STRING', enum: KINDS },
    invoices: {
      type: 'ARRAY',
      items: obj({
        vendorText: S(true),
        invoiceNumberText: S(true),
        invoiceDateText: S(true),
        rows: { type: 'ARRAY', items: invoiceRow(source) },
        subtotalText: S(true),
        taxText: S(true),
        otherChargesText: S(true),
        totalText: S(true),
      }),
    },
  })

const INVOICE_BY_NUMBER_SCHEMA = invoiceSchema({ lines: INTS })
const INVOICE_BY_COPY_SCHEMA = invoiceSchema({ evidence: S() })

/* ----- numbered text ----- */

export interface Numbered {
  body: string
  byId: Map<number, string>
}

export function numberedLines(text: string): Numbered {
  const byId = new Map<number, string>()
  const out: string[] = []
  let n = 0
  for (const raw of text.replace(/\f/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) continue
    n += 1
    byId.set(n, line)
    out.push(`[${n}] ${line}`)
  }
  return { body: out.join('\n'), byId }
}

/* A long text is cut where recipes begin, so that no recipe is split in two; pieces keep the global numbers. */
export const PIECE_CHARS = 4000

export function splitAtStarts(nb: Numbered, starts: number[], size = PIECE_CHARS): Numbered[] {
  const cut = new Set(starts)
  const segments: string[][] = [[]]
  for (const line of nb.body.split('\n')) {
    const id = Number(line.slice(1, line.indexOf(']')))
    if (cut.has(id) && segments[segments.length - 1].length) segments.push([])
    segments[segments.length - 1].push(line)
  }
  const groups: string[][] = []
  let current: string[] = []
  let length = 0
  for (const segment of segments) {
    const n = segment.join('\n').length
    if (current.length && length + n > size) {
      groups.push(current)
      current = []
      length = 0
    }
    current.push(...segment)
    length += n + 1
  }
  if (current.length) groups.push(current)
  return groups.map((g) => ({ body: g.join('\n'), byId: nb.byId }))
}

/* ----- reading ----- */

type Loose = Record<string, unknown>
const isLoose = (v: unknown): v is Loose => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

const COMPACT: Record<string, string> = {
  t: 'titleText',
  y: 'yieldText',
  p: 'portionsText',
  c: 'components',
  i: 'lines',
  n: 'nameText',
  w: 'usedAsText',
  l: 'lines',
  s: 'section',
  q: 'quantityText',
  u: 'unitText',
  a: 'amountNote',
  g: 'legibility',
  k: 'documentKind',
  r: 'recipes',
}

function expanded(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expanded)
  if (!isLoose(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      COMPACT[k] ?? k,
      k === 'g' ? (v === 'u' ? 'unclear' : 'clear') : expanded(v),
    ]),
  )
}

function withEvidence(answer: unknown, byId: Map<number, string>, recipe: boolean): unknown {
  const ev = (ids: unknown) =>
    list(ids)
      .map((id) => byId.get(Number(id)) ?? '')
      .filter(Boolean)
      .join(' | ')
  if (!isLoose(answer)) return answer
  if (recipe)
    for (const r of list(answer.recipes))
      for (const l of list(isLoose(r) ? r.lines : [])) if (isLoose(l)) l.evidence = ev(l.lines)
  if (!recipe)
    for (const inv of list(answer.invoices))
      for (const row of list(isLoose(inv) ? inv.rows : []))
        if (isLoose(row)) row.evidence = ev(row.lines)
  return answer
}

export interface Transcript {
  answers: Loose[]
  source: string | null
  typed: boolean
  inputTokens: number
  outputTokens: number
}

const ASK = (recipe: boolean) =>
  recipe
    ? 'Transcribe the recipe document above following the rules.'
    : 'Transcribe the invoice document above following the rules.'

export async function transcribe(
  source: Source,
  recipe: boolean,
  ask: Ask,
  parallel = 4,
): Promise<Transcript> {
  let inputTokens = 0
  let outputTokens = 0
  const spend = (a: Answer) => {
    inputTokens += a.inputTokens
    outputTokens += a.outputTokens
    return a.parsed
  }
  if (source.route === 'image') {
    const said = spend(
      await ask(
        recipe ? RECIPE_BY_COPY : INVOICE_BY_COPY,
        [...source.pieces, { kind: 'text', text: ASK(recipe) }],
        recipe ? RECIPE_BY_COPY_SCHEMA : INVOICE_BY_COPY_SCHEMA,
        'low',
      ),
    )
    return {
      answers: isLoose(said) ? [said] : [],
      source: source.layer,
      typed: false,
      inputTokens,
      outputTokens,
    }
  }

  const byNumber = async (nb: Numbered): Promise<Loose | null> => {
    const said = spend(
      await ask(
        recipe ? RECIPE_BY_NUMBER : INVOICE_BY_NUMBER,
        [
          { kind: 'text', text: `DOCUMENT:\n${nb.body}` },
          { kind: 'text', text: ASK(recipe) },
        ],
        recipe ? RECIPE_BY_NUMBER_SCHEMA : INVOICE_BY_NUMBER_SCHEMA,
        'low',
      ),
    )
    const answer = withEvidence(recipe ? expanded(said) : said, nb.byId, recipe)
    return isLoose(answer) ? answer : null
  }

  const jobs: (() => Promise<Loose | null>)[] = []
  for (const whole of source.texts) {
    const nb = numberedLines(whole)
    if (!nb.byId.size) continue
    if (!recipe || nb.body.length <= PIECE_CHARS * 1.3) {
      jobs.push(() => byNumber(nb))
      continue
    }
    jobs.push(async () => {
      const outline = spend(
        await ask(
          OUTLINE,
          [{ kind: 'text', text: `DOCUMENT:\n${nb.body}` }],
          obj({ starts: INTS }),
          'low',
        ),
      )
      const starts = isLoose(outline)
        ? list(outline.starts).map(Number).filter(Number.isInteger)
        : []
      const answers = await inLanes(splitAtStarts(nb, starts), parallel, byNumber)
      return {
        documentKind: answers.some((a) => a?.documentKind === 'recipe')
          ? 'recipe'
          : (answers[0]?.documentKind ?? 'other'),
        recipes: answers.flatMap((a) => list(a?.recipes)),
      }
    })
  }
  const answers = (await inLanes(jobs, parallel, (job) => job())).filter(
    (a): a is Loose => a !== null,
  )
  return {
    answers,
    source: source.texts.join('\n\n'),
    typed: source.typed,
    inputTokens,
    outputTokens,
  }
}

async function inLanes<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const at = next++
        out[at] = await work(items[at])
      }
    }),
  )
  return out
}

/* ----- recipes: from a transcript to the application's payload ----- */

export interface ReadLine {
  rawName: string
  quantity: number | null
  unit: string
  note?: string
  quantityText?: string
  check?: string
}

export interface ReadRecipe {
  kind: 'recipe'
  name: string
  portions?: number
  yieldQty?: number
  yieldUnit?: string
  items: ReadLine[]
  subRecipes?: {
    name: string
    portions?: number
    yieldQty?: number
    yieldUnit?: string
    items: ReadLine[]
  }[]
}

const RANGE = /\d\s*(?:-|–|to|or)\s*\d/i

function yieldOf(printed: string | null): { yieldQty?: number; yieldUnit?: string } {
  if (!printed) return {}
  const m =
    /^\D*?((?:\d+\s+)?\d+(?:[./]\d+)?|[½¼¾⅓⅔⅛]|\d*\s?[½¼¾⅓⅔⅛])\s*([A-Za-z#][A-Za-z.\s]*)?/.exec(
      printed.replace(/\(.*?\)/g, ' '),
    )
  const q = m ? parseAmount(m[1]) : null
  if (q === null || !(q > 0)) return {}
  const unit = m?.[2] ? unitCode(m[2].trim().split(/\s+/)[0]) : null
  return unit && unit.length <= 20 ? { yieldQty: q, yieldUnit: unit } : { yieldQty: q }
}

function portionsOf(printed: string | null): number | undefined {
  const q = parseAmount((printed ?? '').replace(/^\D*/, ''))
  return q !== null && q >= 1 ? Math.round(q) : undefined
}

/* the printed line without the words of the name, so a number inside a name ("7-Up", "24 Day Aged") does not count */
/* a count printed inside the name itself ("Juice of 1 orange"), not part of a product name ("7-Up") */
const COUNT_IN_NAME = /(?:^|\s)(?:\d+(?:\.\d+)?|\d+\/\d+|[½¼¾⅓⅔⅛])\s+[A-Za-z]/

const withoutName = (evidence: string, name: string) =>
  name.trim() ? evidence.split(name.trim()).join(' ') : evidence

const sectionKey = (s: unknown) =>
  typeof s === 'string'
    ? flat(s)
        .replace(/[:\s]+$/, '')
        .replace(/^(for the|for)\s+/, '')
        .trim()
    : ''

/* The lines of one transcribed recipe, as the application keeps them, each checked against its printed line. */
function recipeLines(
  entries: Loose[],
  source: string | null,
  typed: boolean,
): (ReadLine & { section: string })[] {
  const claimed = new Map<string, number>()
  const read = new Map<string, number>()
  const joined = (l: TranscribedLine) =>
    [l.quantityText, l.unitText, l.amountNote].filter(Boolean).join(' ')
  const lines = entries.map((e) => ({
    evidence: String(e.evidence ?? ''),
    nameText: String(e.nameText ?? ''),
    quantityText: text(e.quantityText),
    unitText: text(e.unitText),
    amountNote: text(e.amountNote),
    legibility: e.legibility === 'unclear' ? 'unclear' : 'clear',
    section: sectionKey(e.section),
    rawSection: text(e.section) ?? '',
  })) as (TranscribedLine & { section: string; rawSection: string })[]
  for (const l of lines) {
    if (!l.quantityText) continue
    claimed.set(l.evidence, (claimed.get(l.evidence) ?? 0) + 1)
    read.set(l.evidence, (read.get(l.evidence) ?? 0) + Math.max(1, amountsPrinted(joined(l))))
  }
  const out: (ReadLine & { section: string; evidence: string })[] = []
  for (const original of lines) {
    const moved = unitOutOfName(original.nameText, original.unitText, !!original.quantityText)
    const l = { ...original, nameText: moved.name, unitText: moved.unitText }
    let q = parseAmount(l.quantityText)
    let unit = unitCode(l.unitText)
    const sum = printedSum(joined(l))
    if (sum) [q, unit] = sum
    let check = lineCheck(l, q, source, typed)
    if (
      check === null &&
      l.quantityText &&
      amountsPrinted(l.evidence) > (read.get(l.evidence) ?? 0)
    )
      check = REASON.moreAmounts
    if (check === null && l.unitText && unit && !costable(unit)) check = REASON.uncostable
    // a number printed outside the name but no amount read ("Juice of 1 orange", read with "Juice of" as a note)
    if (
      check === null &&
      !l.quantityText &&
      (/\d/.test(withoutName(l.evidence, l.nameText)) || COUNT_IN_NAME.test(l.nameText))
    )
      check = REASON.numberLacking
    // the note is shown as part of the name when an amount was read: it must not hold other ingredients either
    if (
      check === null &&
      l.quantityText &&
      l.amountNote &&
      holdsSeveral(`${l.nameText}, ${l.amountNote}`)
    )
      check = REASON.several
    // An entry without an amount on a shared printed line ("..., Veal Demi, Rosemary") is only suspect when the line
    // shows more amounts than its sibling entries read.
    if (
      check === REASON.amountLacking &&
      amountsPrinted(l.evidence) <= (claimed.get(l.evidence) ?? 0)
    )
      check = null
    // ...but "½ tsp Worcestershire & dry mustard" gives one amount to two names joined by "and": the reading cannot
    // tell whether it is for one of them or for each, so the line without it is for the reviewer to settle.
    if (
      check === null &&
      !l.quantityText &&
      !l.amountNote &&
      amountsPrinted(l.evidence) === 1 &&
      (claimed.get(l.evidence) ?? 0) >= 1 &&
      /\s(?:&|and|\+)\s/i.test(l.evidence)
    )
      check = REASON.shared
    if (check === null && /\bor\b/i.test(l.evidence)) check = REASON.choice
    // One printed sum returned as two entries of the same ingredient on the same line: they are added up.
    const prev = out.at(-1)
    if (prev && prev.evidence === l.evidence && flat(prev.rawName) === flat(l.nameText)) {
      const a = inBase(prev.quantity, prev.unit || null)
      const b = inBase(q, unit)
      if (a && b && a[1] === b[1]) {
        prev.quantity = a[0] + b[0]
        prev.unit = a[1]
        continue
      }
    }
    out.push({
      rawName: l.nameText.trim(),
      quantity: q !== null && q >= 0 ? q : null,
      unit: unit ?? '',
      ...(l.amountNote ? { note: l.amountNote } : {}),
      ...(l.quantityText && RANGE.test(l.quantityText)
        ? { quantityText: l.quantityText.trim() }
        : {}),
      ...(check ? { check } : {}),
      section: l.section,
      evidence: l.evidence,
    })
  }
  return out.map(({ evidence: _evidence, ...line }) => line)
}

export function recipesOf(t: Transcript, fileTitle: string): ReadRecipe[] {
  const out: ReadRecipe[] = []
  for (const answer of t.answers) {
    for (const r of list(answer.recipes)) {
      if (!isLoose(r)) continue
      const lines = recipeLines(list(r.lines).filter(isLoose), t.source, t.typed)
      if (!lines.length) continue
      const components = list(r.components).filter(isLoose)
      // a section becomes a sub-recipe when the document lists it as a component another printed line uses
      const used = new Map<string, Loose>()
      for (const c of components) {
        const key = sectionKey(c.nameText)
        if (key && text(c.usedAsText) && lines.some((l) => l.section === key)) used.set(key, c)
      }
      const subRecipes: NonNullable<ReadRecipe['subRecipes']> = []
      for (const [key, c] of used) {
        subRecipes.push({
          name: String(c.nameText)
            .replace(/[:\s]+$/, '')
            .trim(),
          ...yieldOf(text(c.yieldText)),
          items: lines.filter((l) => l.section === key).map(({ section: _s, ...line }) => line),
        })
      }
      const own = lines.filter((l) => !used.has(l.section)).map(({ section: _s, ...line }) => line)
      const title = text(r.titleText)?.trim() ?? ''
      const portions = portionsOf(text(r.portionsText))
      out.push({
        kind: 'recipe',
        name: title || (out.length === 0 ? fileTitle : `${fileTitle} ${out.length + 1}`),
        ...(portions ? { portions } : {}),
        ...yieldOf(text(r.yieldText)),
        items: own,
        ...(subRecipes.length ? { subRecipes } : {}),
      })
    }
  }
  return out
}

/* ----- invoices ----- */

export interface ReadInvoiceLine {
  rawName: string
  sku?: string
  quantity: number
  unit: string
  unitPrice?: number
  lineTotal?: number
  kind?: 'product' | 'charge' | 'credit'
  check?: string
}

export interface ReadInvoice {
  kind: 'invoice'
  vendorName?: string
  number?: string
  invoiceDate?: string
  subtotal?: number
  total?: number
  items: ReadInvoiceLine[]
}

const INVOICE_KIND: Record<string, ReadInvoiceLine['kind']> = {
  item: 'product',
  other: 'product',
  fee: 'charge',
  deposit: 'charge',
  credit: 'credit',
  discount: 'credit',
}

export const INVOICE_REASON = {
  computedPrice: 'no unit price is printed: it was worked out from the line total',
  sumDiffers: 'quantity × unit price does not make the printed line total',
  noAmounts: 'the row prints no quantity, price or total',
  belowSubtotal:
    'printed below the subtotal, with the totals: check that it is a line of the invoice',
} as const

/* Where the printed subtotal is, so a row read from the totals block below it ("Discount (5%)") is not taken for
 * an item without a look. */
function subtotalAt(source: string): number {
  const at = flat(source).search(/\bsub[\s-]?total\b/)
  return at === -1 ? Infinity : at
}

export function invoicesOf(t: Transcript): ReadInvoice[] {
  const out: ReadInvoice[] = []
  for (const answer of t.answers) {
    for (const inv of list(answer.invoices)) {
      if (!isLoose(inv)) continue
      const items: ReadInvoiceLine[] = []
      for (const row of list(inv.rows).filter(isLoose)) {
        const shipped = text(row.qtyShippedText)
        let qty = parseAmount(shipped ?? text(row.qtyOrderedText))
        const unitText = text(row.unitText)
        let unit = unitText ? (invoiceUnit(unitText) ?? unitCode(unitText) ?? unitText) : ''
        let price = parseAmount(text(row.unitPriceText))
        const total = parseAmount(text(row.extendedPriceText))
        let check: string | null = null
        const per = `${text(row.priceUnitText) ?? ''} ${text(row.unitPriceText) ?? ''}`
        let weight = text(row.weightText) ? parseAmount(text(row.weightText)) : null
        const pack = text(row.packText) ?? ''
        if (weight === null && /\d\s*lb/i.test(pack) && /\/\s*lb|per\s*lb/i.test(per))
          weight = parseAmount(pack)
        // priced by the pound with a catch weight: the weight is the quantity bought
        if (/\/\s*lb|per\s*lb/i.test(per) && weight) {
          qty = weight
          unit = 'lb'
        }
        if (price === null && total !== null && qty) {
          price = Number((total / qty).toFixed(4))
          check = INVOICE_REASON.computedPrice
        }
        if (
          qty !== null &&
          price !== null &&
          total !== null &&
          Math.abs(qty * price - total) > Math.max(0.02, Math.abs(total) * 0.005)
        )
          check ??= INVOICE_REASON.sumDiffers
        const kind = String(row.kind ?? 'item')
        if (
          (kind === 'item' || kind === 'credit') &&
          qty === null &&
          price === null &&
          total === null
        )
          check ??= INVOICE_REASON.noAmounts
        if (row.legibility === 'unclear') check ??= REASON.unclear
        const description = text(row.descriptionText) ?? ''
        if (t.source === null) check ??= REASON.noText
        else {
          const ev = flat(String(row.evidence ?? '')).slice(0, 25)
          const code = text(row.itemCodeText)
          const found =
            flat(t.source).includes(ev) ||
            (code && flat(t.source).includes(code.toLowerCase())) ||
            nameInSource(t.source, description)
          if (!found) check ??= REASON.notFound
          const printedAt = ev ? flat(t.source).indexOf(ev) : -1
          if (printedAt > subtotalAt(t.source)) check ??= INVOICE_REASON.belowSubtotal
        }
        const name = description.trim() || (text(row.itemCodeText) ?? '').trim()
        if (!name) continue
        items.push({
          rawName: name,
          ...(text(row.itemCodeText) ? { sku: String(row.itemCodeText).trim() } : {}),
          quantity: qty ?? 0,
          unit,
          ...(price !== null ? { unitPrice: price } : {}),
          ...(total !== null ? { lineTotal: total } : {}),
          kind: INVOICE_KIND[kind] ?? 'product',
          ...(check ? { check } : {}),
        })
      }
      const subtotal = parseAmount(text(inv.subtotalText))
      const total = parseAmount(text(inv.totalText))
      out.push({
        kind: 'invoice',
        ...(text(inv.vendorText) ? { vendorName: String(inv.vendorText).trim() } : {}),
        ...(text(inv.invoiceNumberText)
          ? { number: String(inv.invoiceNumberText).trim().replace(/^#\s*/, '') }
          : {}),
        ...(text(inv.invoiceDateText) ? { invoiceDate: String(inv.invoiceDateText).trim() } : {}),
        ...(subtotal !== null ? { subtotal } : {}),
        ...(total !== null ? { total } : {}),
        items,
      })
    }
  }
  return out
}

/* Why the file holds nothing of the asked type ("it reads as a menu"), or null when it is of that type */
export function readAsOther(t: Transcript, recipe: boolean): string | null {
  const kinds = t.answers.map((a) => String(a.documentKind ?? 'other'))
  const wanted = recipe ? 'recipe' : 'invoice'
  if (kinds.includes(wanted) || !kinds.length) return null
  const KIND: Record<string, string> = {
    recipe: 'a recipe',
    invoice: 'an invoice',
    menu: 'a menu',
    sales_report: 'a sales report',
  }
  const kind = KIND[kinds[0]]
  return kind
    ? `it reads as ${kind}`
    : recipe
      ? 'it holds no ingredient list'
      : 'it holds no invoice rows'
}

/* ----- choosing the route ----- */

const AMOUNT_LINE =
  /(^|\s)(\d+(\.\d+)?|\d*\s?\d\/\d|[½¼¾⅓⅔⅛])\s*(ea|each|lb|lbs|oz|cups?|tbsp|tsp|qt|gal|slices?|g|kg|ml)\b/gim
const visible = (s: string) => s.replace(/\s/g, '').length

/* A PDF: its text layer is read as numbered lines when it holds the text (amounts included), even when the PDF
 * also carries pictures such as a logo; a scan, or a PDF made of photos, is read from the images. */
export function pdfRoute(layer: string | null, photos: Piece[], whole: Piece): Source {
  const text = layer ?? ''
  const amounts = (text.match(AMOUNT_LINE) ?? []).length >= 3
  if (visible(text) >= 80 && (photos.length <= 1 || amounts))
    return { route: 'lines', texts: [text], typed: false }
  const usable = visible(text) >= 80 ? text : null
  if (photos.length > 1)
    return {
      route: 'image',
      pieces: [
        ...photos,
        ...(usable
          ? [{ kind: 'text' as const, text: `TEXT LAYER OF THE SAME PDF:\n${usable}` }]
          : []),
      ],
      layer: usable,
    }
  return { route: 'image', pieces: [whole], layer: usable }
}
