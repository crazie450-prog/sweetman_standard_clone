import { REASON } from './line-checks'
import {
  INVOICE_REASON,
  invoicesOf,
  numberedLines,
  pdfRoute,
  PIECE_CHARS,
  readAsOther,
  recipesOf,
  RECIPE_BY_COPY,
  RECIPE_BY_NUMBER,
  splitAtStarts,
  transcribe,
  type Ask,
  type Piece,
} from './transcribe'

type Sent = { system: string; pieces: Piece[]; schema: object }

const asking = (reply: (sent: Sent) => unknown) => {
  const sent: Sent[] = []
  const ask: Ask = async (system, pieces, schema) => {
    const call = { system, pieces, schema }
    sent.push(call)
    return { parsed: reply(call), inputTokens: 10, outputTokens: 5 }
  }
  return { ask, sent }
}

const documentOf = (sent: Sent) =>
  sent.pieces.find(
    (p): p is { kind: 'text'; text: string } => p.kind === 'text' && p.text.startsWith('DOCUMENT:'),
  )?.text ?? ''

describe('reading a recipe by the numbers of its printed lines', () => {
  const paper = [
    'Shortbread',
    'Makes 24 cookies',
    '2 cups flour',
    '1 lb, 2 oz butter',
    '½ cup sugar',
    'salt to taste',
    '2 or 3 drops vanilla',
    'Bake at 325 until pale gold.',
  ].join('\n')

  const answer = {
    k: 'recipe',
    r: [
      {
        t: 'Shortbread',
        y: null,
        p: 'Makes 24 cookies',
        c: [],
        i: [
          { l: [3], s: null, n: 'flour', q: '2', u: 'cups', a: null, g: 'c' },
          { l: [4], s: null, n: 'butter', q: '1 lb, 2 oz', u: null, a: null, g: 'c' },
          { l: [5], s: null, n: 'sugar', q: '½', u: 'cup', a: null, g: 'c' },
          { l: [6], s: null, n: 'salt', q: null, u: null, a: 'to taste', g: 'c' },
          { l: [7], s: null, n: 'vanilla', q: '2 or 3', u: 'drops', a: null, g: 'c' },
        ],
      },
    ],
  }

  it('sends the document with every printed line numbered, and reads the answer into lines of its own', async () => {
    const { ask, sent } = asking(() => answer)
    const t = await transcribe({ route: 'lines', texts: [paper], typed: true }, true, ask)
    expect(sent).toHaveLength(1)
    expect(sent[0].system).toBe(RECIPE_BY_NUMBER)
    expect(documentOf(sent[0])).toContain('[3] 2 cups flour')
    expect(documentOf(sent[0])).toContain('[8] Bake at 325 until pale gold.')
    expect(t.inputTokens).toBe(10)

    const [recipe] = recipesOf(t, 'shortbread')
    expect(recipe.name).toBe('Shortbread')
    expect(recipe.portions).toBe(24)
    expect(recipe.items).toEqual([
      { rawName: 'flour', quantity: 2, unit: 'cup' },
      { rawName: 'butter', quantity: 18, unit: 'oz' },
      { rawName: 'sugar', quantity: 0.5, unit: 'cup' },
      { rawName: 'salt', quantity: null, unit: '', note: 'to taste' },
      {
        rawName: 'vanilla',
        quantity: 2,
        unit: 'drop',
        quantityText: '2 or 3',
        check: REASON.uncostable,
      },
    ])
  })

  it('marks a line that offers a choice, and a line whose amount is not on the line it points at', async () => {
    const { ask } = asking(() => ({
      k: 'recipe',
      r: [
        {
          t: 'Shortbread',
          y: null,
          p: null,
          c: [],
          i: [
            { l: [7], s: null, n: 'vanilla', q: '2 or 3', u: null, a: null, g: 'c' },
            { l: [3], s: null, n: 'flour', q: '3', u: 'cups', a: null, g: 'c' },
            { l: [99], s: null, n: 'eggs', q: '2', u: null, a: null, g: 'c' },
          ],
        },
      ],
    }))
    const [recipe] = recipesOf(
      await transcribe({ route: 'lines', texts: [paper], typed: true }, true, ask),
      'x',
    )
    expect(recipe.items.map((l) => l.check)).toEqual([
      REASON.choice,
      REASON.amountNotPrinted,
      REASON.amountNotPrinted,
    ])
  })

  it('marks a name that shares the one amount printed before two names joined by "and"', async () => {
    const text = 'Dressing\n½ tsp Worcestershire & dry mustard\n2 lb beef, Veal Demi, Rosemary'
    const { ask } = asking(() => ({
      k: 'recipe',
      r: [
        {
          t: 'Dressing',
          y: null,
          p: null,
          c: [],
          i: [
            { l: [2], s: null, n: 'Worcestershire', q: '½', u: 'tsp', a: null, g: 'c' },
            { l: [2], s: null, n: 'dry mustard', q: null, u: null, a: null, g: 'c' },
            { l: [3], s: null, n: 'beef', q: '2', u: 'lb', a: null, g: 'c' },
            { l: [3], s: null, n: 'Veal Demi', q: null, u: null, a: null, g: 'c' },
          ],
        },
      ],
    }))
    const [recipe] = recipesOf(
      await transcribe({ route: 'lines', texts: [text], typed: true }, true, ask),
      'x',
    )
    expect(recipe.items.map((l) => l.check ?? null)).toEqual([null, REASON.shared, null, null])
  })

  it('marks a number left unread beside a note, and a note that holds other ingredients with their amounts', async () => {
    const text =
      'Brisket\nJuice of 1 orange\nVeal Breast: 5 each (Spice: 1 quart Morel Powder + 1 quart Rub)\n7-Up soda'
    const { ask } = asking(() => ({
      k: 'recipe',
      r: [
        {
          t: 'Brisket',
          y: null,
          p: null,
          c: [],
          i: [
            { l: [2], s: null, n: 'orange', q: null, u: null, a: 'Juice of', g: 'c' },
            {
              l: [3],
              s: null,
              n: 'Veal Breast',
              q: '5',
              u: 'each',
              a: '(Spice: 1 quart Morel Powder + 1 quart Rub)',
              g: 'c',
            },
            { l: [4], s: null, n: '7-Up soda', q: null, u: null, a: null, g: 'c' },
            { l: [2], s: null, n: 'Juice of 1 orange', q: null, u: null, a: null, g: 'c' },
          ],
        },
      ],
    }))
    const [recipe] = recipesOf(
      await transcribe({ route: 'lines', texts: [text], typed: true }, true, ask),
      'x',
    )
    expect(recipe.items.map((l) => l.check ?? null)).toEqual([
      REASON.numberLacking,
      REASON.several,
      null,
      REASON.numberLacking,
    ])
  })

  it('makes a sub-recipe only of a component another printed line uses, and names an untitled recipe after the file', async () => {
    const text = 'Tart\n1 Basic Pie Dough\nDough:\n2 cups flour\nGarnish:\nmint'
    const { ask } = asking(() => ({
      k: 'recipe',
      r: [
        {
          t: null,
          y: null,
          p: null,
          c: [
            { n: 'Dough', y: '1 crust', w: '1 Basic Pie Dough' },
            { n: 'Garnish', y: null, w: null },
          ],
          i: [
            { l: [2], s: null, n: 'Basic Pie Dough', q: '1', u: null, a: null, g: 'c' },
            { l: [4], s: 'Dough:', n: 'flour', q: '2', u: 'cups', a: null, g: 'c' },
            { l: [6], s: 'Garnish:', n: 'mint', q: null, u: null, a: null, g: 'c' },
          ],
        },
      ],
    }))
    const [recipe] = recipesOf(
      await transcribe({ route: 'lines', texts: [text], typed: true }, true, ask),
      'Onion tart',
    )
    expect(recipe.name).toBe('Onion tart')
    expect(recipe.items.map((l) => l.rawName)).toEqual(['Basic Pie Dough', 'mint'])
    expect(recipe.subRecipes).toEqual([
      {
        name: 'Dough',
        yieldQty: 1,
        yieldUnit: 'crust',
        items: [{ rawName: 'flour', quantity: 2, unit: 'cup' }],
      },
    ])
  })

  it('cuts a long text where its recipes begin and keeps the line numbers of the whole file', async () => {
    const block = (n: number) => [
      `Recipe ${n}`,
      ...Array.from({ length: 60 }, (_, i) => `${i + 1} g ingredient number ${i} of recipe ${n}`),
    ]
    const long = Array.from({ length: 6 }, (_, i) => block(i + 1))
      .flat()
      .join('\n')
    const starts = Array.from({ length: 6 }, (_, i) => 1 + i * 61)
    const { ask, sent } = asking((call) =>
      call.system.startsWith('The document arrives with a number')
        ? { starts }
        : { k: 'recipe', r: [{ t: 'R', y: null, p: null, c: [], i: [] }] },
    )
    await transcribe({ route: 'lines', texts: [long], typed: true }, true, ask)
    const reads = sent.filter((s) => s.system === RECIPE_BY_NUMBER)
    expect(reads.length).toBeGreaterThan(1)
    expect(reads.every((s) => documentOf(s).length <= PIECE_CHARS + 2500)).toBe(true)
    expect(documentOf(reads[1])).toMatch(/^DOCUMENT:\n\[\d{2,}\] Recipe \d/)
  })

  it('splits only at a start line, so no recipe is cut in two', () => {
    const nb = numberedLines(['A', 'a1', 'a2', 'B', 'b1', 'C', 'c1'].join('\n'))
    const pieces = splitAtStarts(nb, [1, 4, 6], 8)
    expect(pieces.map((p) => p.body.split('\n').map((l) => l.slice(0, 3)))).toEqual([
      ['[1]', '[2]', '[3]'],
      ['[4]', '[5]'],
      ['[6]', '[7]'],
    ])
  })
})

