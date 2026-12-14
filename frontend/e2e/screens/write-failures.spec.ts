import { expect, type Locator, type Page, type Route } from '@playwright/test'
import { test } from '../watch'
import {
  apiGet,
  apiRows,
  apiUrl,
  dataRows,
  dialog,
  onHandAt,
  pickOption,
  settled,
  signIn,
  signInAs,
  workAtFirstLocation,
} from '../helpers'

const API_ORIGIN = new URL(apiUrl('/')).origin

const FAILURES = [
  {
    name: 'a server error',
    answer: (route: Route) =>
      route.fulfill({
        status: 500,
        json: { error: { code: 'INTERNAL', message: 'Internal server error' } },
      }),
  },
  { name: 'a dropped connection', answer: (route: Route) => route.abort('failed') },
]

const SAID = /internal server error|something went wrong|could not|nothing was uploaded/i

const writes = (url: URL) =>
  url.origin === API_ORIGIN &&
  url.pathname.startsWith('/api/') &&
  !/\/api\/auth\/(refresh|login|logout)/.test(url.pathname) &&
  !/\/api\/documents\/[^/]+\/check$/.test(url.pathname)

type Kept = [Locator, string][]

async function quiet(page: Page) {
  await page.evaluate(() => {
    for (const button of document.querySelectorAll<HTMLElement>(
      'button[aria-label="Dismiss notification"]'
    ))
      button.click()
  })
  await expect(page.getByRole('button', { name: 'Dismiss notification' })).toHaveCount(0)
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('[role="status"], [role="alert"]'))
      el.setAttribute('data-heard', el.textContent ?? '')
  })
}

async function told(page: Page, what: string) {
  await expect
    .poll(
      () =>
        page.evaluate((said) => {
          const pattern = new RegExp(said, 'i')
          return [...document.querySelectorAll<HTMLElement>('[role="status"], [role="alert"]')]
            .filter((el) => el.checkVisibility())
            .filter((el) => el.getAttribute('data-heard') !== el.textContent)
            .some((el) => pattern.test(el.textContent ?? ''))
        }, SAID.source),
      { message: what, timeout: 15000 }
    )
    .toBe(true)
}

async function refusedThenSaved(
  page: Page,
  form: { submit: Locator; kept: Kept; stays?: Locator; saved: () => Promise<void> }
) {
  for (const failure of FAILURES) {
    let reached = 0
    await quiet(page)
    await page.route(writes, (route) => {
      if (route.request().method() === 'GET') return route.fallback()
      reached += 1
      return failure.answer(route)
    })
    await form.submit.click()
    await told(page, `${failure.name}: the person is told the save failed`)
    expect(reached, `${failure.name}: one click sends one request`).toBe(1)
    if (form.stays) await expect(form.stays, `${failure.name}: the form stays open`).toBeVisible()
    for (const [field, value] of form.kept)
      await expect(field, `${failure.name}: what was typed is kept`).toHaveValue(value)
    await expect(form.submit, `${failure.name}: the button is offered again`).toBeEnabled()
    await page.unroute(writes)
  }
  await quiet(page)
  await form.saved()
}

async function refusedAction(
  page: Page,
  action: { act: () => Promise<void>; still: () => Locator; unchanged?: () => Promise<void> }
) {
  for (const failure of FAILURES) {
    let reached = 0
    await quiet(page)
    await page.route(writes, (route) => {
      if (route.request().method() === 'GET') return route.fallback()
      reached += 1
      return failure.answer(route)
    })
    await action.act()
    await told(page, `${failure.name}: the person is told the action failed`)
    expect(reached, `${failure.name}: one click sends one request`).toBe(1)
    await page.unroute(writes)
    await expect(
      page.locator('button:visible:has([role="status"])'),
      `${failure.name}: no button is left spinning`
    ).toHaveCount(0)
    await page.reload()
    await settled(page)
    await expect(action.still(), `${failure.name}: the record is still there`).toBeVisible()
    if (action.unchanged) await action.unchanged()
  }
}

