import { expect } from '@playwright/test'
import { test } from '../watch'
import {
  ACCOUNTS,
  apiGet,
  apiRows,
  apiUrl,
  dataRows,
  dialog,
  expectToast,
  settled,
  signIn,
  signInAs,
  workAtFirstLocation,
} from '../helpers'

const stamp = () => Date.now().toString(36)

test.describe('An edit form can empty a field', () => {
  test('an ingredient goes back to no category', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Probe Clear Ingredient ${stamp()}`
    const category = (
      await (
        await page.request.post(apiUrl('/api/categories'), {
          data: { name: `Probe Pantry ${stamp()}`, kind: 'ingredient' },
        })
      ).json()
    ).id as string
    const created = await page.request.post(apiUrl('/api/ingredients'), {
      data: { name, unit: 'kg', costPerUnit: 2, categoryId: category },
    })
    const id = (await created.json()).id as string
    try {
      await page.goto('/ingredients')
      await settled(page)
      await dataRows(page).filter({ hasText: name }).getByRole('button', { name: 'Edit' }).click()
      await dialog(page).getByLabel('Category').selectOption('')
      await dialog(page).getByRole('button', { name: 'Save Ingredient' }).click()
      await expectToast(page, /Ingredient updated/i)
      const rows = await apiGet<{ id: string; categoryId: string | null }[]>(
        page,
        '/api/ingredients'
      )
      expect(rows.find((r) => r.id === id)?.categoryId).toBeNull()
    } finally {
      await page.request.delete(apiUrl(`/api/ingredients/${id}`))
      await page.request.delete(apiUrl(`/api/categories/${category}`))
    }
  })

  test('a dish of one location becomes a dish of every location', async ({ page }) => {
    await signInAs(page, 'owner')
    const downtown = (await apiGet<{ id: string; name: string }[]>(page, '/api/properties')).find(
      (l) => l.name.endsWith('Downtown')
    )!
    const name = `Probe Clear Dish ${stamp()}`
    const id = (
      await (
        await page.request.post(apiUrl('/api/menu-items'), {
          data: { name, price: 7, locationId: downtown.id },
        })
      ).json()
    ).id as string
    try {
      await page.goto('/menu')
      await settled(page)
      await dataRows(page).filter({ hasText: name }).getByRole('button', { name: 'Edit' }).click()
      await dialog(page).getByLabel('Location').selectOption('')
      await dialog(page).getByRole('button', { name: 'Save Item' }).click()
      await expectToast(page, /Menu item saved/i)
      const rows = await apiGet<{ id: string; locationId: string | null }[]>(
        page,
        '/api/menu-items'
      )
      expect(rows.find((r) => r.id === id)?.locationId).toBeNull()
    } finally {
      await page.request.delete(apiUrl(`/api/menu-items/${id}`))
    }
  })

  test('a recipe drops its category and its own target, and a line without a quantity is not dropped silently', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    const ingredients = await apiGet<{ id: string; name: string; unit: string }[]>(
      page,
      '/api/ingredients'
    )
    const flour = ingredients.find((i) => i.name === 'All-Purpose Flour') ?? ingredients[0]
    const category = (
      await (
        await page.request.post(apiUrl('/api/categories'), {
          data: { name: `Probe Sauces ${stamp()}`, kind: 'recipe' },
        })
      ).json()
    ).id as string
    const id = (
      await (
        await page.request.post(apiUrl('/api/recipes'), {
          data: {
            name: `Probe Clear Recipe ${stamp()}`,
            categoryId: category,
            targetFoodCostPct: 40,
            ingredients: [{ ingredientId: flour.id, quantity: 1, unit: flour.unit }],
          },
        })
      ).json()
    ).id as string
    try {
      await page.goto(`/recipes/${id}`)
      await settled(page)
      await page.getByRole('button', { name: 'Edit Recipe' }).click()
      await dialog(page).getByLabel('Qty', { exact: true }).first().fill('')
      await dialog(page).getByRole('button', { name: 'Save Recipe' }).click()
      await expect(dialog(page).getByRole('alert')).toContainText(/needs a quantity/)
      const kept = await apiGet<{ ingredients: unknown[] }>(page, `/api/recipes/${id}/detail`)
      expect(kept.ingredients).toHaveLength(1)

      await dialog(page).getByLabel('Qty', { exact: true }).first().fill('1')
      await dialog(page).getByLabel('Category').selectOption('')
      await dialog(page).getByLabel('Target food-cost %').fill('')
      await dialog(page).getByRole('button', { name: 'Save Recipe' }).click()
      await expectToast(page, /Recipe saved/i)
      const after = await apiGet<{ categoryId: string | null; targetFoodCostPct: number | null }>(
        page,
        `/api/recipes/${id}/detail`
      )
      expect(after.categoryId).toBeNull()
      expect(after.targetFoodCostPct).toBeNull()
    } finally {
      await page.request.delete(apiUrl(`/api/recipes/${id}`))
      await page.request.delete(apiUrl(`/api/categories/${category}`))
    }
  })
})

test.describe('Screens offer what is there', () => {
  test('the recipe category filter lists the categories the organization has', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Probe Filter ${stamp()}`
    const category = (
      await (
        await page.request.post(apiUrl('/api/categories'), { data: { name, kind: 'recipe' } })
      ).json()
    ).id as string
    try {
      await page.goto('/recipes')
      await settled(page)
      await page.getByRole('button', { name: 'Filters' }).click()
      await expect(page.getByLabel('Category').locator('option', { hasText: name })).toHaveCount(1)
    } finally {
      await page.request.delete(apiUrl(`/api/categories/${category}`))
    }
  })

  test('a dish taken off sale is not offered when a sale is recorded', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Probe Off Sale ${stamp()}`
    const id = (
      await (
        await page.request.post(apiUrl('/api/menu-items'), {
          data: { name, price: 5, isActive: false },
        })
      ).json()
    ).id as string
    try {
      await workAtFirstLocation(page)
      await page.goto('/sales')
      await settled(page)
      await page.getByRole('button', { name: '+ Record New Sale' }).click()
      await expect(
        dialog(page).getByLabel('Menu Item').locator('option', { hasText: name })
      ).toHaveCount(0)
    } finally {
      await page.request.delete(apiUrl(`/api/menu-items/${id}`))
    }
  })

  test('an inactive vendor is not offered for a new ingredient', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Probe Dormant Vendor ${stamp()}`
    const id = (
      await (
        await page.request.post(apiUrl('/api/vendors'), { data: { name, status: 'inactive' } })
      ).json()
    ).id as string
    try {
      await page.goto('/ingredients')
      await settled(page)
      await page.getByRole('button', { name: 'Add Ingredient' }).click()
      await expect(
        dialog(page).getByLabel('Vendor').locator('option', { hasText: name })
      ).toHaveCount(0)
    } finally {
      await page.request.delete(apiUrl(`/api/vendors/${id}`))
    }
  })

  test('the profile says which locations a person works at', async ({ page }) => {
    await signIn(page, ACCOUNTS.manager)
    await page.goto('/profile')
    await settled(page)
    await expect(page.getByText(/Locations you work at/).locator('..')).toContainText('Downtown')
  })

  test('a new recipe starts on the organization target instead of a fixed one', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await page.goto('/recipes/new')
    await settled(page)
    await expect(page.getByLabel('Target food-cost %')).toHaveValue('')
  })

  test('a recipe that is out of reach says it may belong to another location', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/recipes/does-not-exist')
    await expect(page.getByText(/another location/)).toBeVisible()
  })

  test('the component showcase is for the platform administrator only', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/design')
    await expect(page.getByRole('heading', { name: 'Stepper + Upload' })).toHaveCount(0)
  })
})

