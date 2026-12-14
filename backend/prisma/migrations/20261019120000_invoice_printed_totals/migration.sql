-- The subtotal and total the paper prints, kept beside the sum of the lines; empty when the paper states none.
ALTER TABLE "Invoice" ADD COLUMN "printedSubtotal" DECIMAL(12,2),
ADD COLUMN "printedTotal" DECIMAL(12,2);
