import { expect, type Locator, type Page } from '@playwright/test'
import { test } from '../watch'
import {
  apiGet,
  apiUrl,
  choicesOf,
  dialog,
  expectToast,
  leaveUnsaved,
  pickOption,
  settled,
  signInAs,
  workAtFirstLocation,
} from '../helpers'

async function openNewRecipeLine(page: Page) {
  await page.goto('/recipes/new')
  await settled(page)
  await page.getByLabel('Recipe name').fill('Probe Combobox Line')
  await page.getByRole('button', { name: 'Continue' }).click()
  return page.getByRole('combobox', { name: 'Ingredient' })
}

async function shownWhole(field: Locator) {
  const list = choicesOf(field)
  await expect(list).toBeVisible()
  const hit = (el: Element) => {
    const box = el.getBoundingClientRect()
    const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return !!at && (at === el || el.contains(at))
  }
  expect(await field.evaluate(hit), 'the field stays in view').toBe(true)
  const options = list.getByRole('option')
  const count = Math.min(4, await options.count())
  expect(count).toBeGreaterThan(1)
  for (let i = 0; i < count; i++)
    expect(await options.nth(i).evaluate(hit), `option ${i + 1} is not covered or cut off`).toBe(
      true
    )
}

test.describe('A searchable list is one field', () => {
  test('typing narrows the list inside the field, Enter picks, and the field shows the pick', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    const name = `Cheese Probe ${Date.now()}`
    const made = await page.request.post(apiUrl('/api/ingredients'), {
      data: { name, unit: 'kg', costPerUnit: 1, reorderLevel: 1 },
    })
    expect(made.ok()).toBeTruthy()
    const { id } = (await made.json()) as { id: string }
    try {
      const field = await openNewRecipeLine(page)
      await field.click()
      await field.fill('Chee')
      const list = choicesOf(field)
      await expect(list).toBeVisible()
      await expect(list.getByRole('option', { name, exact: true })).toBeVisible()
      await field.press('ArrowDown')
      await field.press('Enter')
      await expect(field).toHaveValue(name)
      await expect(list).toHaveCount(0)
    } finally {
      await page.request.delete(apiUrl(`/api/ingredients/${id}`))
    }
  })

  test('a search that matches nothing says so, and Escape keeps the previous value', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    const field = await openNewRecipeLine(page)
    await pickOption(field, 'Eggs')
    await expect(field).toHaveValue('Eggs')
    await field.click()
    await field.fill('zzqq')
    const list = choicesOf(field)
    await expect(list.getByRole('option')).toHaveCount(1)
    await expect(list.getByRole('option')).toHaveText('No match')
    await field.press('Escape')
    await expect(list).toHaveCount(0)
    await expect(field).toHaveValue('Eggs')
  })

  test('the open list is grouped by category and marks the chosen option', async ({ page }) => {
    await signInAs(page, 'owner')
    const field = await openNewRecipeLine(page)
    await pickOption(field, 'Eggs')
    await field.click()
    const list = choicesOf(field)
    await expect(list).toBeVisible()
    expect(await list.getByRole('group').count()).toBeGreaterThan(1)
    await expect(list.getByRole('option', { name: 'Eggs', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    )
  })

  test('the arrow keys move the active option the field points at', async ({ page }) => {
    await signInAs(page, 'owner')
    const field = await openNewRecipeLine(page)
    await field.click()
    const options = choicesOf(field).getByRole('option')
    await field.press('ArrowDown')
    await field.press('ArrowDown')
    await field.press('ArrowUp')
    const active = await field.getAttribute('aria-activedescendant')
    expect(active).toBeTruthy()
    await expect(options.nth(1)).toHaveAttribute('id', active!)
    await expect(field).toHaveAttribute('aria-expanded', 'true')
    await expect(field).toHaveAttribute('aria-controls', /.+/)
  })

  test('inside the recipe editor dialog a pick works and Escape closes only the list', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    const recipes = await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')
    const marinara = recipes.find((r) => r.name === 'Marinara Sauce')!
    await page.goto(`/recipes/${marinara.id}`)
    await settled(page)
    await page.getByRole('button', { name: 'Edit Recipe' }).click()
    const edit = dialog(page).filter({ hasText: 'Save Recipe' })
    await edit.getByRole('button', { name: '+ Add ingredient' }).click()
    const field = edit.getByRole('combobox', { name: 'Ingredient' }).last()
    await pickOption(field, 'Eggs')
    await expect(field).toHaveValue('Eggs')

    await field.click()
    await expect(choicesOf(field)).toBeVisible()
    await field.press('Escape')
    await expect(choicesOf(field)).toHaveCount(0)
    await expect(dialog(page)).toBeVisible()
    await expect(field).toHaveValue('Eggs')

    await edit.getByRole('button', { name: 'Cancel', exact: true }).click()
    await leaveUnsaved(page)
  })

  test('inside the review dialog a name is mapped by picking from the list', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    const stamp = Date.now()
    const raw = `ZZ PROBE LIST ${stamp}`
    const fileName = `combobox-${stamp}.json`
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-COMBO-${stamp}`,
          items: [{ rawName: raw, quantity: 1, unit: 'kg', unitPrice: 1 }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    const unresolved = dialog(page)
      .locator('section')
      .filter({
        has: page.getByRole('heading', { name: 'Names that reach no ingredient' }),
      })
    try {
      await expect(unresolved).toContainText(raw)
      await expect(dialog(page).getByText(/is not in the catalogue/)).toBeVisible()
      const field = unresolved.getByRole('combobox', { name: 'Reads as' })
      await field.click()
      await shownWhole(field)
      await field.press('Escape')
      await pickOption(field, 'Eggs')
      await expectToast(page, /mapped/i)
    } finally {
      const aliases = await apiGet<{ id: string; rawName: string }[]>(
        page,
        '/api/documents/ingredient-aliases'
      )
      for (const alias of aliases.filter((a) => a.rawName === raw))
        await page.request.delete(apiUrl(`/api/documents/ingredient-aliases/${alias.id}`))
    }
    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog(page)).toHaveCount(0)
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
  })

  test('a list opened inside a table is not cut off by the table', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/vendors/products')
    await settled(page)
    const field = page.locator('tbody tr').getByRole('combobox').last()
    await field.click()
    await shownWhole(field)
    await field.press('Escape')
    await expect(choicesOf(field)).toHaveCount(0)
  })

  test('a select with few options or no search stays a native select', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/ingredients')
    await settled(page)
    await page.getByRole('button', { name: 'Add Ingredient' }).click()
    const form = dialog(page)
    for (const label of ['Base unit', 'Vendor']) {
      const field = form.getByLabel(label)
      await expect(field).toHaveCount(1)
      expect(await field.evaluate((el) => el.tagName)).toBe('SELECT')
    }
    await expect(form.locator('input[role="combobox"]')).toHaveCount(0)
  })
})
