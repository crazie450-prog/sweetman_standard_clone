import { theoreticalUsage } from './theoretical-usage'
import {
  foodCostVariance,
  type StockHeld,
  type StockMovement,
  type VarianceInput,
} from './variance'

const KITCHEN = 'kitchen'

const counted = (
  ingredientId: string,
  type: 'USE' | 'WASTE',
  quantity: number,
): StockMovement[] => [
  { ingredientId, locationId: KITCHEN, type: 'COUNT', quantity: 50, period: 'before' },
  { ingredientId, locationId: KITCHEN, type, quantity: -quantity, period: 'during' },
]

const matching = (stock: StockMovement[]): StockHeld[] => {
  const held = new Map<string, StockHeld>()
  for (const { ingredientId, locationId, quantity } of stock) {
    const key = `${ingredientId}|${locationId ?? ''}`
    const row = held.get(key) ?? { ingredientId, locationId, onHand: 0 }
    row.onHand += quantity
    held.set(key, row)
  }
  return [...held.values()]
}

const base: VarianceInput = {
  ingredients: [
    { id: 'flour', costPerUnit: 2, category: 'Dry' },
    { id: 'cream', costPerUnit: 5, category: 'Dairy' },
  ],
  recipes: [
    {
      id: 'r1',
      portions: 2,
      yieldAmount: null,
      yieldUnit: null,
      ingredients: [{ ingredientId: 'flour', quantity: 4 }],
      components: [],
    },
    {
      id: 'r2',
      portions: 1,
      yieldAmount: null,
      yieldUnit: null,
      ingredients: [{ ingredientId: 'cream', quantity: 1 }],
      components: [{ componentId: 'r1', quantity: 1, unit: 'portion' }],
    },
  ],
  menuItems: [{ id: 'm1', name: 'Cream Pie', recipes: [{ recipeId: 'r2', portions: 1 }] }],
  sales: [{ menuItemId: 'm1', quantity: 3, locationId: KITCHEN }],
  stock: [...counted('flour', 'USE', 5), ...counted('cream', 'USE', 4)],
  held: [],
}

