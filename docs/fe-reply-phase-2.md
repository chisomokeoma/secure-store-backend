# Backend reply: your phase 2 notes

**For:** secure-store-fe engineers.
**Replies to:** `secure-store-fe/docs/backend-reply-phase-2.md` (25 September 2026).
**Backend:** branch `fix/phase-0-containment`, uncommitted. It is not merged or deployed yet.

## Summary

Thanks for the thorough pass. All six asks are answered, and one of them needs a change on your side before launch (§5).

| Ask | Answer | Your side |
|---|---|---|
| A. Say when an admin can't approve | Done: `selfApprovalBlocked` on the tenant admin's receipt rows | Optional |
| B. `FINANCIER_ORG_SUSPENDED` row | Fixed in `api-error-codes.md` | None |
| C. Reference prices | Done: `next` on the list, a same-day tie-break, cancelling a scheduled price, `PRICE_DATE_IN_PAST` | Recommended |
| D. A code for failed grading | Done: `DEPOSIT_FAILS_GRADING` with `failingParameters` | Recommended |
| E. Trades and on-behalf codes | Done. The depositor's code now names, and is tied to, the quantity or price | **Before launch**, for the code request |
| F. A test environment | A seed script for it; there's no hosted environment until phase 3 | Run it, or ask us to |

The codes are in [api-error-codes.md](api-error-codes.md), with a changelog entry dated 25 September.

---

## 1. Ask A: say up front when an admin can't approve

