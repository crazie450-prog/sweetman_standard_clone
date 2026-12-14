import type { Ingredient } from '../../generated/prisma/client'
import { IngredientBook } from './names'

const stocked = (...names: string[]) =>
  names.map((name) => ({ id: name.toLowerCase(), name, unit: 'kg' }) as Ingredient)

const bookOf = (ingredients: Ingredient[], rawNames: string[]) =>
  IngredientBook.read(
    {
      ingredient: { findMany: jest.fn().mockResolvedValue(ingredients) },
      ingredientAlias: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as Parameters<typeof IngredientBook.read>[0],
    'org-1',
    rawNames.map((rawName) => ({ rawName })),
  )

describe('a recipe line is costed as the ingredient it names', () => {
  const pantry = stocked('Tomatoes', 'Red Pepper', 'Rice', 'Chicken', 'Lemongrass')

  it.each([
    'crushed tomatoes',
    'peeled tomatoes',
    'crushed red pepper',
    'rice, cooked',
    'chicken, roasted',
  ])('%s is not costed as the fresh ingredient', async (raw) => {
    const book = await bookOf(pantry, [raw])
    expect(book.prepared(raw)).toEqual({ ingredient: null, prep: null, via: null })
  })

  it('minced Lemongrass is still Lemongrass, minced', async () => {
    const book = await bookOf(pantry, ['minced Lemongrass'])
    expect(book.prepared('minced Lemongrass')).toEqual({
      ingredient: expect.objectContaining({ name: 'Lemongrass' }),
      prep: 'minced',
      via: 'prep',
    })
  })

  it('crushed tomatoes are costed as their own ingredient when the book holds one', async () => {
    const book = await bookOf(stocked('Tomatoes', 'Crushed Tomatoes'), ['crushed tomatoes'])
    expect(book.prepared('crushed tomatoes')).toEqual({
      ingredient: expect.objectContaining({ name: 'Crushed Tomatoes' }),
      prep: null,
      via: 'name',
    })
  })
})

const ingredientNamed = (name: string, unit = 'kg') =>
  ({ id: name.toLowerCase(), name, unit }) as Ingredient

const bookWith = (
  rows: {
    ingredients?: Ingredient[]
    aliases?: { rawName: string; ingredient: Ingredient }[]
    products?: { name: string; ingredient: Ingredient }[]
    codes?: { sku: string; ingredient: Ingredient }[]
  },
  lines: { rawName: string; sku?: string }[],
  vendorId: string | null = null,
) =>
  IngredientBook.read(
    {
      ingredient: { findMany: jest.fn().mockResolvedValue(rows.ingredients ?? []) },
      ingredientAlias: { findMany: jest.fn().mockResolvedValue(rows.aliases ?? []) },
      vendorProduct: {
        findMany: jest.fn(({ where }: { where: { sku?: unknown } }) =>
          Promise.resolve(where.sku ? (rows.codes ?? []) : (rows.products ?? [])),
        ),
      },
    } as unknown as Parameters<typeof IngredientBook.read>[0],
    'org-1',
    lines,
    vendorId,
  )

describe('a document line says how it reached its ingredient', () => {
  const butter = ingredientNamed('Unsalted Butter')
  const lemongrass = ingredientNamed('Lemongrass')

  it('a code in the vendor catalogue is sku', async () => {
    const book = await bookWith(
      { codes: [{ sku: 'DD-1147', ingredient: butter }] },
      [{ rawName: 'BTR', sku: 'DD-1147' }],
      'vendor-1',
    )
    expect(book.find('BTR', 'DD-1147')).toEqual({ ingredient: butter, via: 'sku' })
  })

  it("the vendor's printed name is vendorProduct", async () => {
    const book = await bookWith(
      { products: [{ name: 'DD BUTTER UNSALTED 1LB', ingredient: butter }] },
      [{ rawName: 'DD BUTTER UNSALTED 1LB' }],
      'vendor-1',
    )
    expect(book.find('DD BUTTER UNSALTED 1LB')).toEqual({
      ingredient: butter,
      via: 'vendorProduct',
    })
  })

  it('the name of the ingredient is name', async () => {
    const book = await bookWith({ ingredients: [butter] }, [{ rawName: 'unsalted butter' }])
    expect(book.find('unsalted butter')).toEqual({ ingredient: butter, via: 'name' })
  })

  it('a plural spelling of the name is plural', async () => {
    const book = await bookWith({ ingredients: [butter] }, [{ rawName: 'Unsalted Butters' }])
    expect(book.find('Unsalted Butters')).toEqual({ ingredient: butter, via: 'plural' })
  })

  it('a name mapped to it earlier is alias', async () => {
    const book = await bookWith({ aliases: [{ rawName: 'Creamery Butter', ingredient: butter }] }, [
      { rawName: 'creamery butter' },
    ])
    expect(book.find('creamery butter')).toEqual({ ingredient: butter, via: 'alias' })
  })

  it('a name with its preparation is prep', async () => {
    const book = await bookWith({ ingredients: [lemongrass] }, [{ rawName: 'minced Lemongrass' }])
    expect(book.prepared('minced Lemongrass')).toEqual({
      ingredient: lemongrass,
      prep: 'minced',
      via: 'prep',
    })
  })

  it('a name nothing answers to reaches nothing', async () => {
    const book = await bookWith({ ingredients: [butter] }, [{ rawName: 'Saffron' }])
    expect(book.find('Saffron')).toBeNull()
  })
})

describe('a code and a name that read as two ingredients', () => {
  const butter = ingredientNamed('Unsalted Butter')
  const cream = ingredientNamed('Heavy Cream 33%', 'l')

  it('keeps the code and names the ingredient the name reads as', async () => {
    const book = await bookWith(
      { ingredients: [cream], codes: [{ sku: 'DD-1147', ingredient: butter }] },
      [{ rawName: 'Heavy Cream 33%', sku: 'DD-1147' }],
      'vendor-1',
    )
    expect(book.find('Heavy Cream 33%', 'DD-1147')).toEqual({
      ingredient: butter,
      via: 'sku',
      conflict: cream,
    })
  })

  it('has no conflict when the name reads as the same ingredient', async () => {
    const book = await bookWith(
      { ingredients: [butter], codes: [{ sku: 'DD-1147', ingredient: butter }] },
      [{ rawName: 'Unsalted Butter', sku: 'DD-1147' }],
      'vendor-1',
    )
    expect(book.find('Unsalted Butter', 'DD-1147')).toEqual({ ingredient: butter, via: 'sku' })
  })

  it('has no conflict when the line prints no name', async () => {
    const book = await bookWith(
      { codes: [{ sku: 'DD-1147', ingredient: butter }] },
      [{ rawName: '', sku: 'DD-1147' }],
      'vendor-1',
    )
    expect(book.find('', 'DD-1147')).toEqual({ ingredient: butter, via: 'sku' })
  })
})