describe('reading a recipe from a photo', () => {
  it('asks the model to copy each printed line, and asks a person to check every line read from the image', async () => {
    const photo: Piece = { kind: 'photo', mimeType: 'image/jpeg', data: Buffer.from('jpg') }
    const { ask, sent } = asking(() => ({
      documentKind: 'recipe',
      recipes: [
        {
          titleText: 'Aioli',
          yieldText: '1 qt',
          portionsText: null,
          components: [],
          lines: [
            {
              evidence: '2 cloves garlic',
              section: null,
              nameText: 'garlic',
              quantityText: '2',
              unitText: 'cloves',
              amountNote: null,
              legibility: 'clear',
            },
          ],
        },
      ],
    }))
    const t = await transcribe({ route: 'image', pieces: [photo], layer: null }, true, ask)
    expect(sent[0].system).toBe(RECIPE_BY_COPY)
    expect(sent[0].pieces[0]).toBe(photo)
    const [recipe] = recipesOf(t, 'x')
    expect(recipe).toMatchObject({ name: 'Aioli', yieldQty: 1, yieldUnit: 'qt' })
    expect(recipe.items).toEqual([
      { rawName: 'garlic', quantity: 2, unit: 'clove', check: REASON.noText },
    ])
  })

  it('says what a file is when it holds no recipe at all', async () => {
    const { ask } = asking(() => ({ documentKind: 'menu', recipes: [] }))
    const t = await transcribe({ route: 'image', pieces: [], layer: null }, true, ask)
    expect(recipesOf(t, 'x')).toEqual([])
    expect(readAsOther(t, true)).toBe('it reads as a menu')
    const { ask: otherAsk } = asking(() => ({ documentKind: 'other', recipes: [] }))
    expect(
      readAsOther(
        await transcribe({ route: 'image', pieces: [], layer: null }, true, otherAsk),
        true,
      ),
    ).toBe('it holds no ingredient list')
    const { ask: recipeAsk } = asking(() => ({ documentKind: 'recipe', recipes: [] }))
    expect(
      readAsOther(
        await transcribe({ route: 'image', pieces: [], layer: null }, true, recipeAsk),
        true,
      ),
    ).toBeNull()
  })
})

