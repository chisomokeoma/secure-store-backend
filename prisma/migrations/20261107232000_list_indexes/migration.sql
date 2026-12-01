-- Phase 3, batch 3D: indexes for the busiest lists and lookups (B-21, R-40).
-- Plain CREATE INDEX locks writes to the table while it builds, which is
-- quick on launch-size tables. On a large table, build each one first with
-- CREATE INDEX CONCURRENTLY outside a transaction, then mark this migration
-- applied (prisma migrate resolve --applied).

-- CreateIndex
CREATE INDEX "activity_logs_tenant_id_created_at_idx" ON "activity_logs"("tenant_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "client_profiles_tenant_id_national_id_idx" ON "client_profiles"("tenant_id", "national_id");

-- CreateIndex
CREATE INDEX "client_profiles_tenant_id_id_number_idx" ON "client_profiles"("tenant_id", "id_number");

-- CreateIndex
CREATE INDEX "pledges_financier_org_id_status_created_at_idx" ON "pledges"("financier_org_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "receipts_tenant_id_created_at_idx" ON "receipts"("tenant_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "release_requests_financier_org_id_status_created_at_idx" ON "release_requests"("financier_org_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "trades_tenant_id_created_at_idx" ON "trades"("tenant_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "withdrawals_tenant_id_created_at_idx" ON "withdrawals"("tenant_id", "created_at" DESC);

