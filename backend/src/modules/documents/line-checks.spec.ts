import {
  amountNear,
  lineCheck,
  nameInSource,
  parseAmount,
  printedSum,
  REASON,
  unitCode,
  unitOutOfName,
  type TranscribedLine,
} from './line-checks'

describe('reading a printed amount', () => {
  it('reads fractions, mixed numbers, ranges and signs as the first figure printed', () => {
    expect(parseAmount('1 1/2')).toBe(1.5)
    expect(parseAmount('1-1/2')).toBe(1.5)
    expect(parseAmount('1½')).toBe(1.5)
    expect(parseAmount('½')).toBe(0.5)
    expect(parseAmount('1⁄4')).toBe(0.25)
    expect(parseAmount('2-3')).toBe(2)
    expect(parseAmount('2 or 3')).toBe(2)
    expect(parseAmount('.75')).toBe(0.75)
    expect(parseAmount('1,250')).toBe(1250)
    expect(parseAmount('(12.50)')).toBe(-12.5)
    expect(parseAmount('3.00 CR')).toBe(-3)
    expect(parseAmount('a pinch')).toBeNull()
    expect(parseAmount(null)).toBeNull()
    expect(parseAmount('1/0')).toBeNull()
  })

  it('reads the unit as printed into a code, including phrases and a bare T or t', () => {
    expect(unitCode('T')).toBe('tbsp')
    expect(unitCode('t')).toBe('tsp')
    expect(unitCode('Tbl.')).toBe('tbsp')
    expect(unitCode('c.')).toBe('cup')
    expect(unitCode('#')).toBe('lb')
    expect(unitCode('lbs')).toBe('lb')
    expect(unitCode('Pinch of')).toBe('pinch')
    expect(unitCode('ears of')).toBe('ear')
    expect(unitCode('(1 Gallon) Ziplock Bags')).toBe('bag')
    expect(unitCode('#10 can')).toBe('can')
    expect(unitCode('pkg')).toBe('pack')
    expect(unitCode('packages')).toBe('pack')
    expect(unitCode('')).toBeNull()
    expect(unitCode(null)).toBeNull()
  })

  it('adds up a printed sum in one unit of its kind, and leaves a single amount alone', () => {
    expect(printedSum('1 lb, 2 oz')).toEqual([18, 'oz'])
    expect(printedSum('1/2 c plus 2 Tbsp')).toEqual([30, 'tsp'])
    expect(printedSum('2# 8oz')).toEqual([40, 'oz'])
    expect(printedSum('1 cup')).toBeNull()
    expect(printedSum('1 cup, 2 oz')).toBeNull()
  })

  it('moves a counting word read into the name over to the unit, only when an amount was read', () => {
    expect(unitOutOfName('cloves garlic', null, true)).toEqual({
      name: 'garlic',
      unitText: 'cloves',
    })
    expect(unitOutOfName('cloves garlic', null, false)).toEqual({
      name: 'cloves garlic',
      unitText: null,
    })
    expect(unitOutOfName('garlic', 'clove', true)).toEqual({ name: 'garlic', unitText: 'clove' })
    expect(unitOutOfName('large eggs', null, true)).toEqual({ name: 'large eggs', unitText: null })
    expect(unitOutOfName('pkg daikon sprouts', null, true)).toEqual({
      name: 'daikon sprouts',
      unitText: 'pkg',
    })
    expect(unitOutOfName('cloves garlic, chopped', 'large', true)).toEqual({
      name: 'large garlic, chopped',
      unitText: 'cloves',
    })
    expect(unitOutOfName('eggs', 'large', true)).toEqual({ name: 'eggs', unitText: 'large' })
  })
})

describe('checking a transcribed line against the paper', () => {
  const line = (over: Partial<TranscribedLine>): TranscribedLine => ({
    evidence: '2 cups sugar',
    nameText: 'sugar',
    quantityText: '2',
    unitText: 'cups',
    amountNote: null,
    legibility: 'clear',
    ...over,
  })
  const source = 'Shortbread\n2 cups sugar\n1 lb butter\nPinch of salt\nBake at 350'

  it('passes a line whose name, amount and unit are on its printed line, and that line is in the document', () => {
    expect(lineCheck(line({}), 2, source, true)).toBeNull()
    expect(lineCheck(line({}), 2, source, false)).toBeNull()
  })

  it('gives the reason a line cannot be trusted as read', () => {
    expect(lineCheck(line({ nameText: '' }), 2, source, true)).toBe(REASON.noName)
    expect(lineCheck(line({ legibility: 'unclear' }), 2, source, true)).toBe(REASON.unclear)
    expect(lineCheck(line({ quantityText: 'some' }), null, source, true)).toBe(REASON.unparsed)
    expect(lineCheck(line({ quantityText: '3' }), 3, source, true)).toBe(REASON.amountNotPrinted)
    expect(lineCheck(line({ unitText: 'tbsp' }), 2, source, true)).toBe(REASON.unitNotPrinted)
    expect(lineCheck(line({ nameText: 'brown sugar' }), 2, source, true)).toBe(
      REASON.nameNotPrinted,
    )
    expect(
      lineCheck(
        line({
          evidence: 'cups sugar',
          quantityText: null,
          unitText: null,
          nameText: 'cups sugar',
        }),
        null,
        source,
        true,
      ),
    ).toBe(REASON.unitInName)
    expect(lineCheck(line({ quantityText: null, unitText: null }), null, source, true)).toBe(
      REASON.amountLacking,
    )
    expect(lineCheck(line({}), 2, null, false)).toBe(REASON.noText)
    expect(
      lineCheck(
        line({ evidence: '2 cups sugar, sifted twice', nameText: 'sugar' }),
        2,
        'nothing like it',
        false,
      ),
    ).toBe(REASON.notFound)
  })

  it('finds a typed line whose row was flattened, by its name and an amount printed beside it', () => {
    const table = 'qty. | product\n2 | cups\nsugar | fine'
    expect(nameInSource(table, 'sugar')).toBe(true)
    expect(amountNear(table, 'sugar', 2, 80)).toBe(true)
    expect(lineCheck(line({ evidence: '2 | cups | sugar' }), 2, table, true)).toBeNull()
    expect(lineCheck(line({ evidence: '2 | cups | sugar' }), 2, table, false)).toBe(REASON.notFound)
  })
})