test.describe('A save that fails keeps what was typed and can be sent again', () => {
  test('a new vendor', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/vendors')
    await settled(page)
    const name = `Refused Vendor ${Date.now()}`
    await page.getByRole('button', { name: 'Add Vendor' }).click()
    const field = dialog(page).getByLabel('Vendor name')
    await field.fill(name)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Add Vendor' }),
      kept: [[field, name]],
      stays: dialog(page),
      saved: async () => {
        await dialog(page).getByRole('button', { name: 'Add Vendor' }).click()
        await expect(dialog(page)).toHaveCount(0)
        const all = await apiGet<{ id: string; name: string }[]>(page, '/api/vendors')
        const mine = all.filter((v) => v.name === name)
        expect(mine, 'two refusals and one save leave one vendor').toHaveLength(1)
        await page.request.delete(apiUrl(`/api/vendors/${mine[0].id}`))
      },
    })
  })

  test('a new ingredient', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/ingredients')
    await settled(page)
    const name = `Refused Ingredient ${Date.now()}`
    await page.getByRole('button', { name: 'Add Ingredient' }).click()
    const named = dialog(page).getByLabel('Name')
    const cost = dialog(page).getByLabel('Cost per unit')
    await named.fill(name)
    await cost.fill('4.25')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Add Ingredient' }),
      kept: [
        [named, name],
        [cost, '4.25'],
      ],
      stays: dialog(page),
      saved: async () => {
        await dialog(page).getByRole('button', { name: 'Add Ingredient' }).click()
        await expect(dialog(page)).toHaveCount(0)
        const all = await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')
        const mine = all.filter((i) => i.name === name)
        expect(mine, 'two refusals and one save leave one ingredient').toHaveLength(1)
        await page.request.delete(apiUrl(`/api/ingredients/${mine[0].id}`))
      },
    })
  })

  test('a waste entry', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/waste')
    await settled(page)
    const before = await apiGet<{ pagination: { total: number } }>(page, '/api/waste?limit=1')
    await page.getByRole('button', { name: /San Marzano Tomatoes/ }).click()
    const quantity = page.getByLabel('Quantity')
    await quantity.fill('0.1')
    await page.getByLabel('Reason').selectOption({ index: 1 })
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Log Waste' }),
      kept: [[quantity, '0.1']],
      saved: async () => {
        const after = await apiGet<{ pagination: { total: number } }>(page, '/api/waste?limit=1')
        expect(after.pagination.total, 'a refused entry is not recorded').toBe(
          before.pagination.total
        )
      },
    })
  })

  test('an invitation', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/team')
    await settled(page)
    const email = `refused-${Date.now()}@example.com`
    await page.getByRole('button', { name: 'Invite Member' }).click()
    const address = dialog(page).getByLabel('Email')
    await address.fill(email)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Send Invite' }),
      kept: [[address, email]],
      stays: dialog(page),
      saved: async () => {
        await page.reload()
        await settled(page)
        await expect(
          dataRows(page).filter({ hasText: email }),
          'a refused invitation is not on the team'
        ).toHaveCount(0)
      },
    })
  })

  test('a profile name', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/profile')
    await settled(page)
    const field = page.getByLabel('Full name')
    await expect(field).not.toHaveValue('')
    const was = await field.inputValue()
    await field.fill(`${was} Refused`)
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Save changes' }),
      kept: [[field, `${was} Refused`]],
      saved: async () => {
        const me = await apiGet<{ fullName: string }>(page, '/api/auth/me')
        expect(me.fullName, 'a refused change is not saved').toBe(was)
      },
    })
  })
})

const noneNamed = async (page: Page, path: string, name: string, what: string) => {
  const all = await apiGet<{ name: string }[]>(page, path)
  expect(
    all.filter((r) => r.name === name),
    `a refused ${what} is not recorded`
  ).toHaveLength(0)
}

test.describe('A refused save in the catalogue keeps the form as it was', () => {
  test('an ingredient price', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/ingredients')
    await settled(page)
    const row = dataRows(page).filter({ hasText: 'Beef Tenderloin' })
    const shown = await row.locator('td:nth-child(3)').textContent()
    await row.getByRole('button', { name: 'Edit' }).click()
    const cost = dialog(page).getByLabel('Cost per unit')
    await cost.fill('91.17')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save Ingredient' }),
      kept: [[cost, '91.17']],
      stays: dialog(page),
      saved: async () => {
        await page.reload()
        await settled(page)
        await expect(
          dataRows(page).filter({ hasText: 'Beef Tenderloin' }).locator('td:nth-child(3)'),
          'a refused price is not shown as saved'
        ).toHaveText(shown ?? '')
      },
    })
  })

  test('a stock adjustment', async ({ page }) => {
    await signInAs(page, 'owner')
    const locationId = await workAtFirstLocation(page)
    await page.goto('/inventory')
    await settled(page)
    const before = await onHandAt(page, 'Unsalted Butter', locationId)
    await dataRows(page)
      .filter({ hasText: 'Unsalted Butter' })
      .getByRole('button', { name: 'Adjust' })
      .click()
    const quantity = dialog(page).getByLabel(/quantity/i)
    await quantity.fill('1.5')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save Adjustment' }),
      kept: [[quantity, '1.5']],
      stays: dialog(page),
      saved: async () => {
        expect(
          await onHandAt(page, 'Unsalted Butter', locationId),
          'a refused adjustment moves no stock'
        ).toBe(before)
      },
    })
  })

  test('a vendor edit', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/vendors')
    await settled(page)
    await dataRows(page).first().getByRole('button', { name: 'Edit' }).click()
    const phone = dialog(page).getByLabel('Phone')
    await phone.fill('555 0199 77')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save Vendor' }),
      kept: [[phone, '555 0199 77']],
      stays: dialog(page),
      saved: async () => {
        const all = await apiGet<{ phone: string | null }[]>(page, '/api/vendors')
        expect(
          all.filter((v) => v.phone === '555 0199 77'),
          'a refused edit is not saved'
        ).toHaveLength(0)
      },
    })
  })

  test('a new recipe in the wizard', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/recipes/new')
    await settled(page)
    const name = `Refused Recipe ${Date.now()}`
    await page.getByLabel('Recipe name').fill(name)
    await page.getByRole('button', { name: 'Continue' }).click()
    await pickOption(page.getByRole('combobox', { name: 'Ingredient' }), 'Eggs')
    await page.getByLabel('Qty').fill('2')
    await page.getByRole('button', { name: 'Continue' }).click()
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Create Recipe' }),
      kept: [],
      saved: async () => {
        await expect(page).toHaveURL(/\/recipes\/new$/)
        await expect(
          page.getByText(name).first(),
          'the wizard still holds the recipe'
        ).toBeVisible()
        await noneNamed(page, '/api/recipes', name, 'recipe')
        await page.getByRole('button', { name: 'Create Recipe' }).click()
        await expect(page).not.toHaveURL(/\/recipes\/new$/)
        const all = await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')
        const mine = all.filter((r) => r.name === name)
        expect(mine, 'two refusals and one save leave one recipe').toHaveLength(1)
        await page.request.delete(apiUrl(`/api/recipes/${mine[0].id}`))
      },
    })
  })

  test('a recipe edit', async ({ page }) => {
    await signInAs(page, 'owner')
    const recipes = await apiGet<{ id: string; name: string }[]>(page, '/api/recipes')
    const marinara = recipes.find((r) => r.name === 'Marinara Sauce')!
    await page.goto(`/recipes/${marinara.id}`)
    await settled(page)
    await page.getByRole('button', { name: 'Edit Recipe' }).click()
    const edit = dialog(page).filter({ hasText: 'Save Recipe' })
    const text = `Refused description ${Date.now()}`
    const description = edit.getByLabel('Description')
    await description.fill(text)
    await refusedThenSaved(page, {
      submit: edit.getByRole('button', { name: 'Save Recipe' }),
      kept: [[description, text]],
      stays: edit,
      saved: async () => {
        const now = await apiGet<{ description: string | null }>(
          page,
          `/api/recipes/${marinara.id}`
        )
        expect(now.description, 'a refused edit is not saved').not.toBe(text)
      },
    })
  })

  test('a new dish', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/menu')
    await settled(page)
    const name = `Refused Dish ${Date.now()}`
    await page.getByRole('button', { name: '+ New Menu Item' }).click()
    const named = dialog(page).getByLabel('Name')
    const price = dialog(page).getByLabel('Selling price')
    await named.fill(name)
    await price.fill('12.5')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Create Item' }),
      kept: [
        [named, name],
        [price, '12.5'],
      ],
      stays: dialog(page),
      saved: () => noneNamed(page, '/api/menu-items', name, 'dish'),
    })
  })

  test('a new menu', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/menus')
    await settled(page)
    const name = `Refused Menu ${Date.now()}`
    await page.getByRole('button', { name: 'New Menu' }).click()
    const named = dialog(page).getByLabel('Name')
    await named.fill(name)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Create Menu' }),
      kept: [[named, name]],
      stays: dialog(page),
      saved: () => noneNamed(page, '/api/menus', name, 'menu'),
    })
  })
})

