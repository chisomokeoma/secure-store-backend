-- FLOW-06: marketplace listings expire (decision D-9).
ALTER TABLE "trades" ADD COLUMN "expires_at" TIMESTAMP(3);
CREATE INDEX "trades_status_expires_at_idx" ON "trades"("status", "expires_at");
