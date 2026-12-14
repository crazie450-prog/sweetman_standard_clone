import {
  scoreExtraction,
  scoreRecipeFile,
  accuracy,
  precision,
  inventionRate,
  shown,
} from './extraction-score'
import type { InvoicePayload, RecipePayload } from './extraction'

const invoice = (over: Partial<InvoicePayload> = {}): InvoicePayload => ({
  kind: 'invoice',
  vendorName: 'Sunrise Produce',
  number: 'A-1',
  items: [{ rawName: 'Yellow Onions', quantity: 10, unit: 'kg', unitPrice: 1.2 }],
  ...over,
})

describe('scoreExtraction', () => {
  it('gives a perfect score to an exact match', () => {
    const s = scoreExtraction(invoice(), invoice())
    expect(accuracy(s)).toBe(1)
  })

  it('counts only fields present in the expected payload', () => {
    const s = scoreExtraction(
      invoice({ invoiceDate: undefined }),
      invoice({ invoiceDate: undefined }),
    )
    // vendorName, number + line matchKey + quantity/unit/unitPrice = 6 fields
    expect(s.total).toBe(6)
    expect(s.correct).toBe(6)
  })

  it('measures the line total when the document states one', () => {
    const withTotal = invoice({
      items: [
        { rawName: 'Yellow Onions', quantity: 10, unit: 'kg', unitPrice: 1.2, lineTotal: 12 },
      ],
    })
    const missed = invoice({
      items: [
        { rawName: 'Yellow Onions', quantity: 10, unit: 'kg', unitPrice: 1.2, lineTotal: 99 },
      ],
    })
    expect(scoreExtraction(withTotal, withTotal).total).toBe(
      scoreExtraction(invoice(), invoice()).total + 1,
    )
    expect(scoreExtraction(withTotal, missed).correct).toBe(
      scoreExtraction(withTotal, withTotal).total - 1,
    )
  })

  it('penalises a wrong field but keeps the rest', () => {
    const s = scoreExtraction(invoice(), invoice({ number: 'WRONG' }))
    expect(s.correct).toBe(s.total - 1)
  })

  it('matches line items by name regardless of order', () => {
    const two = invoice({
      items: [
        { rawName: 'Yellow Onions', quantity: 10, unit: 'kg', unitPrice: 1.2 },
        { rawName: 'Garlic', quantity: 2, unit: 'kg', unitPrice: 5 },
      ],
    })
    const reversed = invoice({
      items: [
        { rawName: 'Garlic', quantity: 2, unit: 'kg', unitPrice: 5 },
        { rawName: 'Yellow Onions', quantity: 10, unit: 'kg', unitPrice: 1.2 },
      ],
    })
    expect(accuracy(scoreExtraction(two, reversed))).toBe(1)
  })

  it('tolerates a one-cent rounding difference on numbers', () => {
    const s = scoreExtraction(
      invoice(),
      invoice({ items: [{ rawName: 'Yellow Onions', quantity: 10, unit: 'kg', unitPrice: 1.21 }] }),
    )
    expect(accuracy(s)).toBe(1)
  })

  it('scores zero when the extractor returned nothing', () => {
    const s = scoreExtraction(invoice(), undefined)
    expect(s.correct).toBe(0)
    expect(s.total).toBeGreaterThan(0)
  })

  it('scores zero when the kind does not match', () => {
    const s = scoreExtraction(invoice(), { kind: 'menu', name: 'x', items: [] })
    expect(s.correct).toBe(0)
  })
})

describe('what the extractor returned beyond what was expected', () => {
  it('counts an invented line: precision falls below 1 and recall stays where it was', () => {
    const padded = invoice({
      items: [
        ...invoice().items,
        { rawName: 'Truffle Oil', quantity: 1, unit: 'l', unitPrice: 40 },
      ],
    })
    const exact = scoreExtraction(invoice(), invoice())
    const extra = scoreExtraction(invoice(), padded)
    expect(extra).toMatchObject({ returned: 2, invented: 1 })
    expect(precision(extra)).toBe(0.5)
    expect(inventionRate(extra)).toBe(0.5)
    expect(accuracy(extra)).toBe(accuracy(exact))
  })

  it('gives a perfect extraction precision 1 and no invented line', () => {
    const s = scoreExtraction(invoice(), invoice())
    expect(s).toMatchObject({ returned: 1, invented: 0 })
    expect(precision(s)).toBe(1)
    expect(inventionRate(s)).toBe(0)
  })

  it('has no precision when nothing was returned, and shows it as n/a', () => {
    for (const s of [
      scoreExtraction(invoice(), invoice({ items: [] })),
      scoreExtraction(invoice(), undefined),
    ]) {
      expect(precision(s)).toBeNull()
      expect(inventionRate(s)).toBeNull()
      expect(shown(precision(s))).toBe('n/a')
    }
  })

  it('divides by nothing for a fixture that expects no lines', () => {
    const s = scoreExtraction(invoice({ items: [] }), invoice())
    expect(accuracy(s)).toBe(1)
    expect(precision(s)).toBe(0)
    expect(inventionRate(s)).toBe(1)
    const none = scoreExtraction(invoice({ items: [] }), invoice({ items: [] }))
    expect(precision(none)).toBeNull()
    expect(Number.isNaN(accuracy(none))).toBe(false)
  })

  it('shows a share as a percentage with one decimal', () => {
    expect(shown(0.5)).toBe('50.0%')
    expect(shown(1)).toBe('100.0%')
  })
})

describe('scoreRecipeFile', () => {
  const dish: RecipePayload = {
    kind: 'recipe',
    name: 'Glazed Pork Belly',
    items: [{ rawName: 'Pork Belly', quantity: 6, unit: 'lb' }],
    subRecipes: [
      {
        name: 'Soy Glaze',
        items: [
          { rawName: 'Soy Sauce', quantity: 1, unit: 'cup' },
          { rawName: 'Honey', quantity: 2, unit: 'tbsp' },
        ],
      },
    ],
  }

  it('scores every recipe of a file with the lines of its sub-recipes and their names', () => {
    const read: RecipePayload = {
      ...dish,
      name: 'Glazed Pork Belly | Soy Glaze',
      items: [...dish.items, { rawName: 'Soy Glaze', quantity: 1, unit: 'portion' }],
    }
    const s = scoreRecipeFile([dish], [read])
    expect(s.correct).toBe(s.total - 1)
    expect(s.invented).toBe(0)
    expect(s.returned).toBe(3)
  })

  it('takes a line with no unit as counted in each', () => {
    const wanted: RecipePayload = {
      kind: 'recipe',
      name: 'Pavlova',
      items: [{ rawName: 'egg whites', quantity: 4, unit: '' }],
    }
    const read: RecipePayload = {
      ...wanted,
      items: [{ rawName: 'egg whites', quantity: 4, unit: 'ea' }],
    }
    expect(accuracy(scoreRecipeFile([wanted], [read]))).toBe(1)
  })

  it('counts the lines of a recipe nobody expected as invented', () => {
    const extra: RecipePayload = {
      kind: 'recipe',
      name: 'Staff Meal',
      items: [{ rawName: 'Rice', quantity: 1, unit: 'kg' }],
    }
    const s = scoreRecipeFile([dish], [dish, extra])
    expect(s.invented).toBe(1)
    expect(accuracy(s)).toBe(1)
  })
})