test.describe('A refused save in operations and settings keeps the form as it was', () => {
  test('a sale', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/sales')
    await settled(page)
    await page.getByRole('button', { name: '+ Record New Sale' }).click()
    const quantity = dialog(page).getByLabel('Quantity')
    await dialog(page).getByLabel('Menu Item').selectOption({ index: 1 })
    await quantity.fill('3')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Record Sale' }),
      kept: [[quantity, '3']],
      stays: dialog(page),
      saved: async () => {},
    })
  })

  test('a production batch', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/production')
    await settled(page)
    await page.getByRole('button', { name: 'Record Batch' }).click()
    const quantity = dialog(page).getByLabel('Quantity')
    await dialog(page).getByLabel('Recipe').selectOption({ index: 1 })
    await quantity.fill('2')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Record Batch' }),
      kept: [[quantity, '2']],
      stays: dialog(page),
      saved: async () => {},
    })
  })

  test('a new location', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings/properties')
    await settled(page)
    const name = `Refused Location ${Date.now()}`
    await page.getByRole('button', { name: /Add Property/i }).click()
    const named = dialog(page).getByLabel('Property name')
    await named.fill(name)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Create Property' }),
      kept: [[named, name]],
      stays: dialog(page),
      saved: () => noneNamed(page, '/api/properties', name, 'location'),
    })
  })

  test('the organization settings', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings')
    await settled(page)
    const city = page.getByLabel('City')
    await expect(page.getByLabel('Organization Name')).not.toHaveValue('')
    await city.fill('Refusedville')
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Save Changes' }),
      kept: [[city, 'Refusedville']],
      saved: async () => {
        const org = await apiGet<Record<string, unknown>>(page, '/api/organizations/current')
        expect(JSON.stringify(org), 'a refused change is not saved').not.toContain('Refusedville')
      },
    })
  })

  test('draft orders from the recommendations', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/purchasing')
    await settled(page)
    const first = page.getByLabel(/^Quantity of /).first()
    await expect(first).toBeVisible()
    const typed = await first.inputValue()
    const before = await apiRows<unknown>(page, '/api/purchasing/drafts')
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: /^Approve all/ }),
      kept: [[first, typed]],
      saved: async () => {
        const after = await apiRows<unknown>(page, '/api/purchasing/drafts')
        expect(after.length, 'a refused draft is not created').toBe(before.length)
      },
    })
  })

  test('a reset link request', async ({ page }) => {
    await page.goto('/reset-password')
    const email = page.getByLabel('Email')
    await email.fill('nobody-refused@example.com')
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Send Reset Link' }),
      kept: [[email, 'nobody-refused@example.com']],
      saved: async () => {
        await expect(page.getByText(/a reset link is on its way/)).toHaveCount(0)
        await page.getByRole('button', { name: 'Send Reset Link' }).click()
        await expect(page.getByText(/a reset link is on its way/)).toBeVisible()
      },
    })
  })
})

const made = async (page: Page, path: string, data: Record<string, unknown>) => {
  const res = await page.request.post(apiUrl(path), { data })
  expect(res.ok(), `the probe at ${path} is created`).toBeTruthy()
  return ((await res.json()) as { id: string }).id
}

const confirmed = (page: Page, row: () => Locator, name: string) => async () => {
  await row().getByRole('button', { name }).click()
  await dialog(page).last().getByRole('button', { name }).click()
}

