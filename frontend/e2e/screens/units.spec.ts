import { expect, type Page } from '@playwright/test'
import { test } from '../watch'
import {
  apiGet,
  apiUrl,
  choicesOf,
  dataRows,
  dialog,
  expectToast,
  settled,
  signInAs,
} from '../helpers'

type Rule = {
  id: string
  ingredientId: string | null
  ingredient: string
  recipeId: string | null
  recipe: string
  fromUnit: string
  toUnit: string
  factor: number
}

const OLDER: Rule[] = [
  {
    id: 'older-every-cup',
    ingredientId: null,
    ingredient: '',
    recipeId: null,
    recipe: '',
    fromUnit: 'cup',
    toUnit: 'kg',
    factor: 0.24,
  },
  {
    id: 'older-every-dozen',
    ingredientId: null,
    ingredient: '',
    recipeId: null,
    recipe: '',
    fromUnit: 'dozen',
    toUnit: 'kg',
    factor: 0.72,
  },
]

async function withOlderRules(page: Page) {
  await page.route(
    (url) => url.pathname === '/api/unit-conversions',
    async (route) => {
      if (route.request().method() !== 'GET') return route.fallback()
      const real = await route.fetch()
      const rows = (await real.json()) as Rule[]
      await route.fulfill({ response: real, json: [...OLDER, ...rows] })
    }
  )
}

for (const width of [1440, 390]) {
  test.describe(`Unit conversions at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a weight and a volume ask for their ingredient, and an older rule for every ingredient says so', async ({
      page,
    }) => {
      await withOlderRules(page)
      await signInAs(page, 'owner')
      try {
        await page.goto('/settings/units')
        await settled(page)

        const warned = dataRows(page).filter({ hasText: 'Applies to every ingredient, name one' })
        await expect(warned).toHaveCount(1)
        await expect(warned).toContainText('cup')
        const counted = dataRows(page).filter({ hasText: '0.72' })
        await expect(counted).toContainText('Every ingredient')
        await expect(counted).not.toContainText('name one')
        await page.screenshot({
          path: test.info().outputPath(`units-${width}-table.png`),
          fullPage: true,
        })

        await page.getByRole('button', { name: '+ Add Conversion' }).first().click()
        const ingredient = dialog(page).getByRole('combobox', { name: 'Ingredient' })
        await expect(ingredient).toHaveAttribute('placeholder', 'Choose an ingredient')

        await dialog(page).getByLabel('From unit').selectOption('g')
        await dialog(page).getByLabel('To unit').selectOption('kg')
        await expect(ingredient).toHaveAttribute('placeholder', 'Every ingredient')
        await page.screenshot({ path: test.info().outputPath(`units-${width}-same-kind-form.png`) })

        await dialog(page).getByLabel('From unit').selectOption('cup')
        await expect(ingredient).toHaveValue('')
        await expect(ingredient).toHaveAttribute('placeholder', 'Choose an ingredient')
        await ingredient.click()
        await expect(
          choicesOf(ingredient).getByRole('option', { name: 'Every ingredient', exact: true })
        ).toHaveCount(0)
        await ingredient.press('Escape')
        await page.screenshot({
          path: test.info().outputPath(`units-${width}-weight-and-volume-form.png`),
        })

        await dialog(page).getByLabel('Factor').fill('0.24')
        await dialog(page).getByRole('button', { name: 'Save' }).click()
        await expectToast(page, /choose the ingredient it is for/)
        await expect(dialog(page)).toBeVisible()
      } finally {
        const rules = await apiGet<Rule[]>(page, '/api/unit-conversions')
        for (const r of rules.filter(
          (x) => !x.ingredientId && !x.recipeId && x.fromUnit === 'cup' && x.toUnit === 'kg'
        ))
          await page.request.delete(apiUrl(`/api/unit-conversions/${r.id}`))
      }
    })
  })
}
