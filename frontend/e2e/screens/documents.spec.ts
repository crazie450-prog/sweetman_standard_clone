import { expect, type Locator, type Page } from '@playwright/test'
import { test } from '../watch'
import {
  signIn,
  ACCOUNTS,
  workAtFirstLocation,
  dialog,
  expectToast,
  written,
  settled,
  switchLocation,
  dataRows,
  apiGet,
  apiUrl,
  onHandAt,
  apiRows,
  leaveUnsaved,
  pickOption,
} from '../helpers'

test.describe('Document ingestion', () => {
  test('an invoice is uploaded, corrected and confirmed', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await expect(page.getByRole('heading', { name: 'Documents' })).toBeVisible()

    await page.getByLabel('Document type').selectOption('invoice')

    const probe = 'UI Probe Ingredient'
    const fileName = `invoice-${Date.now()}.json`
    const invoice = JSON.stringify({
      kind: 'invoice',
      number: `UI-1-${Date.now()}`,
      items: [{ rawName: probe, quantity: 3, unit: 'kg', unitPrice: 7.5 }],
    })
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(invoice),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row).toBeVisible({ timeout: 15000 })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })

    await row.getByRole('button', { name: 'Review' }).click()
    await expect(dialog(page)).toBeVisible()
    const nameField = dialog(page).locator('tbody input').first()
    await expect(nameField).toHaveValue(probe)
    await nameField.fill(`${probe} (edited)`)

    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /0 lines applied; 1 line matched nothing in the catalogue/)
    // The probe name is not in the catalogue, so the document places none of its lines.
    await expect(row.getByText('Partially Processed')).toBeVisible({ timeout: 15000 })
  })

  test('a price far from what the location pays is pointed out before the invoice is confirmed', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')

    const fileName = `price-jump-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-JUMP-${Date.now()}`,
          items: [
            { rawName: 'Unsalted Butter', quantity: 2, unit: 'kg', unitPrice: 20230450 },
            { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: 0.4 },
          ],
        })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()

    const jumps = dialog(page).getByRole('region', {
      name: 'Prices far from what this location pays',
    })
    await expect(jumps).toBeVisible()
    await expect(jumps.locator('tbody tr')).toHaveCount(1)
    await expect(jumps.locator('tbody tr')).toContainText('Unsalted Butter')
    await expect(jumps.locator('tbody tr')).toContainText('$20,230,450.00 / kg')

    await dialog(page).getByLabel('Unit price of Unsalted Butter').fill('9.8')
    await expect(jumps).toHaveCount(0)

    await dialog(page).getByRole('button', { name: 'Cancel' }).click()
    await leaveUnsaved(page)
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
    await expect(row).toHaveCount(0)
  })

  test('the review marks a line it cannot cost on its own line without holding the confirm, and the warning goes once it is fixed', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const name = `UI Checked Shortbread ${stamp}`
    const fileName = `checked-${stamp}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name,
          items: [
            { rawName: 'Unsalted Butter', quantity: 1, unit: 'a handful' },
            { rawName: 'Eggs', quantity: 2, unit: 'ea' },
          ],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()

    const summary = dialog(page).getByRole('region', { name: 'What to fix before confirming' })
    await expect(summary).toContainText('1 thing to check before confirming')
    await expect(dialog(page).getByText('"a handful" is not a unit of measure')).toBeVisible()
    await expect(dialog(page).getByRole('button', { name: 'Confirm & Apply' })).toBeEnabled()

    await dialog(page).getByLabel('Unit of Unsalted Butter').selectOption('g')
    await expect(
      dialog(page).getByText('Nothing stops this document from being confirmed.')
    ).toBeVisible()
    await expect(summary).toHaveCount(0)
    await dialog(page).getByRole('button', { name: 'Confirm & Apply' }).click()
    await expect(row.getByText('Confirmed')).toBeVisible({ timeout: 15000 })
    const recipe = (await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')).find(
      (r) => r.name === name
    )!
    expect(recipe).toBeTruthy()
    await page.request.delete(apiUrl(`/api/recipes/${recipe.id}`))
  })

  test('an invoice says what its paper leaves unsaid, and adds the names the catalogue lacks when asked', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    const downtown = await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')

    const stamp = Date.now()
    const yuzu = `UI Yuzu Juice ${stamp}`
    const fileName = `unsaid-${stamp}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          vendorName: `UI Fresh Farms ${stamp}`,
          number: `UI-UNSAID-${stamp}`,
          items: [{ rawName: yuzu, quantity: 2, unit: 'l', unitPrice: 12 }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()

    await expect(
      dialog(page).getByText(`UI Fresh Farms ${stamp} is not one of your vendors`)
    ).toBeVisible()
    await expect(dialog(page).getByText('No date was read')).toBeVisible()
    await expect(dialog(page).getByText(`${yuzu} is not in the catalogue:`)).toBeVisible()
    await expect(dialog(page).getByLabel(`Unit of new ${yuzu}`)).toHaveValue('l')
    await dialog(page).getByLabel(`Create ${yuzu}`).check()
    await expect(
      dialog(page).getByText(`${yuzu} is not in the catalogue and will be added, counted in l`)
    ).toBeVisible()
    const confirm = dialog(page).getByRole('button', { name: 'Confirm & Apply' })
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expectToast(page, /1 new ingredient added/)
    await expect(row.getByText('Confirmed')).toBeVisible({ timeout: 15000 })

    const added = (
      await apiGet<{ id: string; name: string; unit: string }[]>(page, '/api/ingredients')
    ).find((i) => i.name === yuzu)!
    expect(added.unit).toBe('l')
    expect(await onHandAt(page, yuzu, downtown)).toBe(2)
    const headers = { 'X-Location-Id': downtown }
    const counted = await page.request.post(apiUrl('/api/inventory/transactions'), {
      headers,
      data: { ingredientId: added.id, type: 'COUNT', quantity: 0 },
    })
    expect(counted.ok(), 'the stock the invoice added is counted back out').toBeTruthy()
    const archived = await page.request.patch(apiUrl(`/api/ingredients/${added.id}`), {
      data: { isActive: false },
    })
    expect(archived.ok(), 'the added ingredient is archived').toBeTruthy()
  })

  test('a confirmed invoice prices the location that received it, not the others', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    const locations = await apiGet<{ id: string; name: string }[]>(page, '/api/properties')
    const downtown = locations.find((l) => l.name.includes('Downtown'))!.id
    const beef = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
      (i) => i.name === 'Beef Tenderloin'
    )!.id

    await page.goto('/ingredients')
    await settled(page)

    const beefCost = async () =>
      (
        await dataRows(page)
          .filter({ hasText: 'Beef Tenderloin' })
          .locator('td:nth-child(3)')
          .textContent()
      )?.trim()

    await switchLocation(page, 'Golden Fork — Riverside')
    const elsewhere = await beefCost()

    await switchLocation(page, 'Golden Fork — Downtown')
    const before = await beefCost()
    const stocked = await onHandAt(page, 'Beef Tenderloin', downtown)
    expect(before, 'the seeded price is not the one the invoice states').not.toBe('$61.25')

    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')
    const fileName = `beef-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-LOC-${Date.now()}`,
          items: [{ rawName: 'Beef Tenderloin', quantity: 4, unit: 'kg', unitPrice: 61.25 }],
        })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /applied/i)

    await page.goto('/ingredients')
    await settled(page)
    await expect
      .poll(beefCost, { message: 'the receiving location pays what the invoice states' })
      .toBe('$61.25')

    await switchLocation(page, 'Golden Fork — Riverside')
    await expect
      .poll(beefCost, { message: 'the other location keeps its own price' })
      .toBe(elsewhere)

    const headers = { 'X-Location-Id': downtown }
    const priced = await page.request.patch(apiUrl(`/api/ingredients/${beef}`), {
      headers,
      data: { costPerUnit: parseFloat((before ?? '0').replace('$', '')) },
    })
    expect(priced.ok(), 'the seeded price is put back').toBeTruthy()
    const counted = await page.request.post(apiUrl('/api/inventory/transactions'), {
      headers,
      data: { ingredientId: beef, type: 'COUNT', quantity: stocked },
    })
    expect(counted.ok(), 'the stock the invoice added is counted back out').toBeTruthy()
  })

  test('a total typed on a line is the money that line moved', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    const locations = await apiGet<{ id: string; name: string }[]>(page, '/api/properties')
    const downtown = locations.find((l) => l.name.includes('Downtown'))!.id
    const beef = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
      (i) => i.name === 'Beef Tenderloin'
    )!.id

    await workAtFirstLocation(page)
    await page.goto('/ingredients')
    await settled(page)

    const beefCost = async () =>
      (
        await dataRows(page)
          .filter({ hasText: 'Beef Tenderloin' })
          .locator('td:nth-child(3)')
          .textContent()
      )?.trim()

    await switchLocation(page, 'Golden Fork — Downtown')
    const before = await beefCost()
    const stocked = await onHandAt(page, 'Beef Tenderloin', downtown)

    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')
    const fileName = `total-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-TOTAL-${Date.now()}`,
          items: [{ rawName: 'Beef Tenderloin', quantity: 4, unit: 'kg', unitPrice: 61.25 }],
        })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    await expect(dialog(page).getByRole('columnheader', { name: 'Total price' })).toBeVisible()

    await dialog(page).getByLabel('Total price of Beef Tenderloin').fill('200')
    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /applied/i)

    await page.goto('/ingredients')
    await settled(page)
    await expect
      .poll(beefCost, {
        message: 'the price comes from the total, not from four times the unit price',
      })
      .toBe('$50.00')

    const headers = { 'X-Location-Id': downtown }
    const priced = await page.request.patch(apiUrl(`/api/ingredients/${beef}`), {
      headers,
      data: { costPerUnit: parseFloat((before ?? '0').replace('$', '')) },
    })
    expect(priced.ok(), 'the seeded price is put back').toBeTruthy()
    const counted = await page.request.post(apiUrl('/api/inventory/transactions'), {
      headers,
      data: { ingredientId: beef, type: 'COUNT', quantity: stocked },
    })
    expect(counted.ok(), 'the stock the invoice added is counted back out').toBeTruthy()
  })

  test('a unit price corrected in the review carries the stated total with it', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    const locations = await apiGet<{ id: string; name: string }[]>(page, '/api/properties')
    const downtown = locations.find((l) => l.name.includes('Downtown'))!.id
    const beef = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
      (i) => i.name === 'Beef Tenderloin'
    )!.id

    await workAtFirstLocation(page)
    await page.goto('/ingredients')
    await settled(page)
    await switchLocation(page, 'Golden Fork — Downtown')
    const beefCost = async () =>
      (
        await dataRows(page)
          .filter({ hasText: 'Beef Tenderloin' })
          .locator('td:nth-child(3)')
          .textContent()
      )?.trim()
    const before = await beefCost()
    const stocked = await onHandAt(page, 'Beef Tenderloin', downtown)

    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')
    const fileName = `corrected-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-CORRECTED-${Date.now()}`,
          items: [
            { rawName: 'Beef Tenderloin', quantity: 4, unit: 'kg', unitPrice: 50, lineTotal: 200 },
          ],
        })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    const total = dialog(page).getByLabel('Total price of Beef Tenderloin')
    await expect(total).toHaveValue('200')

    await dialog(page).getByLabel('Unit price of Beef Tenderloin').fill('49,5')
    await expect(total).toHaveValue('198')

    const unit = await dialog(page)
      .getByLabel('Unit of Beef Tenderloin')
      .evaluate((el) => el.clientWidth)
    expect(unit, 'the unit field is wide enough to read "kg"').toBeGreaterThanOrEqual(48)
    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /applied/i)

    await page.goto('/ingredients')
    await settled(page)
    await expect
      .poll(beefCost, { message: 'the corrected unit price is the price that lands' })
      .toBe('$49.50')

    const headers = { 'X-Location-Id': downtown }
    const priced = await page.request.patch(apiUrl(`/api/ingredients/${beef}`), {
      headers,
      data: { costPerUnit: parseFloat((before ?? '0').replace('$', '')) },
    })
    expect(priced.ok(), 'the seeded price is put back').toBeTruthy()
    const counted = await page.request.post(apiUrl('/api/inventory/transactions'), {
      headers,
      data: { ingredientId: beef, type: 'COUNT', quantity: stocked },
    })
    expect(counted.ok(), 'the stock the invoice added is counted back out').toBeTruthy()
  })

  test('a failed document says why, and documents split from one file say which part they are', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('invoice')

    const letter = `letter-${Date.now()}.docx`
    await page.locator('input[type="file"]').setInputFiles({
      name: letter,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: Buffer.from('PK not really a document'),
    })
    const failed = page.locator('tbody tr').filter({ hasText: letter })
    await expect(failed.getByText('Failed', { exact: true })).toBeVisible({ timeout: 20000 })
    const listed = await apiRows<{ id: string; file: string; error: string | null }>(
      page,
      '/api/documents'
    )
    const reason = listed.find((d) => d.file === letter)?.error
    expect(reason, 'the failure carries its reason').toBeTruthy()
    await expect(failed.getByTestId('document-error')).toHaveAttribute('title', reason!)

    const pair = `pair-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: pair,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify([
          {
            kind: 'invoice',
            number: `PAIR-A-${Date.now()}`,
            items: [{ rawName: 'Flour', quantity: 1, unit: 'kg', unitPrice: 1 }],
          },
          {
            kind: 'invoice',
            number: `PAIR-B-${Date.now()}`,
            items: [{ rawName: 'Sugar', quantity: 1, unit: 'kg', unitPrice: 1 }],
          },
        ])
      ),
    })
    const rows = page.locator('tbody tr').filter({ hasText: pair })
    await expect(rows).toHaveCount(2, { timeout: 20000 })
    await expect(rows.filter({ hasText: 'part 1 of 2' })).toHaveCount(1)
    await expect(rows.filter({ hasText: 'part 2 of 2' })).toHaveCount(1)

    const mine = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).filter(
      (d) => d.file.startsWith(letter) || d.file.startsWith(pair)
    )
    expect(mine).toHaveLength(3)
    for (const d of mine) {
      const removed = await page.request.delete(apiUrl(`/api/documents/${d.id}`))
      expect(removed.ok(), `${d.file} is removed`).toBeTruthy()
    }
  })

  test('a workbook of recipes is confirmed at once, a sub-recipe inside its dish, and what cannot be says why', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const book = `book-${stamp}.json`
    const parent = `UI Chard Greens ${stamp}`
    const child = `UI Hearth Broth ${stamp}`
    const probe = `UI Probe Chard ${stamp}`
    await page.locator('input[type="file"]').setInputFiles({
      name: book,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify([
          {
            kind: 'recipe',
            name: parent,
            items: [
              { rawName: probe, quantity: 2, unit: 'cups' },
              { rawName: child, quantity: 1, unit: 'cup' },
            ],
          },
          {
            kind: 'recipe',
            name: child,
            yieldQty: 4,
            yieldUnit: 'cup',
            items: [{ rawName: 'Unsalted Butter', quantity: 50, unit: 'g' }],
          },
          {
            kind: 'recipe',
            name: '',
            items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'g' }],
          },
        ])
      ),
    })
    const rows = page.locator('tbody tr').filter({ hasText: book })
    await expect(rows.getByRole('button', { name: 'Review' })).toHaveCount(2, { timeout: 20000 })

    await rows.filter({ hasText: 'part 2 of 2' }).getByRole('button', { name: 'Review' }).click()
    await expect(dialog(page).getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
    await dialog(page)
      .getByRole('button', { name: `Open ${book} (1/2)` })
      .click()
    const review = dialog(page)
    const sub = review.getByRole('region', { name: `Sub-recipe ${child}` })
    await expect(sub.getByLabel('Name of the sub-recipe')).toHaveValue(child)
    await expect(sub).toContainText(`Sub-recipe, used in ${parent}`)
    await expect(review.getByLabel(`Create ${probe}`)).toHaveCount(0)
    await expect(review.getByLabel(`Unit of new ${probe}`)).toHaveValue('')
    await review.getByLabel(`Unit of new ${probe}`).selectOption('l')
    await review.getByRole('button', { name: 'Confirm 2 opened of 2' }).click()

    await expectToast(page, '1 of 2 confirmed')
    const left = dialog(page)
    await expect(left.getByRole('heading', { name: '1 not confirmed' })).toBeVisible()
    await expect(left).toContainText(`${book} (2/2)`)
    await expect(left).toContainText('Give the recipe a name before confirming it')
    await left.getByRole('button', { name: 'Close' }).last().click()
    await expect(rows.getByRole('button', { name: 'Review' })).toHaveCount(1)

    const recipes = await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')
    const made = recipes.find((r) => r.name === parent)
    const nested = recipes.find((r) => r.name === child)
    expect(made, 'the recipe is made').toBeTruthy()
    expect(nested, 'the nested recipe is made').toBeTruthy()
    const card = await apiGet<{ components: { name: string }[] }>(
      page,
      `/api/recipes/${made!.id}/detail`
    )
    expect(card.components.map((c) => c.name)).toEqual([child])
    const ingredients = await apiGet<{ id: string; name: string; unit: string }[]>(
      page,
      '/api/ingredients?includeArchived=true'
    )
    const added = ingredients.find((i) => i.name === probe)
    expect(added?.unit).toBe('l')
    expect(
      ingredients.some((i) => i.name === child),
      'the nested recipe is not taken for an ingredient'
    ).toBe(false)

    await page.goto('/recipes')
    await settled(page)
    await page.getByPlaceholder(/Search recipes by name/).fill(parent)
    await expect(page.getByRole('main')).toContainText('1 ingredient without a price')

    for (const path of [
      `/api/recipes/${made!.id}`,
      `/api/recipes/${nested!.id}`,
      `/api/ingredients/${added!.id}`,
    ]) {
      const removed = await page.request.delete(apiUrl(path))
      expect(removed.ok(), `${path} is removed`).toBeTruthy()
    }
    const waiting = (
      await apiRows<{ id: string; file: string; status: string }>(page, '/api/documents')
    ).filter((d) => d.file.startsWith(book) && d.status === 'requires_review')
    for (const d of waiting) await page.request.delete(apiUrl(`/api/documents/${d.id}`))
  })

  test('a phrase read where a unit belongs is marked without holding the confirm, and the line takes a unit from the list', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const file = `fried-${stamp}.json`
    const recipe = `UI Fried Taro ${stamp}`
    const oil = `UI Probe Frying Oil ${stamp}`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: recipe,
          items: [{ rawName: oil, quantity: 1, unit: 'a splash' }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const unit = review.getByLabel(`Unit of ${oil}`)
    await expect(unit).toHaveAttribute('aria-invalid', 'false')
    await expect(unit.locator('option:checked')).toHaveText('a splash (as written)')

    await review.getByLabel(`Unit of new ${oil}`).selectOption('l')
    await expect(review.getByText('"a splash" is not a unit of measure')).toBeVisible()
    await expect(review.getByRole('button', { name: 'Confirm & Apply' })).toBeEnabled()

    await unit.selectOption('l')
    await expect(unit).toHaveAttribute('aria-invalid', 'false')
    await written(page, () => review.getByRole('button', { name: 'Confirm & Apply' }).click())

    const ingredients = await apiGet<{ id: string; name: string; unit: string }[]>(
      page,
      '/api/ingredients?includeArchived=true'
    )
    const added = ingredients.find((i) => i.name === oil)
    expect(added?.unit).toBe('l')
    const made = (await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')).find(
      (r) => r.name === recipe
    )
    for (const path of [`/api/recipes/${made!.id}`, `/api/ingredients/${added!.id}`]) {
      expect((await page.request.delete(apiUrl(path))).ok(), `${path} is removed`).toBeTruthy()
    }
  })

  test('a phrase no unit answers to is added as a unit, once confirmed, and the line is costed', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const file = `ladle-${stamp}.json`
    const recipe = `UI Ladled Butter ${stamp}`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: recipe,
          items: [{ rawName: 'Unsalted Butter', quantity: 2, unit: 'ladles' }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const units = review.getByRole('region', { name: 'Units across this file' })
    const factor = units.getByLabel('How many kg one ladle of Unsalted Butter is')
    await expect(factor).toBeDisabled()
    await units.getByLabel('Add ladle as a unit').check()
    await factor.fill('0.1')
    await units.getByRole('button', { name: 'Save units for this file' }).click()
    const asking = dialog(page)
      .filter({ hasText: '"ladle" is not a unit of your organization yet. Add it?' })
      .last()
    await expect(asking).toContainText('ladle becomes a unit of the organization')
    await asking.getByRole('button', { name: 'Add the unit' }).click()
    await expectToast(page, /1 conversion recorded/)

    await written(page, () => review.getByRole('button', { name: 'Confirm & Apply' }).click())
    const made = (
      await apiGet<{ id: string; name: string; cost: number }[]>(page, '/api/recipes')
    ).find((r) => r.name === recipe)
    expect(Number(made!.cost)).toBeCloseTo(1.9, 2)

    const catalogue = await apiGet<{ value: string; id?: string }[]>(page, '/api/units')
    const ladle = catalogue.find((u) => u.value === 'ladle')
    expect(ladle?.id, 'ladle is a unit of the organization').toBeTruthy()
    const rules = await apiGet<{ id: string; fromUnit: string }[]>(page, '/api/unit-conversions')
    expect((await page.request.delete(apiUrl(`/api/recipes/${made!.id}`))).ok()).toBeTruthy()
    for (const rule of rules.filter((r) => r.fromUnit === 'ladle'))
      await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
    expect((await page.request.delete(apiUrl(`/api/units/${ladle!.id}`))).ok()).toBeTruthy()
  })

  test('a line in a unit of the organization shows the quantity it is costed at once its conversion is saved', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const file = `taste-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `UI Tasted Butter ${file}`,
          items: [{ rawName: 'Unsalted Butter', quantity: null, unit: '', note: 'to taste' }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const quantity = review.locator('tbody tr').first().locator('td').nth(1).locator('input')
    await expect(quantity, 'a line with no amount stays without one').toHaveValue('')
    const unit = review.getByLabel('Unit of Unsalted Butter')
    await expect(unit).toHaveValue('to taste')
    await expect(unit.locator('option:checked')).toHaveText('to taste')

    const units = review.getByRole('region', { name: 'Units across this file' })
    await units.getByLabel('How many kg one to taste of Unsalted Butter is').fill('0.02')
    await units.getByRole('button', { name: 'Save units for this file' }).click()
    await expectToast(page, /1 conversion recorded/)
    await expect(quantity).toHaveValue('1')

    await review.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog(page)).toHaveCount(0)
    const butter = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
      (i) => i.name === 'Unsalted Butter'
    )
    const rules = await apiGet<{ id: string; fromUnit: string; ingredientId: string | null }[]>(
      page,
      '/api/unit-conversions'
    )
    for (const rule of rules.filter(
      (r) => r.fromUnit === 'to taste' && r.ingredientId === butter!.id
    ))
      await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
    const docs = await apiRows<{ id: string; file: string }>(page, '/api/documents')
    for (const d of docs.filter((x) => x.file === file))
      await page.request.delete(apiUrl(`/api/documents/${d.id}`))
  })

  test('a quantity written as a choice is pointed out below its line until the figure is corrected', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const file = `choice-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `UI Choice ${file}`,
          items: [{ rawName: 'Eggs', quantity: 2, unit: 'ea', quantityText: '2 or 4' }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const note = review.getByText('The paper writes "2 or 4"; 2 is taken')
    await expect(note).toBeVisible()

    const name = await review.getByLabel('Line 1 name').boundingBox()
    const below = await note.boundingBox()
    expect(below!.y - (name!.y + name!.height)).toBeGreaterThanOrEqual(3)

    const quantity = review.locator('tbody tr').first().locator('td').nth(1).locator('input')
    await quantity.fill('4')
    await expect(note).toHaveCount(0)

    await review.getByRole('button', { name: 'Cancel' }).click()
    await leaveUnsaved(page)
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expect(row).toHaveCount(0)
  })

  test('a component the paper gives no amount for is kept with a warning until its amount is entered', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const file = `component-${stamp}.json`
    const parent = `UI Glazed Carrots ${stamp}`
    const glaze = `UI Honey Glaze ${stamp}`
    const crumb = `UI Herb Crumb ${stamp}`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: parent,
          items: [{ rawName: 'Unsalted Butter', quantity: 10, unit: 'g' }],
          subRecipes: [
            { name: glaze, items: [{ rawName: 'Unsalted Butter', quantity: 200, unit: 'g' }] },
            {
              name: crumb,
              yieldQty: 4,
              yieldUnit: 'cup',
              items: [{ rawName: 'Unsalted Butter', quantity: 50, unit: 'g' }],
            },
          ],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
    const lineOf = (component: string) =>
      review.locator('tr').filter({ has: page.getByLabel(`Unit of ${component}`, { exact: true }) })
    const glazeQuantity = lineOf(glaze).locator('td').nth(1).locator('input')
    const warned = review.getByText('No quantity; this line adds nothing to the cost')

    await expect(warned).toHaveCount(2)
    await expect(glazeQuantity).not.toHaveClass(/border-danger-600/)
    await expect(confirm).toBeEnabled()

    await review.getByLabel(`Unit of ${crumb}`, { exact: true }).selectOption('cup')
    await expect(warned).toHaveCount(1)

    await glazeQuantity.fill('2')
    await expect(warned).toHaveCount(0)
    await expect(confirm).toBeEnabled()

    await review.getByRole('button', { name: 'Cancel' }).click()
    await leaveUnsaved(page)
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expect(row).toHaveCount(0)
  })

  test('a unit with no conversion to its ingredient is converted from the review dialog itself', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const file = `cups-${stamp}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `UI Buttered ${stamp}`,
          items: [{ rawName: 'Unsalted Butter', quantity: 0.5, unit: 'cups' }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const section = review.getByRole('region', { name: 'Units across this file' })
    await expect(section).toContainText('Unsalted Butter')
    try {
      await section.getByLabel(/How many kg one cup of Unsalted Butter is/).fill('0.227')
      await written(page, () =>
        section.getByRole('button', { name: 'Save units for this file' }).click()
      )
      await expectToast(page, /0 ingredients added, 1 conversion recorded for this file/)
      await expect(section).toHaveCount(0)
    } finally {
      const rules = await apiGet<{ id: string; fromUnit: string; ingredient: string | null }[]>(
        page,
        '/api/unit-conversions'
      )
      for (const rule of rules.filter((r) => r.fromUnit === 'cup')) {
        await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
      }
      const docs = await apiRows<{ id: string; file: string }>(page, '/api/documents')
      for (const d of docs.filter((d) => d.file.startsWith(file))) {
        await page.request.delete(apiUrl(`/api/documents/${d.id}`))
      }
    }
  })

  test('a file of recipes has its units settled in one table, a new ingredient counted as chosen', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const file = `leeks-${stamp}.json`
    const leek = `UI Leek ${stamp}`
    const soup = `UI Leek Soup ${stamp}`
    const gratin = `UI Leek Gratin ${stamp}`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify([
          { kind: 'recipe', name: soup, items: [{ rawName: leek, quantity: 2, unit: 'ea' }] },
          {
            kind: 'recipe',
            name: gratin,
            items: [
              { rawName: leek, quantity: 1, unit: 'lb' },
              { rawName: `${leek}, sliced`, quantity: 1, unit: 'cup' },
            ],
          },
        ])
      ),
    })
    const rows = page.locator('tbody tr').filter({ hasText: file })
    await expect(rows.getByRole('button', { name: 'Review' })).toHaveCount(2, { timeout: 20000 })
    await rows.last().getByRole('button', { name: 'Review' }).click()
    await expect(dialog(page).getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
    await dialog(page)
      .getByRole('button', { name: new RegExp(`^Open ${file} \\([12]/2\\)$`) })
      .click()
    const review = dialog(page)
    const section = review.getByRole('region', { name: 'Units across this file' })
    await expect(section).toContainText(`${leek}(new)`)
    try {
      await section.getByLabel(`Unit ${leek} is counted in`).selectOption('kg')
      await section.getByLabel(`How many kg one ea of ${leek} is`).fill('0.15')
      await section.getByLabel(`How many kg one cup of ${leek} is`).fill('0.09')
      await written(page, () =>
        section.getByRole('button', { name: 'Save units for this file' }).click()
      )
      await expectToast(page, /1 ingredient added, 2 conversions recorded for this file/)
      await expect(section).toHaveCount(0)
      await expect(
        review.getByText('Nothing stops this document from being confirmed.')
      ).toBeVisible()
      await review.getByRole('button', { name: 'Confirm 2 opened of 2' }).click()
      await expect(rows.getByText('Confirmed')).toHaveCount(2, { timeout: 20000 })
      const added = (
        await apiGet<{ id: string; name: string; unit: string }[]>(page, '/api/ingredients')
      ).find((i) => i.name === leek)
      expect(added?.unit).toBe('kg')
    } finally {
      const recipes = await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')
      for (const r of recipes.filter((r) => r.name === soup || r.name === gratin))
        await page.request.delete(apiUrl(`/api/recipes/${r.id}`))
      const rules = await apiGet<{ id: string; ingredient: string | null }[]>(
        page,
        '/api/unit-conversions'
      )
      for (const rule of rules.filter((r) => r.ingredient === leek))
        await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
      const ingredient = (
        await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients?includeArchived=true')
      ).find((i) => i.name === leek)
      if (ingredient) await page.request.delete(apiUrl(`/api/ingredients/${ingredient.id}`))
      const docs = await apiRows<{ id: string; file: string; status: string }>(
        page,
        '/api/documents'
      )
      for (const d of docs.filter((d) => d.file.startsWith(file) && d.status !== 'confirmed'))
        await page.request.delete(apiUrl(`/api/documents/${d.id}`))
    }
  })

  test('a new ingredient written to taste is given its unit and its taste in the units table on the first upload', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('recipe')

    const stamp = Date.now()
    const file = `taste-${stamp}.json`
    const salt = `UI Sea Salt ${stamp}`
    await page.locator('input[type="file"]').setInputFiles({
      name: file,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'recipe',
          name: `UI Salted Tartare ${stamp}`,
          items: [
            { rawName: salt, note: 'to taste' },
            { rawName: 'Eggs', quantity: 2, unit: 'ea' },
          ],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: file })
    await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
    const review = dialog(page)
    const section = review.getByRole('region', { name: 'Units across this file' })
    await expect(section).toContainText(`${salt}(new)`)
    try {
      await expect(section.getByLabel(`Unit ${salt} is counted in`)).toHaveValue('')
      await expect(section.getByLabel(`How many kg one to taste of ${salt} is`)).toHaveCount(0)
      await section.getByLabel(`Unit ${salt} is counted in`).selectOption('kg')
      await section.getByLabel(`How many kg one to taste of ${salt} is`).fill('0.005')
      await written(page, () =>
        section.getByRole('button', { name: 'Save units for this file' }).click()
      )
      await expectToast(page, /1 ingredient added, 1 conversion recorded for this file/)
      await expect(section).toHaveCount(0)
      await expect(review.getByLabel('Line 1 name')).toHaveValue(salt)
      await expect(
        review.getByText('Nothing stops this document from being confirmed.')
      ).toBeVisible()
    } finally {
      const rules = await apiGet<{ id: string; ingredient: string | null }[]>(
        page,
        '/api/unit-conversions'
      )
      for (const rule of rules.filter((r) => r.ingredient === salt))
        await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
      const ingredient = (
        await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients?includeArchived=true')
      ).find((i) => i.name === salt)
      if (ingredient) await page.request.delete(apiUrl(`/api/ingredients/${ingredient.id}`))
      const docs = await apiRows<{ id: string; file: string }>(page, '/api/documents')
      for (const d of docs.filter((d) => d.file.startsWith(file)))
        await page.request.delete(apiUrl(`/api/documents/${d.id}`))
    }
  })

  test('with no location chosen the upload zone explains itself instead of stranding a file', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)

    const zone = page.getByRole('button', { name: /Drag & drop|Choose a location/ })
    await expect(zone).toBeEnabled()

    await switchLocation(page, 'All locations')
    await expect(zone).toBeDisabled()
    await expect(zone).toContainText('Choose a location in the header')

    await page.getByLabel('Document type').selectOption('recipe')
    await expect(zone).toBeEnabled()

    await page.goto('/recipes')
    await settled(page)
    await page.getByRole('button', { name: 'Upload recipes' }).click()
    const pageZone = dialog(page).getByRole('button', { name: /Drag|Choose a location/ })
    await expect(pageZone).toBeEnabled()
  })

  test('a price typed in the review dialog is read as typed, not as zero', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('menu')

    const name = `Review Probe ${Date.now()}`
    const fileName = `menu-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ kind: 'menu', name, price: 9 })),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()

    const price = dialog(page).getByLabel('Price of dish 1')
    await expect(price).toHaveValue('9')
    await price.fill('')
    await expect(price, 'an emptied price does not fall back to zero on the screen').toHaveValue('')
    await price.fill('16.5')
    await expect(price, 'the separator is ours, not the browser locale').toHaveValue('16.5')

    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /applied/i)

    const items = await apiGet<{ id: string; name: string; price: number }[]>(
      page,
      '/api/menu-items'
    )
    const created = items.find((i) => i.name === name)
    expect(created, 'the reviewed menu item reached the API').toBeDefined()
    expect(created!.price).toBe(16.5)

    const removed = await page.request.delete(apiUrl(`/api/menu-items/${created!.id}`))
    expect(removed.ok(), 'the probe menu item is removed').toBeTruthy()
    const menu = (await apiGet<{ id: string; name: string }[]>(page, '/api/menus')).find(
      (m) => m.name === fileName.replace(/\.json$/, '')
    )
    if (menu) await page.request.delete(apiUrl(`/api/menus/${menu.id}`))
  })

  test('a menu and a sales report are uploaded from their own pages and land in Documents by type', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    const stamp = Date.now()
    const uploads = [
      {
        screen: '/menus',
        button: 'Upload menu',
        type: 'menu',
        file: `page-menu-${stamp}.json`,
        body: {
          kind: 'menu',
          name: `Page Menu ${stamp}`,
          items: [{ name: `Page Dish ${stamp}`, price: 12 }],
        },
      },
      {
        screen: '/sales',
        button: 'Import sales report',
        type: 'sales',
        file: `page-sales-${stamp}.csv`,
        body: 'Menu Item,Quantity,Unit Price\nSteak Frites,2,34\n',
      },
    ]
    try {
      for (const u of uploads) {
        await page.goto(u.screen)
        await settled(page)
        await page.getByRole('button', { name: u.button }).click()
        await dialog(page)
          .locator('input[type="file"]')
          .setInputFiles({
            name: u.file,
            mimeType: typeof u.body === 'string' ? 'text/csv' : 'application/json',
            buffer: Buffer.from(typeof u.body === 'string' ? u.body : JSON.stringify(u.body)),
          })
        await expectToast(page, /1 file sent for reading/)
        await expect(page).toHaveURL(new RegExp(`/documents\\?type=${u.type}$`))
        await expect(dialog(page)).toHaveCount(0)
        await settled(page)
        await expect(page.getByLabel('Show')).toHaveValue(u.type)
        await expect(page.locator('tbody tr').filter({ hasText: u.file })).toHaveCount(1)
        for (const row of await page.locator('tbody tr').all())
          await expect(row).toContainText(u.type)

        await page.goto(u.screen)
        const line = page.getByRole('status').filter({ hasText: 'waiting for review' })
        await expect(line).toBeVisible({ timeout: 20000 })
        await line.getByRole('link', { name: 'Review in Documents' }).click()
        await expect(page).toHaveURL(new RegExp(`/documents\\?type=${u.type}$`))
      }
    } finally {
      const documents = await apiRows<{ id: string; file: string }>(page, '/api/documents')
      for (const d of documents.filter((x) => uploads.some((u) => x.file === u.file))) {
        await page.request.delete(apiUrl(`/api/documents/${d.id}`))
      }
    }
  })

  test('a menu file is reviewed as one menu: its name, its dishes, one added and one taken out', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('menu')

    const stamp = Date.now()
    const fileName = `E2E Lunch ${stamp}.json`
    const dishes = [`E2E Soup ${stamp}`, `E2E Salad ${stamp}`, `E2E Pie ${stamp}`]
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'menu',
          items: [
            { name: dishes[0], price: 7, section: 'Starters' },
            { name: dishes[1], price: 9 },
          ],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()

    const review = dialog(page)
    await expect(review.getByLabel('Menu name')).toHaveValue(`E2E Lunch ${stamp}`)
    await expect(review.getByLabel('Dish 1', { exact: true })).toHaveValue(dishes[0])
    await expect(review.getByLabel('Section of dish 1')).toHaveValue('Starters')
    await review.getByRole('button', { name: 'Add dish' }).click()
    await review.getByLabel('Dish 3', { exact: true }).fill(dishes[2])
    await review.getByLabel('Price of dish 3').fill('6,5')
    await review.getByRole('button', { name: 'Remove dish' }).nth(1).click()
    await review.getByLabel('Menu name').fill(`E2E Lunch Menu ${stamp}`)
    await review.getByRole('button', { name: /Confirm/ }).click()
    await expectToast(page, /applied/i)

    const menu = (await apiGet<{ id: string; name: string }[]>(page, '/api/menus')).find(
      (m) => m.name === `E2E Lunch Menu ${stamp}`
    )
    expect(menu, 'the reviewed menu reached the API').toBeDefined()
    const full = await apiGet<{ items: { id: string; name: string; price: number }[] }>(
      page,
      `/api/menus/${menu!.id}`
    )
    expect(full.items.map((i) => i.name)).toEqual([dishes[0], dishes[2]])
    expect(full.items[1].price).toBe(6.5)

    await page.request.delete(apiUrl(`/api/menus/${menu!.id}`))
    for (const item of full.items) await page.request.delete(apiUrl(`/api/menu-items/${item.id}`))
  })

  test('a confirmed invoice reaches the vendor it came from', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    const here = await workAtFirstLocation(page)
    const beef = (
      await apiGet<{ id: string; name: string; costPerUnit: number }[]>(page, '/api/ingredients')
    ).find((i) => i.name === 'Beef Tenderloin')!
    const stocked = await onHandAt(page, 'Beef Tenderloin', here)

    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')

    const number = `UI-VENDOR-${Date.now()}`
    const fileName = `vendor-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          vendorName: 'Prime Meats Co.',
          number,
          items: [{ rawName: 'Beef Tenderloin', quantity: 1, unit: 'kg', unitPrice: 39.5 }],
        })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /applied/i)

    await page.goto('/vendors')
    await settled(page)
    const vendorRow = dataRows(page).filter({ hasText: 'Prime Meats Co.' }).first()
    await expect
      .poll(async () => (await vendorRow.locator('td:nth-child(4)').textContent())?.trim())
      .not.toBe('—')

    const invoices = await apiRows<{ id: string; number: string | null }>(page, '/api/invoices')
    const written = invoices.find((i) => i.number === number)
    expect(written, 'the confirmed document left an invoice behind').toBeDefined()
    const kept = await page.request.delete(apiUrl(`/api/invoices/${written!.id}`))
    expect(kept.status(), 'the invoice a confirm left is the record of what it moved').toBe(409)

    const headers = { 'X-Location-Id': here }
    const priced = await page.request.patch(apiUrl(`/api/ingredients/${beef.id}`), {
      headers,
      data: { costPerUnit: beef.costPerUnit },
    })
    expect(priced.ok(), 'the price this location paid is put back').toBeTruthy()
    const counted = await page.request.post(apiUrl('/api/inventory/transactions'), {
      headers,
      data: { ingredientId: beef.id, type: 'COUNT', quantity: stocked },
    })
    expect(counted.ok(), 'the stock the invoice added is counted back out').toBeTruthy()
  })

  test('a document that could not place every line says so and cannot be deleted', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')

    const fileName = `partial-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-PARTIAL-${Date.now()}`,
          items: [{ rawName: 'No Such Ingredient Here', quantity: 1, unit: 'kg', unitPrice: 5 }],
        })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    await dialog(page)
      .getByRole('button', { name: /Confirm/ })
      .click()
    await expectToast(page, /applied/i)

    await expect(row.getByText('Partially Processed')).toBeVisible({ timeout: 15000 })
    await expect(row.getByRole('button', { name: 'Delete' })).toHaveCount(0)
  })

  test('a sales sheet with a date column is reviewed on the day it states, and the day can be corrected', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('sales')

    const stated = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10)
    const fileName = `dated-sales-${Date.now()}.csv`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'text/csv',
      buffer: Buffer.from(`Date,Menu Item,Quantity,Unit Price\n${stated},Dated Probe Dish,2,5\n`),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    const day = dialog(page).getByLabel('Sales date')
    await expect(day).toHaveValue(stated)
    await expect(day).toHaveAttribute('max', /\d{4}-\d{2}-\d{2}/)

    await dialog(page).getByRole('button', { name: 'Close' }).first().click()
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
  })

  test('one refused file among several says so, and the others are still queued', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('menu')

    const fileName = `kept-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles([
      {
        name: fileName,
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ kind: 'menu', name: `Kept ${Date.now()}`, price: 3 })),
      },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not a document') },
    ])
    await expectToast(page, /1 file sent for reading, 1 file refused\. notes\.txt/)

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
  })

  test('the file picker offers what the server reads and lets the same file be chosen again', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('menu')
    const picker = page.locator('input[type="file"]')
    await expect(picker).toHaveAttribute('accept', /\.pdf/)
    await expect(picker).toHaveAttribute('accept', /\.xlsx/)
    await expect(picker).not.toHaveAttribute('accept', /\.txt/)
    await expect(page.getByText('HEIC', { exact: true })).toHaveCount(0)

    const fileName = `again-${Date.now()}.json`
    await picker.setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ kind: 'menu', name: `Again ${Date.now()}`, price: 3 })),
    })
    await expectToast(page, /1 file sent for reading/)
    await expect(picker).toHaveValue('')
    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
  })

  test('a document that was never confirmed can be removed from the screen', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('menu')

    const fileName = `discard-${Date.now()}.json`
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({ kind: 'menu', name: `Discard ${Date.now()}`, price: 3 })
      ),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })

    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
    await expect(row).toHaveCount(0)
  })
  test('a document waiting for review is announced in the navigation', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    const documents = page.locator('nav a[href="/documents"]').first()
    await expect(documents).toHaveText(/^Documents$/)

    const fileName = `badge-${Date.now()}.json`
    await page.getByLabel('Document type').selectOption('menu')
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ kind: 'menu', name: `Badge ${Date.now()}`, price: 8 })),
    })

    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })

    await page.reload()
    await settled(page)
    await expect(documents).toHaveText(/Documents\s*\d+/)

    await row.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
    await expect(documents).toHaveText(/^Documents$/)
  })

  test('four files uploaded after the access token expires keep the session and all arrive', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)

    await page.context().clearCookies({ name: 'access_token' })

    const stamp = Date.now()
    const files = ['invoice', 'recipe', 'menu', 'sales'].map((kind) => ({
      name: `expired-${kind}-${stamp}.json`,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({ kind: 'menu', name: `Expired ${kind} ${stamp}`, price: 5 })
      ),
    }))
    await page.getByLabel('Document type').selectOption('menu')
    await page.locator('input[type="file"]').setInputFiles(files)

    await expectToast(page, /4 files sent for reading/)
    for (const f of files) {
      await expect(page.locator('tbody tr').filter({ hasText: f.name })).toBeVisible({
        timeout: 15000,
      })
    }

    await page.context().clearCookies({ name: 'access_token' })
    await page.reload()
    await expect(page.locator('tbody tr').filter({ hasText: files[0].name })).toBeVisible()
    await expect(page).toHaveURL(/\/documents$/)

    const listed = await apiRows<{ id: string; file: string }>(page, '/api/documents')
    for (const d of listed.filter((d) => d.file.includes(`-${stamp}.json`))) {
      await expect
        .poll(async () => (await page.request.delete(apiUrl(`/api/documents/${d.id}`))).status(), {
          timeout: 20000,
        })
        .not.toBe(409)
    }
  })
})

async function priceHere(page: Page, name: string, locationId: string): Promise<number> {
  const res = await page.request.get(apiUrl('/api/ingredients'), {
    headers: { 'X-Location-Id': locationId },
  })
  expect(res.ok(), `GET /api/ingredients → ${res.status()}`).toBeTruthy()
  const found = ((await res.json()) as { name: string; costPerUnit: number }[]).find(
    (i) => i.name === name
  )
  expect(found, `ingredient ${name} not found`).toBeDefined()
  return found!.costPerUnit
}

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth
    const open = document.querySelector('dialog[open]')
    const beyond = open ? open.getBoundingClientRect().right - width : 0
    return Math.round(Math.max(document.documentElement.scrollWidth - width, beyond))
  })
  expect(overflow, 'the review scrolls the page sideways').toBeLessThanOrEqual(0)
}

async function reviewInvoice(page: Page, fileName: string, paper: object): Promise<Locator> {
  await page.goto('/documents')
  await page.getByLabel('Document type').selectOption('invoice')
  await page.locator('input[type="file"]').setInputFiles({
    name: fileName,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ kind: 'invoice', ...paper })),
  })
  const row = page.locator('tbody tr').filter({ hasText: fileName })
  await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
  await row.getByRole('button', { name: 'Review' }).click()
  await expect(
    dialog(page).getByRole('region', { name: 'What to fix before confirming' })
  ).toBeVisible()
  return row
}

async function dropReview(page: Page, row: Locator) {
  await dialog(page).getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog(page)).toHaveCount(0)
  await row.getByRole('button', { name: 'Delete' }).click()
  await dialog(page).getByRole('button', { name: 'Delete' }).click()
  await expectToast(page, /deleted/i)
}

async function forgetFry(page: Page) {
  const rules = await apiGet<{ id: string; fromUnit: string }[]>(page, '/api/unit-conversions')
  for (const rule of rules.filter((r) => r.fromUnit === 'to fry'))
    await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
  const catalogue = await apiGet<{ value: string; id?: string }[]>(page, '/api/units')
  const fry = catalogue.find((u) => u.value === 'to fry' && u.id)
  if (fry) await page.request.delete(apiUrl(`/api/units/${fry.id}`))
}

async function reviewRecipe(page: Page, fileName: string, paper: object): Promise<Locator> {
  await page.goto('/documents')
  await settled(page)
  await page.getByLabel('Document type').selectOption('recipe')
  await page.locator('input[type="file"]').setInputFiles({
    name: fileName,
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ kind: 'recipe', ...paper })),
  })
  const row = page.locator('tbody tr').filter({ hasText: fileName })
  await row.getByRole('button', { name: 'Review' }).click({ timeout: 20000 })
  await expect(dialog(page).getByLabel('Recipe name')).toBeVisible()
  return row
}

async function dropFile(page: Page, file: string) {
  const docs = await apiRows<{ id: string; file: string }>(page, '/api/documents')
  for (const d of docs.filter((x) => x.file === file))
    await page.request.delete(apiUrl(`/api/documents/${d.id}`))
}

test.describe('A unit the ingredient does not carry', () => {
  test('a line to fry in an ingredient counted in litres is confirmed uncosted, and costed once one to fry is given in litres', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await forgetFry(page)
    const stamp = Date.now()
    const cashew = `UI Cashew Oil ${stamp}`
    const recipe = `UI Fried Cashew ${stamp}`
    const file = `fry-${stamp}.json`
    const made = await page.request.post(apiUrl('/api/ingredients'), {
      data: { name: cashew, unit: 'l', costPerUnit: 10 },
    })
    expect(made.ok()).toBeTruthy()
    const ingredientId = ((await made.json()) as { id: string }).id
    let recipeId: string | undefined
    try {
      await reviewRecipe(page, file, {
        name: recipe,
        items: [{ rawName: cashew, quantity: 1, unit: 'to fry' }],
      })
      const review = dialog(page)
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      const uncosted = review.getByText('"to fry": kept with no quantity')
      await expect(review.getByLabel(`Unit of ${cashew}`)).not.toHaveAttribute(
        'aria-invalid',
        'true'
      )
      await expect(uncosted).toBeVisible()
      await expect(confirm).toBeEnabled()

      await review.getByLabel(`One to fry of ${cashew} in l`).fill('0.05')
      await review.getByRole('button', { name: `Save the units of ${cashew}` }).click()
      const asking = dialog(page)
        .filter({ hasText: '"to fry" is not a unit of your organization yet. Add it?' })
        .last()
      await asking.getByRole('button', { name: 'Add the unit' }).click()
      await expectToast(page, /conversion recorded/)
      await expect(uncosted).toHaveCount(0)
      await expect(confirm).toBeEnabled()

      await written(page, () => confirm.click())
      const confirmed = (
        await apiGet<{ id: string; name: string; cost: number }[]>(page, '/api/recipes')
      ).find((r) => r.name === recipe)
      recipeId = confirmed?.id
      expect(Number(confirmed?.cost)).toBeCloseTo(0.5, 2)
    } finally {
      if (recipeId) await page.request.delete(apiUrl(`/api/recipes/${recipeId}`))
      await forgetFry(page)
      await page.request.delete(apiUrl(`/api/ingredients/${ingredientId}`))
      await dropFile(page, file)
    }
  })

  test('someone below manager is told a manager can add the unit, and may confirm without it', async ({
    page,
    browser,
  }) => {
    const owner = await browser.newContext({ baseURL: test.info().project.use.baseURL })
    const ownerPage = await owner.newPage()
    await signIn(ownerPage, ACCOUNTS.owner)
    await forgetFry(ownerPage)
    const stamp = Date.now()
    const cashew = `UI Staff Cashew Oil ${stamp}`
    const file = `fry-staff-${stamp}.json`
    const made = await ownerPage.request.post(apiUrl('/api/ingredients'), {
      data: { name: cashew, unit: 'l', costPerUnit: 10 },
    })
    expect(made.ok()).toBeTruthy()
    const ingredientId = ((await made.json()) as { id: string }).id
    try {
      await signIn(page, ACCOUNTS.staff)
      await workAtFirstLocation(page)
      await reviewRecipe(page, file, {
        name: `UI Staff Fried ${stamp}`,
        items: [{ rawName: cashew, quantity: 1, unit: 'to fry' }],
      })
      const review = dialog(page)
      await expect(
        review.getByText(`A manager can add "to fry" to ${cashew} to cost this line.`)
      ).toBeVisible()
      await expect(review.getByRole('button', { name: `Save the units of ${cashew}` })).toHaveCount(
        0
      )
      await expect(review.getByRole('button', { name: 'Confirm & Apply' })).toBeEnabled()
    } finally {
      await dropFile(ownerPage, file)
      await ownerPage.request.delete(apiUrl(`/api/ingredients/${ingredientId}`))
      await owner.close()
    }
  })

  test('a new ingredient with no unit chosen does not hold the confirm, and its to fry is given once the unit is', async ({
    page,
  }) => {
    await signIn(page, ACCOUNTS.owner)
    await workAtFirstLocation(page)
    await forgetFry(page)
    const stamp = Date.now()
    const oil = `UI Frying Oil ${stamp}`
    const recipe = `UI Fried New ${stamp}`
    const file = `fry-new-${stamp}.json`
    try {
      await reviewRecipe(page, file, {
        name: recipe,
        items: [{ rawName: oil, quantity: 1, unit: 'to fry' }],
      })
      const review = dialog(page)
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      await expect(review.getByLabel(`Create ${oil}`)).toHaveCount(0)
      await expect(review.getByLabel(`Unit of new ${oil}`)).toHaveValue('')
      await expect(confirm).toBeEnabled()

      await review.getByLabel(`Unit of new ${oil}`).selectOption('l')
      await review.getByLabel(`One to fry of ${oil} in l`).fill('0.05')
      await review.getByRole('button', { name: `Save the units of ${oil}` }).click()
      const asking = dialog(page)
        .filter({ hasText: '"to fry" is not a unit of your organization yet. Add it?' })
        .last()
      await asking.getByRole('button', { name: 'Add the unit' }).click()
      await expectToast(page, /conversion recorded/)
      await expect(confirm).toBeEnabled()
      await written(page, () => confirm.click())
    } finally {
      const made = (await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')).find(
        (r) => r.name === recipe
      )
      if (made) await page.request.delete(apiUrl(`/api/recipes/${made.id}`))
      await forgetFry(page)
      const added = (
        await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients?includeArchived=true')
      ).find((i) => i.name === oil)
      if (added) await page.request.delete(apiUrl(`/api/ingredients/${added.id}`))
      await dropFile(page, file)
    }
  })
})

for (const width of [1440, 390]) {
  test.describe(`Invoice review at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a price at 2.4 times what the location pays holds Confirm until that line is accepted', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      const here = await workAtFirstLocation(page)
      const now = await priceHere(page, 'Unsalted Butter', here)
      const stated = Math.round(now * 2.4 * 100) / 100
      const stamp = Date.now()
      const row = await reviewInvoice(page, `jump-${width}-${stamp}.json`, {
        number: `UI-JUMP-ACCEPT-${width}-${stamp}`,
        items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: stated }],
      })
      const note = dialog(page).locator('[data-severity="error"]', {
        hasText: 'Unsalted Butter at',
      })
      await expect(note).toContainText(String(stated))
      await expect(note).toContainText(String(now))
      const accept = dialog(page).getByRole('checkbox', {
        name: 'Accept the price of Unsalted Butter',
      })
      const confirm = dialog(page).getByRole('button', { name: 'Confirm & Apply' })
      await expect(accept).not.toBeChecked()
      await expect(confirm).toBeDisabled()
      await expectNoSidewaysScroll(page)
      await accept.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`review-${width}-price-jump-held.png`),
        fullPage: true,
        animations: 'disabled',
      })

      await accept.check()
      await expect(confirm).toBeEnabled()
      await expectNoSidewaysScroll(page)
      await accept.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`review-${width}-price-jump-accepted.png`),
        fullPage: true,
        animations: 'disabled',
      })

      await accept.uncheck()
      await expect(confirm).toBeDisabled()
      await dropReview(page, row)
    })

    test('a line total that is not its arithmetic, and a printed total that is not its lines, show both figures', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      await workAtFirstLocation(page)
      const stamp = Date.now()
      const confirm = dialog(page).getByRole('button', { name: 'Confirm & Apply' })

      const chicken = await reviewInvoice(page, `arithmetic-${width}-${stamp}.json`, {
        number: `UI-ARITH-${width}-${stamp}`,
        items: [
          {
            rawName: `UI Chicken ${stamp}`,
            quantity: 2,
            unit: 'kg',
            unitPrice: 4.5,
            lineTotal: 90,
          },
        ],
      })
      const sum = dialog(page).locator('[data-severity="warning"]', {
        hasText: `UI Chicken ${stamp}: 2 at 4.5 comes to 9.00`,
      })
      await expect(sum).toContainText('90.00')
      await expect(confirm).toBeEnabled()
      await expectNoSidewaysScroll(page)
      await sum.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await page.screenshot({
        path: test.info().outputPath(`review-${width}-line-arithmetic.png`),
        fullPage: true,
      })
      await dropReview(page, chicken)

      const printed = await reviewInvoice(page, `printed-total-${width}-${stamp}.json`, {
        number: `UI-TOTAL-${width}-${stamp}`,
        subtotal: 30,
        total: 33,
        items: [
          { rawName: `UI Total ${stamp} A`, quantity: 1, unit: 'kg', unitPrice: 10 },
          { rawName: `UI Total ${stamp} B`, quantity: 1, unit: 'kg', unitPrice: 20 },
        ],
      })
      await expect(dialog(page).getByLabel('Printed total')).toHaveValue('33')
      await expect(dialog(page).getByLabel('Printed subtotal')).toHaveValue('30')
      await expect(
        dialog(page).locator('[data-severity="warning"]', {
          hasText: 'The lines add up to 30.00, and the invoice prints a total of 33.00',
        })
      ).toBeVisible()
      await expect(confirm).toBeEnabled()
      await expectNoSidewaysScroll(page)
      await dialog(page)
        .getByLabel('Printed subtotal')
        .evaluate((el) => el.scrollIntoView({ block: 'start' }))
      await page.screenshot({
        path: test.info().outputPath(`review-${width}-printed-total.png`),
        fullPage: true,
      })
      await dropReview(page, printed)
    })

    test('a fuel surcharge is labelled charge, not stock, and no ingredient is offered for it', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      const here = await workAtFirstLocation(page)
      const eggs = await priceHere(page, 'Eggs', here)
      const stamp = Date.now()
      const surcharge = `UI Fuel Surcharge ${stamp}`
      const row = await reviewInvoice(page, `charge-${width}-${stamp}.json`, {
        number: `UI-CHARGE-${width}-${stamp}`,
        items: [
          { rawName: surcharge, quantity: 1, unit: 'ea', unitPrice: 12, kind: 'charge' },
          { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: eggs },
        ],
      })
      await expect(dialog(page).getByText('charge, not stock')).toHaveCount(1)
      await expect(dialog(page).getByLabel(`Kind of ${surcharge}`)).toHaveValue('charge')
      await expect(dialog(page).getByLabel('Kind of Eggs')).toHaveValue('product')
      await expect(
        dialog(page).getByRole('heading', { name: 'Names that reach no ingredient' })
      ).toHaveCount(0)
      await expect(
        dialog(page).getByRole('button', { name: `New ingredient for ${surcharge}` })
      ).toHaveCount(0)
      await expectNoSidewaysScroll(page)
      await dialog(page).getByText('charge, not stock').scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`review-${width}-charge-line.png`),
        fullPage: true,
      })
      await dropReview(page, row)
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`Confirm all from a file of two parts at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('the button counts only the parts opened here, and an unopened part is not sent', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      await workAtFirstLocation(page)
      await page.goto('/documents')
      await page.getByLabel('Document type').selectOption('invoice')
      const stamp = Date.now()
      const file = `opened-${width}-${stamp}.json`
      await page.locator('input[type="file"]').setInputFiles({
        name: file,
        mimeType: 'application/json',
        buffer: Buffer.from(
          JSON.stringify([
            {
              kind: 'invoice',
              number: `UI-OPEN-A-${width}-${stamp}`,
              items: [
                { rawName: `UI Opened ${stamp} Saffron`, quantity: 1, unit: 'kg', unitPrice: 2 },
              ],
            },
            {
              kind: 'invoice',
              number: `UI-OPEN-B-${width}-${stamp}`,
              items: [
                { rawName: `UI Opened ${stamp} Sumac`, quantity: 1, unit: 'kg', unitPrice: 3 },
              ],
            },
          ])
        ),
      })
      const rows = page.locator('tbody tr').filter({ hasText: file })
      await expect(rows.getByRole('button', { name: 'Review' })).toHaveCount(2, { timeout: 20000 })
      const parts = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).filter(
        (d) => d.file.startsWith(file)
      )
      const one = parts.find((d) => d.file.endsWith('(1/2)'))!.id
      const two = parts.find((d) => d.file.endsWith('(2/2)'))!.id
      const review = dialog(page)
      try {
        await rows
          .filter({ hasText: 'part 1 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        await expect(review.getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
        await expect(review).toContainText('the parts you have not opened stay in review')
        await expectNoSidewaysScroll(page)
        await page.screenshot({
          path: test.info().outputPath(`opened-${width}-one-of-two.png`),
          fullPage: true,
        })
        await review.getByRole('button', { name: 'Cancel' }).click()
        await expect(review).toHaveCount(0)

        await rows
          .filter({ hasText: 'part 2 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        await expect(review.getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
        await expectNoSidewaysScroll(page)
        await page.screenshot({
          path: test.info().outputPath(`opened-${width}-cancelled-not-counted.png`),
          fullPage: true,
        })
        await review.getByRole('button', { name: 'Cancel' }).click()
        await expect(review).toHaveCount(0)

        await page.reload()
        await rows
          .filter({ hasText: 'part 1 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        const all = review.getByRole('button', { name: 'Confirm 1 opened of 2' })
        await expect(all).toBeEnabled()
        const sent = page.waitForRequest(
          (r) => r.url().endsWith('/api/documents/confirm-many') && r.method() === 'POST'
        )
        await all.click()
        expect(((await sent).postDataJSON() as { ids: string[] }).ids).toEqual([one])
        await expectToast(page, '1 of 1 confirmed')
        await expect(
          rows.filter({ hasText: 'part 2 of 2' }).getByText('Requires Review')
        ).toBeVisible()
      } finally {
        await page.request.delete(apiUrl(`/api/documents/${two}`))
      }
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`New ingredients chosen one by one at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('one row per unknown name, nothing added until a row is ticked, each in its own unit and category', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      const here = await workAtFirstLocation(page)
      const stamp = Date.now()
      const basil = `UI Chosen ${width} ${stamp} Thai Basil`
      const lime = `UI Chosen ${width} ${stamp} Lime Leaf`
      await reviewInvoice(page, `chosen-${width}-${stamp}.json`, {
        number: `UI-CHOSEN-${width}-${stamp}`,
        items: [
          { rawName: basil, quantity: 2, unit: 'kg', unitPrice: 6 },
          { rawName: lime, quantity: 1, unit: 'l', unitPrice: 3 },
        ],
      })
      const table = dialog(page).getByRole('region', { name: 'New ingredients' })
      await expect(table.locator('tbody tr')).toHaveCount(2)
      await expect(table.getByLabel(`Unit of new ${basil}`)).toHaveValue('kg')
      await expect(table.getByLabel(`Unit of new ${lime}`)).toHaveValue('l')
      await expect(table.getByLabel(`Create ${basil}`)).not.toBeChecked()
      await expect(table.getByLabel(`Create ${lime}`)).not.toBeChecked()
      await expectNoSidewaysScroll(page)
      await table.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`chosen-${width}-none-ticked.png`),
        fullPage: true,
      })

      await table.getByLabel(`Create ${basil}`).check()
      await table.getByLabel(`Unit of new ${basil}`).selectOption('g')
      await table.getByLabel(`Category of ${basil}`).selectOption({ label: 'Produce' })
      await expect(
        dialog(page).getByText(`${basil} is not in the catalogue and will be added, counted in g`)
      ).toBeVisible()
      await expectNoSidewaysScroll(page)
      await table.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`chosen-${width}-one-ticked.png`),
        fullPage: true,
      })

      await dialog(page).getByRole('button', { name: 'Confirm & Apply' }).click()
      await expectToast(page, /1 new ingredient added/)
      const ingredients = await apiGet<
        { id: string; name: string; unit: string; category: string }[]
      >(page, '/api/ingredients')
      const added = ingredients.find((i) => i.name === basil)
      expect([added?.unit, added?.category]).toEqual(['g', 'Produce'])
      expect(ingredients.some((i) => i.name === lime)).toBe(false)
      expect(await onHandAt(page, basil, here)).toBe(2000)
      const headers = { 'X-Location-Id': here }
      await page.request.post(apiUrl('/api/inventory/transactions'), {
        headers,
        data: { ingredientId: added!.id, type: 'COUNT', quantity: 0 },
      })
      await page.request.patch(apiUrl(`/api/ingredients/${added!.id}`), {
        data: { isActive: false },
      })
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`A file uploaded twice at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('is flagged with the earlier upload, reuses its reading, and can be read again', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      await workAtFirstLocation(page)
      await page.goto('/documents')
      await page.getByLabel('Document type').selectOption('invoice')
      const stamp = Date.now()
      const bytes = Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-TWICE-${width}-${stamp}`,
          items: [{ rawName: `UI Twice ${stamp}`, quantity: 1, unit: 'kg', unitPrice: 2 }],
        })
      )
      const first = `twice-${width}-${stamp}.json`
      const second = `twice-again-${width}-${stamp}.json`
      const files = page.locator('input[type="file"]')
      await files.setInputFiles({ name: first, mimeType: 'application/json', buffer: bytes })
      const firstRow = page.locator('tbody tr').filter({ hasText: first })
      await expect(firstRow.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
      const warning = page.getByRole('region', { name: 'Files uploaded before' })
      await expect(warning).toHaveCount(0)
      try {
        await files.setInputFiles({ name: second, mimeType: 'application/json', buffer: bytes })
        await expect(warning).toContainText(`${second} was uploaded before, on`)
        await expect(warning).toContainText(
          `as ${first}; its reading is reused unless you read it again`
        )
        await expectNoSidewaysScroll(page)
        await page.screenshot({
          path: test.info().outputPath(`twice-${width}-warning.png`),
          fullPage: true,
        })

        const secondRow = page.locator('tbody tr').filter({ hasText: second })
        await expect(secondRow.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
        await expect(
          secondRow.getByText('Its reading is reused from an earlier upload of this file')
        ).toBeVisible()
        await expect(secondRow.getByRole('button', { name: 'Read again' })).toBeVisible()
        await expect(firstRow.getByRole('button', { name: 'Read again' })).toHaveCount(0)
        await expectNoSidewaysScroll(page)
        await page.screenshot({
          path: test.info().outputPath(`twice-${width}-read-again.png`),
          fullPage: true,
        })

        await secondRow.getByRole('button', { name: 'Read again' }).click()
        await expectToast(page, /read again/i)
        await expect(secondRow.getByRole('button', { name: 'Read again' })).toHaveCount(0, {
          timeout: 20000,
        })
        await expect(secondRow.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
      } finally {
        const mine = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).filter(
          (d) => d.file === first || d.file === second
        )
        for (const d of mine) await page.request.delete(apiUrl(`/api/documents/${d.id}`))
      }
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`What each invoice line matched at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('an exact match, a plural match and an unmapped line, and Confirm held until the plural one is accepted', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const now = await priceHere(page, 'Unsalted Butter', here)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `matched-${width}-${stamp}.json`, {
        number: `UI-MATCH-${width}-${stamp}`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: now },
          { rawName: 'Unsalted Butters', quantity: 1, unit: 'kg', unitPrice: now },
          { rawName: `UI Match ${stamp} Mystery`, quantity: 1, unit: 'kg', unitPrice: 2 },
        ],
      })
      const review = dialog(page)
      if (width >= 768)
        await expect(review.getByRole('columnheader', { name: 'Matched to' })).toBeVisible()
      await expect(review.getByText('Unsalted Butter (name)')).toBeVisible()
      await expect(review.getByText('Unsalted Butter (plural)')).toBeVisible()
      const accept = review.getByRole('checkbox', {
        name: 'Accept Unsalted Butter for Unsalted Butters',
        exact: true,
      })
      await expect(accept).not.toBeChecked()
      await expect(
        review.getByRole('checkbox', {
          name: 'Accept Unsalted Butter for Unsalted Butter',
          exact: true,
        })
      ).toHaveCount(0)
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      await expect(confirm).toBeDisabled()
      await expectNoSidewaysScroll(page)
      await accept.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`matched-${width}-plural-held.png`),
        fullPage: true,
      })
      await accept.check()
      await expect(confirm).toBeEnabled()
      await dropReview(page, row)
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`A code and a name that disagree at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('both ingredients are named and Confirm waits until one is chosen', async ({ page }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const cream = await priceHere(page, 'Heavy Cream 33%', here)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `conflict-${width}-${stamp}.json`, {
        vendorName: 'Dairy Direct',
        number: `UI-CONFLICT-${width}-${stamp}`,
        items: [
          { rawName: 'Heavy Cream 33%', sku: 'DD-1147', quantity: 1, unit: 'l', unitPrice: cream },
        ],
      })
      const review = dialog(page)
      const note = review.locator('[data-severity="error"]', { hasText: 'carries code DD-1147' })
      await expect(note).toContainText('Unsalted Butter')
      await expect(note).toContainText('Heavy Cream 33%')
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      await expect(confirm).toBeDisabled()
      await expectNoSidewaysScroll(page)
      await note.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`conflict-${width}-held.png`),
        fullPage: true,
      })
      await review
        .getByLabel('Ingredient for Heavy Cream 33%')
        .selectOption({ label: 'Heavy Cream 33% (name)' })
      await expect(confirm).toBeEnabled()
      await dropReview(page, row)
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`A unit of another kind at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a cup of flour changed to kg waits for its conversion, and the converted quantity is what lands', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      const here = await workAtFirstLocation(page)
      const now = await priceHere(page, 'All-Purpose Flour', here)
      const before = await onHandAt(page, 'All-Purpose Flour', here)
      const stamp = Date.now()
      const fileName = `cups-${width}-${stamp}.json`
      const row = await reviewInvoice(page, fileName, {
        number: `UI-CUPS-${width}-${stamp}`,
        items: [
          {
            rawName: 'All-Purpose Flour',
            quantity: 2,
            unit: 'cup',
            unitPrice: Math.round(now * 0.22 * 10000) / 10000,
          },
        ],
      })
      const review = dialog(page)
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      const unit = review.getByLabel('Unit of All-Purpose Flour')
      await expect(confirm).toBeDisabled()
      await expect(unit).toHaveAttribute(
        'title',
        /cup: a volume; All-Purpose Flour is counted in kg/
      )
      await unit.selectOption('kg')
      const converter = review.getByRole('group', { name: 'Convert All-Purpose Flour to kg' })
      await expect(converter).toBeVisible()
      await expect(confirm).toBeDisabled()
      await expect(unit.locator('option', { hasText: 'cup (not accepted)' })).toBeDisabled()
      await expectNoSidewaysScroll(page)
      await converter.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`convert-${width}-held.png`),
        fullPage: true,
      })
      await review.getByLabel('2 cup of All-Purpose Flour in kg').fill('0.44')
      await expect(confirm).toBeEnabled()
      await page.screenshot({
        path: test.info().outputPath(`convert-${width}-converted.png`),
        fullPage: true,
      })
      await confirm.click()
      await expectToast(page, /applied/i)
      await expect(row.getByText('Confirmed')).toBeVisible({ timeout: 15000 })
      const id = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).find(
        (d) => d.file === fileName
      )!.id
      const read = await apiGet<{ extraction: { items: { quantity: number; unit: string }[] } }>(
        page,
        `/api/documents/${id}`
      )
      expect(read.extraction.items[0]).toMatchObject({ quantity: 0.44, unit: 'kg' })
      expect(await onHandAt(page, 'All-Purpose Flour', here)).toBeCloseTo(before + 0.44, 3)
      const flour = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
        (i) => i.name === 'All-Purpose Flour'
      )!
      await page.request.post(apiUrl('/api/inventory/transactions'), {
        headers: { 'X-Location-Id': here },
        data: { ingredientId: flour.id, type: 'COUNT', quantity: before },
      })
    })

    test('150 g of eggs changed to a count waits for its conversion', async ({ page }) => {
      await signIn(page, ACCOUNTS.staff)
      await workAtFirstLocation(page)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `grams-${width}-${stamp}.json`, {
        number: `UI-GRAMS-${width}-${stamp}`,
        items: [{ rawName: 'Eggs', quantity: 150, unit: 'g', unitPrice: 0.01 }],
      })
      const review = dialog(page)
      await review.getByLabel('Unit of Eggs').selectOption('ea')
      await expect(review.getByRole('group', { name: 'Convert Eggs to ea' })).toBeVisible()
      await expect(review.getByRole('button', { name: 'Confirm & Apply' })).toBeDisabled()
      await dropReview(page, row)
    })

    test('a unit changed within its kind is relabelled with no converter', async ({ page }) => {
      await signIn(page, ACCOUNTS.staff)
      const here = await workAtFirstLocation(page)
      const now = await priceHere(page, 'Unsalted Butter', here)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `relabel-${width}-${stamp}.json`, {
        number: `UI-RELABEL-${width}-${stamp}`,
        items: [
          {
            rawName: 'Unsalted Butter',
            quantity: 1,
            unit: 'kg',
            unitPrice: Math.round(now * 0.4536 * 10000) / 10000,
          },
        ],
      })
      const review = dialog(page)
      const unit = review.getByLabel('Unit of Unsalted Butter')
      await unit.selectOption('lb')
      await expect(review.getByRole('group', { name: /Convert Unsalted Butter/ })).toHaveCount(0)
      await expect(unit).toHaveValue('lb')
      await expect(review.getByRole('button', { name: 'Confirm & Apply' })).toBeEnabled()
      await review.getByRole('button', { name: 'Cancel' }).click()
      await leaveUnsaved(page)
      await row.getByRole('button', { name: 'Delete' }).click()
      await dialog(page).getByRole('button', { name: 'Delete' }).click()
      await expectToast(page, /deleted/i)
    })

    test('a unit the paper states and the server accepts is kept as written and stays confirmable', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const butter = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
        (i) => i.name === 'Unsalted Butter'
      )!
      const now = await priceHere(page, 'Unsalted Butter', here)
      const rule = await page.request.post(apiUrl('/api/unit-conversions'), {
        data: { ingredientId: butter.id, fromUnit: 'case', toUnit: 'kg', factor: 10 },
      })
      expect(rule.ok(), 'the case conversion is recorded').toBeTruthy()
      const ruleId = ((await rule.json()) as { id: string }).id
      const stamp = Date.now()
      try {
        const row = await reviewInvoice(page, `case-${width}-${stamp}.json`, {
          number: `UI-CASE-${width}-${stamp}`,
          items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'case', unitPrice: now * 10 }],
        })
        const review = dialog(page)
        const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
        const unit = review.getByLabel('Unit of Unsalted Butter')
        await expect(unit.locator('option:checked')).toHaveText('case (as written)')
        await expect(confirm).toBeEnabled()
        await expectNoSidewaysScroll(page)
        await unit.scrollIntoViewIfNeeded()
        await page.screenshot({
          path: test.info().outputPath(`convert-${width}-as-written.png`),
          fullPage: true,
        })
        await unit.selectOption('kg')
        const converter = review.getByRole('group', { name: 'Convert Unsalted Butter to kg' })
        await expect(converter).toBeVisible()
        await expect(confirm).toBeDisabled()
        await unit.selectOption('case')
        await expect(converter).toHaveCount(0)
        await expect(confirm).toBeEnabled()
        await dropReview(page, row)
      } finally {
        await page.request.delete(apiUrl(`/api/unit-conversions/${ruleId}`))
      }
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`Invoice review of ten lines at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a desktop keeps the table and a phone shows line cards with 44 px remove targets', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.staff)
      await workAtFirstLocation(page)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `ten-${width}-${stamp}.json`, {
        number: `UI-TEN-${width}-${stamp}`,
        items: Array.from({ length: 10 }, (_, i) => ({
          rawName:
            i === 0
              ? `UI Ten ${stamp} with a name long enough to wrap across a phone screen twice over`
              : `UI Ten ${stamp} Line ${i + 1}`,
          quantity: i + 1,
          unit: 'kg',
          unitPrice: 2,
        })),
      })
      const review = dialog(page)
      const header = review.getByRole('columnheader', { name: 'Unit price' })
      if (width >= 768) await expect(header).toBeVisible()
      else await expect(header).toBeHidden()
      const remove = review.getByRole('button', { name: 'Remove line' }).first()
      await remove.scrollIntoViewIfNeeded()
      if (width < 768) {
        const box = (await remove.boundingBox())!
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
      }
      await expectNoSidewaysScroll(page)
      await page.screenshot({
        path: test.info().outputPath(`ten-lines-${width}.png`),
        fullPage: true,
      })
      await dropReview(page, row)
    })
  })
}

