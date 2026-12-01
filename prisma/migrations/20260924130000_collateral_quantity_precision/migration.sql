-- INT-03: pledge, lien and release-request quantities move to the precision
-- of the receipts they describe, 3 decimal places. Finer quantities made
-- child receipts stop adding up to their parent.
--
-- The type change would silently round any value with a non-zero 4th
-- decimal place, so this refuses to run until such rows are repaired
-- (docs/backend-go-live-plan.md, section 4.5, step 7).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "pledges" WHERE "quantity" <> round("quantity", 3))
     OR EXISTS (
       SELECT 1 FROM "liens"
        WHERE "quantity" <> round("quantity", 3)
           OR "remaining_quantity" <> round("remaining_quantity", 3)
     )
     OR EXISTS (
       SELECT 1 FROM "release_request_lines"
        WHERE "quantity" <> round("quantity", 3)
     )
  THEN
    RAISE EXCEPTION 'INT-03: pledge, lien or release-request quantities with more than 3 decimal places exist. Repair them before applying this migration (docs/backend-go-live-plan.md, section 4.5, step 7).';
  END IF;
END $$;

-- AlterTable
ALTER TABLE "liens" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(18,3),
ALTER COLUMN "remaining_quantity" SET DATA TYPE DECIMAL(18,3);

-- AlterTable
ALTER TABLE "pledges" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(18,3);

-- AlterTable
ALTER TABLE "release_request_lines" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(18,3);
