-- Stripe moves a subscription into its next period before the payment for it goes through, so the
-- end of the period cannot say when the grace period of a failed payment started: the moment of the
-- failure is kept instead. A subscription canceled for a later day still runs until then, and one
-- that has ended is remembered, so a late payment of its last invoice does not reopen the account.
ALTER TABLE "Organization" ADD COLUMN "pastDueSince" TIMESTAMP(3),
ADD COLUMN "subscriptionEndsAt" TIMESTAMP(3),
ADD COLUMN "endedSubscriptionId" TEXT;