**Backend.** Every tenant-admin receipt row now has `selfApprovalBlocked`: `GET /admin/receipts`, `GET /admin/receipts/pending-approvals` and `GET /admin/receipts/:id`. It is true when the approve route would answer 403 `SELF_APPROVAL_NOT_ALLOWED` for the signed-in admin, because they:
- recorded this deposit, or
- confirmed the payment of the withdrawal holding this receipt (the row's `request`).

The flag is for the caller, so two admins see different values for the same row. The approve routes still check.

**Your side.** Optional: disable Approve when it's true, and keep the 403 handling you have.

## 2. Ask B: the `FINANCIER_ORG_SUSPENDED` row

Fixed. The row now says what a suspended bank can't do since 2C: accept pledges (or request their `PLEDGE_ACCEPT` code), onboard or offboard warehouses, or change its settings. Everything else still works.

## 3. Ask C: reference prices

**Backend.**
- **Next scheduled price.** Each item in `GET /admin/reference-prices` has `next` beside `current`: the next price to take effect, or null. A commodity with only a future price has `current: null` and a `next`. `unpriced` still counts the commodities with no current price.
- **Same-day prices.** Of two prices starting at the same moment (two set for the same day), the one set later applies, everywhere a price is used: valuations, lien and stock values, the client's `/me/receipts/:id/valuation`. `next` and the detail's `current` follow the same rule.
- **Cancelling a scheduled price.** `DELETE /admin/reference-prices/:id` removes a price that hasn't started yet, and is audited. A price already in effect answers 409 `PRICE_ALREADY_EFFECTIVE`: it stays in the history, so set a new price instead.
- **Past dates.** A past `effectiveFrom` answers 400 `PRICE_DATE_IN_PAST`.
- **Detail order.** In `GET /admin/reference-prices?commodityId=`, `scheduled` is now soonest first; `history` is newest first, as before.

**Your side.** Show `next` in the list, add a cancel action on scheduled prices, and give the two codes copy.

## 4. Ask D: a code for failed grading

**Backend.** A deposit (`POST /manager/deposits`) or a deposit edit (the manager's `PATCH /manager/deposits/:receiptId`, the admin's `PATCH /admin/receipts/:id/deposit-edit`) whose measurements fail grading answers 400 `DEPOSIT_FAILS_GRADING`. `failingParameters` lists the failing parameters by name, for example `["Moisture", "Foreign matter"]`.

**Your side.** Read `failingParameters` instead of parsing the message.

## 5. Ask E: trades, and on-behalf codes · before launch

**The depositor's code names, and is tied to, the terms.** `POST /manager/clients/:id/transactions/request-otp` now needs the terms of the action with the receipt:

| `purpose` | Also send | The email says, for example |
|---|---|---|
| `WITHDRAWAL` | `quantity` (at most 3 decimal places) | "a withdrawal of 2 tonnes from your receipt WR-… (Maize) at Kano Central, requested by warehouse manager Musa Ibrahim" |
| `TRADE` | `pricePerUnit` (at most 2 decimal places) | "listing your receipt WR-… (Maize) at Kano Central for trade at ₦450,000.00 per tonne, ₦9,000,000.00 for all 20 tonnes, …" |
| `LOAN` | `amount` | "a loan of ₦500,000.00 against …" (you removed the on-behalf loan call, so this is only for completeness) |

- Without the field it answers 400.
- **The code works only for those terms.** Creating with another quantity or price answers 400 `OTP_EXPIRED`, as a code for another receipt already does. Ask for a new code if the manager changes them.
- **The client's own codes are unchanged.** `POST /me/transactions/request-otp` still takes an optional `resourceId`, the receipt.

**Your side (before launch).** Send `quantity` for a withdrawal and `pricePerUnit` for a trade with the code request. Until you do, on-behalf withdrawals and trades can't get a code.

**Trade and receipt codes.**
- **`TRADE_NOT_LISTED`.** Cancelling or settling a trade that isn't listed now answers 409 `TRADE_NOT_LISTED`. It was a 400 with no code.
- **`RECEIPT_NOT_ACTIVE`.** Using a receipt that isn't active and approved any more (held, closed or awaiting approval) answers 409 `RECEIPT_NOT_ACTIVE`, with no receipt id in the message. That covers listing it, withdrawing from it, and confirming a withdrawal's payment after the receipt changed. Before, these were 409s without a code.

**Expiry and unit.** `POST /trades`, `POST /manager/clients/:id/trades` and `GET /trades/:id` now return `expiresAt` and `unit`. The listing period is 14 days (`TRADE_LISTING_TTL_DAYS`); we'll tell you before changing it. Each listing's `expiresAt` is authoritative.

**Contact emails.** `GET /admin/tenants/:id/managers` (global admins only) now returns `contactEmail` for each person.

## 6. Ask F: a test environment

There's no hosted environment yet: that's phase 3 of our plan. Until then, `npm run seed:fe-review` (`prisma/seed.fe-review.ts`) builds everything you listed into a fresh database:

| You asked for | In the seed |
|---|---|
| An offboarded bank and a suspended bank | `bank-offboarded` (sign-in answers `ORG_OFFBOARDED`) and `bank-suspended`, plus `bank-harvest`, which is active and onboarded at Kano, with a pending request for Lagos |
| A user who is both manager and tenant admin | `admin-manager`. A pending deposit they recorded shows `selfApprovalBlocked` for them, and a second one doesn't |
| A manager with a PIN and one without | At the Kano desk: `manager-pin` (PIN 2468) and `manager-nopin` (`PIN_NOT_SET`) |
| A warehouse with its own payment account, and one using the organisation's | Kano Central and Lagos Port |
| A commodity with no reference price, and one with a scheduled price | Sorghum, and Soybean (in 7 days). Maize has a current price |
| A warehouse and commodity with no fee policy | Everything at Lagos Port. A withdrawal quote there answers `STORAGE_FEE_POLICY_MISSING` |

It also creates a tenant admin (`admin`), two clients with receipts at both warehouses, and a desk sign-in at Kano (`desk-kano@…`).

**How to run it, on a throwaway or test database only:**

```
DATABASE_URL=<the database> FE_REVIEW_TARGET=<host>/<database> \
FE_REVIEW_PASSWORD='<at least 10 characters>' FE_REVIEW_INBOX=<your team inbox> \
  npm run seed:fe-review
```

- **One password** (`FE_REVIEW_PASSWORD`) signs every seeded account in. Codes and emails go to plus-addresses of `FE_REVIEW_INBOX`, so you can read the depositor's codes.
- **`FE_REVIEW_TARGET` must name the database `DATABASE_URL` points at,** so it can't land on the wrong one. The script also refuses to run with `NODE_ENV=production`, and runs once per database.

We ran it on a local database and walked each case through the built app. If you'd rather we host it once staging exists, say so and we'll seed it there.

---

## Your notes we checked

- **Extra fields are part of the contract.** Agreed, and `api-error-codes.md` now says so. Checking every place that returns those codes found one gap, now fixed: `QUANTITY_EXCEEDS_LIEN` at a bank's release approval had no `lienId` or `available`. It has both now, as at creation.
- **"Edit commodity" and density.** `PATCH /admin/grading/commodities/:id` accepts both `standardBagWeightKg` and `standardDensityKgPerLitre`, so your new fields reach the database.
- **The admin export.** Your `type`, `warehouseId`, `from` and `to` are exactly the filters `/admin/transactions/export` takes.
- **The trade form's reference price** comes from `/me/receipts/:id/valuation`, which follows the same-day rule in §3.
- **Skipping `/auth/` in the offboarded redirect** is right: sign-in answers `ORG_OFFBOARDED` itself.
- **One fix you didn't need to ask for.** On our branch, `GET /admin/receipts/:id` had started returning its embedded `withdrawals` and `loans` amounts as strings (a side effect of storing them as decimals). They're numbers again, like every other withdrawal and loan amount.
