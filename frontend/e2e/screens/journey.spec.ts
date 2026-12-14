import { expect } from '@playwright/test'
import { test } from '../watch'
import {
  apiGet,
  apiUrl,
  apiRows,
  dataRows,
  dialog,
  expectToast,
  settled,
  signIn,
  signOut,
} from '../helpers'

/*
 * The flows of the proposal in the order a new customer meets them, each resting on what the one
 * before it wrote: sign-up, a team, a vendor, an invoice, a recipe and its dish, sales, waste, the
 * forecast, an order, its delivery, the food-cost report, a plan, and the platform administrator.
 */
test('a new restaurant goes from sign-up to a delivered order', async ({ page, browser }) => {
  test.setTimeout(300_000)
  page.setDefaultTimeout(15_000)
  const stamp = Date.now()
  const organization = `Journey Bistro ${stamp}`
  const owner = { email: `journey.${stamp}@example.com`, password: 'Journey_pass1' }
  const chef = { email: `journey.chef.${stamp}@example.com`, password: 'Journey_pass2' }
  const day = (ago: number) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10)

  const post = async <T>(path: string, data: object) => {
    const res = await page.request.post(apiUrl(path), {
      data,
      headers: { 'X-Location-Id': kitchen },
    })
    expect(res.ok(), `POST ${path} → ${res.status()} ${await res.text()}`).toBeTruthy()
    return (await res.json()) as T
  }
  const upload = async (type: string, fileName: string, text: string) => {
    await page.goto('/documents')
    await settled(page)
    await page.getByLabel('Document type').selectOption(type)
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'text/csv',
      buffer: Buffer.from(text),
    })
    const row = dataRows(page).filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    await row.getByRole('button', { name: 'Review' }).click()
    return row
  }
  let kitchen = ''

  await page.goto('/signup')
  await page.getByLabel('Organization name').fill(organization)
  await page.getByLabel('Your full name').fill('Jo Owner')
  await page.getByLabel('Email').fill(owner.email)
  await page.getByLabel('Password').fill(owner.password)
  await page.getByRole('button', { name: 'Create Organization' }).click()
  await page.waitForURL('**/dashboard')
  const [location] = await apiGet<{ id: string; name: string }[]>(page, '/api/properties')
  kitchen = location.id

  try {
    await test.step('the owner invites a chef, who joins from the link', async () => {
      await page.goto('/team')
      await page.getByRole('button', { name: 'Invite Member' }).click()
      await dialog(page).getByLabel('Email').fill(chef.email)
      await dialog(page).getByLabel('Role').selectOption({ label: 'Executive Chef' })
      const [answer] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/invitations')),
        dialog(page).getByRole('button', { name: 'Send Invite' }).click(),
      ])
      const url = ((await answer.json()) as { acceptUrl: string }).acceptUrl
      const guest = await browser.newContext()
      const joining = await guest.newPage()
      await joining.goto(url)
      await joining.getByLabel('Your full name').fill('Cleo Chef')
      await joining.getByLabel(/^Password/).fill(chef.password)
      await joining.getByRole('button', { name: 'Accept Invitation' }).click()
      await joining.waitForURL('**/dashboard')
      await guest.close()
    })

    await page.evaluate((id) => window.localStorage.setItem('nexus.locationId', id), kitchen)

    await test.step('a vendor is added with the days it delivers here', async () => {
      await page.goto('/vendors')
      await settled(page)
      await page.getByRole('button', { name: 'Add Vendor' }).click()
      await dialog(page).getByLabel('Vendor name').fill('River Grains')
      await dialog(page).getByLabel('Email').fill('orders@rivergrains.example')
      await dialog(page).getByRole('button', { name: 'Add Vendor' }).click()
      await expectToast(page, /vendor added/i)
      await page.getByRole('button', { name: /^Delivery days of River Grains/ }).click()
      const tomorrow = new Date(`${day(-1)}T12:00:00Z`).toLocaleDateString('en-US', {
        weekday: 'short',
        timeZone: 'UTC',
      })
      await dialog(page).getByRole('button', { name: tomorrow }).click()
      await dialog(page).getByRole('button', { name: 'Save delivery days' }).click()
      await expectToast(page, /saved/i)
    })

    const vendor = (await apiGet<{ id: string }[]>(page, '/api/vendors'))[0]
    const rice = await post<{ id: string }>('/api/ingredients', {
      name: 'Arborio Rice',
      unit: 'kg',
      costPerUnit: 3,
      reorderLevel: 6,
      vendorId: vendor.id,
    })
    await post('/api/vendor-products', {
      vendorId: vendor.id,
      ingredientId: rice.id,
      name: 'ARBORIO 5KG BAG',
      sku: 'RG-5',
      packSize: 5,
      packUnit: 'kg',
      packName: 'bag',
    })

    await test.step('its first invoice is reviewed and puts rice on the shelf', async () => {
      const row = await upload(
        'invoice',
        `first-${stamp}.csv`,
        `vendor,number,date,item,quantity,unit,unit price\nRiver Grains,RG-1,${day(8)},ARBORIO 5KG BAG,10,kg,4\n`
      )
      await dialog(page)
        .getByRole('button', { name: /Confirm/ })
        .click()
      await expectToast(page, /applied/i)
      await expect(row.getByText('Confirmed')).toBeVisible()
      const [held] = await apiGet<{ name: string; onHand: number }[]>(page, '/api/ingredients')
      expect(held.onHand).toBe(10)
    })

    await test.step('a recipe costs what the invoice said, and a dish sells it', async () => {
      const recipe = await post<{ id: string }>('/api/recipes', {
        name: 'Risotto Base',
        portions: 10,
        ingredients: [{ ingredientId: rice.id, quantity: 1, unit: 'kg' }],
      })
      await post('/api/menu-items', {
        name: 'Risotto',
        price: 16,
        recipes: [{ recipeId: recipe.id, portions: 1 }],
      })
      await page.goto('/menu')
      await settled(page)
      const dish = dataRows(page).filter({ hasText: 'Risotto' })
      await expect(dish).toContainText('$16.00')
      await expect(dish).toContainText('$0.40')
    })

    await test.step('sales arrive from a file and waste from the form', async () => {
      await upload(
        'sales',
        `sales-${stamp}.csv`,
        `date,item,quantity,unit price\n${day(1)},Risotto,28,16\n`
      )
      await dialog(page)
        .getByRole('button', { name: /Confirm/ })
        .click()
      await expectToast(page, /applied/i)
      await page.goto('/sales')
      await settled(page)
      await expect(page.getByText('$448.00').first()).toBeVisible()

      await page.goto('/waste')
      await settled(page)
      await page.getByRole('button', { name: /Arborio Rice/ }).click()
      await page.getByLabel(/quantity/i).fill('2')
      await page.getByLabel('Reason').selectOption({ index: 1 })
      await page.getByRole('button', { name: 'Log Waste' }).click()
      await expect(dataRows(page).filter({ hasText: 'Arborio Rice' })).toContainText('2 kg')
    })

    await test.step('the forecast is the sales and the waste, in whole bags until tomorrow', async () => {
      await page.goto('/purchasing')
      await settled(page)
      await page.getByRole('button', { name: 'Update forecast' }).click()
      await expectToast(page, /forecast updated/i)
      // (2.8 kg sold + 2 kg wasted) / 28 days = 0.171 a day; 8 kg on the shelf, 6 kg is the minimum
      await expect(page.getByText(/Nothing needs ordering/)).toBeVisible()
      await post('/api/inventory/transactions', {
        ingredientId: rice.id,
        type: 'COUNT',
        quantity: 4,
      })
      await page.reload()
      const row = dataRows(page).filter({ hasText: 'Arborio Rice' })
      await expect(row).toContainText('0.171 kg')
      await expect(page.getByLabel('Quantity of Arborio Rice')).toHaveValue('1')
      await expect(row).toContainText('bag')
    })

    await test.step('the order is approved, downloaded and shown as on its way', async () => {
      await page.getByLabel('Quantity of Arborio Rice').fill('2')
      await page.getByRole('button', { name: 'Approve all (1)' }).click()
      await expectToast(page, /1 item approved/i)
      await page.getByRole('button', { name: 'Open', exact: true }).click()
      await dialog(page).getByRole('button', { name: 'Approve' }).click()
      await dialog(page).last().getByRole('button', { name: 'Approve' }).click()
      await expectToast(page, /order approved/i)
      const [file] = await Promise.all([
        page.waitForEvent('download'),
        dialog(page).getByRole('button', { name: 'Download Excel' }).click(),
      ])
      expect(file.suggestedFilename()).toContain('River-Grains')
      await page.keyboard.press('Escape')
      await expect(page.getByText(/Nothing needs ordering/)).toBeVisible()
    })

    await test.step('its invoice closes the order and fills the shelf', async () => {
      await upload(
        'invoice',
        `second-${stamp}.csv`,
        `vendor,number,date,item,quantity,unit,unit price\nRiver Grains,RG-2,${day(0)},ARBORIO 5KG BAG,10,kg,4\n`
      )
      await dialog(page)
        .getByRole('button', { name: /Confirm/ })
        .click()
      await expectToast(page, /applied/i)
      await page.goto('/purchasing')
      await settled(page)
      await expect(dataRows(page).filter({ hasText: 'River Grains' })).toContainText('Delivered')
      const [held] = await apiGet<{ onHand: number }[]>(page, '/api/ingredients')
      expect(held.onHand).toBe(14)
    })

    await test.step('the food-cost report compares the recipe with the shelf', async () => {
      await page.goto('/analytics/food-cost')
      await settled(page)
      await expect(page.getByText('$448.00').first()).toBeVisible()
      await expect(page.getByText('$11.20').first()).toBeVisible()
    })

    await test.step('a plan is chosen and the trial is over', async () => {
      await page.goto('/subscription')
      await settled(page)
      await page.getByRole('button', { name: 'Upgrade to Starter' }).click()
      await expect(page.getByText('Starter plan')).toBeVisible()
      await expect(page.getByText('Active', { exact: true })).toBeVisible()
    })

    await test.step('the chef works in the kitchen and not in the office', async () => {
      await signOut(page)
      await signIn(page, chef)
      await page.goto('/purchasing')
      await settled(page)
      await expect(page.getByRole('button', { name: /^Update forecast|^Approve/ })).toHaveCount(0)
      const refused = await page.request.post(apiUrl('/api/billing/checkout'), {
        data: { planId: 'enterprise' },
      })
      expect(refused.status()).toBe(403)
      const orders = await apiRows<{ status: string }>(page, '/api/purchasing/drafts')
      expect(orders.map((o) => o.status)).toEqual(['delivered'])
    })
  } finally {
    await page.context().clearCookies()
    await signIn(page, { email: 'platform@nexus.app', password: 'Nexus_dev1' })
  }

  await test.step('the platform administrator finds the restaurant and closes it', async () => {
    await page.goto('/admin/organizations')
    await page.getByRole('searchbox').fill(organization)
    const row = dataRows(page).filter({ hasText: organization })
    await expect(row).toContainText('Active')
    await row.getByRole('link').first().click()
    await settled(page)
    await expect(page.getByText(chef.email).first()).toBeVisible()
    await page.getByRole('button', { name: 'Deactivate organization' }).click()
    await dialog(page)
      .getByRole('button', { name: /Deactivate/ })
      .click()
    await expect(page.getByRole('button', { name: /Reactivate organization/ })).toBeVisible()
    const shut = await page.request.post(apiUrl('/api/auth/login'), { data: owner })
    expect(shut.ok()).toBe(false)
  })
})
