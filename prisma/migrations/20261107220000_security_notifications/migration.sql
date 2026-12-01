-- Phase 3, batch 3B: security notices (B-15).

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'PASSWORD_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'TRANSACTION_PIN_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'TRANSACTION_PIN_LOCKED';
ALTER TYPE "NotificationType" ADD VALUE 'TWO_FACTOR_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'CONTACT_EMAIL_CHANGED';

