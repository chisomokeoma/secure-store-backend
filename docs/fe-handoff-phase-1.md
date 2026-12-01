# Backend phase 1: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, which now carries phases 0 and 1. It is not merged or deployed yet.
**Checked against:** the secure-store-fe working tree on `chore/prelaunch-overhaul` (uncommitted), 24 September 2026. FE paths are relative to the FE repo root.
**Background:** phase 1 of `secure-store-BE/docs/backend-go-live-plan.md`. It follows `fe-handoff-phase-0.md`, and nothing there changes.

## Summary

Phase 1 makes every change to goods atomic: pledges, liens, releases, withdrawals, trades and loans. Before, a request could be half-applied, so that two people acting at once could leave a status that disagreed with the goods. Now each step either happens completely or not at all. Most of this is invisible to the frontend. What you will notice:

- **Quantities are checked more strictly.** At most 3 decimal places, and whole numbers for bags and units.
- **Release requests are limited.** One line per lien, and at most 20 lines.
- **Conflicts carry a code.** When two people act on the same record at once, the one who loses gets a 409 with a code instead of a half-applied change.
- **Offboarding rejects pending pledges.** When a bank leaves a warehouse, or is offboarded, its pending pledges are rejected immediately.
- **Codes are unique per organisation.** Client codes, commodity names and codes, and warehouse codes are no longer unique across the whole platform.

| # | Change | Why | When |
|---|---|---|---|
| 1 | Limit quantity inputs to 3 decimals (whole numbers for bags and units) | Anything finer now returns 400 | Before launch |
| 2 | Release requests: at most 20 lines | More returns 400 | Before launch |
| 3 | Show the new conflict codes | Two people acting on one record at once | Before launch |
| 4 | Offboarding screens: say pending pledges will be rejected | Behaviour change | Before launch |
| 5 | Don't treat codes as unique across organisations | Now numbered per organisation | Check |

---

## 1. Quantities: at most 3 decimal places, whole bags and units · before launch

**What changed in the backend.** Receipts are stored to 3 decimal places. A finer quantity used to be rounded differently in each row it touched, which could create or destroy stock. Every quantity that reaches a receipt is now checked: pledges, release-request lines, withdrawal quotes and requests, deposits and deposit edits.
- **More than 3 decimal places:** 400, with message "Validation failed: quantity must be … at most 3 decimal places".
- **Not a whole number for a BAG or UNIT commodity:** 400 with code `QUANTITY_PRECISION`, for example "Quantity 1.5 must be a whole number of BAG."

**What the FE does today.** None of these inputs limits decimals:
- Pledge: `src/components/pledge-financing/new-pledge-form.tsx:374-392` and `src/components/receipt-management/pledge-modal.tsx:191-205` (`NumberInput` without `decimalScale`).
- Release request: `src/components/receipt-management/request-release-modal.tsx:197-212`.
- Withdrawal: `src/components/request-withdrawal/step1-select-commodity.tsx:375-377` (`type="number"`, `step="any"`).
- Deposit: `src/components/client-details/deposit-commodity-form/step1-commodity-details.tsx:148-152`, a text field read with `parseFloat` (`index.tsx:163, 204`).

**Change.**
- Set `decimalScale={3}` on the `NumberInput`s.
- Set `allowDecimal={false}` when the commodity's unit is `BAG` or `UNIT`.
- For the withdrawal and deposit fields, check the same rule before submit.
- Show the message that comes back with `QUANTITY_PRECISION`.

**Done when:** 1.2345 can't be typed or shows a field error, and 1.5 bags is refused in the form.

## 2. Release requests: one line per lien, at most 20 · before launch

**What changed in the backend.**
- **Each lien at most once.** A request names each lien once; a repeat returns 400 "each lien can appear only once" (or `DUPLICATE_LIEN_LINES`).
- **At most 20 lines.** More returns 400.
- **Approval is all or nothing.** If any lien changed since the request was made, nothing is released and the bank gets a 409. The request stays pending.

**What the FE does today.** `src/components/receipt-management/request-release-modal.tsx` keys quantities by lien, so a lien can't appear twice. It doesn't limit how many liens are selected.

**Change.** Cap the selection at 20 liens. A client releasing more from one bank sends two requests.

## 3. New conflict codes (409) · before launch

