import { isBuiltInUnit, normalizeUnit } from '../../costing/units'

/* ===== Reading a printed amount, and checking a transcribed line against the paper =====
 *
 * The model transcribes: it copies the amount, the unit and the name as printed and points at the printed line.
 * Everything that turns that into numbers happens here, in code, so it can be tested: fractions, ranges, sums such
 * as "1 lb, 2 oz", unit spellings. The same code checks every line against the printed line it points at; a line
 * that fails any check is marked for review with the reason, and the review screen shows it amber.
 */

const VULGAR: Record<string, string> = {
  '½': '1/2',
  '¼': '1/4',
  '¾': '3/4',
  '⅓': '1/3',
  '⅔': '2/3',
  '⅛': '1/8',
  '⅜': '3/8',
  '⅝': '5/8',
  '⅞': '7/8',
}

/* "1½" -> "1 1/2", "½" -> "1/2", "1⁄4" -> "1/4" */
export function asciiFractions(text: string): string {
  let out = text.replace(
    /(\d*?)(\d)⁄(\d+)/g,
    (_, whole: string, top: string, below: string) => `${whole ? `${whole} ` : ''}${top}/${below}`,
  )
  out = out.replace(/(\d)\s*([½¼¾⅓⅔⅛⅜⅝⅞])/g, (_, d: string, f: string) => `${d} ${VULGAR[f]}`)
  for (const [glyph, plain] of Object.entries(VULGAR)) out = out.split(glyph).join(plain)
  return out
}

/* The first figure of a printed amount: "1 1/2", "1-1/2", "½", "2 or 3", "2-3", "4ea", ".75", "(12.50)", "3.00 CR". */
export function parseAmount(text: string | null | undefined): number | null {
  if (text === null || text === undefined) return null
  const s = asciiFractions(String(text))
    .trim()
    .replace(/^[<>~≈\s]+/, '')
  let m = /^(\d+)[\s-]+(\d+)\/(\d+)/.exec(s)
  if (m) return Number(m[3]) > 0 ? Number(m[1]) + Number(m[2]) / Number(m[3]) : null
  m = /^(\d+)\/(\d+)/.exec(s)
  if (m) return Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null
  m = /^-?\$?\(?(-?\d*\.?\d+)/.exec(s.replace(/,/g, ''))
  if (!m) return null
  const value = Number(m[1])
  if (!Number.isFinite(value)) return null
  const negative = s.startsWith('-') || s.startsWith('(') || /CR\s*$/i.test(s)
  return negative ? -Math.abs(value) : value
}

/* ----- units ----- */

const UNIT: Record<string, string> = {
  tsp: 'tsp',
  teaspoon: 'tsp',
  teaspoons: 'tsp',
  tsps: 'tsp',
  teasp: 'tsp',
  teasps: 'tsp',
  tbsp: 'tbsp',
  tablespoon: 'tbsp',
  tablespoons: 'tbsp',
  tbs: 'tbsp',
  tbl: 'tbsp',
  tbls: 'tbsp',
  tb: 'tbsp',
  tbsps: 'tbsp',
  tblsp: 'tbsp',
  tblsps: 'tbsp',
  c: 'cup',
  cup: 'cup',
  cups: 'cup',
  cu: 'cup',
  g: 'g',
  gram: 'g',
  grams: 'g',
  gr: 'g',
  grm: 'g',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  mg: 'mg',
  oz: 'oz',
  ounce: 'oz',
  ounces: 'oz',
  lb: 'lb',
  lbs: 'lb',
  pound: 'lb',
  pounds: 'lb',
  '#': 'lb',
  qt: 'qt',
  qts: 'qt',
  quart: 'qt',
  quarts: 'qt',
  q: 'qt',
  pt: 'pt',
  pint: 'pt',
  pints: 'pt',
  gal: 'gal',
  gallon: 'gal',
  gallons: 'gal',
  ml: 'ml',
  l: 'l',
  liter: 'l',
  litre: 'l',
  liters: 'l',
  litres: 'l',
  ltr: 'l',
  ltrs: 'l',
  cl: 'cl',
  floz: 'floz',
  'fl.oz': 'floz',
  'fl.oz.': 'floz',
  fluidounce: 'floz',
  fluidounces: 'floz',
  ea: 'ea',
  each: 'ea',
  whole: 'ea',
  large: 'ea',
  medium: 'ea',
  small: 'ea',
  pc: 'ea',
  pcs: 'ea',
  piece: 'ea',
  pieces: 'ea',
  unit: 'ea',
  units: 'ea',
  count: 'ea',
  ct: 'ea',
  'medium-size': 'ea',
  mediumsize: 'ea',
  jumbo: 'ea',
  clove: 'clove',
  cloves: 'clove',
  bunch: 'bunch',
  bunches: 'bunch',
  bu: 'bunch',
  slice: 'slice',
  slices: 'slice',
  pinch: 'pinch',
  pinches: 'pinch',
  dash: 'dash',
  dashes: 'dash',
  sprig: 'sprig',
  sprigs: 'sprig',
  head: 'head',
  heads: 'head',
  sheet: 'sheet',
  sheets: 'sheet',
  dozen: 'dozen',
  dz: 'dozen',
  cs: 'case',
  case: 'case',
  cases: 'case',
  can: 'can',
  cans: 'can',
  jar: 'jar',
  jars: 'jar',
  bottle: 'bottle',
  bottles: 'bottle',
  pack: 'pack',
  packs: 'pack',
  pk: 'pack',
  pkg: 'pack',
  pkgs: 'pack',
  package: 'pack',
  packages: 'pack',
  bag: 'bag',
  bags: 'bag',
  bx: 'box',
  box: 'box',
  boxes: 'box',
}
const COUNTING_WORDS = new Set([
  'ear',
  'ears',
  'flat',
  'flats',
  'clamshell',
  'clamshells',
  'stick',
  'sticks',
  'bone',
  'bones',
  'scoop',
  'scoops',
  'container',
  'containers',
  'packet',
  'packets',
  'piece',
  'pieces',
])

const singular = (word: string) =>
  word.endsWith('s') && word.length > 3 ? word.slice(0, -1) : word

/* The unit as a code ("tbsp", "cup", "lb", "ea", "pinch", "ear"), or null when none is printed. */
export function unitCode(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null
  const s = String(text).trim().replace(/\.$/, '')
  if (!s) return null
  if (s === 'T') return 'tbsp'
  if (s === 't') return 'tsp'
  const lower = s.toLowerCase().replace(/\s+/g, '')
  if (UNIT[lower]) return UNIT[lower]
  if (lower.endsWith('s') && UNIT[lower.slice(0, -1)]) return UNIT[lower.slice(0, -1)]
  // a unit phrase copied as printed: "(1 Gallon) Ziplock Bags", "ears of", "Pinch of"
  const words = s
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/,/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['of', 'a', 'an', 'the'].includes(w))
  for (const raw of [...words].reverse()) {
    const w = raw.replace(/\.$/, '')
    if (UNIT[w]) return UNIT[w]
    if (w.endsWith('s') && UNIT[w.slice(0, -1)]) return UNIT[w.slice(0, -1)]
    if (COUNTING_WORDS.has(w)) return singular(w)
  }
  if (words.length === 0) return null
  if (words.length === 1) return singular(words[0].replace(/\.$/, ''))
  return singular(lower)
}