test.describe('A refused action leaves the record where it was and says so', () => {
  test('deleting a vendor', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Refused Removal Vendor ${Date.now()}`
    const id = await made(page, '/api/vendors', { name })
    try {
      await page.goto('/vendors')
      await settled(page)
      const row = () => dataRows(page).filter({ hasText: name })
      await refusedAction(page, { act: confirmed(page, row, 'Delete'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/vendors/${id}`))
    }
  })

  test('archiving and deleting an ingredient', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Refused Removal Ingredient ${Date.now()}`
    const id = await made(page, '/api/ingredients', {
      name,
      unit: 'kg',
      costPerUnit: 1,
      reorderLevel: 1,
    })
    try {
      await page.goto('/ingredients')
      await settled(page)
      const row = () => dataRows(page).filter({ hasText: name })
      await refusedAction(page, {
        act: confirmed(page, row, 'Archive'),
        still: row,
        unchanged: () => expect(row().getByText('Archived', { exact: true })).toHaveCount(0),
      })
      await refusedAction(page, { act: confirmed(page, row, 'Delete'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/ingredients/${id}`))
    }
  })

  test('deleting a dish', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Refused Removal Dish ${Date.now()}`
    const id = await made(page, '/api/menu-items', { name, price: 7 })
    try {
      await page.goto('/menu')
      await settled(page)
      const row = () => dataRows(page).filter({ hasText: name }).first()
      await refusedAction(page, { act: confirmed(page, row, 'Delete'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/menu-items/${id}`))
    }
  })

  test('deleting a menu', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Refused Removal Menu ${Date.now()}`
    const id = await made(page, '/api/menus', { name, locationIds: [] })
    try {
      await page.goto('/menus')
      await settled(page)
      const row = () => dataRows(page).filter({ hasText: name })
      await refusedAction(page, { act: confirmed(page, row, 'Delete'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/menus/${id}`))
    }
  })

  test('deleting a recipe from its page', async ({ page }) => {
    await signInAs(page, 'owner')
    const name = `Refused Removal Recipe ${Date.now()}`
    const id = await made(page, '/api/recipes', { name, portions: 1 })
    try {
      await page.goto(`/recipes/${id}`)
      await settled(page)
      await refusedAction(page, {
        act: async () => {
          await page.getByRole('button', { name: 'Delete' }).first().click()
          await dialog(page).last().getByRole('button', { name: 'Delete' }).click()
        },
        still: () => page.getByRole('heading', { name }).first(),
      })
    } finally {
      await page.request.delete(apiUrl(`/api/recipes/${id}`))
    }
  })

  test('deactivating a member and handing out a reset link', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/team')
    await settled(page)
    const ken = () => dataRows(page).filter({ hasText: 'Ken Tanaka' })
    await refusedAction(page, {
      act: confirmed(page, ken, 'Deactivate'),
      still: ken,
      unchanged: () => expect(ken().getByRole('button', { name: 'Deactivate' })).toBeVisible(),
    })
    const maria = () => dataRows(page).filter({ hasText: 'maria@goldenfork.com' })
    await refusedAction(page, {
      act: () => maria().getByRole('button', { name: 'Reset password' }).click(),
      still: maria,
      unchanged: () => expect(page.getByLabel('Reset link').locator('visible=true')).toHaveCount(0),
    })
  })

  test('archiving a location', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings/properties')
    await settled(page)
    const archive = () => page.getByRole('button', { name: 'Archive' }).last()
    await expect(archive()).toBeVisible()
    const before = await page.getByRole('button', { name: 'Archive' }).count()
    await refusedAction(page, {
      act: async () => {
        await archive().click()
        await dialog(page).last().getByRole('button', { name: 'Archive' }).click()
      },
      still: archive,
      unchanged: async () =>
        expect(await page.getByRole('button', { name: 'Archive' }).count()).toBe(before),
    })
  })

  test('deleting a vendor product', async ({ page }) => {
    await signInAs(page, 'owner')
    const vendors = await apiGet<{ id: string }[]>(page, '/api/vendors')
    const name = `Refused Removal Product ${Date.now()}`
    const id = await made(page, '/api/vendor-products', { name, vendorId: vendors[0].id })
    try {
      await page.goto('/vendors/products')
      await settled(page)
      const row = () => dataRows(page).filter({ hasText: name })
      await refusedAction(page, { act: confirmed(page, row, 'Remove'), still: row })
      await refusedAction(page, {
        act: () => row().getByRole('button', { name: 'Deactivate' }).click(),
        still: row,
        unchanged: () => expect(row().getByRole('button', { name: 'Deactivate' })).toBeVisible(),
      })
    } finally {
      await page.request.delete(apiUrl(`/api/vendor-products/${id}`))
    }
  })

  test('approving a draft order', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    const before = await apiRows<{ id: string }>(page, '/api/purchasing/drafts')
    await page.goto('/purchasing')
    await settled(page)
    await page.getByRole('button', { name: /^Approve all/ }).click()
    const draft = () => page.locator('tbody tr').filter({ hasText: 'Draft' }).first()
    await expect(draft()).toBeVisible()
    try {
      await refusedAction(page, {
        act: async () => {
          await draft().getByRole('button', { name: 'Open' }).click()
          await dialog(page).getByRole('button', { name: 'Approve' }).click()
          await dialog(page).last().getByRole('button', { name: 'Approve' }).click()
        },
        still: draft,
      })
    } finally {
      const after = await apiRows<{ id: string }>(page, '/api/purchasing/drafts')
      for (const d of after.filter((a) => !before.some((b) => b.id === a.id)))
        await page.request.delete(apiUrl(`/api/purchasing/drafts/${d.id}`))
    }
  })
})

