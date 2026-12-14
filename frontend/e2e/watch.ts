import { expect, test as base, type Page } from '@playwright/test'

type Watch = { expectedFault: RegExp | null; faults: void }

const NETWORK_NOISE = /Failed to load resource|net::ERR_/

export const test = base.extend<Watch>({
  expectedFault: [null, { option: true }],
  faults: [
    async ({ context, expectedFault }, use) => {
      const found: string[] = []
      const pending: Promise<void>[] = []
      const note = (line: string) => {
        if (!expectedFault?.test(line)) found.push(line)
      }
      const watch = (page: Page) => {
        page.on('pageerror', (error) => note(`uncaught: ${error.message}`))
        page.on('console', (message) => {
          if (message.type() !== 'error' || NETWORK_NOISE.test(message.text())) return
          note(`console: ${message.text()}`)
        })
        page.on('response', (response) => {
          if (response.status() < 500) return
          pending.push(
            response
              .serverAddr()
              .catch(() => null)
              .then((server) => {
                if (!server) return
                const method = response.request().method()
                note(`server: ${response.status()} ${method} ${new URL(response.url()).pathname}`)
              })
          )
        })
      }
      context.pages().forEach(watch)
      context.on('page', watch)
      await use()
      await Promise.all(pending)
      expect(found, 'the browser raised errors that nothing on the screen handled').toEqual([])
    },
    { auto: true },
  ],
})
