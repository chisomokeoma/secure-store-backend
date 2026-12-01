-- DATA-01: money and quantities on withdrawals, trades and loans were
-- floating point. Quantities keep 3 places and money 2, like receipts;
-- existing values round to that.
ALTER TABLE "withdrawals" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(18,3),
ALTER COLUMN "storage_fee" SET DATA TYPE DECIMAL(18,2),
ALTER COLUMN "handling_fee" SET DATA TYPE DECIMAL(18,2),
ALTER COLUMN "total_fee" SET DATA TYPE DECIMAL(18,2);

ALTER TABLE "trades" ALTER COLUMN "quantity" SET DATA TYPE DECIMAL(18,3),
ALTER COLUMN "price_per_unit" SET DATA TYPE DECIMAL(18,2),
ALTER COLUMN "total_price" SET DATA TYPE DECIMAL(18,2);

ALTER TABLE "loans" ALTER COLUMN "amount" SET DATA TYPE DECIMAL(18,2),
ALTER COLUMN "interest_rate" SET DATA TYPE DECIMAL(9,4),
ALTER COLUMN "total_interest" SET DATA TYPE DECIMAL(18,2),
ALTER COLUMN "monthly_payment" SET DATA TYPE DECIMAL(18,2);
