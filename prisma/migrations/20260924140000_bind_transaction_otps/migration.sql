-- AZ-09: a code can be tied to the one request it approves.
ALTER TABLE "transaction_otps" ADD COLUMN "resource_id" TEXT;
