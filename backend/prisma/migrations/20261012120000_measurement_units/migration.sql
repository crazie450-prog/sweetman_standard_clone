-- A unit an organization names beyond the built-in catalogue (to taste, handful). It has no
-- dimension of its own, so it converts only through a rule bound to an ingredient or a recipe.
CREATE TABLE "MeasurementUnit" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MeasurementUnit_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MeasurementUnit_organizationId_code_key" ON "MeasurementUnit"("organizationId", "code");

ALTER TABLE "MeasurementUnit" ADD CONSTRAINT "MeasurementUnit_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The application connects as the owner and bypasses RLS; the nexus_app role does not.
ALTER TABLE "MeasurementUnit" ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "MeasurementUnit"
  USING ("organizationId" = current_setting('app.current_org', true))
  WITH CHECK ("organizationId" = current_setting('app.current_org', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON "MeasurementUnit" TO nexus_app;
