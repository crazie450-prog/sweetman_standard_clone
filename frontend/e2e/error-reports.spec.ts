import { expect, test } from '@playwright/test'
import { scrubEvent, withoutTokens } from '../src/lib/errors/without-tokens'

test.describe('Error reports carry no secret link', () => {
  test('the reset and invitation tokens are masked wherever an address appears', () => {
    expect(withoutTokens('https://app.example/reset-password?token=abc123')).toBe(
      'https://app.example/reset-password?token=***'
    )
    expect(withoutTokens('/signup?x=1&invite=Zx9_-q#top')).toBe('/signup?x=1&invite=***#top')
    expect(withoutTokens('GET https://api.example/api/invitations/Zx9q/accept')).toBe(
      'GET https://api.example/api/invitations/***/accept'
    )
    expect(withoutTokens('/recipes?page=2')).toBe('/recipes?page=2')
  })

  test('the event sent to BugSnag is scrubbed: its address, context and breadcrumbs', () => {
    const event = {
      context: '/signup?invite=secret1',
      request: { url: 'https://app.example/signup?invite=secret1' },
      breadcrumbs: [
        {
          message: 'History replaceState',
          metadata: { from: '/login', to: '/reset-password?token=secret2' },
        },
        {
          message: 'fetch() succeeded',
          metadata: { request: 'GET https://api.example/api/invitations/secret3', status: 200 },
        },
      ],
    }
    scrubEvent(event)
    const sent = JSON.stringify(event)
    for (const secret of ['secret1', 'secret2', 'secret3']) expect(sent).not.toContain(secret)
    expect(event.breadcrumbs[1].metadata.status).toBe(200)
  })
})
