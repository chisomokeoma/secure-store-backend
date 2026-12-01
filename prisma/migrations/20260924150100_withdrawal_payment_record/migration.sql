-- FEE-03 (decision D-5): record what a withdrawal's client paid, when, and
-- who confirmed it; the terms the fee was worked out with; the date the
-- fee is locked through; and any late fee at dispatch.
-- AUD-01: who filed, rejected and dispatched a withdrawal, and who listed a
-- trade. Rows from before this change have none of these.
ALTER TABLE "withdrawals" ADD COLUMN "fee_terms" JSONB,
ADD COLUMN "paid_amount" DECIMAL(18,2),
ADD COLUMN "paid_at" TIMESTAMP(3),
ADD COLUMN "payment_confirmed_by_id" TEXT,
ADD COLUMN "fee_locked_through" TIMESTAMP(3),
ADD COLUMN "late_fee" DECIMAL(18,2),
ADD COLUMN "created_by_id" TEXT,
ADD COLUMN "rejected_by_id" TEXT,
ADD COLUMN "dispatched_by_id" TEXT,
ADD COLUMN "dispatched_at" TIMESTAMP(3);

ALTER TABLE "trades" ADD COLUMN "created_by_id" TEXT;

ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_payment_confirmed_by_id_fkey" FOREIGN KEY ("payment_confirmed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_rejected_by_id_fkey" FOREIGN KEY ("rejected_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_dispatched_by_id_fkey" FOREIGN KEY ("dispatched_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "trades" ADD CONSTRAINT "trades_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