test.describe('Invoice review at exactly 768 px', () => {
  test.use({ viewport: { width: 768, height: 900 } })

  test('keeps the desktop table', async ({ page }) => {
    await signIn(page, ACCOUNTS.staff)
    await workAtFirstLocation(page)
    const stamp = Date.now()
    const row = await reviewInvoice(page, `edge-768-${stamp}.json`, {
      number: `UI-768-${stamp}`,
      items: [{ rawName: `UI Edge ${stamp}`, quantity: 1, unit: 'kg', unitPrice: 2 }],
    })
    for (const name of ['Item', 'Code', 'Matched to', 'Qty', 'Unit', 'Unit price', 'Total price'])
      await expect(
        dialog(page).getByRole('columnheader', { name, exact: true }).first()
      ).toBeVisible()
    await dropReview(page, row)
  })
})

test.describe('Documents under All locations', () => {
  const INVOICE_REASON = 'an invoice or a sales report belongs to the location that received it'
  const zoneOf = (page: Page) => page.getByRole('button', { name: /Drag & drop|Choose a location/ })
  const everyLocation = async (page: Page) => {
    await signIn(page, ACCOUNTS.owner)
    await page.evaluate(() => window.localStorage.setItem('nexus.locationId', ''))
  }

  test('someone who works everywhere opens on Recipes, and the zone takes a file', async ({
    page,
  }) => {
    await everyLocation(page)
    await page.goto('/documents')
    await settled(page)
    await expect(page.getByRole('combobox', { name: 'Location' })).toHaveValue('')
    await expect(page.getByLabel('Document type')).toHaveValue('recipe')
    await expect(zoneOf(page)).toBeEnabled()
  })

  test('someone who does not work everywhere opens on Invoice, with the reason in text', async ({
    page,
  }) => {
    await everyLocation(page)
    await page.route('**/api/auth/me', async (route) => {
      const real = await route.fetch()
      const me = (await real.json()) as Record<string, unknown>
      await route.fulfill({ response: real, json: { ...me, assigned: true } })
    })
    await page.goto('/documents')
    await settled(page)
    await expect(page.getByLabel('Document type')).toHaveValue('invoice')
    await expect(zoneOf(page)).toBeDisabled()
    await expect(zoneOf(page)).toContainText(INVOICE_REASON)
  })

  test('a file dropped on a closed zone is refused with the reason beside the zone', async ({
    page,
  }) => {
    await everyLocation(page)
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption('invoice')
    const zone = zoneOf(page)
    await expect(zone).toBeDisabled()
    const sent: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('/api/documents')) sent.push(r.url())
    })
    const dataTransfer = await page.evaluateHandle(() => {
      const files = new DataTransfer()
      files.items.add(new File(['{}'], 'closed-zone.json', { type: 'application/json' }))
      return files
    })
    await zone.dispatchEvent('drop', { dataTransfer })
    await expect(page.getByRole('alert').filter({ hasText: INVOICE_REASON })).toBeVisible()
    expect(sent).toEqual([])
  })
})