When two people act on the same record at the same moment, for example a client cancelling a pledge while the bank accepts it, exactly one succeeds. The other gets a 409 with one of the codes below, and nothing of theirs is applied. Show the message and refresh the record, because it has changed. Don't retry automatically.

| Code | Status | Returned by | Meaning |
|---|---|---|---|
| `PLEDGE_NOT_PENDING` | 409 (400 when the pledge was already decided) | Accept, reject and cancel a pledge | The pledge was decided, cancelled or expired first |
| `FINANCIER_NOT_ONBOARDED` | 409 | Accept a pledge | The bank left the warehouse, or was suspended or offboarded |
| `RELEASE_REQUEST_NOT_PENDING` | 409 | Approve, reject and cancel a release request | Already decided or cancelled |
| `LIEN_NOT_ACTIVE`, `QUANTITY_EXCEEDS_LIEN`, `LIEN_NOT_FOUND` | 409 | Approve a release request | A lien changed after the request was made; nothing was released |
| `WITHDRAWAL_NOT_PENDING_PAYMENT` | 409 | Confirm payment | Already confirmed, rejected or expired |
| `WITHDRAWAL_NOT_AWAITING_APPROVAL` | 409 | Approve a withdrawal | Rejected or changed first |
| `WITHDRAWAL_NOT_REJECTABLE` | 409 | Reject a withdrawal | Already completed |
| `WITHDRAWAL_NOT_APPROVED` | 409 | Dispatch (complete) | Rejected or dispatched first |
| `TRADE_NOT_LISTED` | 409 | Settle or cancel a trade | Settled or cancelled first |
| `LOAN_STATE_CHANGED` | 409 | Approve, reject or repay a loan | Decided or changed first |
| `LINK_NOT_ACTIVE` | 409 | Bank offboards itself from a warehouse | Already offboarded |
| `LINK_NOT_PENDING` | 409 | Tenant admin approves or rejects an onboarding request | Already decided |
| `RECEIPT_CHANGED` | 409 | Edit a deposit | It was approved while being edited; reload and edit again |
| `QUANTITY_PRECISION` | 400 | See §1 | |
| `DUPLICATE_LIEN_LINES` | 400 | Create a release request | See §2 |

Phase 0's FE-2 matters more now. Only the PIN and OTP codes (`SEC_ERR`) should go to the PIN/OTP check, and every code above should reach the user.

## 4. Offboarding rejects pending pledges · before launch

**What changed in the backend** (decision D-4 in the plan):
- **Pending pledges are rejected at once.** When a bank offboards itself from a warehouse (`POST /financier/warehouse-links/:id/offboard`), or the global admin offboards the bank (`POST /admin/financiers/:id/offboard`), all of its pending pledges there are rejected immediately and the goods go back to the clients.
  - Each client gets a `PLEDGE_REJECTED` notification that names the reason.
  - Offboarding is still refused while live liens exist (`ACTIVE_LIENS_EXIST`).
- **Such a pledge can't be accepted.** Acceptance is refused once the bank has left the warehouse or has been suspended or offboarded (409 `FINANCIER_NOT_ONBOARDED`).

**Change.** Add a line to both confirmations: "Pending pledges at this warehouse (or: all of this bank's pending pledges) will be rejected and the clients notified."
- **Bank's warehouse offboarding:** `src/components/financier-warehouses/index.tsx:58`.
- **Global admin's bank offboarding:** `src/components/financier-management/financiers-table.tsx:240-262`, which already has a warning paragraph.

**Also.** In the global admin's bank list, `lienCount` now includes partly released liens. It counts every lien that still holds goods, so the numbers can go up.

## 5. Codes are unique per organisation · check

Client codes (`CLT-2026-0001`, …), commodity names and codes, and warehouse codes are now unique within an organisation. Two organisations can have the same ones, and every organisation's first client is `CLT-<year>-0001`. The backend already scopes lookups by organisation.

**Change.** Nothing is expected. Just make sure the FE never uses a code or name as a key across organisations (caches, maps, React keys that mix organisations). Use ids.

---

## Checked, no change needed

- **Dispatch** now works out the fee before the goods leave. With no fee policy, dispatch fails as before (same message), and nothing has moved.
- **Withdrawal reject** on an already-rejected withdrawal still returns 200 and releases any goods it still holds.
- **Response shapes** of the pledge, lien, release, withdrawal, trade and loan endpoints are unchanged.
