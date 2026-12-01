# Backend phase 2, batch 2B: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, which now carries phases 0 and 1 and batches 2A and 2B of phase 2. It is not merged or deployed yet.
**Checked against:** the secure-store-fe working tree on `chore/prelaunch-overhaul` (uncommitted), 24 September 2026. FE paths are relative to the FE repo root.
**Background:** phase 2 of `secure-store-BE/docs/backend-go-live-plan.md` (§5.3). It follows `fe-handoff-phase-2.md` (batch 2A), and nothing there changes.

## Summary

This batch tightens who can do what, and who sees what:

- **The warehouse desk asks each manager for their own PIN.** Picking your name is no longer enough.
- **A depositor confirms everything a manager does for them.** Every on-behalf withdrawal, trade or loan needs a one-time code sent to the depositor, even with 2FA off.
- **Codes are tied to the request, and spent once.** A code requested for one receipt, pledge or release request works only for that one, and only once.
- **Five wrong PINs lock the PIN for 15 minutes.** This applies everywhere a PIN is asked for.
- **Managers see only their own warehouses.** The same rule now covers the shared screens as well as `/manager`.
- **A trade gives the buyer a receipt of their own.**

| # | Change | Why | When |
|---|---|---|---|
| 1 | Desk: ask for the manager's PIN after they pick their name | The select step now needs `pin` | Before launch |
| 2 | On-behalf withdrawals, trades and loans: always show the code step, and send the receipt with the code request | Always required now; the request needs `resourceId` | Before launch |
| 3 | On-behalf "confirm payment": remove the code step | Never checked; the depositor now confirms at creation | Before launch |
| 4 | Handle `PIN_LOCKED` (429), and `attemptsRemaining` on `PIN_INCORRECT` | New lockout | Before launch |
| 5 | Bank staff list: tenant admins get no email or phone | EXP-05 | Before launch |
| 6 | Keep a typed code after an error that isn't about the code | Codes now survive failed requests | Recommended |
| 7 | Send the receipt with the client's own code request | Ties the code to it | Recommended |
| 8 | Trades, manager scope, suspension, bank figures | Behaviour changes | Check |

The codes are in [api-error-codes.md](api-error-codes.md), with a changelog entry for this batch.

---

## 1. The desk asks for the manager's PIN · before launch

**What changed in the backend.** `POST /auth/warehouse-login/select-manager` now takes `{ selectToken, managerId, pin }`. The PIN is the manager's own transaction PIN, the one they set in Settings. It was decision D-12. Without the right PIN, no session:

| Code | Status | Show |
|---|---|---|
| `PIN_REQUIRED` | 400 | Ask for the PIN |
| `PIN_FORMAT_INVALID` | 400 | 4 digits |
| `PIN_NOT_SET` | 400 | "Set your PIN first: sign in with your own account and set it in Settings." The desk can't set it. |
| `PIN_INCORRECT` | 403 | Wrong PIN, with `attemptsRemaining` |
| `PIN_LOCKED` | 429 | Locked for 15 minutes; `retryAfterSeconds` says how long |
| `TENANT_SUSPENDED` | 400 | The organisation is suspended (§8) |

**What the FE does today.** `src/components/auth/warehouse-sign-in/warehouse-sign-in.tsx:179-200` sends only `selectToken` and `managerId`. Its `isUnauthorized` branch sends the user back to the credential step. The PIN errors are 400, 403 or 429, so they stay on the picker.

**Change.**
- After a manager picks their name, show a 4-digit PIN field, then call select-manager with `pin`.
- Show the errors above inline.

**Also, before launch.** Every manager must set a PIN, by signing in with their own account and using Settings. Until they do, they can't use the desk.

**The forced desk password change** (`/auth/warehouse-login/change-password`) accepts its `changeToken` once. A second call with the same token answers 401: sign in again.

## 2. On-behalf actions always need the depositor's code · before launch

**What changed in the backend** (AZ-08, decision D-2).
- **Always required.** A withdrawal, trade or loan a manager files for a client (`/manager/clients/:id/withdrawals`, `…/trades`, `…/loans`) now needs the client's one-time code, even when the client has 2FA off. Without one: 400 `OTP_REQUIRED`.
- **Tied to one receipt.** `POST /manager/clients/:id/transactions/request-otp` now takes `{ purpose, resourceId }`:
  - `purpose` must be `WITHDRAWAL`, `TRADE` or `LOAN`; anything else is 400.
  - `resourceId` is required: the id of the receipt the manager is acting on.
  - The code works only for that receipt. Used for another one, it's 400 `OTP_EXPIRED`.
- **The email says what it approves.** The code always goes to the client, for example: "It approves a withdrawal from your receipt WR-2026-… (Maize) at Kano Warehouse, requested by warehouse manager Ada Obi. Only share it if you agreed to this."

**What the FE does today.**
- The gate shows only when the client has 2FA on. `enabled={targetTwoFactorEnabled}` in `src/components/request-withdrawal/step2-withdrawal-summary.tsx:426-431` and `src/components/trade-commodity/step2-review-confirm.tsx:162-166`.
- The gate requests the code with `{ purpose }` only (`src/components/shared/transaction-auth-gate.tsx:106-114`).

