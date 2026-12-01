# Backend phase 2, batch 2D: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, which now carries phases 0 and 1 and all of phase 2 (batches 2A to 2D). It is not merged or deployed yet.
**Checked against:** the secure-store-fe working tree on `chore/prelaunch-overhaul` (uncommitted), 24 September 2026. FE paths are relative to the FE repo root.
**Background:** phase 2 of `secure-store-BE/docs/backend-go-live-plan.md` (§5.3). It follows `fe-handoff-phase-2c.md`, and nothing there changes. It answers these contract items: AUTH-02, AUTH-03, SCOPE-01…03, FEAT-02, DATA-01, API-06, API-08, and part of API-04.

## Summary

This batch finishes phase 2:

- **Money.** Fees follow the storage policy's grace days and late penalty. A withdrawal records what the client paid. Clients see where to pay.
- **The global admin.** It works across organisations: lien search and force-release in any tenant. It no longer runs an organisation's operations.
- **Banks.** They work with every organisation's warehouses.
- **Reference prices.** Tenant admins can set them, so valuations fill in.
- **Payloads.** Units and warehouse names on transaction rows, and the desk session's warehouse.

| # | Change | When |
|---|---|---|
| 1 | Reference prices screen for tenant admins | Before launch |
| 2 | Payment settings screen; show where to pay | Before launch |
| 3 | Fees: quote with the planned date, show the payment record and any late fee | Before launch |
| 4 | Deposits need a fee policy: show the two codes | Before launch |
| 5 | Global admin: lien search; hide link approve and reject | Before launch |
| 6 | Sign-in answers 401 and 403 | Check |
| 7 | Desk session: show the warehouse; drop `warehouseId` from lookup | Recommended |
| 8 | Transaction rows and the breakdown carry units and warehouse names | Recommended |
| 9 | Send the reason when rejecting a withdrawal or loan | Recommended |
| 10 | Banks see every organisation's warehouses | Check |
| 11 | Two new notification types | Recommended |
| 12 | Amounts stay numbers | Check |

The codes are in [api-error-codes.md](api-error-codes.md), with a changelog entry for this batch.

---

## 1. Reference prices · before launch

Valuations (pledge values, lien and stock values) multiply by a reference price per commodity. Until now nothing could set one, so valuations were empty (MT-01).

**Backend.** These routes are for tenant admins only; each organisation prices its own commodities.

| Route | Body | Returns |
|---|---|---|
| `GET /admin/reference-prices` | none | `{ items: [{ commodityId, name, code, unit, current }], total, unpriced }`. `current` is null for a commodity with no price. `unpriced` counts those. |
| `GET /admin/reference-prices?commodityId=` | none | `{ commodity, current, scheduled, history }` for one commodity |
| `PUT /admin/reference-prices` | `{ commodityId, pricePerUnit, unit, currency?, effectiveFrom? }` | The price |

A price is `{ id, pricePerUnit, unit, currency, effectiveFrom, source, setBy: { id, name }, createdAt }`.
- `pricePerUnit` is a decimal string, like `"450000.00"`.
- The `unit` must be the commodity's own unit. Otherwise it's 400 `PRICE_UNIT_MISMATCH`, with `expectedUnit`.
- The currency is NGN, and 2 decimal places at most.
- `effectiveFrom` is optional (`YYYY-MM-DD`), now or later: a past date is 400. Earlier prices stay, so pledges already valued keep their value.

The global admin's `GET /admin/overview` adds `collateral.unpricedLiens`. That's how many active liens the lien value leaves out because their commodity has no price.

**Change.**
- Add a reference-price screen to the tenant admin's settings: a list with the current price, plus a set-price form defaulting the unit to the commodity's.
- Show `unpriced` as a nudge.
- On the global admin dashboard, show `unpricedLiens` next to the lien value when it's above 0.

## 2. Where clients pay · before launch

