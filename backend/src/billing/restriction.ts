import type { SubscriptionState } from './billing.provider'

export interface BillingRecord {
  subscriptionStatus: SubscriptionState
  trialEndsAt: Date | null
  currentPeriodEnd: Date | null
  pastDueSince?: Date | null
}

export interface Restriction {
  restricted: boolean
  warning: boolean
  reason: string | null
}

const DAY = 86400000

export function restriction(org: BillingRecord, now: Date, graceDays: number): Restriction {
  if (org.subscriptionStatus === 'canceled') {
    return {
      restricted: true,
      warning: false,
      reason:
        'The subscription was canceled. Everything can still be read; changes are refused until a plan is chosen on the Subscription page.',
    }
  }
  if (org.subscriptionStatus === 'trial') {
    if (org.trialEndsAt && org.trialEndsAt.getTime() < now.getTime()) {
      return {
        restricted: true,
        warning: false,
        reason:
          'The trial has ended. Everything can still be read; changes are refused until a plan is chosen on the Subscription page.',
      }
    }
    return { restricted: false, warning: false, reason: null }
  }
  if (org.subscriptionStatus === 'past_due') {
    // Stripe has already moved the period on by the time a renewal fails, so the earlier of the two
    // is the day the account stopped being paid for.
    const unpaidFrom = [org.currentPeriodEnd, org.pastDueSince]
      .filter((d): d is Date => Boolean(d))
      .sort((a, b) => a.getTime() - b.getTime())[0]
    if (!unpaidFrom) {
      return {
        restricted: true,
        warning: false,
        reason:
          'The last payment failed and no paid period is on record. Everything can still be read; changes are refused until the payment goes through on the Subscription page.',
      }
    }
    const deadline = unpaidFrom.getTime() + graceDays * DAY
    if (deadline < now.getTime()) {
      return {
        restricted: true,
        warning: false,
        reason:
          'The last payment failed and the grace period has passed. Everything can still be read; changes are refused until the payment goes through on the Subscription page.',
      }
    }
    return {
      restricted: false,
      warning: true,
      reason: `The last payment failed. Changes keep working for ${graceDays} days after it; update the payment method on the Subscription page.`,
    }
  }
  return { restricted: false, warning: false, reason: null }
}
