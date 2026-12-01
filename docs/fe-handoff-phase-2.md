# Backend phase 2, batch 2A: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, which now carries phases 0 and 1 and the first batch of phase 2. It is not merged or deployed yet.
**Checked against:** the secure-store-fe working tree on `chore/prelaunch-overhaul` (uncommitted), 24 September 2026. FE paths are relative to the FE repo root.
**Background:** phase 2 of `secure-store-BE/docs/backend-go-live-plan.md` (§5.3). It follows `fe-handoff-phase-1.md`, and nothing there changes. Later batches of phase 2 will get their own notes.

## Summary

This batch closes four security gaps from your pre-launch contract:

- **SEC-03:** clients can act only on their own receipts.
- **SEC-05:** a second person must approve deposits and withdrawals.
- **SEC-07:** a stored file can be read only by people who can see where it's used.
- **SEC-08:** an offboarded bank loses access.

Most of it needs nothing from the FE. What does:

| # | Change | Why | When |
|---|---|---|---|
| 1 | Show a screen for `ORG_OFFBOARDED` | New code, at sign-in and on every bank route | Before launch |
| 2 | Show the message for `SELF_APPROVAL_NOT_ALLOWED` | New refusal on approvals | Before launch |
| 3 | Bank offboarding copy: its users lose access | Behaviour change | Before launch |
| 4 | One page state for `FINANCIER_ORG_SUSPENDED` | Every bank route returns it | Recommended |
| 5 | Files you may not read now return 404 | New access rules | Check |
| 6 | Role limits on creates and approvals | New 403s | Check |

The codes are in [api-error-codes.md](api-error-codes.md), with a changelog entry for this batch.

---

## 1. `ORG_OFFBOARDED` · before launch

**What changed in the backend.** When the global admin offboards a bank (`POST /admin/financiers/:id/offboard`), the same step now:
- **Deactivates its users.** Sign-in answers 400 `ORG_OFFBOARDED`.
- **Refuses tokens issued before the offboarding.** A token lasts up to 24 hours, so a signed-in bank user keeps it for a while. Every `/financier` route now answers it with 403 `ORG_OFFBOARDED`, including `POST /financier/otp/request`.
- **Closes its warehouse links.** A pending onboarding request reads as rejected, with reason "`<bank>` was offboarded."; an active link reads as offboarded.
- **Rejects its pending pledges,** as it has since phase 1.

**What the FE does today.** It shows the server's message. Sign-in (`src/components/auth/sign-in/sign-in.tsx`) has no branch on any sign-in code.

**Change.** You offered a friendly screen for this code in the contract; here it is.
- **At sign-in:** show "Your organisation has been offboarded from SecureStore. Contact the platform administrator."
- **On any `/financier` call:** treat it like an expired session. Clear the session and show the same screen.

**Done when:** an offboarded bank's user sees that screen at sign-in, and on their next action if they were already signed in.

## 2. `SELF_APPROVAL_NOT_ALLOWED` (403) · before launch

**What changed in the backend.**
- **Approvals are for admins only.** Warehouse managers can no longer approve or reject withdrawals or deposits, edit deposits through the admin route, or dispatch through `POST /withdrawals/:id/complete` (see §6).
- **The approver must be someone else.** The service refuses an approval with 403 `SELF_APPROVAL_NOT_ALLOWED` when:
  - **Deposit:** the approving admin recorded the deposit.
  - **Withdrawal:** the approving admin confirmed its payment. This applies to both approve routes.

**When a user sees it.** Only someone with more than one role. For example, a user who is both manager and tenant admin records a deposit as manager and then tries to approve it as admin. In the FE, payment is confirmed in the withdrawal flow (`src/components/request-withdrawal/step3-payment.tsx`) by the client or the manager acting for them, never by a tenant admin.

**Change.** Show the message for this code where tenant admins approve: `src/components/receipt-management/tenant-admin/receipt-details-modal.tsx` (through `use-approve-withdrawal.ts` and the admin-receipt approve). Suggested copy, which covers both cases: "You recorded or confirmed this, so another administrator must approve it." Phase 0's FE-2 (codes reach the user) covers the mechanism.

## 3. Bank offboarding copy · before launch

`src/components/financier-management/financiers-table.tsx:254-260` already says the bank's warehouse links are dropped and its pending pledges rejected. Both are now true on the backend. Add that its users lose access, for example: "Their users are signed out and can't sign in again."

## 4. A suspended bank: one page state · recommended

**Unchanged.** A suspended bank's users can sign in, and every `/financier` route answers 403 `FINANCIER_ORG_SUSPENDED`.

**Changed.**
- `POST /financier/otp/request` now refuses too. It used to send a code the bank couldn't use.
- `GET /financier/me` still answers, with the bank's `status`, so a screen can explain the suspension. It refuses an offboarded bank.

**Suggestion.** The FE has no handling for this code today, so each bank screen shows its own error. When any `/financier` call returns it, show one "Your organisation is suspended" state instead.

What a suspended bank may still do (see liens, approve releases) is decision D-3 in the plan, and may widen in a later batch.

## 5. Files you may not read return 404 · check

**What changed in the backend.** `GET /files/<key>` answers 404, as for a missing file, unless the viewer can see a record that uses the file:

| File | Who can read it |
|---|---|
| A client's photo, ID document and documents | The client; managers and tenant admins of the client's organisation |
| A manager's or tenant admin's photo | Anyone in their organisation |
| Anyone else's photo | Themselves; managers and tenant admins of their organisation |
| A bank user's photo | Users of the same bank; any tenant admin |
| A global admin's photo | Anyone signed in |
| Organisation and bank logos | Anyone signed in |
| A bank's licence | The bank's users; any tenant admin |
| An onboarding agreement | The bank; tenant admins of the warehouse's organisation |
| A court order | The lien's client and bank; tenant admins of the lien's organisation |
| An upload not yet saved on any record | Anyone in the uploading organisation, so previews work. If it was uploaded with `subjectUserId`: that user, and managers and tenant admins |

Global admins can read every file.

**What the FE does today.** `AuthedImage` shows its fallback when a file doesn't load, and the document viewer shows an error. We checked the screens that show files against these rules and found none that should now fail.

**Change.** None expected. If a screen shows a broken file for a role that should see it, tell us the screen and the role.

## 6. Role limits on creates and approvals · check

These answer 403 now. We found no FE screen that calls them this way.
- **Client-only creates.** `POST /withdrawals`, `POST /trades` and `POST /loans` are for clients only; a tenant admin whose active role isn't CLIENT gets 403. Managers keep using `/manager/clients/:id/…`, as the FE does.
- **Not for warehouse managers:**
  - `POST /admin/withdrawals/:id/approve` and `/reject`;
  - `POST /admin/receipts/:id/approve` and `/reject`;
  - `PATCH /admin/receipts/:id/deposit-edit`;
  - `POST /withdrawals/:id/complete`.

  The FE calls these only from tenant-admin screens. Managers dispatch with `POST /manager/withdrawals/:id/dispatch`.
- **Another client's receipt.** A client who names another client's receipt in a withdrawal quote or create, a trade or a loan gets 404.

---

## Checked, no change needed

- **Response shapes** are unchanged.
- **Withdrawal approval** through `POST /withdrawals/:id/approve` now records the approving admin, as the admin route already did.
- **Another bank's agreement.** Onboarding with an agreement link already on another bank's link answers 400 `FILE_NOT_ACCEPTED`. The FE always sends a fresh upload, so users won't see it.
