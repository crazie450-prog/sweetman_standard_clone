import { maskedPath, maskedRequest, requestId } from './log-context'

describe('request paths in logs and error reports', () => {
  test('the invitation token never appears, the rest of the path does', () => {
    expect(maskedPath('/api/invitations/abc123DEF')).toBe('/api/invitations/***')
    expect(maskedPath('/api/invitations/abc123DEF/accept?x=1')).toBe(
      '/api/invitations/***/accept?x=1',
    )
    expect(maskedPath('/api/purchasing/drafts/d1')).toBe('/api/purchasing/drafts/d1')
    expect(maskedPath(undefined)).toBeUndefined()
    expect(maskedRequest({ url: '/api/invitations/secret', method: 'GET' })).toEqual({
      url: '/api/invitations/***',
      method: 'GET',
    })
  })

  test('the token split into params by the catch-all middleware route is not logged either', () => {
    const logged = maskedRequest({
      url: '/api/invitations/secret/accept',
      method: 'POST',
      params: { path: ['api', 'invitations', 'secret', 'accept'] },
    })
    expect(logged).toEqual({ url: '/api/invitations/***/accept', method: 'POST' })
    expect(JSON.stringify(logged)).not.toContain('secret')
  })

  test('a request id from the caller is kept only when it looks like an id', () => {
    expect(requestId('3f2a-9c1e_req.1')).toBe('3f2a-9c1e_req.1')
    for (const bad of ['line\nforged', 'x'.repeat(129), '', '<script>', undefined, ['a', 'b']]) {
      expect(requestId(bad)).toMatch(/^[0-9a-f-]{36}$/)
    }
  })
})