test.describe('A form with unsaved changes asks before it closes', () => {
  const asking = (page: import('@playwright/test').Page) =>
    dialog(page).filter({ hasText: 'Are you sure you want to leave this page?' })

  test('the cross, Escape, the backdrop and Cancel ask, Stay keeps the text, Leave closes', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await page.goto('/vendors')
    await settled(page)
    await page.getByRole('button', { name: 'Add Vendor' }).click()
    const form = dialog(page).filter({ hasText: 'Vendor name' })

    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)

    await page.getByRole('button', { name: 'Add Vendor' }).click()
    await form.getByLabel('Vendor name').fill('Half Written Vendor')

    await page.keyboard.press('Escape')
    await expect(asking(page)).toBeVisible()
    await expect(asking(page)).toContainText(
      "Hey there! It looks like you're in the middle of writing something and you haven't saved all of your content."
    )
    await asking(page).getByRole('button', { name: 'Stay' }).click()
    await expect(asking(page)).toHaveCount(0)
    await expect(form.getByLabel('Vendor name')).toHaveValue('Half Written Vendor')

    await form.getByRole('button', { name: 'Close' }).first().click()
    await expect(asking(page)).toBeVisible()
    await asking(page).getByRole('button', { name: 'Stay' }).click()
    await expect(asking(page)).toHaveCount(0)

    await form.getByRole('button', { name: 'Cancel' }).click()
    await expect(asking(page)).toBeVisible()
    await asking(page).getByRole('button', { name: 'Stay' }).click()
    await expect(asking(page)).toHaveCount(0)

    const box = await form.boundingBox()
    await page.mouse.click(box!.x + box!.width + 20, box!.y + 10)
    await expect(asking(page)).toBeVisible()
    await asking(page).getByRole('button', { name: 'Leave' }).click()
    await expect(dialog(page)).toHaveCount(0)

    const vendors = await apiGet<{ name: string }[]>(page, '/api/vendors')
    expect(vendors.some((v) => v.name === 'Half Written Vendor')).toBe(false)
  })

  test('a form put back as it was closes without asking', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/vendors')
    await settled(page)
    await dataRows(page).first().getByRole('button', { name: 'Edit' }).click()
    const name = dialog(page).getByLabel('Vendor name')
    const before = await name.inputValue()
    await name.fill(`${before} changed`)
    await name.fill(before)
    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog(page)).toHaveCount(0)
  })

  test('Escape asks every time, and Escape on the question is Stay', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/vendors')
    await settled(page)
    await page.getByRole('button', { name: 'Add Vendor' }).click()
    const form = dialog(page).filter({ hasText: 'Vendor name' }).first()
    await form.getByLabel('Vendor name').fill('Half Written Vendor')
    for (let round = 0; round < 3; round++) {
      await page.keyboard.press('Escape')
      await expect(asking(page)).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(asking(page)).toBeHidden()
      await expect(form.getByLabel('Vendor name')).toHaveValue('Half Written Vendor')
    }
    await form.getByRole('button', { name: 'Cancel' }).click()
    await asking(page).getByRole('button', { name: 'Leave' }).click()
    await expect(form.getByLabel('Vendor name')).toBeHidden()
  })

  test('Leave empties the form for adding a name', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/ingredients/mapping')
    await settled(page)
    await page.getByRole('button', { name: '+ Add Name' }).first().click()
    await dialog(page).getByLabel('Name on documents').fill('Half Written Name')
    await page.keyboard.press('Escape')
    await asking(page).getByRole('button', { name: 'Leave' }).click()
    await page.getByRole('button', { name: '+ Add Name' }).first().click()
    await expect(dialog(page).getByLabel('Name on documents')).toHaveValue('')
    await page.keyboard.press('Escape')
    await expect(dialog(page).filter({ hasText: 'Name on documents' })).toBeHidden()
  })

  test('Leave empties the forms for a sale, an invitation and a batch', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    for (const [path, opener, label, text] of [
      ['/sales', 'Record New Sale', 'Quantity', '7'],
      ['/team', 'Invite Member', 'Email', 'left.behind@example.com'],
      ['/production', 'Record Batch', 'Made by', 'Half Written Cook'],
    ]) {
      await page.goto(path)
      await settled(page)
      await page.getByRole('button', { name: opener }).first().click()
      const field = dialog(page).getByLabel(label).first()
      await field.fill(text)
      await page.keyboard.press('Escape')
      await asking(page).getByRole('button', { name: 'Leave' }).click()
      await expect(dialog(page)).toHaveCount(0)
      await page.getByRole('button', { name: opener }).first().click()
      await expect(dialog(page).getByLabel(label).first()).not.toHaveValue(text)
      await page.keyboard.press('Escape')
      await expect(dialog(page)).toHaveCount(0)
    }
  })

  test('a menu item opened from a recipe asks with every location shown', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/menu')
    await settled(page)
    await page.getByRole('combobox', { name: 'Location' }).selectOption({ label: 'All locations' })
    await settled(page)
    const recipes = await apiGet<{ id: string }[]>(page, '/api/recipes')
    await page.goto(`/menu?recipe=${recipes[0].id}`)
    await settled(page)
    const form = dialog(page).filter({ hasText: 'New Menu Item' }).first()
    await form.getByRole('textbox', { name: /^Name/ }).first().fill('Half Written Dish')
    await page.keyboard.press('Escape')
    await expect(asking(page)).toBeVisible()
    await asking(page).getByRole('button', { name: 'Leave' }).click()
    await expect(form).toBeHidden()
  })

  test('the review asks before dropping a unit typed for the file, and a new ingredient starts in the unit its line is written in', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')
    const file = `asking-${stamp()}.json`
    const syrup = `Probe Syrup ${stamp()}`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `UI Asking ${file}`,
          items: [
            { rawName: 'Unsalted Butter', quantity: 2, unit: 'ladles' },
            { rawName: syrup, quantity: 30, unit: 'ml' },
          ],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    try {
      await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
      const review = dialog(page).first()

      await review.getByRole('button', { name: `New ingredient for ${syrup}` }).click()
      const adding = dialog(page).filter({
        has: page.getByRole('heading', { name: 'New Ingredient', exact: true }),
      })
      await expect(adding.getByLabel('Base unit')).toHaveValue('l')
      await adding.getByRole('button', { name: 'Cancel' }).click()
      await expect(adding.getByLabel('Base unit')).toBeHidden()

      const units = review.getByRole('region', { name: 'Units across this file' })
      await units.getByLabel('Add ladle as a unit').check()
      await page.keyboard.press('Escape')
      await expect(asking(page)).toBeVisible()
      await asking(page).getByRole('button', { name: 'Stay' }).click()
      await expect(units.getByLabel('Add ladle as a unit')).toBeChecked()
      await review.getByRole('button', { name: 'Cancel' }).click()
      await asking(page).getByRole('button', { name: 'Leave' }).click()
      await expect(dialog(page)).toHaveCount(0)
    } finally {
      const docs = await apiRows<{ id: string; file: string }>(page, '/api/documents')
      for (const d of docs.filter((x) => x.file === file))
        await page.request.delete(apiUrl(`/api/documents/${d.id}`))
    }
  })
})
