-- The SHA-256 of an uploaded file's bytes, so a second upload of the same file in one
-- organization is recognised and can reuse its reading; empty on documents uploaded before.
ALTER TABLE "Document" ADD COLUMN "fingerprint" TEXT;

CREATE INDEX "Document_organizationId_fingerprint_idx" ON "Document"("organizationId", "fingerprint");

-- The document whose reading an extraction copied instead of reading the file again;
-- empty on a reading of its own.
ALTER TABLE "Extraction" ADD COLUMN "reusedFrom" TEXT;
