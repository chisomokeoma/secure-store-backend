# Backend phase 2, batch 2C: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, which now carries phases 0 and 1 and batches 2A to 2C of phase 2. It is not merged or deployed yet.
**Checked against:** the secure-store-fe working tree on `chore/prelaunch-overhaul` (uncommitted), 24 September 2026. FE paths are relative to the FE repo root.
**Background:** phase 2 of `secure-store-BE/docs/backend-go-live-plan.md` (§5.3). It follows `fe-handoff-phase-2b.md`. One item there changes: a suspended bank can now do more (§5 below).

## Summary

This batch fixes flows that didn't work end to end:

- **Withdrawal cancel.** Clients and managers can now cancel a withdrawal that hasn't been paid.
- **Collateral from any receipt.** "Request release" and "Pledge" now work from the receipt the user opened.
- **Stock figures.** Pledged and liened goods now count as stock.
- **The marketplace.** Listings, a price set by the seller, delisting, and listing expiry.
- **Suspended banks.** A suspended bank can still release goods.
- **Admin recovery.** Global admins can add or recover a tenant admin.
- **Client export.** The export now works for clients.
- **Storage fees.** Fees work for every unit, and a missing policy returns a clear code.
- **Edit forms.** Edits either apply everything they show, or refuse the field clearly.

| # | Change | When |
|---|---|---|
| 1 | Cancel a pending withdrawal with the new route | Before launch |
| 2 | Pledge only from an active receipt; show the new codes | Before launch |
| 3 | Marketplace: a price when listing, delist for the seller, show expiry | Before launch |
| 4 | Suspended bank: stop treating the suspension as a full lockout | Before launch |
| 5 | Client export: use the new route | Before launch |
| 6 | New admin tools: add a tenant admin, send a reset link, fix a contact email | Before launch |
| 7 | Show the storage-fee codes | Before launch |
| 8 | Transactions: pledges and release requests are rows now | Before launch |
| 9 | Client edit: documents and directors merge by id | When you add document editing |
| 10 | Bigger stock numbers, and a few new fields | Check |

The codes are in [api-error-codes.md](api-error-codes.md), with a changelog entry for this batch.

---

## 1. Cancel a pending withdrawal · before launch

**Backend.** `POST /withdrawals/:id/cancel`, body `{ reason? }`.
- **Who:** the withdrawal's client, a tenant admin, or a manager assigned to the receipt's warehouse. Anyone else gets 403.
- **When:** only before payment is confirmed. After that it's 409 `WITHDRAWAL_NOT_PENDING_PAYMENT`; a tenant admin rejects it instead.
- **Result:** the withdrawal closes as `REJECTED` with your reason, like an expired one, and the receipt is unchanged.

**FE today.** `src/hooks/withdrawals/use-cancel-pending-withdrawal.ts:31` calls the admin-only reject route, so clients and managers get 403.

**Change.** Call `POST /withdrawals/:id/cancel` with `{ reason }`.

## 2. Collateral from any receipt · before launch

**Backend.**
- `GET /me/receipts/:id/encumbrance` now works from any receipt of the lot: the liened one, the free remainder, or the original. Liens and pending pledges are found, so "Request release" lists them.
- Receipt detail now returns `warehouseId` and `commodityId`. The financier picker at `receipt-detail-modal.tsx:638` already reads `data?.warehouseId`, so "Pledge to financier" loads its list now.
- **A pledge must come from an ACTIVE, approved receipt:**
  - A receipt that is held, pending approval or closed returns 400 `RECEIPT_NOT_PLEDGEABLE`.
  - More than that receipt holds returns 400 `INSUFFICIENT_AVAILABLE_VOLUME`, with `available` set to the receipt's own quantity. That is not the whole lot's available figure.

**Change.**
- Offer "Pledge" only on ACTIVE receipts.
- Cap the pledge quantity at the receipt's own quantity.
- Show both codes.

## 3. The marketplace · before launch

**Backend** (decision D-9).
- **`GET /trades/listings`** now exists. Before, it returned 404.
  - It returns every open listing in the organisation: `{ id, reference, receiptNumber, commodityName, unit, warehouse, quantity, pricePerUnit, totalPrice, seller: { id, firstName, lastName }, status, expiresAt, createdAt }`.
  - Your `isMine` check works on `seller.id`.
- **`POST /trades` needs `pricePerUnit`**: positive, at most 2 decimals. Without it, 400. `totalPrice` is `quantity × pricePerUnit`.
- **The seller can delist** with `POST /trades/:id/cancel`. Only their own listings; another client gets 404. Admins can still cancel any listing.
- **Listings lapse after 14 days** (`expiresAt`). A lapsed listing can't be bought (409 `TRADE_NOT_LISTED`), and a background job takes it down and frees the receipt.

**FE today.**
- `CreateTradePayload` (`src/api/types/trades.ts:30`) has no price.
- `marketplace-listings.tsx` shows cancel to admins only.