describe('choosing how a PDF is read', () => {
  const whole: Piece = { kind: 'file', mimeType: 'application/pdf', data: Buffer.from('%PDF') }
  const photo: Piece = { kind: 'photo', mimeType: 'image/png', data: Buffer.from('png') }
  const layer =
    'Lemon tart\n2 cups flour\n1 cup sugar\n4 ea eggs\n1 tbsp zest\nMix and bake for forty minutes in a hot oven.'

  it('reads the text layer as numbered lines when it holds the amounts, even beside a logo or a photo', () => {
    expect(pdfRoute(layer, [], whole)).toEqual({ route: 'lines', texts: [layer], typed: false })
    expect(pdfRoute(layer, [photo, photo], whole)).toEqual({
      route: 'lines',
      texts: [layer],
      typed: false,
    })
  })

  it('reads a scan, or a PDF of photos with no amounts in its text, from the images', () => {
    expect(pdfRoute('', [], whole)).toEqual({ route: 'image', pieces: [whole], layer: null })
    const captions =
      'Our kitchen, photographed for the spring catalogue by the whole team of the restaurant, with thanks to all our growers.'
    const route = pdfRoute(captions, [photo, photo], whole)
    expect(route).toMatchObject({ route: 'image', layer: captions })
    expect(route.route === 'image' && route.pieces.slice(0, 2)).toEqual([photo, photo])
  })
})

