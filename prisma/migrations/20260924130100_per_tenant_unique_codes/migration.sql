-- FLOW-01: client codes, commodity names and codes, and warehouse codes are
-- chosen per organisation, so they are unique per tenant rather than across
-- the whole platform. (Every tenant numbers its first client CLT-<year>-0001,
-- and every tenant may name a commodity "Maize".)

-- DropIndex
DROP INDEX "client_profiles_client_code_key";

-- DropIndex
DROP INDEX "commodities_code_key";

-- DropIndex
DROP INDEX "commodities_name_key";

-- DropIndex
DROP INDEX "warehouses_code_key";

-- CreateIndex
CREATE UNIQUE INDEX "client_profiles_tenant_id_client_code_key" ON "client_profiles"("tenant_id", "client_code");

-- CreateIndex
CREATE UNIQUE INDEX "commodities_tenant_id_name_key" ON "commodities"("tenant_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "commodities_tenant_id_code_key" ON "commodities"("tenant_id", "code");

-- CreateIndex
CREATE UNIQUE INDEX "warehouses_tenant_id_code_key" ON "warehouses"("tenant_id", "code");
