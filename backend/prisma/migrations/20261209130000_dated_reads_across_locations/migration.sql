-- Under "All locations" the dashboard and the reports read sales, waste, production and stock
-- receipts by organization and date alone. The existing indexes lead with the location, so those
-- reads went through every row the organization ever recorded.
CREATE INDEX "InventoryTransaction_organizationId_createdAt_idx" ON "InventoryTransaction"("organizationId", "createdAt");
CREATE INDEX "Sale_organizationId_date_idx" ON "Sale"("organizationId", "date");
CREATE INDEX "Production_organizationId_date_idx" ON "Production"("organizationId", "date");
CREATE INDEX "WasteEntry_organizationId_date_idx" ON "WasteEntry"("organizationId", "date");
