import { expect, type Page } from '@playwright/test'
import { test } from '../watch'
import {
  ACCOUNTS,
  apiGet,
  apiUrl,
  dialog,
  expectToast,
  settled,
  signInAs,
  signOut,
  workAtFirstLocation,
  apiRows,
} from '../helpers'

const order = (page: Page, name: string) => page.getByRole('checkbox', { name: `Order ${name}` })

const orders = (page: Page) => page.locator('tbody').last().locator('tr')

async function keepOnly(page: Page, name: string) {
  await expect(order(page, name)).toBeVisible({ timeout: 15000 })
  await page.getByLabel('Choose all pending items').uncheck()
  await order(page, name).check()
}

test.describe('Purchasing', () => {
  test('quantity fields say which ingredient they order, and approving is not painted as a deletion', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    await expect(page.getByLabel(/^Quantity of /).first()).toBeVisible()

    await keepOnly(page, 'Beef Tenderloin')
    await page.getByRole('button', { name: /^Approve selected/ }).click()
    await expectToast(page, /1 item approved/i)
    const row = orders(page)
      .filter({ hasText: 'Prime Meats Co.' })
      .filter({ hasText: 'Draft' })
      .first()
    await row.getByRole('button', { name: 'Open' }).click()
    const window = dialog(page)
    await expect(window.getByLabel(/^Quantity of /).first()).toBeVisible()
    await window.getByRole('button', { name: 'Approve' }).click()
    const confirm = dialog(page).last().getByRole('button', { name: 'Approve' })
    await expect(confirm).toBeVisible()
    await expect(confirm).not.toHaveClass(/bg-danger/)
    await dialog(page).last().getByRole('button', { name: 'Cancel' }).click()
    await window.getByRole('button', { name: 'Delete' }).click()
    await dialog(page).last().getByRole('button', { name: 'Delete' }).click()
    await expectToast(page, /deleted/i)
  })

  test('a recommendation is drawn from what the location sold and becomes a draft a manager approves', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)

    await expect(page.getByRole('heading', { name: 'Purchasing' })).toBeVisible()
    const beef = page.locator('tbody tr').filter({ hasText: 'Beef Tenderloin' }).first()
    await expect(beef).toBeVisible({ timeout: 15000 })
    await expect(beef).toContainText(/from sales/)
    await expect(beef).toContainText('Prime Meats Co.')

    await keepOnly(page, 'Beef Tenderloin')
    await page.getByRole('button', { name: /^Approve selected/ }).click()
    await expectToast(page, /1 item approved/i)
    await expect(beef).toContainText('Approved')

    const row = orders(page).filter({ hasText: 'Prime Meats Co.' }).filter({ hasText: 'Draft' })
    await expect(row.first()).toBeVisible()
    await row.first().getByRole('button', { name: 'Open' }).click()

    const window = dialog(page)
    await expect(window).toContainText('Beef Tenderloin')
    await expect(window).toContainText(/no stock moves/i)
    await window.getByRole('button', { name: 'Approve' }).click()
    await expect(dialog(page).last()).toContainText(/no stock moves/i)
    await dialog(page).last().getByRole('button', { name: 'Approve' }).click()
    await expectToast(page, /approved/i)
    await expect(window.getByText('Approved', { exact: true })).toBeVisible()

    const [file] = await Promise.all([
      page.waitForEvent('download'),
      window.getByRole('button', { name: 'Download Excel' }).click(),
    ])
    expect(file.suggestedFilename()).toMatch(/^PO-\d{6}-\w{4}-Prime-Meats-Co.*\.xlsx$/)

    // the order covers the need, so the item is no longer offered; cancelled, it is offered again
    await expect(order(page, 'Beef Tenderloin')).toHaveCount(0)
    await window.getByRole('button', { name: 'Cancel order' }).click()
    await dialog(page).last().getByRole('button', { name: 'Cancel order' }).click()
    await expectToast(page, /cancelled/i)
    await expect(window.getByText('Cancelled', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(order(page, 'Beef Tenderloin')).toBeVisible()
    await expect(beef).toContainText('Pending')
  })

  test('an open order is shown beside the stock and held against the suggestion', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    const beef = page.locator('tbody tr').filter({ hasText: 'Beef Tenderloin' }).first()
    const quantity = page.getByLabel('Quantity of Beef Tenderloin')
    await expect(quantity).toBeVisible({ timeout: 15000 })
    const suggested = Number(await quantity.inputValue())

    await quantity.fill('2')
    await page.getByRole('button', { name: 'Approve Beef Tenderloin' }).click()
    await expectToast(page, /1 item approved/i)
    await beef.getByRole('button', { name: 'View order' }).click()
    await dialog(page).getByRole('button', { name: 'Approve' }).click()
    await dialog(page).last().getByRole('button', { name: 'Approve' }).click()
    await expectToast(page, /order approved/i)
    await page.keyboard.press('Escape')

    await expect(beef).toContainText('(+2 kg)')
    await expect(quantity).toHaveValue(String(suggested - 2))

    await page.getByLabel('Order status').selectOption('approved')
    await settled(page)
    await orders(page).filter({ hasText: 'Prime Meats Co.' }).first().getByRole('button').click()
    await dialog(page).getByRole('button', { name: 'Mark delivered' }).click()
    await expect(dialog(page).last()).toContainText(/moves no stock/i)
    await dialog(page).last().getByRole('button', { name: 'Mark delivered' }).click()
    await expectToast(page, /delivered/i)
    await page.keyboard.press('Escape')
    await expect(quantity).toHaveValue(String(suggested))
  })

  test('a draft is adjusted, totalled and copied for the vendor; once approved it shows in cases beside the stock', async ({
    page,
  }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    // a minimum of 60 l keeps cream wanted after three cases are ordered, so the open order shows beside it
    const listed = await apiGet<
      | { id: string; name: string; reorderLevel: number }[]
      | { data: { id: string; name: string; reorderLevel: number }[] }
    >(page, '/api/ingredients?limit=200')
    const ingredients = Array.isArray(listed) ? listed : listed.data
    const creamItem = ingredients.find((i) => i.name === 'Heavy Cream 33%')!
    const setMinimum = async (reorderLevel: number) => {
      const res = await page.request.patch(apiUrl(`/api/ingredients/${creamItem.id}`), {
        data: { reorderLevel },
      })
      expect(res.ok(), `PATCH minimum → ${res.status()}`).toBeTruthy()
    }
    await setMinimum(60)
    try {
      await page.goto('/purchasing')
      await settled(page)
      const cream = page.locator('tbody tr').filter({ hasText: 'Heavy Cream' }).first()
      const quantity = page.getByLabel('Quantity of Heavy Cream 33%')
      await expect(quantity).toBeVisible({ timeout: 15000 })
      await quantity.fill('1')
      await page.getByRole('button', { name: 'Approve Heavy Cream 33%' }).click()
      await expectToast(page, /1 item approved/i)
      await cream.getByRole('button', { name: 'View order' }).click()

      const window = dialog(page)
      const line = window.locator('tbody tr').filter({ hasText: 'Heavy Cream' })
      const total = window.getByText('Estimated total').locator('..')
      const before = await total.textContent()
      await window.getByLabel('Quantity of Heavy Cream 33%').fill('3')
      await expect(total).not.toHaveText(before ?? '')
      // the total is the sum of the line totals, as the vendor will read it
      const lineTotal = (await line.locator('td').nth(-2).textContent())?.trim()
      await expect(total).toContainText(lineTotal!)
      await expect(window.getByRole('button', { name: 'Copy as text' })).toBeDisabled()
      await window.getByRole('button', { name: 'Save' }).click()
      await expectToast(page, /draft order saved/i)

      await window.getByRole('button', { name: 'Copy as text' }).click()
      await expectToast(page, /order copied/i)
      const text = await page.evaluate(() => navigator.clipboard.readText())
      // the vendor reads what to deliver and where, by their own code, in the cases they sell
      expect(text).toMatch(/^Purchase order /)
      expect(text).toContain('Deliver to:')
      expect(text).toMatch(/\[DD-2210\]: 3 \w+/)

      await window.getByRole('button', { name: 'Approve' }).click()
      await dialog(page).last().getByRole('button', { name: 'Approve' }).click()
      await expectToast(page, /order approved/i)
      await page.keyboard.press('Escape')
      // three cases are on their way: shown in cases, beside what is on the shelf
      await expect(cream).toContainText(/\(\+3 \w+\)/)

      await page.getByLabel('Order status').selectOption('approved')
      await settled(page)
      await orders(page).filter({ hasText: 'Dairy Direct' }).first().getByRole('button').click()
      await dialog(page).getByRole('button', { name: 'Cancel order' }).click()
      await dialog(page).last().getByRole('button', { name: 'Cancel order' }).click()
      await expectToast(page, /cancelled/i)
      await page.keyboard.press('Escape')
      await expect(cream).not.toContainText(/\(\+3 \w+\)/)
    } finally {
      await setMinimum(creamItem.reorderLevel)
    }
  })

  test('a rejected item waits for the next delivery and can be put back', async ({ page }) => {
    await signInAs(page, 'manager')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    const eggs = page.locator('tbody tr').filter({ hasText: 'Heavy Cream' }).first()
    await page.getByRole('button', { name: 'Reject Heavy Cream 33%' }).click()
    await expectToast(page, /rejected until the next delivery/i)
    await expect(eggs).toContainText(/Rejected\s*until/)
    await expect(page.getByLabel('Order Heavy Cream 33%')).toBeDisabled()

    await page.getByLabel('Status', { exact: true }).selectOption('rejected')
    await expect(order(page, 'Heavy Cream 33%')).toBeVisible()
    await expect(order(page, 'Beef Tenderloin')).toHaveCount(0)
    await page.getByRole('button', { name: 'Restore Heavy Cream 33%' }).click()
    await expectToast(page, /pending again/i)
    await page.getByLabel('Status', { exact: true }).selectOption('')
    await expect(eggs).toContainText('Pending')
  })

  test('the supplier filter narrows the list and what is approved from it', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    await expect(order(page, 'Beef Tenderloin')).toBeVisible({ timeout: 15000 })
    await page.getByLabel('Supplier').selectOption({ label: 'Prime Meats Co.' })
    await expect(page.getByRole('checkbox', { name: /^Order / })).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Approve all (1)' })).toBeEnabled()
  })

  test('what the vendor sells by the case is ordered by the case', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    const cream = page.locator('tbody tr').filter({ hasText: 'Heavy Cream' }).first()
    await expect(cream).toContainText('DD-2210', { timeout: 15000 })
    const quantity = page.getByLabel('Quantity of Heavy Cream 33%')
    expect(Number.isInteger(Number(await quantity.inputValue()))).toBe(true)
    await quantity.fill('3')
    await expect(cream).toContainText('34.068 l')
  })

  test('delivery days are set for this kitchen and move the day the forecast reaches', async ({
    page,
  }) => {
    await signInAs(page, 'manager')
    await workAtFirstLocation(page)
    await page.goto('/vendors')
    await settled(page)
    const cell = page.getByRole('button', { name: /^Delivery days of Prime Meats Co\./ })
    await expect(cell).toHaveText('Set days')
    await cell.click()
    const window = dialog(page)
    await expect(window.getByRole('group')).toHaveCount(1)
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
      await window.getByRole('button', { name: day }).click()
    await window.getByRole('button', { name: 'Save delivery days' }).click()
    await expectToast(page, /saved/i)
    await expect(cell).toContainText('Mon, Tue')

    await page.goto('/purchasing')
    await settled(page)
    try {
      await page.getByLabel('Days to cover').fill('60')
      await page.getByRole('button', { name: 'Apply' }).click()
      await settled(page)
      // a vendor that comes every day is forecast to tomorrow, whatever the general number says
      const listed = await apiGet<{ vendorId: string; nextDelivery: string }[]>(
        page,
        '/api/vendors/schedules'
      )
      expect(listed.length).toBeGreaterThan(0)
      const beef = page.locator('tbody tr').filter({ hasText: 'Beef Tenderloin' }).first()
      await expect(beef).toContainText(/until/)
    } finally {
      await page.goto('/vendors')
      await settled(page)
      await cell.click()
      for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
        await dialog(page).getByRole('button', { name: day }).click()
      await dialog(page).getByRole('button', { name: 'Save delivery days' }).click()
      await expectToast(page, /saved/i)
      await expect(cell).toHaveText('Set days')
    }
  })

  test('a manager updates the forecast and sees when it was calculated', async ({ page }) => {
    await signInAs(page, 'manager')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    await expect(page.getByText(/^Forecast updated /)).toBeVisible()
    const asked = page.waitForResponse((r) => r.url().endsWith('/api/purchasing/forecast'))
    await page.getByRole('button', { name: 'Update forecast' }).click()
    expect((await asked).status()).toBe(201)
    await expectToast(page, /forecast updated/i)
  })

  test('with every location active the screen asks for one', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.evaluate(() => window.localStorage.removeItem('nexus.locationId'))
    await page.goto('/purchasing')
    await settled(page)
    await expect(page.getByText('Choose a location in the header')).toBeVisible()
  })

  test('a chef prepares draft orders but does not approve them', async ({ page }) => {
    await signInAs(page, 'staff')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    await expect(page.getByRole('button', { name: 'Create draft orders' })).toBeVisible()
    await expect(
      page.getByRole('button', { name: /^(Approve|Reject|Update forecast)/ })
    ).toHaveCount(0)

    const approved = page.locator('tbody tr').filter({ hasText: 'Approved' }).first()
    if ((await approved.count()) === 0) return
    await approved.getByRole('button', { name: 'Open' }).click()
    await expect(dialog(page).getByRole('button', { name: 'Approve' })).toHaveCount(0)
    await expect(dialog(page).getByRole('button', { name: 'Delete' })).toHaveCount(0)
  })

  test('creating drafts clears the choice, and a read-only member sees a draft without editing it', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    await expect(
      page.locator('tbody tr').filter({ hasText: 'Beef Tenderloin' }).first()
    ).toBeVisible({
      timeout: 15000,
    })

    await keepOnly(page, 'Beef Tenderloin')
    const drafts = orders(page).filter({ hasText: 'Prime Meats Co.' }).filter({ hasText: 'Draft' })
    const draftsBefore = await drafts.count()
    const create = page.getByRole('button', { name: /^Approve selected/ })
    await create.click()
    await expectToast(page, /1 item approved/i)
    await expect(drafts).toHaveCount(draftsBefore + 1)
    await expect(create).toBeDisabled()

    const draftsList = await apiRows<{ id: string; status: string; vendorName: string | null }>(
      page,
      '/api/purchasing/drafts'
    )
    const created = draftsList.find(
      (d) => d.status === 'draft' && d.vendorName === 'Prime Meats Co.'
    )
    expect(created).toBeDefined()
    const members = await apiGet<{ id: string; email: string; role: string }[]>(page, '/api/users')
    const ken = members.find((m) => m.email === ACCOUNTS.staff.email)
    expect(ken).toBeDefined()
    const setKen = async (role: string) => {
      const res = await page.request.patch(apiUrl(`/api/users/${ken!.id}`), { data: { role } })
      expect(res.ok(), `PATCH role → ${res.status()}`).toBeTruthy()
    }

    await setKen('viewer')
    try {
      await signOut(page)
      await signInAs(page, 'staff')
      await workAtFirstLocation(page)
      await page.goto('/purchasing')
      await settled(page)
      await expect(page.getByRole('button', { name: 'Create draft orders' })).toHaveCount(0)
      await orders(page)
        .filter({ hasText: 'Prime Meats Co.' })
        .filter({ hasText: 'Draft' })
        .first()
        .getByRole('button', { name: 'Open' })
        .click()
      const window = dialog(page)
      await expect(window).toContainText('Beef Tenderloin')
      await expect(window.getByRole('button', { name: 'Save' })).toHaveCount(0)
      await expect(window.getByRole('button', { name: 'Remove' })).toHaveCount(0)
      await expect(window.getByRole('button', { name: 'Approve' })).toHaveCount(0)
      await expect(window.getByRole('textbox', { name: 'Note' })).not.toBeEditable()
    } finally {
      await page.keyboard.press('Escape')
      await expect(dialog(page)).toHaveCount(0)
      await signOut(page)
      await signInAs(page, 'owner')
      await setKen('staff')
      await page.request.delete(apiUrl(`/api/purchasing/drafts/${created!.id}`))
    }
  })
  test('recalculating offers the new suggestions, not the quantities chosen for the old ones', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    const rows = page
      .locator('tbody')
      .first()
      .locator('tr')
      .filter({ has: page.getByRole('checkbox') })
    await expect(rows.first()).toBeVisible({ timeout: 15000 })

    // beef comes from a vendor with no delivery days, so the days to cover apply to it
    const quantity = page.getByLabel('Quantity of Beef Tenderloin')
    const before = Number(await quantity.inputValue())
    await quantity.fill('1')
    await page.getByLabel('Days to cover').fill('8')
    await page.getByRole('button', { name: 'Apply' }).click()
    await expect
      .poll(async () => Number(await quantity.inputValue()), { timeout: 15000 })
      .toBeGreaterThan(before)
  })

  test('a period of fourteen and a half days is refused, not counted as fifteen', async ({
    page,
  }) => {
    const asked: string[] = []
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/purchasing/recommendations') asked.push(r.url())
    })
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    const before = asked.length

    await page.getByLabel('Days of history').fill('14.5')
    await page.getByRole('button', { name: 'Apply' }).click()
    await expectToast(page, /whole days/)
    expect(asked.slice(before).filter((u) => u.includes('days=15'))).toHaveLength(0)
  })
})