/* ----- printed sums: "1 lb, 2 oz", "1/2 c plus 2 Tbsp", "2# 8oz" ----- */

const BASE: Record<string, [string, number]> = {
  oz: ['oz', 1],
  lb: ['oz', 16],
  g: ['g', 1],
  kg: ['g', 1000],
  tsp: ['tsp', 1],
  tbsp: ['tsp', 3],
  cup: ['tsp', 48],
  floz: ['tsp', 6],
  pt: ['tsp', 96],
  qt: ['tsp', 192],
  gal: ['tsp', 768],
  ml: ['ml', 1],
  l: ['ml', 1000],
}
const GROUP =
  /(\d+\s*-\s*\d+\/\d+|\d+\s+\d+\/\d+|\d*\.?\d+\/\d+|\d*\.\d+|\d+)\s*(lbs?|#|oz|ounces?|pounds?|cups?|c|tbsp|tablespoons?|tbs|tbl|tsp|teaspoons?|t)(?![a-z])\.?/gi

export function inBase(quantity: number | null, unit: string | null): [number, string] | null {
  if (quantity === null || unit === null || !BASE[unit]) return null
  const [base, factor] = BASE[unit]
  return [quantity * factor, base]
}

export function printedSum(text: string): [number, string] | null {
  const groups = [...asciiFractions(text).matchAll(GROUP)].map(
    (m) => [parseAmount(m[1]), unitCode(m[2])] as const,
  )
  if (groups.length < 2) return null
  const based = groups.map(([q, u]) => inBase(q, u))
  if (based.some((b) => b === null)) return null
  if (new Set(based.map((b) => b![1])).size !== 1) return null
  return [based.reduce((sum, b) => sum + b![0], 0), based[0]![1]]
}

/* ----- names ----- */

const STOP = new Set(
  'of and the a an fresh large small medium chopped sliced minced diced cubed thinly very preferably size room temperature w with for to as needed taste'.split(
    ' ',
  ),
)
const UNIT_WORDS_IN_NAMES = new Set([...Object.keys(UNIT), 't'])

export function deaccent(text: string): string {
  return asciiFractions(text).replace(/⁄/g, '/').normalize('NFKD').replace(/[̀-ͯ]/g, '')
}

export const flat = (text: string) =>
  deaccent(text ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')

export function nameTokens(name: string): string[] {
  const s = deaccent(String(name ?? ''))
    .toLowerCase()
    .replace(/\(\$?[\d.,]+\)|\$[\d.,]+/g, ' ')
  const stem = (w: string) =>
    w.length > 3 && w.endsWith('es') && !w.endsWith('ses')
      ? w.slice(0, -2)
      : w.length > 3 && w.endsWith('s')
        ? w.slice(0, -1)
        : w
  const words = s.match(/[a-z]+/g) ?? []
  const kept = words.filter((w) => !STOP.has(w) && !UNIT_WORDS_IN_NAMES.has(w)).map(stem)
  // a name made only of unit words ("cloves", "whole cloves") is still a name
  return kept.length ? kept : words.filter((w) => !STOP.has(w)).map(stem)
}

/* Surface forms a number may be printed as: 1.5 -> "1.5", "1 1/2", "1-1/2", "1½" (after asciiFractions). */
function printedForms(q: number): string[] {
  const out = new Set<string>()
  const whole = Math.trunc(Math.abs(q))
  const frac = Math.round((Math.abs(q) - whole) * 1000) / 1000
  const FRACTIONS: [number, string][] = [
    [0.5, '1/2'],
    [0.25, '1/4'],
    [0.75, '3/4'],
    [0.333, '1/3'],
    [0.667, '2/3'],
    [0.125, '1/8'],
    [0.33, '1/3'],
    [0.67, '2/3'],
    [0.375, '3/8'],
    [0.625, '5/8'],
    [0.875, '7/8'],
  ]
  if (frac === 0) out.add(String(whole))
  else {
    const plain = String(Number(Math.abs(q).toPrecision(6)))
    out.add(plain)
    out.add(plain.replace(/^0/, ''))
    for (const [value, written] of FRACTIONS) {
      if (Math.abs(frac - value) < 0.004) {
        out.add(whole === 0 ? written : `${whole} ${written}`)
        out.add(whole === 0 ? written : `${whole}-${written}`)
      }
    }
  }
  return [...out].filter(Boolean)
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/* Is the amount printed within `window` characters of the name's most distinctive word? */
export function amountNear(source: string, name: string, q: number | null, window = 160): boolean {
  if (q === null) return false
  const s = flat(source)
  const words = nameTokens(name)
    .sort((a, b) => b.length - a.length)
    .filter((w) => s.includes(w.slice(0, 5)))
  if (!words.length) return false
  const anchor = words[0].slice(0, 5)
  const forms = printedForms(q)
  for (let at = s.indexOf(anchor); at !== -1; at = s.indexOf(anchor, at + 1)) {
    const seg = s.slice(Math.max(0, at - window), at + anchor.length + window)
    if (forms.some((f) => new RegExp(`(?<![\\d/.])${escape(f.toLowerCase())}(?![\\d/])`).test(seg)))
      return true
  }
  return false
}

function similar(a: string, b: string): number {
  if (a === b) return 1
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const keep = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = keep
    }
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length)
}

/* Every name word printed in the source (as a prefix, or with a one-letter slip on a long word). */
export function nameInSource(source: string, name: string): boolean {
  const s = flat(source)
  const words = nameTokens(name)
  if (!words.length) return false
  let printed: Set<string> | null = null
  for (const w of words) {
    if (s.includes(w.slice(0, 5))) continue
    if (w.length >= 6) {
      printed ??= new Set(s.match(/[a-z]+/g) ?? [])
      if ([...printed].some((p) => similar(w, p) >= 0.86)) continue
    }
    return false
  }
  return true
}

const AMOUNT_AND_UNIT =
  /(?:\d|[½¼¾⅓⅔⅛])[\d/.\s]*\s*(?:(?:cups?|c|tbsp|tsp|t|oz|lbs?|pints?|quarts?|qts?|g|kg|ml|each|ea|bunch|cloves?)\b|#)/gi

export const amountsPrinted = (text: string) => (text.match(AMOUNT_AND_UNIT) ?? []).length

/* A name that holds a second ingredient with its own amount ("Hot Water, 1 pint Coconut Milk") */
export function holdsSeveral(name: string): boolean {
  const n = String(name ?? '')
  return new RegExp(`[,;]\\s*${AMOUNT_AND_UNIT.source}`, 'i').test(n) || amountsPrinted(n) >= 2
}

const UNIT_WORD_FIRST = new Set(
  `slice slices bunch bunches ear ears cup cups clove cloves pinch head heads stick sticks bag bags sheet sheets can cans
oz ounce ounces lb lbs pound pounds sprig sprigs dash piece pieces scoop scoops bottle bottles tbsp tsp tablespoon
tablespoons teaspoon teaspoons quart quarts pint pints gallon gallons qt qts pt gal g kg ml liter liters pack packs
packet packets box boxes case cases jar jars container containers clamshell clamshells flat flats pkg pkgs package
packages pk carton cartons tin tins tub tubs`.split(/\s+/),
)

const SIZE_WORDS = new Set(['large', 'medium', 'small', 'whole', 'jumbo', 'extra large'])

/* "3 cloves garlic" read with the counting word left in the name: the word belongs in the unit. The same when only
 * a size was read as the unit ("4 large cloves garlic" read as 4 "large" "cloves garlic"): the size stays in the
 * name and the counting word becomes the unit. */
export function unitOutOfName(
  name: string,
  unitText: string | null,
  hasAmount: boolean,
): { name: string; unitText: string | null } {
  const size = unitText && SIZE_WORDS.has(unitText.trim().toLowerCase()) ? unitText.trim() : null
  if (!hasAmount || (unitText && !size)) return { name, unitText }
  const m = /^\s*((?:large|medium|small|whole)\s+)?([A-Za-z]+)\.?\s+(?:of\s+)?(.+)$/.exec(name)
  if (!m) return { name, unitText }
  const code = unitCode(m[2])
  if (!code || code === 'ea' || !isBuiltInUnit(code) || !UNIT_WORD_FIRST.has(m[2].toLowerCase()))
    return { name, unitText }
  const kept = `${size ? `${size} ` : ''}${m[1] ?? ''}${m[3]}`.trim()
  return { name: kept, unitText: m[2] }
}

/* ----- the check of one recipe line ----- */

export interface TranscribedLine {
  evidence: string
  nameText: string
  quantityText: string | null
  unitText: string | null
  amountNote: string | null
  legibility: 'clear' | 'unclear'
}

export const REASON = {
  noName: 'no ingredient name was read',
  unclear: 'the line is hard to read on the paper',
  unparsed: 'the amount printed could not be read as a number',
  amountNotPrinted: 'the amount is not on the printed line',
  unitNotPrinted: 'the unit is not on the printed line',
  nameNotPrinted: 'the name is not on the printed line',
  several: 'the line holds more than one ingredient with its own amount',
  unitInName: 'a unit word was read as part of the name',
  amountLacking: 'the printed line shows an amount this line lacks',
  noText: 'read from a photo or a scan: check it against the paper',
  notFound: 'the printed line was not found in the document',
  moreAmounts: 'the printed line shows more amounts than were read',
  uncostable: 'the unit is not one the application can cost',
  numberLacking: 'the printed line shows a number but no amount was read',
  choice: 'the printed line offers a choice: decide which one is used',
  shared: 'one amount is printed for two ingredients joined by "and": check which one it is for',
} as const

/*  source: the document text the line was read from, or null for a photo or a scan.
 *  typed: the text comes from the file itself (Word, workbook), where a table row may be flattened; a PDF text
 *  layer must hold the printed line as written. */
export function lineCheck(
  line: TranscribedLine,
  q: number | null,
  source: string | null,
  typed: boolean,
): string | null {
  const ev = flat(line.evidence ?? '')
  const name = line.nameText ?? ''
  if (!nameTokens(name).length) return REASON.noName
  if (line.legibility === 'unclear') return REASON.unclear
  if (line.quantityText && q === null) return REASON.unparsed
  if (line.quantityText && !ev.includes(flat(line.quantityText))) return REASON.amountNotPrinted
  if (line.unitText && !ev.includes(flat(line.unitText))) return REASON.unitNotPrinted
  if (!nameTokens(name).every((w) => ev.includes(w.slice(0, 4)))) return REASON.nameNotPrinted
  if (holdsSeveral(name)) return REASON.several
  const first = name
    .split(/\s+/)[0]
    ?.toLowerCase()
    .replace(/^[(,.]+|[(,.]+$/g, '')
  const sizeOnly = !!line.unitText && SIZE_WORDS.has(line.unitText.trim().toLowerCase())
  if ((!line.unitText || sizeOnly) && first && UNIT_WORD_FIRST.has(first)) return REASON.unitInName
  if (!line.quantityText && !line.amountNote && amountsPrinted(line.evidence ?? '') > 0)
    return REASON.amountLacking
  if (source === null) return REASON.noText
  const core = ev.replace(/^[\s\-•*]+/, '').trim()
  if (core && flat(source).includes(core)) return null
  if (typed && nameInSource(source, name) && (q === null || amountNear(source, name, q, 80)))
    return null
  return REASON.notFound
}

/* A unit the costing knows (or the organization may add): anything else cannot be costed as written. */
export const costable = (code: string) => isBuiltInUnit(code) || isBuiltInUnit(normalizeUnit(code))
