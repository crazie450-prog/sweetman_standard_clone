import { expect, type Page, type Request } from '@playwright/test'
import { test } from '../watch'
import { ACCOUNTS, apiGet, apiUrl, signIn, workAtFirstLocation } from '../helpers'

const PLATFORM = { email: 'platform@nexus.app', password: 'Nexus_dev1' }

const TENANT_SCREENS = [
  '/dashboard',
  '/production',
  '/sales',
  '/waste',
  '/documents',
  '/recipes',
  '/components',
  '/menus',
  '/menu',
  '/menu/mapping',
  '/inventory',
  '/purchasing',
  '/ingredients',
  '/ingredients/mapping',
  '/vendors',
  '/vendors/products',
  '/analytics/food-cost',
  '/reports',
  '/profile',
  '/settings',
  '/team',
  '/settings/properties',
  '/settings/measures',
  '/settings/units',
  '/settings/categories',
  '/subscription',
  '/recipes/new',
]
const ADMIN_SCREENS = ['/admin/organizations', '/admin/users', '/admin/queue', '/admin/services']

const SHELL_REQUESTS = new Set([
  '/api/auth/me',
  '/api/organizations/current',
  '/api/properties',
  '/api/billing/subscription',
  '/api/documents/summary',
])
const SHELL_IS_FAILED_ON = new Set(['/dashboard', '/inventory', '/admin/organizations'])

const FAILURES = [
  {
    name: 'a server error',
    answer: (route: import('@playwright/test').Route) =>
      route.fulfill({
        status: 500,
        json: { error: { code: 'INTERNAL', message: 'Internal server error' } },
      }),
  },
  {
    name: 'a dropped connection',
    answer: (route: import('@playwright/test').Route) => route.abort('failed'),
  },
]

const API_ORIGIN = new URL(apiUrl('/')).origin

async function quiet(page: Page, still = 1200, cap = 15000) {
  let last = Date.now()
  const bump = () => {
    last = Date.now()
  }
  page.on('request', bump)
  page.on('requestfinished', bump)
  page.on('requestfailed', bump)
  const start = Date.now()
  while (Date.now() - last < still && Date.now() - start < cap) await page.waitForTimeout(100)
  page.off('request', bump)
  page.off('requestfinished', bump)
  page.off('requestfailed', bump)
}

type Shown = { path: string; empty: string[]; blankTables: number }

function shownOn(page: Page): Promise<Shown> {
  return page.evaluate(() => {
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect()
      return box.width > 0 && box.height > 0
    }
    const main = document.querySelector('main')
    const empty = [...(main?.querySelectorAll('.py-14.text-center') ?? [])]
      .filter((el) => visible(el) && !el.closest('[role="alert"]'))
      .filter((el) => !el.querySelector('[role="alert"]'))
      .map((el) => (el.textContent ?? '').trim().slice(0, 90))
      .filter((text) => !/^loading/i.test(text))
    const tables = [...(main?.querySelectorAll('table') ?? [])].filter(visible)
    return {
      path: location.pathname,
      empty,
      blankTables: tables.filter((table) => table.querySelectorAll('tbody tr').length === 0).length,
    }
  })
}

const alerts = (page: Page) => page.locator('[role="alert"]:visible:not(#__next-route-announcer__)')

async function failEachRequestOf(page: Page, screen: string) {
  const asked = new Set<string>()
  const record = (request: Request) => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.origin === API_ORIGIN && url.pathname.startsWith('/api/'))
      asked.add(url.pathname)
  }
  page.on('request', record)
  await page.goto(screen)
  await quiet(page)
  page.off('request', record)
  const healthy = await shownOn(page)
  expect(healthy.path, `${screen} opens under its own address`).toBe(screen)
  await expect(alerts(page), `${screen} shows no failure on a healthy server`).toHaveCount(0)

  const all = [...asked].filter((path) => path !== '/api/auth/refresh').sort()
  const own = all.filter((path) => !SHELL_REQUESTS.has(path))
  const requests = own.length === 0 || SHELL_IS_FAILED_ON.has(screen) ? all : own
  expect(requests.length, `${screen} asks the server for something`).toBeGreaterThan(0)

  for (const path of requests) {
    for (const failure of FAILURES) {
      const what = `${screen} with ${failure.name} from ${path}`
      const match = (url: URL) => url.origin === API_ORIGIN && url.pathname === path
      await page.route(match, (route) =>
        route.request().method() === 'GET' ? failure.answer(route) : route.fallback()
      )
      await page.goto(screen)
      await expect
        .soft(alerts(page).first(), `${what}: the screen says a load failed`)
        .toBeVisible({ timeout: 15000 })
      await quiet(page, 600)
      const shown = await shownOn(page)
      expect.soft(shown.path, `${what}: the person stays on the screen`).toBe(screen)
      await expect
        .soft(page.getByText('This screen could not be shown'), `${what}: the screen is not lost`)
        .toHaveCount(0)
      await expect
        .soft(page.locator('.skeleton:visible'), `${what}: nothing is left loading for ever`)
        .toHaveCount(0)
      await expect
        .soft(page.getByText(/^loading/i), `${what}: nothing is left loading for ever`)
        .toHaveCount(0)
      expect
        .soft(
          shown.empty.filter((text) => !healthy.empty.includes(text)),
          `${what}: a failed load is not shown as an empty result`
        )
        .toEqual([])
      expect
        .soft(shown.blankTables, `${what}: a failed load is not shown as a blank table`)
        .toBeLessThanOrEqual(healthy.blankTables)

      await page.unroute(match)
      const retry = alerts(page).getByRole('button', { name: 'Retry' })
      const offered = await retry.count()
      for (let left = offered; left > 0; left = await retry.count()) {
        await retry.first().click()
        await expect
          .poll(() => retry.count(), { message: `${what}: Retry answers`, timeout: 15000 })
          .toBeLessThan(left)
      }
      if (offered > 0)
        await expect
          .soft(alerts(page), `${what}: Retry clears the failure once the server answers`)
          .toHaveCount(0, { timeout: 15000 })
    }
  }
}

test.describe('Every screen survives each of its requests failing', () => {
  test.describe.configure({ timeout: 600000 })

  for (const screen of TENANT_SCREENS) {
    test(`${screen} says so when any one of its loads fails`, async ({ page }) => {
      await signIn(page, ACCOUNTS.owner)
      await workAtFirstLocation(page)
      await quiet(page)
      await failEachRequestOf(page, screen)
    })
  }

  test('a recipe page says so when any one of its loads fails', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    await quiet(page)
    const recipes = await apiGet<{ id: string }[]>(page, '/api/recipes')
    await failEachRequestOf(page, `/recipes/${recipes[0].id}`)
  })

  test('a menu page says so when any one of its loads fails', async ({ page }) => {
    await signIn(page, ACCOUNTS.owner)
    await quiet(page)
    const menus = await apiGet<{ id: string }[]>(page, '/api/menus')
    await failEachRequestOf(page, `/menus/${menus[0].id}`)
  })

  for (const screen of ADMIN_SCREENS) {
    test(`${screen} says so when any one of its loads fails`, async ({ page }) => {
      await signIn(page, PLATFORM)
      await quiet(page)
      await failEachRequestOf(page, screen)
    })
  }

  test('an organization page of the panel says so when any one of its loads fails', async ({
    page,
  }) => {
    await signIn(page, PLATFORM)
    await quiet(page)
    const found = await apiGet<{ data: { id: string }[] }>(page, '/api/admin/organizations')
    await failEachRequestOf(page, `/admin/organizations/${found.data[0].id}`)
  })
})