describe('reading an invoice', () => {
  const printed = [
    'Ocean Fresh Seafood   Invoice 4471   03/04/26',
    'SF-1107 Salmon fillet atlantic  1 CS  22.5 LB  11.85 /LB  266.63',
    'LEM-2 Lemons  2 CS  30.00  60.00',
    'Fuel surcharge  4.50',
    'Ice  1  12.00  13.00',
  ].join('\n')
  const rows = [
    {
      lines: [2],
      kind: 'item',
      itemCodeText: 'SF-1107',
      descriptionText: 'Salmon fillet atlantic',
      qtyOrderedText: null,
      qtyShippedText: '1',
      unitText: 'CS',
      packText: null,
      unitPriceText: '11.85',
      priceUnitText: '/LB',
      weightText: '22.5 LB',
      extendedPriceText: '266.63',
      legibility: 'clear',
    },
    {
      lines: [3],
      kind: 'item',
      itemCodeText: 'LEM-2',
      descriptionText: 'Lemons',
      qtyOrderedText: null,
      qtyShippedText: '2',
      unitText: 'CS',
      packText: null,
      unitPriceText: '30.00',
      priceUnitText: null,
      weightText: null,
      extendedPriceText: '60.00',
      legibility: 'clear',
    },
    {
      lines: [4],
      kind: 'fee',
      itemCodeText: null,
      descriptionText: 'Fuel surcharge',
      qtyOrderedText: null,
      qtyShippedText: null,
      unitText: null,
      packText: null,
      unitPriceText: null,
      priceUnitText: null,
      weightText: null,
      extendedPriceText: '4.50',
      legibility: 'clear',
    },
    {
      lines: [5],
      kind: 'item',
      itemCodeText: null,
      descriptionText: 'Ice',
      qtyOrderedText: null,
      qtyShippedText: '1',
      unitText: null,
      packText: null,
      unitPriceText: '12.00',
      priceUnitText: null,
      weightText: null,
      extendedPriceText: '13.00',
      legibility: 'clear',
    },
  ]

  it('takes the catch weight as the quantity of a line priced by the pound, and marks a line whose sums disagree', async () => {
    const { ask } = asking(() => ({
      documentKind: 'invoice',
      invoices: [
        {
          vendorText: 'Ocean Fresh Seafood',
          invoiceNumberText: '#4471',
          invoiceDateText: '03/04/26',
          rows,
          subtotalText: null,
          taxText: null,
          otherChargesText: null,
          totalText: '344.13',
        },
      ],
    }))
    const [invoice] = invoicesOf(
      await transcribe({ route: 'lines', texts: [printed], typed: false }, false, ask),
    )
    expect(invoice).toMatchObject({
      vendorName: 'Ocean Fresh Seafood',
      number: '4471',
      invoiceDate: '03/04/26',
      total: 344.13,
    })
    expect(invoice.items).toEqual([
      {
        rawName: 'Salmon fillet atlantic',
        sku: 'SF-1107',
        quantity: 22.5,
        unit: 'lb',
        unitPrice: 11.85,
        lineTotal: 266.63,
        kind: 'product',
      },
      {
        rawName: 'Lemons',
        sku: 'LEM-2',
        quantity: 2,
        unit: 'case',
        unitPrice: 30,
        lineTotal: 60,
        kind: 'product',
      },
      { rawName: 'Fuel surcharge', quantity: 0, unit: '', lineTotal: 4.5, kind: 'charge' },
      {
        rawName: 'Ice',
        quantity: 1,
        unit: '',
        unitPrice: 12,
        lineTotal: 13,
        kind: 'product',
        check: INVOICE_REASON.sumDiffers,
      },
    ])
  })

  it('marks a row read from the totals block below the subtotal', async () => {
    const paper = 'Rice 6 BAG 18.40 110.40\nSubtotal 110.40\nDiscount (5%) -5.52\nTOTAL DUE 104.88'
    const row = (lines: number[], name: string, total: string) => ({
      lines,
      kind: lines[0] === 1 ? 'item' : 'discount',
      itemCodeText: null,
      descriptionText: name,
      qtyOrderedText: null,
      qtyShippedText: lines[0] === 1 ? '6' : null,
      unitText: null,
      packText: null,
      unitPriceText: lines[0] === 1 ? '18.40' : null,
      priceUnitText: null,
      weightText: null,
      extendedPriceText: total,
      legibility: 'clear',
    })
    const { ask } = asking(() => ({
      documentKind: 'invoice',
      invoices: [{ rows: [row([1], 'Rice', '110.40'), row([3], 'Discount (5%)', '-5.52')] }],
    }))
    const [invoice] = invoicesOf(
      await transcribe({ route: 'lines', texts: [paper], typed: false }, false, ask),
    )
    expect(invoice.items.map((l) => l.check ?? null)).toEqual([null, INVOICE_REASON.belowSubtotal])
  })

  it('works out a missing unit price from the total and says so, and checks every line of a photo', async () => {
    const row = { ...rows[1], unitPriceText: null, evidence: 'LEM-2 Lemons 2 CS 60.00' }
    delete (row as { lines?: number[] }).lines
    const { ask } = asking(() => ({
      documentKind: 'invoice',
      invoices: [
        {
          vendorText: null,
          invoiceNumberText: null,
          invoiceDateText: null,
          rows: [row],
          subtotalText: null,
          taxText: null,
          otherChargesText: null,
          totalText: null,
        },
      ],
    }))
    const [invoice] = invoicesOf(
      await transcribe({ route: 'image', pieces: [], layer: null }, false, ask),
    )
    expect(invoice.items[0]).toMatchObject({ unitPrice: 30, check: INVOICE_REASON.computedPrice })
    const [second] = invoicesOf(
      await transcribe(
        { route: 'image', pieces: [], layer: null },
        false,
        asking(() => ({
          documentKind: 'invoice',
          invoices: [{ rows: [{ ...row, unitPriceText: '30.00' }] }],
        })).ask,
      ),
    )
    expect(second.items[0].check).toBe(REASON.noText)
  })
})
