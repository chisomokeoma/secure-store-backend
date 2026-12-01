-- FEAT-02: where clients pay for a withdrawal, per tenant, with an optional
-- account per warehouse. DATA-01: the withdrawal handling fee becomes a
-- tenant setting; 10,000 is the amount that was hard-coded.
ALTER TABLE "tenants" ADD COLUMN "withdrawal_handling_fee" DECIMAL(18,2) NOT NULL DEFAULT 10000,
ADD COLUMN "payment_bank_name" TEXT,
ADD COLUMN "payment_account_number" TEXT,
ADD COLUMN "payment_account_name" TEXT,
ADD COLUMN "payment_instructions" TEXT;

ALTER TABLE "warehouses" ADD COLUMN "payment_bank_name" TEXT,
ADD COLUMN "payment_account_number" TEXT,
ADD COLUMN "payment_account_name" TEXT,
ADD COLUMN "payment_instructions" TEXT;