for (const width of [1440, 390]) {
  test.describe(`Documents under All locations at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('opens on Recipes with an open zone, and Invoice says in text why its zone is closed', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      await page.evaluate(() => window.localStorage.setItem('nexus.locationId', ''))
      await page.goto('/documents')
      await settled(page)
      const zone = page.getByRole('button', { name: /Drag & drop|Choose a location/ })
      await expect(page.getByLabel('Document type')).toHaveValue('recipe')
      await expect(zone).toBeEnabled()
      await page.screenshot({
        path: test.info().outputPath(`documents-${width}-all-locations-recipe.png`),
        fullPage: true,
        animations: 'disabled',
      })
      await page.getByLabel('Document type').selectOption('invoice')
      await expect(zone).toContainText(
        'an invoice or a sales report belongs to the location that received it'
      )
      await page.screenshot({
        path: test.info().outputPath(`documents-${width}-all-locations-invoice.png`),
        fullPage: true,
        animations: 'disabled',
      })
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`Removing an invoice line at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a converter left half-filled on the last line goes with it, and Confirm opens', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const butter = await priceHere(page, 'Unsalted Butter', here)
      const flour = await priceHere(page, 'All-Purpose Flour', here)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `removed-last-${width}-${stamp}.json`, {
        number: `UI-REMOVED-LAST-${width}-${stamp}`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: butter },
          {
            rawName: 'All-Purpose Flour',
            quantity: 2,
            unit: 'cup',
            unitPrice: Math.round(flour * 0.22 * 10000) / 10000,
          },
        ],
      })
      const review = dialog(page)
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      await review.getByLabel('Unit of All-Purpose Flour').selectOption('kg')
      await expect(
        review.getByRole('group', { name: 'Convert All-Purpose Flour to kg' })
      ).toBeVisible()
      await expect(confirm).toBeDisabled()
      await review.getByRole('button', { name: 'Remove line' }).nth(1).click()
      await expect(review.getByRole('group', { name: /^Convert / })).toHaveCount(0)
      await expect(confirm).toBeEnabled()
      await review.getByRole('button', { name: 'Cancel' }).click()
      await leaveUnsaved(page)
      await row.getByRole('button', { name: 'Delete' }).click()
      await dialog(page).getByRole('button', { name: 'Delete' }).click()
      await expectToast(page, /deleted/i)
    })

    test('a converter keeps to its own line when a line above it is removed', async ({ page }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const butter = await priceHere(page, 'Unsalted Butter', here)
      const flour = await priceHere(page, 'All-Purpose Flour', here)
      const eggs = await priceHere(page, 'Eggs', here)
      const flourBefore = await onHandAt(page, 'All-Purpose Flour', here)
      const eggsBefore = await onHandAt(page, 'Eggs', here)
      const perCup = Math.round(flour * 0.22 * 10000) / 10000
      const stamp = Date.now()
      const fileName = `removed-above-${width}-${stamp}.json`
      const row = await reviewInvoice(page, fileName, {
        number: `UI-REMOVED-ABOVE-${width}-${stamp}`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: butter },
          { rawName: 'All-Purpose Flour', quantity: 2, unit: 'cup', unitPrice: perCup },
          { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: eggs },
        ],
      })
      const review = dialog(page)
      const converter = review.getByRole('group', { name: 'Convert All-Purpose Flour to kg' })
      await review.getByLabel('Unit of All-Purpose Flour').selectOption('kg')
      await expect(converter).toBeVisible()
      await review.getByRole('button', { name: 'Remove line' }).first().click()
      await expect(review.getByLabel('Name of line 1')).toHaveValue('All-Purpose Flour')
      await expect(converter).toBeVisible()
      await expect(converter).toContainText('2 cup =')
      await expect(review.getByRole('group', { name: 'Convert Eggs to kg' })).toHaveCount(0)
      await expect(review.getByLabel('Unit of Eggs')).toHaveValue('ea')
      await converter.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`removed-above-${width}-converter-kept.png`),
        fullPage: true,
      })
      await review.getByLabel('2 cup of All-Purpose Flour in kg').fill('0.44')
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      await expect(confirm).toBeEnabled()
      await confirm.click()
      await expectToast(page, /applied/i)
      await expect(row.getByText('Confirmed')).toBeVisible({ timeout: 15000 })
      try {
        const id = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).find(
          (d) => d.file === fileName
        )!.id
        const read = await apiGet<{
          extraction: {
            items: { rawName: string; quantity: number; unit: string; unitPrice: number }[]
          }
        }>(page, `/api/documents/${id}`)
        expect(read.extraction.items).toHaveLength(2)
        expect(read.extraction.items[0]).toMatchObject({
          rawName: 'All-Purpose Flour',
          quantity: 0.44,
          unit: 'kg',
        })
        expect(read.extraction.items[0].unitPrice).toBeCloseTo((perCup * 2) / 0.44, 3)
        expect(read.extraction.items[1]).toMatchObject({
          rawName: 'Eggs',
          quantity: 12,
          unit: 'ea',
          unitPrice: eggs,
        })
      } finally {
        const ingredients = await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')
        for (const [name, before] of [
          ['All-Purpose Flour', flourBefore],
          ['Eggs', eggsBefore],
        ] as const) {
          const found = ingredients.find((i) => i.name === name)!
          await page.request.post(apiUrl('/api/inventory/transactions'), {
            headers: { 'X-Location-Id': here },
            data: { ingredientId: found.id, type: 'COUNT', quantity: before },
          })
        }
      }
    })

    test('an accepted match stays on its line when a line above it is removed, and an added line moves nothing', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const butter = await priceHere(page, 'Unsalted Butter', here)
      const eggs = await priceHere(page, 'Eggs', here)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `accept-kept-${width}-${stamp}.json`, {
        number: `UI-ACCEPT-KEPT-${width}-${stamp}`,
        items: [
          { rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: butter },
          { rawName: 'Eggs', quantity: 12, unit: 'ea', unitPrice: eggs },
          { rawName: 'Unsalted Butters', quantity: 1, unit: 'kg', unitPrice: butter },
          { rawName: 'UNSALTED BUTTERS', quantity: 1, unit: 'kg', unitPrice: butter },
        ],
      })
      const review = dialog(page)
      const moved = review.getByRole('checkbox', {
        name: 'Accept Unsalted Butter for Unsalted Butters',
        exact: true,
      })
      const below = review.getByRole('checkbox', {
        name: 'Accept Unsalted Butter for UNSALTED BUTTERS',
        exact: true,
      })
      await moved.check()
      await expect(moved).toBeChecked()
      await expect(below).not.toBeChecked()
      await review.getByRole('button', { name: 'Remove line' }).first().click()
      await expect(review.getByLabel('Name of line 1')).toHaveValue('Eggs')
      await expect(review.getByLabel('Name of line 2')).toHaveValue('Unsalted Butters')
      await expect(moved).toBeChecked()
      await expect(below).not.toBeChecked()
      await review.getByRole('button', { name: 'Add line' }).click()
      await expect(review.getByLabel('Name of line 4')).toHaveValue('')
      await expect(moved).toBeChecked()
      await expect(below).not.toBeChecked()
      await review.getByRole('button', { name: 'Cancel' }).click()
      await leaveUnsaved(page)
      await row.getByRole('button', { name: 'Delete' }).click()
      await dialog(page).getByRole('button', { name: 'Delete' }).click()
      await expectToast(page, /deleted/i)
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`New ingredients after a removed line at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a ticked name keeps its choices when a line above it goes, and a name whose only line goes is not added', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const stamp = Date.now()
      const [basil, lime, mint] = ['Thai Basil', 'Lime Leaf', 'Mint'].map(
        (n) => `UI Kept ${width} ${stamp} ${n}`
      )
      await reviewInvoice(page, `kept-${width}-${stamp}.json`, {
        number: `UI-KEPT-${width}-${stamp}`,
        items: [
          { rawName: basil, quantity: 2, unit: 'kg', unitPrice: 6 },
          { rawName: lime, quantity: 1, unit: 'kg', unitPrice: 3 },
          { rawName: mint, quantity: 3, unit: 'kg', unitPrice: 4 },
        ],
      })
      const review = dialog(page)
      const table = review.getByRole('region', { name: 'New ingredients' })
      await expect(table.locator('tbody tr')).toHaveCount(3)
      await table.getByLabel(`Create ${lime}`).check()
      await table.getByLabel(`Create ${mint}`).check()
      await table.getByLabel(`Unit of new ${mint}`).selectOption('g')
      await table.getByLabel(`Category of ${mint}`).selectOption({ label: 'Produce' })

      await review.getByRole('button', { name: 'Remove line' }).first().click()
      await expect(table.locator('tbody tr')).toHaveCount(2)
      await expect(table.getByLabel(`Create ${mint}`)).toBeChecked()
      await expect(table.getByLabel(`Unit of new ${mint}`)).toHaveValue('g')
      await expect(table.getByLabel(`Category of ${mint}`).locator('option:checked')).toHaveText(
        'Produce'
      )
      await expect(table.getByLabel(`Create ${lime}`)).toBeChecked()

      await review.getByRole('button', { name: 'Remove line' }).first().click()
      await expect(table.locator('tbody tr')).toHaveCount(1)
      await expect(table.getByLabel(`Create ${lime}`)).toHaveCount(0)
      await expect(table.getByLabel(`Create ${mint}`)).toBeChecked()

      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      await expect(confirm).toBeEnabled()
      const sent = page.waitForRequest((r) => r.url().endsWith('/confirm') && r.method() === 'POST')
      await confirm.click()
      const body = (await sent).postDataJSON() as { createNames: { name: string; unit: string }[] }
      expect(body.createNames.map((c) => [c.name, c.unit])).toEqual([[mint, 'g']])
      await expectToast(page, /1 new ingredient added/)
      const ingredients = await apiGet<
        { id: string; name: string; unit: string; category: string }[]
      >(page, '/api/ingredients?includeArchived=true')
      const added = ingredients.find((i) => i.name === mint)
      expect([added?.unit, added?.category]).toEqual(['g', 'Produce'])
      expect(ingredients.some((i) => i.name === basil || i.name === lime)).toBe(false)
      await page.request.post(apiUrl('/api/inventory/transactions'), {
        headers: { 'X-Location-Id': here },
        data: { ingredientId: added!.id, type: 'COUNT', quantity: 0 },
      })
      await page.request.patch(apiUrl(`/api/ingredients/${added!.id}`), {
        data: { isActive: false },
      })
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`Parts opened in one review window at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a part opened and cancelled is not counted again, and the parts opened in one window are', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      await workAtFirstLocation(page)
      await page.goto('/documents')
      await page.getByLabel('Document type').selectOption('invoice')
      const stamp = Date.now()
      const file = `window-${width}-${stamp}.json`
      await page.locator('input[type="file"]').setInputFiles({
        name: file,
        mimeType: 'application/json',
        buffer: Buffer.from(
          JSON.stringify([
            {
              kind: 'invoice',
              number: `UI-WINDOW-A-${width}-${stamp}`,
              items: [
                { rawName: `UI Window ${stamp} Saffron`, quantity: 1, unit: 'kg', unitPrice: 2 },
              ],
            },
            {
              kind: 'invoice',
              number: `UI-WINDOW-B-${width}-${stamp}`,
              items: [
                { rawName: `UI Window ${stamp} Sumac`, quantity: 1, unit: 'kg', unitPrice: 3 },
              ],
            },
          ])
        ),
      })
      const rows = page.locator('tbody tr').filter({ hasText: file })
      await expect(rows.getByRole('button', { name: 'Review' })).toHaveCount(2, { timeout: 20000 })
      const parts = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).filter(
        (d) => d.file.startsWith(file)
      )
      const one = parts.find((d) => d.file.endsWith('(1/2)'))!.id
      const two = parts.find((d) => d.file.endsWith('(2/2)'))!.id
      const review = dialog(page)
      try {
        await rows
          .filter({ hasText: 'part 2 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        await expect(review.getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
        await review.getByRole('button', { name: 'Cancel' }).click()
        await expect(review).toHaveCount(0)

        await rows
          .filter({ hasText: 'part 1 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        await expect(review.getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
        await review.getByRole('button', { name: `Open ${file} (2/2)` }).click()
        await expect(
          review.getByRole('heading', { name: `Review extracted data: ${file} (2/2)` })
        ).toBeVisible()
        await expect(review.getByRole('button', { name: 'Confirm 2 opened of 2' })).toBeVisible()
        await review.getByRole('button', { name: `Open ${file} (1/2)` }).click()
        await expect(
          review.getByRole('heading', { name: `Review extracted data: ${file} (1/2)` })
        ).toBeVisible()
        await expect(review.getByRole('button', { name: 'Confirm 2 opened of 2' })).toBeVisible()
        await expectNoSidewaysScroll(page)
        await page.screenshot({
          path: test.info().outputPath(`window-${width}-two-opened.png`),
          fullPage: true,
        })
        await review.getByRole('button', { name: 'Cancel' }).click()
        await expect(review).toHaveCount(0)

        await rows
          .filter({ hasText: 'part 1 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        const all = review.getByRole('button', { name: 'Confirm 1 opened of 2' })
        await expect(all).toBeEnabled()
        const sent = page.waitForRequest(
          (r) => r.url().endsWith('/api/documents/confirm-many') && r.method() === 'POST'
        )
        await all.click()
        expect(((await sent).postDataJSON() as { ids: string[] }).ids).toEqual([one])
        await expectToast(page, '1 of 1 confirmed')
        await expect(
          rows.filter({ hasText: 'part 2 of 2' }).getByText('Requires Review')
        ).toBeVisible()
      } finally {
        await page.request.delete(apiUrl(`/api/documents/${two}`))
      }
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`Accepts on every opened part at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a match accepted on another opened part goes with Confirm all, and both parts are confirmed', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const now = await priceHere(page, 'Unsalted Butter', here)
      const before = await onHandAt(page, 'Unsalted Butter', here)
      const butter = (await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')).find(
        (i) => i.name === 'Unsalted Butter'
      )!
      await page.goto('/documents')
      await page.getByLabel('Document type').selectOption('invoice')
      const stamp = Date.now()
      const file = `accepts-${width}-${stamp}.json`
      await page.locator('input[type="file"]').setInputFiles({
        name: file,
        mimeType: 'application/json',
        buffer: Buffer.from(
          JSON.stringify([
            {
              kind: 'invoice',
              number: `UI-ACCEPTS-A-${width}-${stamp}`,
              items: [{ rawName: 'Unsalted Butter', quantity: 1, unit: 'kg', unitPrice: now }],
            },
            {
              kind: 'invoice',
              number: `UI-ACCEPTS-B-${width}-${stamp}`,
              items: [{ rawName: 'Unsalted Butters', quantity: 1, unit: 'kg', unitPrice: now }],
            },
          ])
        ),
      })
      const rows = page.locator('tbody tr').filter({ hasText: file })
      await expect(rows.getByRole('button', { name: 'Review' })).toHaveCount(2, { timeout: 20000 })
      const two = (await apiRows<{ id: string; file: string }>(page, '/api/documents')).find(
        (d) => d.file === `${file} (2/2)`
      )!.id
      const review = dialog(page)
      try {
        await rows
          .filter({ hasText: 'part 1 of 2' })
          .getByRole('button', { name: 'Review' })
          .click()
        await expect(review.getByRole('button', { name: 'Confirm 1 opened of 2' })).toBeVisible()
        await review.getByRole('button', { name: `Open ${file} (2/2)` }).click()
        const accept = review.getByRole('checkbox', {
          name: 'Accept Unsalted Butter for Unsalted Butters',
          exact: true,
        })
        await accept.check()
        await expect(accept).toBeChecked()
        await review.getByRole('button', { name: `Open ${file} (1/2)` }).click()
        await expect(review.getByLabel('Name of line 1')).toHaveValue('Unsalted Butter')
        const all = review.getByRole('button', { name: 'Confirm 2 opened of 2' })
        await expect(all).toBeEnabled()
        const sent = page.waitForRequest(
          (r) => r.url().endsWith('/api/documents/confirm-many') && r.method() === 'POST'
        )
        await all.click()
        expect(((await sent).postDataJSON() as { accepted?: unknown[] }).accepted).toEqual([
          { id: two, acceptedMatches: [{ line: 0, ingredientId: butter.id }] },
        ])
        await expectToast(page, '2 of 2 confirmed')
        await expect(rows.getByText('Confirmed')).toHaveCount(2, { timeout: 20000 })
      } finally {
        await page.request.post(apiUrl('/api/inventory/transactions'), {
          headers: { 'X-Location-Id': here },
          data: { ingredientId: butter.id, type: 'COUNT', quantity: before },
        })
        const left = (
          await apiRows<{ id: string; file: string; status: string }>(page, '/api/documents')
        ).filter((d) => d.file.startsWith(file) && d.status === 'requires_review')
        for (const d of left) await page.request.delete(apiUrl(`/api/documents/${d.id}`))
      }
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`As written after the latest check at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('a converted line offers its written unit as written once the latest check accepts it', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const now = await priceHere(page, 'All-Purpose Flour', here)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `rechecked-${width}-${stamp}.json`, {
        number: `UI-RECHECKED-${width}-${stamp}`,
        items: [
          {
            rawName: 'All-Purpose Flour',
            quantity: 2,
            unit: 'cup',
            unitPrice: Math.round(now * 0.12 * 10000) / 10000,
          },
        ],
      })
      const review = dialog(page)
      const unit = review.getByLabel('Unit of All-Purpose Flour')
      const written = unit.locator('option[value="cup"]')
      try {
        await unit.selectOption('kg')
        await expect(
          review.getByRole('group', { name: 'Convert All-Purpose Flour to kg' })
        ).toBeVisible()
        await expect(written).toHaveText('cup (not accepted)')
        await expect(written).toBeDisabled()
        await review.getByLabel('How many kg one cup of All-Purpose Flour is').fill('0.12')
        await review.getByRole('button', { name: 'Add conversion' }).click()
        await expectToast(page, 'All-Purpose Flour now converts from cup to kg')
        await expect(written).toHaveText('cup (as written)')
        await expect(written).toBeEnabled()
        await unit.selectOption('cup')
        await expect(review.getByRole('group', { name: /^Convert / })).toHaveCount(0)
        await expect(review.getByRole('button', { name: 'Confirm & Apply' })).toBeEnabled()
      } finally {
        const rules = await apiGet<{ id: string; fromUnit: string; ingredient: string | null }[]>(
          page,
          '/api/unit-conversions'
        )
        for (const rule of rules.filter(
          (r) => r.ingredient === 'All-Purpose Flour' && r.fromUnit === 'cup'
        ))
          await page.request.delete(apiUrl(`/api/unit-conversions/${rule.id}`))
      }
      await dropReview(page, row)
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`Two invoice lines of one name at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('each offers its own written unit', async ({ page }) => {
      await signIn(page, ACCOUNTS.owner)
      await workAtFirstLocation(page)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `own-unit-${width}-${stamp}.json`, {
        number: `UI-OWN-UNIT-${width}-${stamp}`,
        items: [
          { rawName: 'Eggs', quantity: 1, unit: 'cup', unitPrice: 2 },
          { rawName: 'Eggs', quantity: 150, unit: 'g', unitPrice: 0.01 },
        ],
      })
      const review = dialog(page)
      const inCups = review.getByLabel('Unit of Eggs').nth(0)
      const inGrams = review.getByLabel('Unit of Eggs').nth(1)
      await expect(inCups).toHaveValue('cup')
      await expect(inGrams).toHaveValue('g')
      await expect(inCups.locator('option[value="cup"]')).toHaveCount(1)
      await expect(inCups.locator('option[value="g"]')).toHaveCount(0)
      await expect(inGrams.locator('option[value="g"]')).toHaveCount(1)
      await expect(inGrams.locator('option[value="cup"]')).toHaveCount(0)
      await dropReview(page, row)
    })
  })
}

for (const width of [1440, 390]) {
  test.describe(`A conflict line whose name is mapped at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('mapping its name to a third ingredient leaves the choice empty, and Confirm still asks for one', async ({
      page,
    }) => {
      await signIn(page, ACCOUNTS.owner)
      const here = await workAtFirstLocation(page)
      const cream = await priceHere(page, 'Heavy Cream 33%', here)
      const stamp = Date.now()
      const raw = 'DD CREAM HEAVY 33% QT'
      const row = await reviewInvoice(page, `conflict-mapped-${width}-${stamp}.json`, {
        number: `UI-CONFLICT-MAPPED-${width}-${stamp}`,
        items: [{ rawName: raw, sku: 'DD-1147', quantity: 1, unit: 'l', unitPrice: cream }],
      })
      const review = dialog(page)
      const unresolved = review.locator('section').filter({
        has: page.getByRole('heading', { name: 'Names that reach no ingredient' }),
      })
      const confirm = review.getByRole('button', { name: 'Confirm & Apply' })
      try {
        await expect(unresolved).toContainText(raw)
        await review.getByLabel('Vendor', { exact: true }).fill('Dairy Direct')
        const pick = review.getByRole('combobox', { name: `Ingredient for ${raw}` })
        await expect(pick).toBeVisible()
        await expect(pick).toHaveValue('')
        const rechecked = page.waitForRequest(
          (r) => r.url().endsWith('/check') && r.method() === 'POST'
        )
        await pickOption(unresolved.getByRole('combobox', { name: 'Reads as' }), 'Eggs')
        await expectToast(page, 'Name mapped to the catalogue')
        const sent = (await rechecked).postDataJSON() as {
          acceptedMatches: { line: number; ingredientId: string }[]
        }
        expect(sent.acceptedMatches).toEqual([])
        await expect(pick).toHaveValue('')
        await expect(confirm).toBeDisabled()
        await pick.selectOption({ label: 'Heavy Cream 33% (name)' })
        await expect(confirm).toBeEnabled()
      } finally {
        const aliases = await apiGet<{ id: string; rawName: string }[]>(
          page,
          '/api/documents/ingredient-aliases'
        )
        for (const alias of aliases.filter((a) => a.rawName === raw))
          await page.request.delete(apiUrl(`/api/documents/ingredient-aliases/${alias.id}`))
      }
      await review.getByRole('button', { name: 'Cancel' }).click()
      await leaveUnsaved(page)
      await row.getByRole('button', { name: 'Delete' }).click()
      await dialog(page).getByRole('button', { name: 'Delete' }).click()
      await expectToast(page, /deleted/i)
    })
  })
}

for (const width of [1440, 768]) {
  test.describe(`New ingredients at ${width} px`, () => {
    test.use({ viewport: { width, height: 900 } })

    test('three names stay a table with a Create column', async ({ page }) => {
      await signIn(page, ACCOUNTS.owner)
      await workAtFirstLocation(page)
      const stamp = Date.now()
      const row = await reviewInvoice(page, `new-table-${width}-${stamp}.json`, {
        number: `UI-NEW-TABLE-${width}-${stamp}`,
        items: ['Basil', 'Lime Leaf', 'Lemongrass'].map((name, i) => ({
          rawName: `UI Table ${width} ${stamp} ${name}`,
          quantity: i + 1,
          unit: 'kg',
          unitPrice: 2,
        })),
      })
      const table = dialog(page).getByRole('region', { name: 'New ingredients' })
      await expect(table.locator('tbody tr')).toHaveCount(3)
      for (const name of ['Create', 'Name', 'Unit', 'Category'])
        await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible()
      await table.scrollIntoViewIfNeeded()
      await page.screenshot({
        path: test.info().outputPath(`new-ingredients-${width}-table.png`),
        fullPage: true,
      })
      await dropReview(page, row)
    })
  })
}
