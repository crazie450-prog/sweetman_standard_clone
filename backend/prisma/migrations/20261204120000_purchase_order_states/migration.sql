-- An approved order is on its way until it is delivered or cancelled. PostgreSQL does not let a
-- transaction use an enum value it has just added, so the states come in a migration of their own.
ALTER TYPE "PurchaseDraftStatus" ADD VALUE 'delivered';
ALTER TYPE "PurchaseDraftStatus" ADD VALUE 'cancelled';
