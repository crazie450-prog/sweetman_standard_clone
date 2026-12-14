-- Predictive ordering follows the supplier's next delivery instead of a fixed number of days:
-- a schedule per vendor and location, the pack a vendor sells in, the forecast calculated once a
-- day from four weeks of history, the items a manager rejected for the coming delivery, and how
-- much of an approved order has arrived.

-- CreateTable
CREATE TABLE "DeliverySchedule" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "weekdays" INTEGER[],
    "everyWeeks" INTEGER NOT NULL DEFAULT 1,
    "weekOf" DATE NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeliverySchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DemandForecast" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "days" INTEGER NOT NULL,
    "rows" JSONB NOT NULL,
    "calculatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DemandForecast_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseRejection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "ingredientId" TEXT NOT NULL,
    "until" DATE NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PurchaseRejection_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "VendorProduct" ADD COLUMN "packName" TEXT,
ADD COLUMN "packSize" DECIMAL(12,3),
ADD COLUMN "packUnit" TEXT;

-- AlterTable
ALTER TABLE "PurchaseDraft" ADD COLUMN "cancelledAt" TIMESTAMP(3),
ADD COLUMN "closedById" TEXT,
ADD COLUMN "deliveredAt" TIMESTAMP(3),
ADD COLUMN "expectedOn" DATE;

-- AlterTable
ALTER TABLE "PurchaseDraftLine" ADD COLUMN "packName" TEXT,
ADD COLUMN "packSize" DECIMAL(12,3),
ADD COLUMN "productName" TEXT,
ADD COLUMN "received" DECIMAL(12,3) NOT NULL DEFAULT 0,
ADD COLUMN "sku" TEXT;

-- CreateIndex
CREATE INDEX "DeliverySchedule_organizationId_locationId_idx" ON "DeliverySchedule"("organizationId", "locationId");

-- CreateIndex
CREATE UNIQUE INDEX "DeliverySchedule_vendorId_locationId_key" ON "DeliverySchedule"("vendorId", "locationId");

-- CreateIndex
CREATE UNIQUE INDEX "DemandForecast_locationId_key" ON "DemandForecast"("locationId");

-- CreateIndex
CREATE INDEX "DemandForecast_organizationId_idx" ON "DemandForecast"("organizationId");

-- CreateIndex
CREATE INDEX "PurchaseRejection_organizationId_idx" ON "PurchaseRejection"("organizationId");

-- CreateIndex
CREATE INDEX "PurchaseRejection_ingredientId_idx" ON "PurchaseRejection"("ingredientId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseRejection_locationId_ingredientId_key" ON "PurchaseRejection"("locationId", "ingredientId");

-- AddForeignKey
ALTER TABLE "DeliverySchedule" ADD CONSTRAINT "DeliverySchedule_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliverySchedule" ADD CONSTRAINT "DeliverySchedule_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliverySchedule" ADD CONSTRAINT "DeliverySchedule_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DemandForecast" ADD CONSTRAINT "DemandForecast_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DemandForecast" ADD CONSTRAINT "DemandForecast_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseRejection" ADD CONSTRAINT "PurchaseRejection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseRejection" ADD CONSTRAINT "PurchaseRejection_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseRejection" ADD CONSTRAINT "PurchaseRejection_ingredientId_fkey" FOREIGN KEY ("ingredientId") REFERENCES "Ingredient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Until now an approved order was a decision that nothing read again, and nobody could say it had
-- arrived. Counting those as goods on their way would hold back new recommendations for ever, so
-- they are closed as delivered; orders approved from now on are open until they arrive.
UPDATE "PurchaseDraftLine" l SET "received" = l."quantity"
  FROM "PurchaseDraft" d WHERE d."id" = l."draftId" AND d."status" = 'approved';
UPDATE "PurchaseDraft" SET "status" = 'delivered', "deliveredAt" = "approvedAt"
  WHERE "status" = 'approved';

-- Every tenant table is under a policy, forced for the owner too.
ALTER TABLE "DeliverySchedule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DeliverySchedule" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DeliverySchedule"
  USING ("organizationId" = current_setting('app.current_org', true))
  WITH CHECK ("organizationId" = current_setting('app.current_org', true));

ALTER TABLE "DemandForecast" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DemandForecast" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "DemandForecast"
  USING ("organizationId" = current_setting('app.current_org', true))
  WITH CHECK ("organizationId" = current_setting('app.current_org', true));

ALTER TABLE "PurchaseRejection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PurchaseRejection" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "PurchaseRejection"
  USING ("organizationId" = current_setting('app.current_org', true))
  WITH CHECK ("organizationId" = current_setting('app.current_org', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON "DeliverySchedule", "DemandForecast", "PurchaseRejection" TO nexus_app;
