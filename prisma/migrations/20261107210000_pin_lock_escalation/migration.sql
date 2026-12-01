-- Phase 3, batch 3B: PIN locks that last longer each time (B-9).

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "pin_lock_count" INTEGER NOT NULL DEFAULT 0;

