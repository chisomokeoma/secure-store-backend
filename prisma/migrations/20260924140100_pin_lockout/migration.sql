-- AZ-05: lock the PIN after repeated wrong entries (desk sign-in and step-up).
ALTER TABLE "users" ADD COLUMN "pin_failed_attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "users" ADD COLUMN "pin_locked_until" TIMESTAMP(3);