describe('foodCostVariance', () => {
  it('expands nested recipes into theoretical usage and costs it', () => {
    const r = foodCostVariance(base)
    expect(r.theoreticalCost).toBe(27)
    expect(r.comparedTheoreticalCost).toBe(27)
    expect(r.actualCost).toBe(30)
    expect(r.variance).toBe(3)
    expect(r.variancePct).toBe(11.1)
  })

  it('breaks variance down by category, largest gap first', () => {
    const r = foodCostVariance(base)
    expect(r.byCategory[0]).toEqual({ category: 'Dairy', theoretical: 15, actual: 20, variance: 5 })
    expect(r.byCategory).toContainEqual({
      category: 'Dry',
      theoretical: 12,
      actual: 10,
      variance: -2,
    })
  })

  it('costs each dish that was sold, standard against actual, with its share of waste', () => {
    const r = foodCostVariance({
      ...base,
      menuItems: [
        { id: 'm1', name: 'Cream Pie', recipes: [{ recipeId: 'r2', portions: 1 }] },
        { id: 'm2', name: 'Flatbread', recipes: [{ recipeId: 'r1', portions: 1 }] },
      ],
      sales: [
        { menuItemId: 'm1', quantity: 3, locationId: KITCHEN },
        { menuItemId: 'm2', quantity: 1, locationId: KITCHEN },
      ],
      stock: [...counted('flour', 'WASTE', 5), ...counted('cream', 'USE', 4)],
    })

    expect(r.wasteCost).toBe(10)
    const pie = r.byDish.find((d) => d.menuItemId === 'm1')
    const flatbread = r.byDish.find((d) => d.menuItemId === 'm2')

    expect(pie).toEqual({
      menuItemId: 'm1',
      name: 'Cream Pie',
      quantity: 3,
      standardCost: 27,
      actualCost: 27.5,
      wasteCost: 7.5,
      variance: 0.5,
    })
    expect(flatbread).toEqual({
      menuItemId: 'm2',
      name: 'Flatbread',
      quantity: 1,
      standardCost: 4,
      actualCost: 2.5,
      wasteCost: 2.5,
      variance: -1.5,
    })
    expect(r.byDish[0].menuItemId).toBe('m2')
  })

  it('names a dish nothing was sold of nowhere in the dish breakdown', () => {
    const r = foodCostVariance({
      ...base,
      menuItems: [
        { id: 'm1', name: 'Cream Pie', recipes: [{ recipeId: 'r2', portions: 1 }] },
        { id: 'm2', name: 'Never Ordered', recipes: [{ recipeId: 'r1', portions: 1 }] },
      ],
    })
    expect(r.byDish.map((d) => d.menuItemId)).toEqual(['m1'])
  })

  it('reads a recipe line in the unit its ingredient is stocked and priced in', () => {
    const r = foodCostVariance({
      ...base,
      ingredients: [{ id: 'butter', costPerUnit: 10, category: 'Dairy', unit: 'kg' }],
      recipes: [
        {
          id: 'r3',
          portions: 1,
          yieldAmount: null,
          yieldUnit: null,
          ingredients: [{ ingredientId: 'butter', quantity: 200, unit: 'g' }],
          components: [],
        },
      ],
      menuItems: [{ id: 'm3', name: 'Toast', recipes: [{ recipeId: 'r3', portions: 1 }] }],
      sales: [{ menuItemId: 'm3', quantity: 1 }],
      stock: [],
    })
    expect(r.theoreticalCost).toBe(2)
  })

  it('returns a null percentage when nothing was sold', () => {
    const r = foodCostVariance({ ...base, sales: [] })
    expect(r.theoreticalCost).toBe(0)
    expect(r.variancePct).toBeNull()
  })

  it('does not loop forever on a circular recipe graph', () => {
    const cyclic: VarianceInput = {
      ...base,
      recipes: [
        {
          id: 'a',
          portions: 1,
          yieldAmount: null,
          yieldUnit: null,
          ingredients: [{ ingredientId: 'flour', quantity: 1 }],
          components: [{ componentId: 'b', quantity: 1, unit: 'portion' }],
        },
        {
          id: 'b',
          portions: 1,
          yieldAmount: null,
          yieldUnit: null,
          ingredients: [{ ingredientId: 'cream', quantity: 1 }],
          components: [{ componentId: 'a', quantity: 1, unit: 'portion' }],
        },
      ],
      menuItems: [{ id: 'm1', name: 'Loop', recipes: [{ recipeId: 'a', portions: 1 }] }],
      sales: [{ menuItemId: 'm1', quantity: 1 }],
    }
    expect(() => foodCostVariance(cyclic)).not.toThrow()
  })

  it('compares the counted ingredients with their own theoretical cost, and keeps the full one apart', () => {
    const r = foodCostVariance({ ...base, stock: counted('flour', 'USE', 5) })
    expect(r.theoreticalCost).toBe(27)
    expect(r.comparedTheoreticalCost).toBe(12)
    expect(r.actualCost).toBe(10)
    expect(r.variance).toBe(-2)
    expect(r.variancePct).toBe(-16.7)
    expect(r.coverage).toEqual({ state: 'partial', counted: 1, insufficient: 1 })
    expect(r.byCategory).toContainEqual({
      category: 'Dry',
      theoretical: 12,
      actual: 10,
      variance: -2,
    })
    expect(r.byCategory).toContainEqual({
      category: 'Dairy',
      theoretical: 15,
      actual: 0,
      variance: 0,
    })
    expect(r.byDish.find((d) => d.menuItemId === 'm1')).toEqual({
      menuItemId: 'm1',
      name: 'Cream Pie',
      quantity: 3,
      standardCost: 27,
      actualCost: 10,
      wasteCost: 0,
      variance: -2,
    })
  })

  it("compares each location's counted ingredients with that location's own usage", () => {
    const r = foodCostVariance({
      ...base,
      sales: [
        { menuItemId: 'm1', quantity: 3, locationId: 'downtown' },
        { menuItemId: 'm1', quantity: 1, locationId: 'riverside' },
      ],
      stock: [
        {
          ingredientId: 'flour',
          locationId: 'downtown',
          type: 'COUNT',
          quantity: 50,
          period: 'before',
        },
        {
          ingredientId: 'flour',
          locationId: 'downtown',
          type: 'USE',
          quantity: -5,
          period: 'during',
        },
      ],
    })
    expect(r.theoreticalCost).toBe(36)
    expect(r.comparedTheoreticalCost).toBe(12)
    expect(r.variance).toBe(-2)
    expect(r.coverage).toEqual({ state: 'partial', counted: 1, insufficient: 3 })
  })
})