**Change.**
- In `wm-on-behalf` mode, always enable the gate for withdrawals and trades (and loans, if you keep the on-behalf loan call at `src/api/endpoints/wm.ts:251`).
- Pass the selected receipt's id to the gate, and send it as `resourceId` with the code request.
- Update the gate's helper text. The code now always goes to the client, even with 2FA off.

## 3. On-behalf "confirm payment": remove the code step · before launch

The backend never checked the code collected at on-behalf payment confirmation, and it doesn't now. The client confirms at creation instead (§2). Remove the gate from `src/components/request-withdrawal/step3-payment.tsx` (lines 52-57 and 243-251), and call confirm-payment without a code.

## 4. PIN lockout · before launch

**What changed in the backend.** Five wrong PINs in a row lock the PIN for 15 minutes. This covers the desk, withdrawals, trades and pledges with 2FA on, and changing the PIN.
- `PIN_INCORRECT` (403) now carries `attemptsRemaining`.
- The fifth wrong PIN, and any PIN while locked, answers **429** `PIN_LOCKED` with `retryAfterSeconds`. The right PIN is refused too until the lock ends.

**What the FE does today.** `SEC_ERR` in `src/api/types/security.ts:88-115` has no `PIN_LOCKED`, and nothing in the FE handles 429.

**Change.**
- Add `PIN_LOCKED` to `SEC_ERR`.
- Map it in `mapErrorToCopy` (`transaction-auth-gate.tsx`, around line 280), for example "Too many wrong PINs. Try again in 12 minutes."
- Show `attemptsRemaining` with `PIN_INCORRECT`, as you already do for `OTP_INVALID`.
- Handle it on the desk (§1) and in the change-PIN form too.

## 5. Bank staff list for tenant admins · before launch

`GET /admin/financiers/:id/users` now gives tenant admins each user's name, photo and status only. The `email`, `contactEmail` and `phoneNumber` fields are left out. Global admins still get everything. This was decision D-7.

`src/components/financier-management/financier-team-modal.tsx:157` renders `{u.contactEmail ?? u.email}`. Hide that line when both are missing.

## 6. Keep the code after other errors · recommended

A request refused for a reason other than the code no longer uses the code up. Examples: not enough available quantity, or a withdrawal already pending. Keep the typed code in the field, so the user can correct the request and submit again. Clear it only for `OTP_INVALID`, `OTP_EXPIRED` or `OTP_EXHAUSTED`.

## 7. Tie the client's own codes to the receipt · recommended

`POST /me/transactions/request-otp` now accepts an optional `resourceId`. For `WITHDRAWAL`, `TRADE` and `LOAN`, send the receipt's id; the code then works for that receipt only. Without it, the code works as before.

**Pledges.** Pledge creation now enforces the PIN and a `LOAN` code when the client has 2FA on. The FE already sends them (`src/components/pledge-financing/new-pledge-form.tsx:185-195` and `receipt-management/pledge-modal.tsx`), so only the optional `resourceId` is new.

## 8. Check: behaviour changes

**Trades** (EXP-06, decision D-9). When a trade settles, the seller's receipt closes as `TRADED_OUT`; it shows in the closed tab. The buyer gets a new receipt with its own number, and the trade record still points at the seller's receipt.
- `GET /me/transactions/TRADE/:id`: `receiptLineage` is the viewer's own receipt (the seller's sold lot, or the buyer's new receipt), and `ledgerTrail` shows only their side.
- A bought lot doesn't count as a deposit in the buyer's statistics.

**Managers see only their warehouses** (AZ-04, decision D-1).
- **Where:** `/receipts`, `/withdrawals`, `/trades`, `/loans/:id` and `/dashboard/commodity-breakdown`, `activity-trend` and `recent-activities`.
- **What they get:** a warehouse manager now gets only their assigned warehouses' records, as `/manager` already did. Anything else answers 404, and a manager with no assignment sees nothing.
- **Unchanged for others:** tenant admins still see the whole organisation, and clients their own records.

**A suspended organisation** (AZ-06).
- **The desk refuses sign-in** at every step with `TENANT_SUSPENDED`.
- **A user who is both a client and staff** there signs in with `CLIENT` only. `/users/me` and `/auth/me` list only the roles the session can use, so the persona switcher won't offer the staff roles.

**Banks.**
- `/financier/warehouses` gives `totalStockValue`, `lienedValue` and `clientCount` only for ACTIVE links. They're `null` for pending, rejected or offboarded ones (EXP-04); the FE already handles `null`.
- `POST /financier/otp/request` now reports `expiresIn: 600`, the real lifetime (it said 300). The code works only for the `resourceId` it was requested for: the pledge being accepted, or the release request being approved. The FE already sends the right id (`src/components/loan-request/pledge-review-drawer.tsx:69`).

---

## Checked, no change needed

- **Response shapes** are unchanged, apart from the fields noted in §5 and §8.
- **Client self-service with 2FA off** still needs no PIN or code.
- **Codes requested without `resourceId`** from the client's own screens keep working.