test.describe('A refused step on a document leaves the document as it was', () => {
  test('an upload that never arrives adds no row and says nothing was uploaded', async ({
    page,
  }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/documents')
    await settled(page)
    const fileName = `refused-${Date.now()}.json`
    await page.getByLabel('Document type').selectOption('invoice')
    const row = () => page.locator('tbody tr').filter({ hasText: fileName })
    await refusedAction(page, {
      act: async () => {
        await page.getByLabel('Document type').selectOption('invoice')
        await page.locator('input[type="file"]').setInputFiles({
          name: fileName,
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ kind: 'invoice', number: 'REFUSED', items: [] })),
        })
      },
      still: () => page.getByLabel('Document type'),
      unchanged: () => expect(row()).toHaveCount(0),
    })
  })

  test('confirm, mapping and delete in review', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    const stamp = Date.now()
    const raw = `ZZ REFUSED LINE ${stamp}`
    const fileName = `refused-review-${stamp}.json`
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-REFUSED-${stamp}`,
          items: [{ rawName: raw, quantity: 1, unit: 'kg', unitPrice: 1 }],
        })
      ),
    })
    const row = () => page.locator('tbody tr').filter({ hasText: fileName })
    const waiting = () => row().getByText('Requires Review')
    await expect(waiting()).toBeVisible({ timeout: 20000 })
    const mine = async () =>
      (await apiRows<{ id: string; status: string }>(page, '/api/documents')).find((d) =>
        JSON.stringify(d).includes(fileName)
      )
    try {
      await row().getByRole('button', { name: 'Review' }).click()
      await expect(dialog(page).getByText(/is not in the catalogue/)).toBeVisible()
      const number = dialog(page).getByLabel('Invoice number')
      await number.fill(`TYPED-${stamp}`)
      await refusedThenSaved(page, {
        submit: dialog(page).getByRole('button', { name: 'Confirm & Apply' }),
        kept: [[number, `TYPED-${stamp}`]],
        stays: dialog(page),
        saved: async () => {
          expect((await mine())?.status, 'a refused confirm applies nothing').toBe(
            'requires_review'
          )
        },
      })
      await page.reload()
      await settled(page)

      await refusedAction(page, {
        act: async () => {
          await row().getByRole('button', { name: 'Review' }).click()
          await expect(dialog(page).getByText(/is not in the catalogue/)).toBeVisible()
          await pickOption(dialog(page).getByRole('combobox', { name: 'Reads as' }), 'Eggs')
        },
        still: waiting,
        unchanged: async () => {
          const aliases = await apiGet<{ rawName: string; ingredientId: string | null }[]>(
            page,
            '/api/documents/ingredient-aliases'
          )
          expect(
            aliases.filter((a) => a.rawName === raw && a.ingredientId),
            'a refused mapping binds nothing'
          ).toHaveLength(0)
        },
      })

      await refusedAction(page, { act: confirmed(page, row, 'Delete'), still: waiting })
    } finally {
      const doc = await mine()
      if (doc) await page.request.delete(apiUrl(`/api/documents/${doc.id}`))
    }
  })

  test('a check that fails is not shown as a clean document', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    const stamp = Date.now()
    const fileName = `refused-check-${stamp}.json`
    await page.goto('/documents')
    await page.getByLabel('Document type').selectOption('invoice')
    await page.locator('input[type="file"]').setInputFiles({
      name: fileName,
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          kind: 'invoice',
          number: `UI-CHECK-${stamp}`,
          items: [{ rawName: 'Eggs', quantity: 1, unit: 'ea', unitPrice: 1 }],
        })
      ),
    })
    const row = page.locator('tbody tr').filter({ hasText: fileName })
    await expect(row.getByText('Requires Review')).toBeVisible({ timeout: 20000 })
    try {
      for (const failure of FAILURES) {
        const checks = (url: URL) => /\/api\/documents\/[^/]+\/check$/.test(url.pathname)
        await page.route(checks, failure.answer)
        await row.getByRole('button', { name: 'Review' }).click()
        const review = dialog(page)
        await expect(
          review.getByRole('alert').filter({ hasText: 'could not be checked' }),
          `${failure.name}: the dialog says the check failed`
        ).toBeVisible({ timeout: 15000 })
        await expect(
          review.getByText('Nothing stops this document from being confirmed.'),
          `${failure.name}: no clean verdict without a check`
        ).toHaveCount(0)
        await expect(
          review.getByRole('button', { name: 'Confirm & Apply' }),
          `${failure.name}: an unchecked document is not confirmed`
        ).toBeDisabled()
        await page.unroute(checks)
        await review.getByRole('button', { name: 'Check again' }).click()
        await expect(
          review.getByRole('alert').filter({ hasText: 'could not be checked' })
        ).toHaveCount(0)
        await expect(
          review
            .getByText('Nothing stops this document from being confirmed.')
            .or(review.getByRole('region', { name: 'What to fix before confirming' })),
          `${failure.name}: a check that went through shows its verdict`
        ).toBeVisible()
        await page.reload()
        await settled(page)
      }
    } finally {
      const doc = (await apiRows<{ id: string }>(page, '/api/documents')).find((d) =>
        JSON.stringify(d).includes(fileName)
      )
      if (doc) await page.request.delete(apiUrl(`/api/documents/${doc.id}`))
    }
  })
})

const absentAfterReload = (page: Page, text: string) => async () => {
  await page.reload()
  await settled(page)
  await expect(page.getByText(text), 'a refused record is not on the screen').toHaveCount(0)
}

test.describe('A refused save in settings, team and mapping keeps the form as it was', () => {
  test('a category is added and deleted', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings/categories')
    await settled(page)
    const recipes = page.getByRole('region', { name: 'Recipes' })
    const name = `Refused Category ${Date.now()}`
    const field = recipes.getByPlaceholder('New category name')
    await field.fill(name)
    await refusedThenSaved(page, {
      submit: recipes.getByRole('button', { name: 'Add', exact: true }),
      kept: [[field, name]],
      saved: absentAfterReload(page, name),
    })
    const kept = `Refused Removal Category ${Date.now()}`
    const id = await made(page, '/api/categories', { name: kept, kind: 'recipe' })
    try {
      await page.reload()
      await settled(page)
      const row = () =>
        page
          .getByRole('region', { name: 'Recipes' })
          .getByRole('listitem')
          .filter({ hasText: kept })
      await refusedAction(page, { act: confirmed(page, row, 'Delete'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/categories/${id}`))
    }
  })

  test('a unit of the organization', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings/measures')
    await settled(page)
    const name = `refusedunit${Date.now() % 100000}`
    const field = page.getByLabel('New unit')
    await field.fill(name)
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Add', exact: true }),
      kept: [[field, name]],
      saved: absentAfterReload(page, name),
    })
  })

  test('a unit conversion', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings/units')
    await settled(page)
    const before = await apiGet<unknown[]>(page, '/api/unit-conversions')
    await page.getByRole('button', { name: '+ Add Conversion' }).first().click()
    await dialog(page).getByLabel('From unit').selectOption('cup')
    await dialog(page).getByLabel('To unit').selectOption('kg')
    await pickOption(dialog(page).getByRole('combobox', { name: 'Ingredient' }), 'Eggs')
    const factor = dialog(page).getByLabel('Factor')
    await factor.fill('0.31')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save', exact: true }),
      kept: [[factor, '0.31']],
      stays: dialog(page),
      saved: async () => {
        const after = await apiGet<unknown[]>(page, '/api/unit-conversions')
        expect(Array.isArray(after), 'the list of conversions is a list').toBe(true)
        expect(after.length, 'a refused conversion is not recorded').toBe(before.length)
      },
    })
  })

  test('an ingredient name on documents is added, mapped and removed', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/ingredients/mapping')
    await settled(page)
    const typed = `Refused Wording ${Date.now()}`
    await page.getByRole('button', { name: '+ Add Name' }).first().click()
    const field = dialog(page).getByLabel('Name on documents')
    await field.fill(typed)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save' }),
      kept: [[field, typed]],
      stays: dialog(page),
      saved: absentAfterReload(page, typed),
    })
    const rawName = `Refused Parked ${Date.now()}`
    const id = await made(page, '/api/documents/ingredient-aliases', { rawName })
    try {
      await page.reload()
      await settled(page)
      const row = () => page.locator('tbody tr').filter({ hasText: rawName })
      await refusedAction(page, {
        act: () => pickOption(row().getByRole('combobox', { name: 'Reads as' }), 'Eggs'),
        still: row,
        unchanged: () => expect(row().getByText('Unmapped')).toBeVisible(),
      })
      await refusedAction(page, { act: confirmed(page, row, 'Remove'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/documents/ingredient-aliases/${id}`))
    }
  })

  test('a dish name in sales files is added, mapped and removed', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    await page.goto('/menu/mapping')
    await settled(page)
    const typed = `Refused Sales Wording ${Date.now()}`
    await page.getByRole('button', { name: '+ Add Name' }).first().click()
    const field = dialog(page).getByLabel('Name in sales files')
    await field.fill(typed)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save' }),
      kept: [[field, typed]],
      stays: dialog(page),
      saved: absentAfterReload(page, typed),
    })
    const rawName = `Refused Sales Parked ${Date.now()}`
    const id = await made(page, '/api/documents/menu-item-aliases', { rawName })
    try {
      await page.reload()
      await settled(page)
      const row = () => page.locator('tbody tr').filter({ hasText: rawName })
      await refusedAction(page, {
        act: async () => {
          await row().getByLabel('Reads as').selectOption({ index: 1 })
        },
        still: row,
        unchanged: () => expect(row().getByText('Unmapped')).toBeVisible(),
      })
      await refusedAction(page, { act: confirmed(page, row, 'Remove'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/documents/menu-item-aliases/${id}`))
    }
  })

  test('a vendor product is added', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/vendors/products')
    await settled(page)
    const name = `Refused Product ${Date.now()}`
    await page.getByRole('button', { name: '+ Add Product' }).first().click()
    await dialog(page).getByLabel('Vendor').selectOption({ label: 'Dairy Direct' })
    const field = dialog(page).getByLabel('Product name')
    await field.fill(name)
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save' }),
      kept: [[field, name]],
      stays: dialog(page),
      saved: absentAfterReload(page, name),
    })
  })

  test('a member role and a new password', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/team')
    await settled(page)
    await dataRows(page)
      .filter({ hasText: 'Ken Tanaka' })
      .getByRole('button', { name: 'Edit' })
      .click()
    const edit = dialog(page).filter({ hasText: 'Save Member' })
    const role = edit.getByLabel('Role')
    const was = await role.inputValue()
    await role.selectOption('viewer')
    await refusedThenSaved(page, {
      submit: edit.getByRole('button', { name: 'Save Member' }),
      kept: [[role, 'viewer']],
      stays: edit,
      saved: async () => {
        const members = await apiGet<{ email: string; role: string }[]>(page, '/api/users')
        expect(
          members.find((m) => m.email === 'ken@goldenfork.com')?.role,
          'a refused role change is not saved'
        ).toBe(was)
      },
    })
    await page.goto('/profile')
    await settled(page)
    const current = page.getByLabel('Current password').last()
    const next = page.getByLabel('New password', { exact: true })
    await current.fill('Refused_pass1')
    await next.fill('Refused_pass2')
    await page.getByLabel('Confirm new password').fill('Refused_pass2')
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Change password' }),
      kept: [
        [current, 'Refused_pass1'],
        [next, 'Refused_pass2'],
      ],
      saved: async () => {},
    })
  })
})