describe('theoreticalUsage', () => {
  const recipe = (
    id: string,
    ingredients: { ingredientId: string; quantity: number; unit?: string }[],
    components: { componentId: string; quantity: number; unit: string }[] = [],
  ) => ({
    id,
    portions: 1,
    yieldAmount: null,
    yieldUnit: null,
    ingredients,
    components,
  })

  it('crosses dimensions through a recorded rule for the ingredient it names', () => {
    const { total } = theoreticalUsage({
      recipes: [recipe('omelette', [{ ingredientId: 'eggs', quantity: 3, unit: 'ea' }])],
      menuItems: [{ id: 'm', name: 'Omelette', recipes: [{ recipeId: 'omelette', portions: 1 }] }],
      sales: [{ menuItemId: 'm', quantity: 10 }],
      units: new Map([['eggs', 'kg']]),
      conversions: (id) => (id === 'eggs' ? [{ fromUnit: 'ea', toUnit: 'g', factor: 50 }] : []),
    })
    expect(total.get('eggs')).toBeCloseTo(1.5, 6)
  })

  it('adds nothing for a component the graph does not carry, and still counts the rest', () => {
    const { total, soldPerDish } = theoreticalUsage({
      recipes: [
        recipe(
          'plate',
          [{ ingredientId: 'beef', quantity: 250, unit: 'g' }],
          [{ componentId: 'elsewhere', quantity: 1, unit: 'portion' }],
        ),
      ],
      menuItems: [{ id: 'm', name: 'Plate', recipes: [{ recipeId: 'plate', portions: 1 }] }],
      sales: [{ menuItemId: 'm', quantity: 4 }],
      units: new Map([['beef', 'kg']]),
    })
    expect(total.get('beef')).toBe(1)
    expect([...total.keys()]).toEqual(['beef'])
    expect(soldPerDish.get('m')).toBe(4)
  })

  it('takes a component stated in grams out of a batch whose yield is stated in kilograms', () => {
    const { total } = theoreticalUsage({
      recipes: [
        {
          ...recipe('stock', [{ ingredientId: 'bones', quantity: 2, unit: 'kg' }]),
          portions: 10,
          yieldAmount: 4,
          yieldUnit: 'kg',
        },
        recipe('soup', [], [{ componentId: 'stock', quantity: 300, unit: 'g' }]),
      ],
      menuItems: [{ id: 'm', name: 'Soup', recipes: [{ recipeId: 'soup', portions: 1 }] }],
      sales: [{ menuItemId: 'm', quantity: 1 }],
      units: new Map([['bones', 'kg']]),
    })
    expect(total.get('bones')).toBeCloseTo(0.15, 6)
  })

  it('ignores a sale of a dish it does not know', () => {
    const { total } = theoreticalUsage({
      recipes: [recipe('plate', [{ ingredientId: 'beef', quantity: 1 }])],
      menuItems: [],
      sales: [{ menuItemId: 'gone', quantity: 5 }],
    })
    expect(total.size).toBe(0)
  })
})

