-- FEAT-02 and AUD-01: tell tenant admins when the account clients pay into
-- changes, and a client when their own bank details change.
ALTER TYPE "NotificationType" ADD VALUE 'PAYMENT_ACCOUNT_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'BANK_DETAILS_CHANGED';
