import { createHash } from 'node:crypto'

/**
 * What the database keeps of an invitation link: its SHA-256, the way it keeps a password-reset token.
 * The link itself goes only to the invited address (or, without email, to the person who invited), so a
 * copy of the database or a backup holds nothing that joins an organization.
 */
export function invitationKey(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