describe('actual food cost from opening stock, purchases and closing stock', () => {
  const beef = { id: 'beef', costPerUnit: 4, category: 'Meat', unit: 'kg' }
  const at = (
    ingredientId: string,
    locationId: string,
    type: StockMovement['type'],
    quantity: number,
    period: StockMovement['period'],
  ): StockMovement => ({ ingredientId, locationId, type, quantity, period })
  const report = (stock: StockMovement[], ingredients = [beef], held = matching(stock)) =>
    foodCostVariance({ recipes: [], menuItems: [], sales: [], stock, held, ingredients })

  it('is opening plus received minus closing, valued at the shared price', () => {
    const r = report([
      at('beef', 'downtown', 'COUNT', 20, 'before'),
      at('beef', 'downtown', 'RECEIVE', 10, 'during'),
      at('beef', 'downtown', 'USE', -5, 'during'),
    ])
    expect(r.basis).toEqual({ opening: 80, received: 40, closing: 100, used: 20, corrections: 0 })
    expect(r.actualCost).toBe(20)
    expect(r.basis.opening + r.basis.received - r.basis.closing).toBe(r.actualCost)
    expect(r.coverage).toEqual({ state: 'complete', counted: 1, insufficient: 0 })
  })

  it('catches what left the shelf without a record through the closing count', () => {
    const r = report([
      at('beef', 'downtown', 'COUNT', 20, 'before'),
      at('beef', 'downtown', 'RECEIVE', 10, 'during'),
      at('beef', 'downtown', 'USE', -5, 'during'),
      at('beef', 'downtown', 'WASTE', -1, 'during'),
      at('beef', 'downtown', 'COUNT', -2.5, 'during'),
    ])
    expect(r.actualCost).toBe(34)
    expect(r.wasteCost).toBe(4)
    expect(r.basis).toEqual({ opening: 80, received: 40, closing: 86, used: 20, corrections: 10 })
  })

  it('leaves an ingredient never counted at its location out of the total, and counts it', () => {
    const r = report([
      at('beef', 'downtown', 'COUNT', 20, 'before'),
      at('beef', 'downtown', 'USE', -5, 'during'),
      at('beef', 'riverside', 'RECEIVE', 10, 'during'),
      at('beef', 'riverside', 'USE', -5, 'during'),
    ])
    expect(r.coverage).toEqual({ state: 'partial', counted: 1, insufficient: 1 })
    expect(r.actualCost).toBe(20)
  })

  it('says none when nothing was counted, and adds nothing up', () => {
    const r = report([
      at('beef', 'riverside', 'RECEIVE', 10, 'during'),
      at('beef', 'riverside', 'USE', -5, 'during'),
      at('beef', 'riverside', 'WASTE', -1, 'during'),
    ])
    expect(r.coverage).toEqual({ state: 'none', counted: 0, insufficient: 1 })
    expect(r.actualCost).toBe(0)
    expect(r.wasteCost).toBe(0)
    expect(r.basis).toEqual({ opening: 0, received: 0, closing: 0, used: 0, corrections: 0 })
  })

  it('marks an ingredient a dish sold at a location calls for, never counted there, insufficient', () => {
    const r = foodCostVariance({
      ingredients: [beef],
      recipes: [
        {
          id: 'steak',
          portions: 1,
          yieldAmount: null,
          yieldUnit: null,
          ingredients: [{ ingredientId: 'beef', quantity: 0.5 }],
          components: [],
        },
      ],
      menuItems: [{ id: 'm', name: 'Steak', recipes: [{ recipeId: 'steak', portions: 1 }] }],
      sales: [{ menuItemId: 'm', quantity: 10, locationId: 'airport' }],
      stock: [],
      held: [],
    })
    expect(r.theoreticalCost).toBe(20)
    expect(r.coverage).toEqual({ state: 'none', counted: 0, insufficient: 1 })
    expect(r.actualCost).toBe(0)
  })

  it('takes a count that changed nothing as a baseline', () => {
    const r = report([
      at('beef', 'downtown', 'COUNT', 0, 'before'),
      at('beef', 'downtown', 'USE', -5, 'during'),
    ])
    expect(r.coverage.state).toBe('complete')
    expect(r.actualCost).toBe(20)
  })

  it('reconciles the basis to the cent with fractional quantities and prices', () => {
    const r = report(
      [
        at('a', 'k', 'COUNT', 3.333, 'before'),
        at('a', 'k', 'RECEIVE', 1.111, 'during'),
        at('a', 'k', 'USE', -0.777, 'during'),
        at('a', 'k', 'WASTE', -0.333, 'during'),
        at('b', 'k', 'COUNT', 2.5, 'before'),
        at('b', 'k', 'USE', -1.005, 'during'),
        at('b', 'k', 'COUNT', -0.115, 'during'),
      ],
      [
        { id: 'a', costPerUnit: 3.3333, category: 'Dry', unit: 'kg' },
        { id: 'b', costPerUnit: 7.77, category: 'Dairy', unit: 'l' },
      ],
    )
    const c = (value: number) => Math.round(value * 100)
    expect(c(r.basis.opening) + c(r.basis.received) - c(r.basis.closing)).toBe(c(r.actualCost))
    expect(c(r.basis.used) + c(r.wasteCost) + c(r.basis.corrections)).toBe(c(r.actualCost))
  })

  it('closes at the shelf when the stock was set without a movement and counted once', () => {
    const r = report(
      [at('beef', 'downtown', 'COUNT', -1, 'during')],
      [beef],
      [{ ingredientId: 'beef', locationId: 'downtown', onHand: 6.5 }],
    )
    expect(r.basis.closing).toBe(26)
    expect(r.basis.opening).toBe(30)
    expect(r.actualCost).toBe(4)
  })

  it('takes what moved after the period off the shelf to find its closing stock', () => {
    const r = report(
      [
        at('beef', 'downtown', 'COUNT', 0, 'before'),
        at('beef', 'downtown', 'USE', -2, 'during'),
        at('beef', 'downtown', 'RECEIVE', 10, 'after'),
      ],
      [beef],
      [{ ingredientId: 'beef', locationId: 'downtown', onHand: 18 }],
    )
    expect(r.basis).toEqual({ opening: 40, received: 0, closing: 32, used: 8, corrections: 0 })
    expect(r.actualCost).toBe(8)
  })

  it('moves the basis with the stock on the shelf, never the actual or the coverage', () => {
    const stock = [
      at('beef', 'downtown', 'COUNT', 20, 'before'),
      at('beef', 'downtown', 'RECEIVE', 10, 'during'),
      at('beef', 'downtown', 'USE', -5, 'during'),
    ]
    const matched = report(stock)
    const shelf = report(
      stock,
      [beef],
      [{ ingredientId: 'beef', locationId: 'downtown', onHand: 40 }],
    )
    expect(shelf.actualCost).toBe(matched.actualCost)
    expect(shelf.coverage).toEqual(matched.coverage)
    expect(shelf.basis.closing).toBe(160)
    expect(shelf.basis.opening).toBe(140)
  })

  it('leaves a count with no location out of the actual and the basis, and counts it as not counted', () => {
    const r = report(
      [
        { ingredientId: 'beef', locationId: null, type: 'COUNT', quantity: 5, period: 'during' },
        { ingredientId: 'beef', locationId: null, type: 'RECEIVE', quantity: 10, period: 'after' },
      ],
      [beef],
      [],
    )
    expect(r.basis.opening).toBeGreaterThanOrEqual(0)
    expect(r.basis.closing).toBeGreaterThanOrEqual(0)
    expect(r.basis).toEqual({ opening: 0, received: 0, closing: 0, used: 0, corrections: 0 })
    expect(r.actualCost).toBe(0)
    expect(r.coverage).toEqual({ state: 'none', counted: 0, insufficient: 1 })
  })

  it('keeps a counted location as it was beside a count with no location', () => {
    const located = [
      at('beef', 'downtown', 'COUNT', 20, 'before'),
      at('beef', 'downtown', 'RECEIVE', 10, 'during'),
      at('beef', 'downtown', 'USE', -5, 'during'),
    ]
    const alone = report(located)
    const beside = report(
      [
        ...located,
        { ingredientId: 'beef', locationId: null, type: 'COUNT', quantity: 3, period: 'during' },
      ],
      [beef],
      matching(located),
    )
    expect(beside.actualCost).toBe(alone.actualCost)
    expect(beside.basis).toEqual(alone.basis)
    expect(beside.coverage).toEqual({ state: 'partial', counted: 1, insufficient: 1 })
  })

  it('adds no line for stock on a shelf that nothing moved, sold or counted', () => {
    const r = report([], [beef], [{ ingredientId: 'beef', locationId: 'downtown', onHand: 7 }])
    expect(r.coverage).toEqual({ state: 'none', counted: 0, insufficient: 0 })
    expect(r.basis).toEqual({ opening: 0, received: 0, closing: 0, used: 0, corrections: 0 })
  })
})