test.describe('A refused action at the edges of the product says so', () => {
  test('signing in', async ({ page }) => {
    await page.goto('/login')
    const email = page.getByLabel('Email')
    const password = page.getByLabel('Password')
    await email.fill('owner@goldenfork.com')
    await password.fill('Nexus_dev1')
    const submit = page.locator('form button[type="submit"]')
    const logins = (url: URL) => url.pathname === '/api/auth/login'
    for (const failure of FAILURES) {
      let reached = 0
      await quiet(page)
      await page.route(logins, (route) => {
        reached += 1
        return failure.answer(route)
      })
      await submit.click()
      await told(page, `${failure.name}: the person is told sign-in failed`)
      expect(reached, `${failure.name}: one click sends one request`).toBe(1)
      await expect(page).toHaveURL(/\/login/)
      await expect(email).toHaveValue('owner@goldenfork.com')
      await expect(password).toHaveValue('Nexus_dev1')
      await expect(submit).toBeEnabled()
      await page.unroute(logins)
    }
    await submit.click()
    await expect(page).toHaveURL(/\/dashboard/)
  })

  test('choosing a plan', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/subscription')
    await settled(page)
    const plan = () => page.getByRole('button', { name: /^(Upgrade|Switch) to / }).first()
    await expect(plan()).toBeVisible()
    const before = await apiGet<{ planId: string | null }>(page, '/api/billing/subscription')
    await refusedAction(page, {
      act: () => plan().click(),
      still: plan,
      unchanged: async () => {
        const after = await apiGet<{ planId: string | null }>(page, '/api/billing/subscription')
        expect(after.planId, 'a refused checkout changes no plan').toBe(before.planId)
      },
    })
  })

  test('the platform panel: an organization and an account', async ({ page }) => {
    await signIn(page, { email: 'platform@nexus.app', password: 'Nexus_dev1' })
    await page.goto('/admin/organizations')
    await settled(page)
    await page.getByRole('link', { name: 'The Golden Fork Group' }).click()
    await settled(page)
    const closing = () => page.getByRole('button', { name: 'Deactivate organization' })
    await refusedAction(page, {
      act: async () => {
        await closing().click()
        await dialog(page).last().getByRole('button', { name: 'Deactivate' }).click()
      },
      still: closing,
    })

    await page.goto('/admin/users')
    await settled(page)
    const row = () => page.locator('tbody tr').filter({ hasText: 'ken@goldenfork.com' })
    const find = async () => {
      await page.getByLabel('Search users').fill('ken@goldenfork')
      await expect(row()).toHaveCount(1)
    }
    await refusedAction(page, {
      act: async () => {
        await find()
        await row().getByRole('button', { name: 'Deactivate' }).click()
        await dialog(page).last().getByRole('button', { name: 'Deactivate' }).click()
      },
      still: () => page.getByLabel('Search users'),
      unchanged: async () => {
        await find()
        await expect(row().getByText('Active', { exact: true })).toBeVisible()
      },
    })
    await refusedAction(page, {
      act: async () => {
        await find()
        await row().getByRole('button', { name: 'Reset password' }).click()
      },
      still: () => page.getByLabel('Search users'),
    })
  })
})