**Change.**
- Add a price field to the trade form.
- Show "Delist" on the seller's own listings.
- Show `expiresAt`.

## 4. A suspended bank can still release goods · before launch

**Backend** (decision D-3). This changes what batch 2A's §4 said.
- **A suspended bank can still:**
  - read its dashboard, liens, pledges, release requests, warehouses and settings;
  - reject pledges;
  - approve or reject release requests, including requesting the `RELEASE_APPROVE` code.
- **Still blocked, with `FINANCIER_ORG_SUSPENDED`:** accepting pledges (and their `PLEDGE_ACCEPT` code), onboarding or offboarding warehouses, and changing settings.

**Change.** If you added a full-page "suspended" state in batch 2A, turn it into a banner. The bank must still reach its release requests.

## 5. Client export · before launch

**Backend.** `GET /me/transactions/export`, with the same filters as the list (`type`, `from`, `to`, `search`).
- It returns a real `text/csv` file of every matching transaction, not one page.
- Text cells that a spreadsheet would run as a formula start with an apostrophe.
- The admin's `/transactions/export?format=csv` is also a real file now, instead of CSV text inside JSON.

**FE today.** `src/components/transaction-reports/txn-reports-setup.tsx:42-62` calls the admin-only `/transactions/export` from the client page.

**Change.** Call `/me/transactions/export` from the client page. Keep `responseType: "blob"`.

## 6. New admin tools · before launch

These are for global admins only, and each is written to the activity log.

| Route | Body | Returns |
|---|---|---|
| `POST /admin/tenants/:id/admins` | `{ firstName, lastName, email }` | `{ user, credentials: { email, temporaryPassword } }`, shown once, like tenant creation. The welcome email goes to `email`. |
| `POST /admin/users/:id/password-reset` | none | `{ sentTo }` (masked). The user gets the standard reset link. A disabled account gets 400 `USER_INACTIVE`: enable it first. |
| `PATCH /admin/users/:id/contact-email` | `{ contactEmail }` | The user. The sign-in email is unchanged. |

**Change.** Add these to the organisation (institution) screens. They are how an organisation recovers when its only admin leaves or its first admin's email was wrong.

## 7. Storage-fee codes · before launch

- **`STORAGE_FEE_POLICY_MISSING` (400).** No storage fee policy covers this warehouse and commodity, so withdrawals are blocked. Tell the client to contact the organisation, and tell a tenant admin to set up a policy.
- **`FEE_POLICY_UNIT_MISMATCH` (400).** The fee type can't price the commodity. For example, a per-tonne fee on a commodity counted in units, or a missing bag weight or density. It comes back from withdrawal quotes, and from creating a policy for one commodity. The message says what's missing. Show it on the fee policy form.

## 8. Transactions: pledges and release requests · before launch

**Backend.**
- **New row types.** `/me/transactions` now has `PLEDGE` rows (pledges to banks) and `RELEASE` rows (release requests). `type=PLEDGE` returns pledges; the legacy loans are `type=LOAN`.
- **Detail.** `GET /me/transactions/PLEDGE/:id` and `/RELEASE/:id` return the record.
- **Stats.** `/me/transactions/stats` gives `pledges` as a count of pledges, and adds a separate `loans` count.

**Change.**
- Add the `RELEASE` type to the filters and badges.
- Check that the "Pledges" tab expects pledge rows, not loans.

## 9. Client edit: documents and directors merge by id · when you add document editing

**Backend.** `PATCH /manager/clients/:id` takes `documents` and `directors` as changes, not as the whole list:
- **An entry with `id`** updates that row, sending only the fields that change. `{ id, remove: true }` deletes it, and removing a director also removes its documents.
- **An entry without `id`** is new:
  - a document needs `type`, `scope` and `url`;
  - a director needs `firstName` and `lastName`.
- **Anything not mentioned stays.** An unknown `id` returns 400.
- **Director-scoped documents** name their director in `directorRef`: the `id` of an existing director, or the `ref` of a new one in the same request.

The FE stopped sending documents and directors on edit, so nothing is lost today. With this, you can offer "add a document" and "remove a document" on the edit screen. Client detail already returns every document's and director's `id`.

Manager edit now refuses `warehouseIds` with 400, rather than dropping them. The FE no longer sends them.

## 10. Check: bigger stock numbers, and new fields

Stock now counts everything in the warehouse, held or not: pledged, liened, and held for a withdrawal, trade or loan. These numbers can go up:
- the client dashboard's commodity breakdown;
- the tenant admin summary and the stock report;
- the manager dashboard's volumes and utilisation.

Also:
- **The client's "Pledged"** now counts pledges and liens; before, it counted only legacy loans.
- **The manager's commodity detail** (`summary`) has `total` (everything in the warehouse), plus new `available` and `pledged` fields.

---

## Checked, no change needed

- **Response shapes** are unchanged, apart from the fields listed above.
- **Warehouse edit.** Taking managers or commodities off a warehouse is still FE-21, using the existing remove routes.
