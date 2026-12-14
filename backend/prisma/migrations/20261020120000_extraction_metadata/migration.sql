-- What read a document: the model, the version of the prompt it was given and the tokens the
-- reading spent. Empty on rows written before these columns and on corrections a person saves.
ALTER TABLE "Extraction" ADD COLUMN "model" TEXT,
ADD COLUMN "promptVersion" TEXT,
ADD COLUMN "inputTokens" INTEGER,
ADD COLUMN "outputTokens" INTEGER;
