import { dimensionOf, normalizeUnit, recipeUnit } from '../../costing/units'
import type { RecipeLine } from './extraction'

const AMOUNTS = new Set([
  'to taste',
  'as needed',
  'as required',
  'for frying',
  'to fry',
  'for deep frying',
  'to deep fry',
  'to garnish',
  'for garnish',
  'garnish',
  'for serving',
  'to serve',
  'for dusting',
  'to dust',
  'for greasing',
  'to grease',
  'to finish',
  't.taste',
  'sprinkle',
  'drizzle',
  'dust',
  'splash',
])
const STATES = new Set([
  'optional',
  'chilled',
  'cold',
  'warm',
  'hot',
  'softened',
  'melted',
  'frozen',
  'room temperature',
  'at room temperature',
])

const VULGAR: Record<string, number> = {
  '½': 1 / 2,
  '⅓': 1 / 3,
  '⅔': 2 / 3,
  '¼': 1 / 4,
  '¾': 3 / 4,
  '⅛': 1 / 8,
  '⅜': 3 / 8,
  '⅝': 5 / 8,
  '⅞': 7 / 8,
}
const PLAIN = /^(?:(\d+(?:\.\d+)?)|(\d+)?[\s-]*(?:([½⅓⅔¼¾⅛⅜⅝⅞])|(\d+)\s*\/\s*(\d+)))$/

export function plainAmount(text: string): number | null {
  const m = PLAIN.exec(text.trim())
  if (!m) return null
  if (m[1] !== undefined) return Number(m[1])
  const whole = m[2] === undefined ? 0 : Number(m[2])
  if (m[3] !== undefined) return whole + VULGAR[m[3]]
  const below = Number(m[5])
  return below > 0 ? whole + Number(m[4]) / below : null
}

const phraseOf = (text: string) => text.trim().toLowerCase().replace(/\s+/g, ' ')

export const isAmountPhrase = (phrase: string) => AMOUNTS.has(phraseOf(phrase))

export const mayBeLeftOut = (phrase: string) =>
  isAmountPhrase(phrase) || phraseOf(phrase) === 'optional'

export const withoutAmount = (rawName: string) =>
  rawName
    .split(',')
    .filter((part, at) => at === 0 || !isAmountPhrase(part))
    .join(',')

export function amountInName(
  line: Pick<RecipeLine, 'rawName' | 'quantity' | 'unit'>,
): string | null {
  if (line.quantity > 0 || isAmountPhrase(recipeUnit(line.unit))) return null
  return (
    line.rawName
      .split(',')
      .slice(1)
      .map(phraseOf)
      .find((part) => AMOUNTS.has(part)) ?? null
  )
}
const COUNTED = new Set([
  'whole',
  'large',
  'medium',
  'small',
  'extra large',
  'jumbo',
  'halves',
  'sticks',
  'stick',
  'wedge',
  'wedges',
  'each(small)',
  'each halved',
  'egg',
  'eggs',
  'bone',
  'bones',
  'leaf',
  'leaves',
  'thick cut',
  'thin cut',
])

const measured = (unit: string) => dimensionOf(normalizeUnit(recipeUnit(unit))) !== null
const PACK = /^\(\s*(\d+(?:\.\d+)?)\s*([a-z]+)\.?\s*\)$/

export function readMeasure(
  line: RecipeLine,
  orgUnits: ReadonlySet<string> = new Set(),
): {
  line: RecipeLine
  note: string | null
  unmeasured: boolean
} {
  const said = amountInName(line)
  if (said) {
    const word = normalizeUnit(said)
    if (orgUnits.has(word))
      return { line: { ...line, quantity: 1, unit: word }, note: null, unmeasured: false }
    return { line: { ...line, quantity: 0, unit: '' }, note: said, unmeasured: true }
  }
  const unit = recipeUnit(line.unit)
  const phrase = phraseOf(unit)
  const named = normalizeUnit(phrase)
  if (named && orgUnits.has(named))
    return {
      line: { ...line, quantity: line.quantity > 0 ? line.quantity : 1, unit: named },
      note: null,
      unmeasured: false,
    }
  if (AMOUNTS.has(phrase) || STATES.has(phrase) || (COUNTED.has(phrase) && !(line.quantity > 0)))
    return { line: { ...line, quantity: 0, unit: '' }, note: phrase, unmeasured: true }
  if (COUNTED.has(phrase) && line.quantity > 0)
    return { line: { ...line, unit: 'ea' }, note: phrase, unmeasured: false }
  const pack = PACK.exec(phrase)
  if (pack && measured(pack[2]) && line.quantity > 0)
    return {
      line: { ...line, quantity: line.quantity * Number(pack[1]), unit: recipeUnit(pack[2]) },
      note: phrase,
      unmeasured: false,
    }
  const [first, ...rest] = phrase.split(' ')
  if (rest.length > 0 && measured(first) && rest.every((word) => /^[a-z]+$/.test(word))) {
    const words = rest.filter((word) => word !== 'of')
    return {
      line: { ...line, unit: recipeUnit(first) },
      note: words.length > 0 ? words.join(' ') : null,
      unmeasured: false,
    }
  }
  return { line: unit === line.unit ? line : { ...line, unit }, note: null, unmeasured: false }
}
