-- The platform queue lists every organization's documents by last change and counts them by status.
CREATE INDEX "Document_status_updatedAt_idx" ON "Document"("status", "updatedAt");
CREATE INDEX "Document_updatedAt_id_idx" ON "Document"("updatedAt", "id");
