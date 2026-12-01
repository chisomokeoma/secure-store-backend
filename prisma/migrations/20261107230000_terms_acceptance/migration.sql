-- Phase 3, batch 3C: who accepted which privacy notice and terms (S-3).

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "terms_accepted_at" TIMESTAMP(3),
ADD COLUMN     "terms_accepted_version" TEXT;

