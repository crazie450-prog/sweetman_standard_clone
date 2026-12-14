import { expect, type Route } from '@playwright/test'
import { test } from '../watch'
import { apiGet, apiUrl, dataRows, dialog, expectToast, settled, signInAs } from '../helpers'

test.describe('A refusal reaches the person in words, whatever its code', () => {
  test('a field the server refuses is named in the toast, every field of it', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.route('**/api/vendors', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({
            status: 400,
            json: {
              error: {
                code: 'VALIDATION_ERROR',
                message: 'Validation failed',
                details: [
                  { field: 'email', message: 'email must be an email' },
                  {
                    field: 'phone',
                    message: 'phone must be shorter than or equal to 40 characters',
                  },
                ],
              },
            },
          })
        : route.continue()
    )
    await page.goto('/vendors')
    await settled(page)
    await page.getByRole('button', { name: 'Add Vendor' }).click()
    await dialog(page).getByLabel('Vendor name').fill(`Refused Vendor ${Date.now()}`)
    await dialog(page).getByRole('button', { name: 'Add Vendor' }).click()
    await expectToast(
      page,
      'email must be an email. phone must be shorter than or equal to 40 characters'
    )
  })

  test('a rule the server holds is told in its own sentence', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Twin Vendor ${Date.now()}`
    const first = await page.request.post(apiUrl('/api/vendors'), { data: { name } })
    expect(first.ok()).toBeTruthy()
    const twin = await page.request.post(apiUrl('/api/vendors'), { data: { name } })
    expect(twin.status()).toBe(409)
    const body = (await twin.json()) as { error: { code: string; message: string } }
    expect(body.error.code).toMatch(/^[A-Z_]+$/)

    try {
      await page.goto('/vendors')
      await settled(page)
      await page.getByRole('button', { name: 'Add Vendor' }).click()
      await dialog(page).getByLabel('Vendor name').fill(name)
      await dialog(page).getByRole('button', { name: 'Add Vendor' }).click()
      await expectToast(page, body.error.message)
    } finally {
      const made = (await apiGet<{ id: string; name: string }[]>(page, '/api/vendors')).filter(
        (v) => v.name === name
      )
      for (const v of made) await page.request.delete(apiUrl(`/api/vendors/${v.id}`))
    }
  })
})

const SERVER_ERROR = 'Something went wrong on our side; try again in a moment'

function answerServerError(route: Route) {
  return route.fulfill({
    status: 500,
    json: { error: { code: 'INTERNAL_SERVER_ERROR', message: SERVER_ERROR } },
  })
}

type FailingList = { path: string; api: string; title: string; absent: string[] }

const FAILING_LISTS: FailingList[] = [
  {
    path: '/vendors',
    api: '/api/vendors',
    title: 'The vendors could not be loaded.',
    absent: ['No vendors found', '$0.00'],
  },
  {
    path: '/ingredients',
    api: '/api/ingredients',
    title: 'The ingredients could not be loaded.',
    absent: ['No ingredients found'],
  },
  {
    path: '/recipes',
    api: '/api/recipes',
    title: 'The recipes could not be loaded.',
    absent: ['No recipes match your filters', 'recipes found'],
  },
  {
    path: '/menu',
    api: '/api/menu-items',
    title: 'The menu items could not be loaded.',
    absent: ['No menu items found', '$0.00'],
  },
  {
    path: '/waste',
    api: '/api/waste/ingredients',
    title: 'The ingredients could not be loaded.',
    absent: ['No ingredients found'],
  },
  {
    path: '/waste',
    api: '/api/waste',
    title: 'The recent entries could not be loaded.',
    absent: [],
  },
  {
    path: '/sales',
    api: '/api/sales/daily',
    title: 'The daily sales could not be loaded.',
    absent: ['No sales data found', '$0.00'],
  },
]

test.describe('A load that fails says so and offers Retry, never an empty result', () => {
  test('a failed inventory load shows the error and Retry, never the empty message or zero totals', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await page.route('**/api/inventory', answerServerError)
    await page.goto('/inventory')

    const main = page.getByRole('main')
    const failure = main.getByRole('alert')
    await expect(failure).toContainText('The inventory could not be loaded.', { timeout: 15000 })
    await expect(failure).toContainText(SERVER_ERROR)
    await expect(failure.getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(main).not.toContainText('No ingredients match the current filters')
    await expect(main).not.toContainText('$0.00')
    await expect(main).not.toContainText('Inventory Value')

    await page.unroute('**/api/inventory')
    await failure.getByRole('button', { name: 'Retry' }).click()
    await expect(dataRows(page).first()).toBeVisible({ timeout: 15000 })
    await expect(main.getByRole('alert')).toHaveCount(0)
    await expect(main).toContainText('Inventory Value')
  })

  test('an inventory the server answers empty keeps the normal empty message', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.route('**/api/inventory', (route) => route.fulfill({ status: 200, json: [] }))
    await page.goto('/inventory')
    await settled(page)

    const main = page.getByRole('main')
    await expect(main).toContainText('No ingredients match the current filters.')
    await expect(main.getByRole('alert')).toHaveCount(0)
  })

  test('a failed KPI request shows the error in its block while the rest of the dashboard renders', async ({
    page,
  }) => {
    await page.route('**/api/dashboard/kpis', answerServerError)
    await signInAs(page, 'owner')

    const main = page.getByRole('main')
    const failure = main.getByRole('alert')
    await expect(failure).toContainText("Today's performance could not be loaded.", {
      timeout: 15000,
    })
    await expect(failure).toContainText(SERVER_ERROR)
    await expect(failure.getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(page.locator('.skeleton')).toHaveCount(0)
    await expect(main.getByText("Today's Revenue")).toHaveCount(0)
    await expect(main.getByRole('heading', { name: 'System Overview' })).toBeVisible()
    await expect(main.getByRole('heading', { name: 'Recent Activity' })).toBeVisible()

    await page.unroute('**/api/dashboard/kpis')
    await failure.getByRole('button', { name: 'Retry' }).click()
    await expect(main.getByText("Today's Revenue")).toBeVisible({ timeout: 15000 })
    await expect(main.getByRole('alert')).toHaveCount(0)
  })

  for (const list of FAILING_LISTS) {
    test(`${list.path} shows the error and Retry when ${list.api} fails`, async ({ page }) => {
      await signInAs(page, 'owner')
      const failing = (url: URL) => url.pathname === list.api
      await page.route(failing, answerServerError)
      await page.goto(list.path)

      const main = page.getByRole('main')
      const failure = main.getByRole('alert').filter({ hasText: list.title })
      await expect(failure).toContainText(SERVER_ERROR, { timeout: 15000 })
      await expect(failure.getByRole('button', { name: 'Retry' })).toBeVisible()
      for (const text of list.absent) await expect(main).not.toContainText(text)

      await page.unroute(failing)
      await failure.getByRole('button', { name: 'Retry' }).click()
      await expect(main.getByRole('alert')).toHaveCount(0, { timeout: 15000 })
    })
  }

  test("a vendor's invoices that fail to load say so in the dialog", async ({ page }) => {
    await signInAs(page, 'owner')
    await page.route((url) => url.pathname === '/api/invoices', answerServerError)
    await page.goto('/vendors')
    await settled(page)
    await dataRows(page).first().getByRole('button', { name: 'Invoices' }).click()

    const failure = dialog(page).getByRole('alert')
    await expect(failure).toContainText('The invoices could not be loaded.', { timeout: 15000 })
    await expect(failure).toContainText(SERVER_ERROR)
    await expect(failure.getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(dialog(page)).not.toContainText('No invoices yet')
  })

  test("an ingredient's price history and locations that fail to load say so in the dialog", async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await page.route(
      (url) => /^\/api\/ingredients\/[^/]+\/(price-history|locations)$/.test(url.pathname),
      answerServerError
    )
    await page.goto('/ingredients')
    await settled(page)

    await dataRows(page).first().getByRole('button', { name: 'Price history' }).click()
    await expect(dialog(page).getByRole('alert')).toContainText(
      'The price history could not be loaded.',
      { timeout: 15000 }
    )
    await expect(dialog(page)).not.toContainText('No price records yet')
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toHaveCount(0)

    await dataRows(page).first().getByRole('button', { name: 'Locations' }).click()
    await expect(dialog(page).getByRole('alert')).toContainText(
      'The locations of this ingredient could not be loaded.',
      { timeout: 15000 }
    )
  })
})