**Backend** (FEAT-02). Tenant admins set where clients pay withdrawal fees, and the handling fee each withdrawal adds (it was a hard-coded ₦10,000; that's the default).

| Route | Body | Does |
|---|---|---|
| `GET /admin/payment-settings` | none | `{ handlingFee, currency, destination, warehouses: [{ id, name, code, destination, effective }] }` |
| `PUT /admin/payment-settings` | `{ handlingFee?, destination? }` | Changes the handling fee and/or the organisation's account. `destination: null` removes the account. |
| `PUT /admin/payment-settings/warehouses/:warehouseId` | a destination | Gives one warehouse its own account |
| `DELETE /admin/payment-settings/warehouses/:warehouseId` | none | Back to the organisation's account |

- **A destination** is `{ bankName, accountNumber, accountName, instructions? }`, and `accountNumber` must be 10 digits.
- **`handlingFee`** is a decimal string in the GET, and a number in the PUT.
- **In `warehouses`,** `destination` is the warehouse's own account; `effective` is what its clients see.
- **Every change** is audited, and the tenant's admins get a `PAYMENT_ACCOUNT_CHANGED` notification.

Withdrawals now carry `paymentDestination` (`{ bankName, accountNumber, accountName, instructions }`, or null when no account is set):
- on the create response, `POST /withdrawals` and `/manager/clients/:id/withdrawals`;
- on `GET /withdrawals/:id`.

**FE today.** The payment step shows the amount and the reference only, as your contract note says (`src/components/request-withdrawal/step3-payment.tsx`).

**Change.**
- Add the payment settings screen for tenant admins.
- In the payment step, show `paymentDestination` with copy buttons, and keep today's reference-only view when it's null.

## 3. Fees · before launch

**Backend** (FEE-02 and FEE-03, decisions D-5 and D-6).

**Storage fees and grace days:**
- **The fee covers storage through the planned day.** It used to cover storage to the moment of the request.
- **`POST /withdrawals/calculate` takes an optional `plannedDate`** (`YYYY-MM-DD`). Send it, so the quote matches what the withdrawal will charge; without it, the quote covers storage to now. The response's `breakdown.period.throughDate` says which.
- **`plannedDate` must be today or later**, on create, quote and edit. Otherwise 400.
- **The first `gracePeriodDays` of storage are free.** A flat rate is charged whatever the time. Billing frequency is display only.

**Payment and the late fee:**
- **Confirming payment** records the payment and locks the fee. `POST /withdrawals/:id/confirm-payment` now returns `paidAmount`, `paidAt` and `feeLockedThrough` (the end of the planned day).
- **The fee no longer changes at dispatch.** If the goods leave after `feeLockedThrough`, a **late fee** applies. It is the extra storage, worked out with the terms the client was quoted, plus the policy's `latePenaltyPct`.
- **The late fee doesn't hold up the dispatch** (decision D-17). It is recorded, and the client is told. The warehouse collects it.
- **Before payment,** editing `plannedDate` re-prices the fee; the edit response has the new `fee`. After payment, the lock stays where it was paid for.

**Response fields:**

| Response | New or changed |
|---|---|
| `POST /withdrawals` | `storageFee`, `handlingFee`, `currency`, `feeThrough`, `paymentDestination` |
| `GET /withdrawals/:id/fee-quote` | `projectedAtNow.totalFee` is the fee plus any late fee; `projectedAtNow.lateFee`; `delta` is now the late fee if dispatched now (it was "accrued since request"); `feeLockedThrough`; `policy` is the quoted terms |
| Dispatch (`POST /manager/withdrawals/:id/dispatch`) | `finalFees.paidAmount`, `finalFees.lateFee`, `finalFees.feeLockedThrough`; `totalFee` is what was paid |
| `GET /withdrawals/:id`, `GET /manager/withdrawals/:id` | `paidAmount`, `paidAt`, `feeLockedThrough`, `lateFee`, `dispatchedAt`, `rejectionReason`, and `actors`, each `{ id, name }` or null: `createdBy`, `paymentConfirmedBy`, `approvedBy`, `rejectedBy`, `dispatchedBy` |

**FE today.**
- The dispatch panel labels `delta` "accrued since request" (`src/components/withdrawal-management/withdrawal-detail-modal.tsx:166-200`).
- The fee copy shows "N-day grace, X% late penalty" (`fee-utils.ts`). That's now true.

**Change.**
- Send `plannedDate` to `/withdrawals/calculate`.
- On the dispatch panel, relabel `delta` as the late fee, for example "Late fee if dispatched now". Show the paid amount.
- Show the payment record and the actors in the withdrawal detail.

## 4. Deposits need a fee policy · before launch

**Backend** (D-5: goods must be priceable when they leave). `POST /manager/deposits` now answers as a withdrawal would when no fee policy can price the deposit:
- 400 `STORAGE_FEE_POLICY_MISSING`: no policy covers this warehouse and commodity.
- 400 `FEE_POLICY_UNIT_MISMATCH`: the policy can't price it, for example a per-bag fee on a commodity with no bag weight.

**Change.** In the deposit form, show both codes with a message such as "Storage fees aren't set up for this commodity here. Ask your tenant admin." Tenant admins must set up a fee policy before their managers take deposits.

## 5. The global admin · before launch

**Backend** (SCOPE-01…03, decision D-7).

- **Lien search.** Two new routes for global admins:
  - `GET /admin/liens` takes `search`, `status`, `financierOrgId`, `tenantId`, `page` and `limit`, and returns `{ items, total, page, limit, totalPages }`.
    - `search` matches a receipt number, the client's name, the bank's name or a lien id.
    - Each item is `{ id, status, quantity, remainingQuantity, unit, receiptNumber, commodity, warehouse: { id, name }, client: { id, name }, financierOrg: { id, name }, tenant: { id, name }, placedAt, releasedAt, createdAt }`, with quantities as decimal strings.
  - `GET /admin/liens/:id` returns one lien with its `tenant`, `warehouse`, `receipt`, parties and `forceRelease` (null if none).
- **Force-release works in any organisation.** The court order is still uploaded by the global admin (`POST /storage/upload?kind=COURT_ORDER`).
- **Bank links.**
  - `GET /admin/warehouse-links` gives a global admin every organisation's links. Each item's `warehouse` now has `tenantId` and `tenantName`.
  - Approving or rejecting a link is for the warehouse's own tenant admins: a global admin gets 403.
- **The global admin no longer runs an organisation's operations.**
  - **What answers 403:** the `/admin/*` operations (receipts, warehouses, managers, clients, reports, transactions, grading, storage fees), `/manager/*`, `/transactions`, `/dashboard/*`, and withdrawal, loan and trade decisions.
  - **The shared lists** (`/receipts`, `/withdrawals`, `/trades`) show a global admin nothing.
  - **Nothing on your side should break:** we traced the global admin's screens, and they call none of these.
  - **Notifications:** global admins no longer get a tenant's operational notifications.

**FE today.**
- `/lien-enforcement` asks for a lien UUID (`src/components/lien-enforcement/index.tsx:18, 75-80`).
- The Onboarding tab on `/financiers` shows Approve and Reject to global admins too (`src/components/financier-management/onboarding-requests-table.tsx:150, 224`; the role flag is `index.tsx:53`).

**Change.**
- Replace the UUID box with a searchable lien picker on `GET /admin/liens`, and a detail from `GET /admin/liens/:id`.
- Hide Approve and Reject for global admins. The Onboarding tab can stay, read-only, now listing every organisation's requests with the warehouse's organisation.

## 6. Sign-in answers 401 and 403 · check

**Backend** (AUTH-02).
- `POST /auth/login` answers **401** for a wrong email or password.
- It answers **403** with a code for a blocked account: `USER_INACTIVE`, `TENANT_SUSPENDED` or `ORG_OFFBOARDED`. The desk's `TENANT_SUSPENDED` is 403 too.
- Before, these were 400.
- Emails are trimmed and matched in lower case.

**FE today.**
- Sign-in branches on `code` (`ACCOUNT_BLOCKED_CODES` in `src/lib/account-status.ts`), and the 401 handler skips `/auth/*` (`src/lib/axios-config.ts:214`). Both keep working.
- One side effect: the 403 branch for `ORG_OFFBOARDED` (`src/lib/axios-config.ts:202`) now also fires on the sign-in call. It reloads the sign-in page with `?reason=offboarded`, which shows the same explanation.

**Change.** None needed. If the reload bothers you, skip `/auth/` calls in that branch.

## 7. The desk session names its warehouse · recommended

**Backend** (AUTH-03, and the `tenantId` half of API-04).
- `/users/me` now returns `tenantId`, `warehouseId` and `warehouse: { id, name, code }`. The last two are set only for a warehouse-desk session, and null for a personal sign-in. `/auth/me` returns `warehouseId` too.
- `GET /manager/clients/lookup` defaults `warehouseId` to the desk's warehouse.

**FE today.** `src/contexts/auth-context.tsx:127-128` copies `tenantId` and `warehouseId` from `/users/me`, so they no longer go blank on each refetch.

**Change.**
- Show "Signed in at <warehouse>" for desk sessions.
- Stop sending `warehouseId` to the lookup from the desk (`src/api/endpoints/wm.ts:134`).

## 8. Units and warehouse names on rows · recommended

**Backend** (API-06, API-08).
- **Transaction rows** have `warehouseName`, `unit` and `commodityId`, as well as `warehouseId`. That covers `/admin/transactions`, `/transactions`, `/manager/transactions`, and the client's `/me/transactions`.
- **The staff CSV exports** (`/transactions/export`, `/admin/transactions/export`) now include every row, not the first 200, with unit and warehouse columns. The client's export has a Warehouse column.
- **Commodity breakdown rows** (`/dashboard/commodity-breakdown`) are `{ commodityId, name, quantity, unit }`.

**Change.**
- Drop the warehouse-name lookup (`src/hooks/admin-warehouses/use-warehouse-names.ts`, used by `transaction-reports/tenant-admin/transaction-table.tsx:153` and `tenant-admin-dashboard/recent-activities.tsx:50`).
- Render units straight from the rows.

## 9. Rejections keep their reason · recommended

**Backend** (AUD-01).
- `POST /withdrawals/:id/reject` and `POST /loans/:id/reject` take `{ reason? }` (500 characters at most).
- The reason is stored, audited with the admin who rejected, and sent to the client in the notification. Before, both routes dropped it.

**Change.** Send the reason from the reject dialogs.

## 10. Banks see every organisation's warehouses · check

**Backend** (SCOPE-02).
- **Available warehouses.** `GET /financier/warehouses/available` lists the active warehouses of every active organisation, with `tenantId` and `tenantName`.
- **Onboarding** goes to that warehouse's own tenant admins for approval.
- **The bank's list.** `GET /financier/warehouses` covers every organisation; each item's `warehouse` has `tenantId` and `tenantName`.
- **After approval,** that organisation's clients see the bank in the pledge picker (`GET /me/financiers?warehouseId=`).

**Change.** Show the organisation's name next to each warehouse.

## 11. Two new notification types · recommended

- **`PAYMENT_ACCOUNT_CHANGED`** goes to tenant admins when the organisation's or a warehouse's payment account changes. `relatedEntityType` is `tenant` or `warehouse`.
- **`BANK_DETAILS_CHANGED`** goes to a client when a manager changes their bank details. `relatedEntityType` is `client`.

**Change.** Give both an icon and copy. `BANK_DETAILS_CHANGED` asks the client to contact their warehouse if they didn't ask for the change, so make it stand out.

## 12. Amounts stay numbers · check

**Backend** (DATA-01).
- **Storage and arithmetic.** Withdrawal, trade and loan amounts are now stored and worked out as exact decimals.
- **On the wire,** their quantities and money still come as **numbers**, as before, because some screens add them up (for example `wm-transaction-detail-modal.tsx:276`). Moving them to decimal strings is API-03, which we'll agree with you separately.
- **The new routes use decimal strings:** liens, reference prices and payment settings. So do the pledge and lien fields that already did.

---

## Checked, no change needed

- **Response shapes.** Nothing was removed or renamed; the new fields are listed above.
- **Global admin screens.** `/dashboard`, `/institutions`, `/network-warehouses`, `/financiers`, `/lien-enforcement` and `/system-activities` only call routes that still admit global admins, apart from the link approve and reject buttons (§5).