test.describe('A refused edit or removal of an existing record changes nothing', () => {
  test('an invitation is not revoked or sent again', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/team')
    await settled(page)
    const email = `refused-held-${Date.now()}@example.com`
    await page.getByRole('button', { name: 'Invite Member' }).click()
    await dialog(page).getByLabel('Email').fill(email)
    await dialog(page).getByRole('button', { name: 'Send Invite' }).click()
    await expect(
      page.getByRole('dialog').filter({ hasText: 'Share the invitation link' })
    ).toBeVisible()
    await page.keyboard.press('Escape')
    const row = () => dataRows(page).filter({ hasText: email })
    await expect(row()).toHaveCount(1)
    try {
      await refusedAction(page, {
        act: () => row().getByRole('button', { name: 'Resend' }).click(),
        still: row,
      })
      await refusedAction(page, {
        act: () => row().getByRole('button', { name: 'Revoke' }).click(),
        still: row,
      })
    } finally {
      await row().getByRole('button', { name: 'Revoke' }).click()
      await expect(row()).toHaveCount(0)
    }
  })

  test('a dish and a menu', async ({ page }) => {
    await signInAs(page, 'owner')
    const stamp = Date.now()
    const dish = await made(page, '/api/menu-items', {
      name: `Refused Edit Dish ${stamp}`,
      price: 7,
    })
    const menu = await made(page, '/api/menus', {
      name: `Refused Edit Menu ${stamp}`,
      locationIds: [],
    })
    try {
      await page.goto('/menu')
      await settled(page)
      await dataRows(page)
        .filter({ hasText: `Refused Edit Dish ${stamp}` })
        .first()
        .getByRole('button', { name: 'Edit' })
        .click()
      const price = dialog(page).getByLabel('Selling price')
      await price.fill('8.75')
      await refusedThenSaved(page, {
        submit: dialog(page).getByRole('button', { name: 'Save Item' }),
        kept: [[price, '8.75']],
        stays: dialog(page),
        saved: async () => {
          const all = await apiGet<{ id: string; price: number }[]>(page, '/api/menu-items')
          expect(all.find((d) => d.id === dish)?.price, 'a refused price is not saved').toBe(7)
        },
      })
      await page.goto('/menus')
      await settled(page)
      await dataRows(page)
        .filter({ hasText: `Refused Edit Menu ${stamp}` })
        .getByRole('button', { name: 'Edit' })
        .click()
      const named = dialog(page).getByLabel('Name')
      await named.fill(`Refused Edit Menu ${stamp} renamed`)
      await refusedThenSaved(page, {
        submit: dialog(page).getByRole('button', { name: 'Save Menu' }),
        kept: [[named, `Refused Edit Menu ${stamp} renamed`]],
        stays: dialog(page),
        saved: async () => {
          const all = await apiGet<{ id: string; name: string }[]>(page, '/api/menus')
          expect(all.find((m) => m.id === menu)?.name, 'a refused rename is not saved').toBe(
            `Refused Edit Menu ${stamp}`
          )
        },
      })
    } finally {
      await page.request.delete(apiUrl(`/api/menu-items/${dish}`))
      await page.request.delete(apiUrl(`/api/menus/${menu}`))
    }
  })

  test('a location', async ({ page }) => {
    await signInAs(page, 'owner')
    await page.goto('/settings/properties')
    await settled(page)
    await page.getByRole('button', { name: 'Edit' }).first().click()
    const phone = dialog(page).getByLabel('Phone')
    await phone.fill('555 0177 31')
    await refusedThenSaved(page, {
      submit: dialog(page).getByRole('button', { name: 'Save Property' }),
      kept: [[phone, '555 0177 31']],
      stays: dialog(page),
      saved: async () => {
        const all = await apiGet<unknown>(page, '/api/properties')
        expect(JSON.stringify(all), 'a refused edit is not saved').not.toContain('555 0177 31')
      },
    })
  })

  test('a unit conversion is not removed', async ({ page }) => {
    await signInAs(page, 'owner')
    const ingredients = await apiGet<{ id: string; name: string }[]>(page, '/api/ingredients')
    const eggs = ingredients.find((i) => i.name === 'Eggs')!
    const id = await made(page, '/api/unit-conversions', {
      ingredientId: eggs.id,
      fromUnit: 'ea',
      toUnit: 'kg',
      factor: 0.0537,
    })
    try {
      await page.goto('/settings/units')
      await settled(page)
      const row = () => page.locator('tbody tr').filter({ hasText: '0.0537' })
      await refusedAction(page, { act: confirmed(page, row, 'Remove'), still: row })
    } finally {
      await page.request.delete(apiUrl(`/api/unit-conversions/${id}`))
    }
  })

  test('a draft order is not saved or deleted', async ({ page }) => {
    await signInAs(page, 'owner')
    await workAtFirstLocation(page)
    const before = await apiRows<{ id: string }>(page, '/api/purchasing/drafts')
    await page.goto('/purchasing')
    await settled(page)
    await page.getByRole('button', { name: /^Approve all/ }).click()
    const draft = () => page.locator('tbody tr').filter({ hasText: 'Draft' }).first()
    await expect(draft()).toBeVisible()
    try {
      await draft().getByRole('button', { name: 'Open' }).click()
      const quantity = dialog(page)
        .getByLabel(/^Quantity of /)
        .first()
      await quantity.fill('77')
      await refusedThenSaved(page, {
        submit: dialog(page).getByRole('button', { name: 'Save', exact: true }),
        kept: [[quantity, '77']],
        stays: dialog(page),
        saved: async () => {},
      })
      await page.reload()
      await settled(page)
      await refusedAction(page, {
        act: async () => {
          await draft().getByRole('button', { name: 'Open' }).click()
          await dialog(page).getByRole('button', { name: 'Delete', exact: true }).click()
          await dialog(page).last().getByRole('button', { name: 'Delete', exact: true }).click()
        },
        still: draft,
      })
    } finally {
      const after = await apiRows<{ id: string }>(page, '/api/purchasing/drafts')
      for (const d of after.filter((a) => !before.some((b) => b.id === a.id)))
        await page.request.delete(apiUrl(`/api/purchasing/drafts/${d.id}`))
    }
  })

  test('a new password from a reset link', async ({ page }) => {
    await page.goto('/reset-password?token=refused-token')
    const next = page.getByLabel(/^New password/)
    const again = page.getByLabel(/^Confirm new password/)
    await next.fill('Refused_pass3')
    await again.fill('Refused_pass3')
    await refusedThenSaved(page, {
      submit: page.getByRole('button', { name: 'Set New Password' }),
      kept: [
        [next, 'Refused_pass3'],
        [again, 'Refused_pass3'],
      ],
      saved: async () => {
        await expect(page).toHaveURL(/reset-password/)
      },
    })
  })
})
