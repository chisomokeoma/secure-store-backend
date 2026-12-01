-- ─────────────────────────────────────────────────────────────────────────
-- Force every warehouse desk password to be changed at its next sign-in.
-- ─────────────────────────────────────────────────────────────────────────
--
-- Before this release several API responses included each warehouse's
-- shared desk password hash (docs/backend-go-live-plan.md, EXP-01). Any
-- environment that ran that code must treat those passwords as exposed.
-- The desk sign-in flow already handles mustChangePassword: the next
-- manager to sign in is asked for a new password before anything else.
--
-- Data only; no schema change. On a fresh database this updates nothing.

UPDATE "warehouses"
SET "must_change_password" = true
WHERE "password_hash" IS NOT NULL;
