# Backend phase 0: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE. It is not merged or deployed yet.
**Checked against:** the secure-store-fe working tree on `chore/prelaunch-overhaul` (uncommitted), 24 September 2026. FE paths below are relative to the FE repo root; `BE …` paths are in secure-store-BE.
**Background:** phase 0 of `secure-store-BE/docs/backend-go-live-plan.md`. IDs such as EXP-03, FE-1 and FLOW-14 refer to that plan.

## Summary

Phase 0 closes the security exposures found in the go-live audit. Most of it is invisible to the frontend. What you will notice:

- **Every user is signed out once**, at deploy. Tokens issued before the deploy are refused.
- **Every warehouse desk must set a new password** at its next sign-in.
- **Request bodies are validated strictly.** Some forms now get a 400 with a message where they used to get a 500, or where bad data used to be saved.
- **Errors carry more codes**, plus a `requestId` for support.
- **Stored document and photo links must be our own uploads.**

Today's FE flows keep working, apart from the validation cases in §5 and §6. Two changes should ship at the same time as the backend (§1 and §2), because deploy day is when every user and every desk will hit them.

| # | Change | Why | When |
|---|---|---|---|
| 1 | Public pages stop bouncing to sign-in on a dead token | Every stored token stops working at deploy | **With the BE deploy** |
| 2 | Warehouse desk: the forced password change works first time | Every desk must set a new password after deploy | **With the BE deploy** |
| 3 | Send the bearer token only to our API (FE-1) | Second half of EXP-03, a launch blocker | Before launch |
| 4 | Send only PIN/OTP codes to the PIN/OTP check (FE-2) | More errors carry a `code`; pledge and withdrawal errors go silent | Before launch |
| 5 | Warehouse forms: location, active managers, removals | New validation; edit only adds | Before launch |
| 6 | Commodity and fee forms: whole numbers, bag weight, no `CUSTOM`, reset to "all" | New validation | Before launch |
| 7 | Error bodies: `requestId`, `field`, new codes | New fields in the error body | Before launch |
| 8 | Multi-role users keep their chosen role (FE-3) | Pledge and release routes are CLIENT-only now | Before launch |
| 9 | Settings: catch errors on the PIN and 2FA forms | A wrong PIN no longer signs out, so these paths now run | Nice to have |
| 10 | Credentials modal: sign-in link and manager code | The link now points at `/sign-in` | Nice to have |

---

## 1. Public pages bounce to sign-in on a dead token · with the deploy

**What changed in the backend.** An access token must now say it is one (`typ: "access"`); anything else gets 401. Tokens issued before the deploy don't have that claim. We are also rotating `JWT_SECRET` in production, which has the same effect. So the first request each user makes after the deploy returns 401.

**What the FE does today.**
- `AuthSessionSync` (`src/components/providers/index.tsx:29-30`) calls `GET /users/me` on every page, public ones included.
- The 401 handler (`src/lib/axios-config.ts:91-113`) clears storage and does a full page load to `/sign-in?reason=expired&next=…`.

So, with an old token in `localStorage`:
- **The emailed reset link** (`/reset-password?token=…`) lands on sign-in on the first click. The reset form only appears on a second click.
- **`/warehouse-sign-in`:** `GuestGuard` (`src/components/providers/route-guard.tsx:63-73`) trusts the stored token and pushes to `/dashboard`. That returns 401 and ends on the personal `/sign-in`, not the desk page. Every desk will hit this on deploy day.
- **`/sign-in`** bounces once to `/dashboard` and back.

**Change.**
- On public routes (`/`, `/sign-in`, `/forgot-password`, `/reset-password`, `/warehouse-sign-in`), a 401 should clear the session and stay on the page.
- When the interceptor clears the session, also reset the auth context, so guards don't act on a dead token. Alternatively, have `GuestGuard` wait for `/users/me` before redirecting.

**Done when:** with a pre-deploy token in `localStorage`, the reset link opens the reset form on the first click, and `/warehouse-sign-in` shows the desk sign-in.

**To test without the deploy:** take a valid token from `localStorage` and change one character of its signature. The FE still thinks it is valid (its `exp` hasn't passed), but the backend returns 401, which is what deploy day looks like.

## 2. Warehouse desk: the forced password change · with the deploy

**What changed in the backend.**
- **Every desk changes its password once.** Migration `20260924120000_force_warehouse_desk_password_rotation` sets `mustChangePassword` on every desk that has a password. The first sign-in at each desk after the deploy therefore goes to the change-password step.
- **Roster changes trigger it again.** Adding or removing a manager on a warehouse, from either admin screen, also sets it.
- **The manager list is stricter.** The list at the select step has only ACTIVE warehouse managers of the warehouse's organisation, and it can be empty. Selecting anyone else returns 401.
- **The password rule is unchanged, but everyone now meets it on deploy day:** at least 8 characters, with an uppercase letter, a lowercase letter and a digit (`BE src/auth/warehouse-auth.service.ts:104-108`).

**What the FE does today** (`src/components/auth/warehouse-sign-in/warehouse-sign-in.tsx`):
- The change step only checks length ≥ 8 and that the two entries match (`:93-97`), so many first attempts fail with a toast.
- After a successful change it says "Pick yourself from the manager list" even when the list is empty (`:110-113`).
- A 401 at select-manager shows a toast and leaves the old list on screen (`:141`). Only "Start over" recovers. The change token lasts 10 minutes, and when it expires the user only gets a toast.
- Nothing tells the tenant admin that assigning or removing a manager makes the desk set a new password.

**Change.**
- Show the password rule on the change step, and check it before submit.
- Empty list: say "No active managers are assigned to this warehouse. Ask your tenant admin." Don't show the "pick yourself" toast.
- On a 401 from change-password or select-manager, go back to the credentials step with a message.
- Tenant admin screens:
  - When assigning or removing managers, say that the desk will be asked for a new password at its next sign-in.
  - Show "Password change pending" on the warehouse when `responseData.warehouse.mustChangePassword` is true (`GET /admin/warehouses/:id`).
- Admin copy, worth adding: the forced change happens at the next sign-in by whoever knows the current password. To lock out someone who has just left the roster straight away, set new credentials (`PATCH /admin/warehouses/:id/credentials`).

**Done when:** a desk signs in on deploy day with a valid new password at the first attempt, and an empty manager list shows a clear message.

## 3. Send the bearer token only to our API (FE-1) · before launch

**What changed in the backend.** Stored document and photo links must now be files uploaded through `POST /storage/upload`, of the right kind, by someone in the same organisation.
- **Checked this way:**
  - `agreementDocUrl`, `courtOrderDocUrl`;
  - financier `licenseDocUrl` and `logoUrl`, tenant `logoUrl`;
  - manager `profilePhotoUrl`;
  - client `profilePhotoUrl` and `idDocumentUrl` on edit.
- **Checked only for being one of our own links:** `PATCH /users/me` photo, and the client create links.
- **Links stored before the deploy are not rewritten.** An edit form may send a stored link back unchanged.

**What the FE does today.**
- `DocumentViewerModal` (`src/components/shared/document-viewer-modal.tsx:44-45`) fetches any absolute URL with axios. Axios adds `Authorization: Bearer …` whatever the host (`src/lib/axios-config.ts:79-83`).
- `AuthedImage` (`src/components/shared/authed-image.tsx:56-58`) does the same with `fetch`. Every avatar goes through it, via `PersonAvatar`.
- The viewer puts non-image responses in an iframe from a `blob:` URL, with no sandbox (`:107-111`). A `blob:` URL has the app's origin, so a `text/html` response would run as the app, with access to the token in `localStorage`.

**Change.**
- Attach the token only when the URL's origin is the API origin **and** its path starts with `/store/v1/files/`. For anything else, don't fetch; show a placeholder.
- Render only `image/*` and `application/pdf`. For anything else, show "Preview not available". Allowing only those content types is the dependable guard, because a sandboxed iframe may not display PDFs in Chrome.

**Done when:** a record whose stored link points at another host shows a placeholder, and the network tab shows no request to that host carrying `Authorization`.

## 4. Send only PIN/OTP codes to the PIN/OTP check (FE-2) · before launch

**What changed in the backend.** More errors now carry a `code`:
- every database error a request can cause: `ALREADY_EXISTS`, `NOT_FOUND`, `INVALID_REQUEST`, `CONCURRENT_UPDATE`, `RELATED_RECORD_CONFLICT`, `VALUE_TOO_LONG`;
- the document-link checks;
- the roster checks.

**What the FE does today.** `extractSecurityError` (`src/lib/security-error.ts:22-31`) returns *any* string `code`. The forms send it to the PIN/OTP check block, which renders nothing when the client's 2FA is off (`src/components/shared/transaction-auth-gate.tsx:120`).
- **Creating a pledge fails silently** for clients with 2FA off: `src/components/pledge-financing/new-pledge-form.tsx:188-191`, `src/components/receipt-management/pledge-modal.tsx:113-116`, and `useCreatePledge` has no `onError` (`src/hooks/collateral/use-pledges.ts:54-55`).
- **Withdrawal step 2 checks security codes first** (`src/components/request-withdrawal/step2-withdrawal-summary.tsx:200-213`).
  - So the `PENDING_WITHDRAWAL_EXISTS` resume modal and the `INSUFFICIENT_AVAILABLE_QUANTITY` message never show.
  - The hook suppresses its own toast for exactly those codes (`src/hooks/withdrawals/use-create-withdrawal.ts:39-42`), so the user sees nothing.
  - Step 3 checks in the same order (`src/components/request-withdrawal/step3-payment.tsx:109-131`).

**Change.** Treat an error as a security error only when its code is in `SEC_ERR` (`src/api/types/security.ts:88`). Everything else goes to the flow's own handler, or to a toast.

**Done when:** with 2FA off, a pledge on a receipt that can't be pledged shows the reason, and a second withdrawal on the same receipt opens the resume modal.

## 5. Warehouse forms · before launch

**Backend contract** for `POST /admin/warehouses` and `PATCH /admin/warehouses/:id`:

| Field | Rule |
|---|---|
| `name` | required on create; up to 120 characters |
| `location` | **required on create**; up to 200 characters |
| `code` | up to 40; `type` up to 60; `state` up to 80; `address` up to 300 |
| `capacityMt` | number ≥ 0 |
| `status` (PATCH only) | `ACTIVE`, `INACTIVE` or `MAINTENANCE` |
| `managerIds`, `commodityIds` | arrays of ids; unique; up to 100 each |

- Unknown fields are ignored.
- **Managers must be active.** Every id in `managerIds` must be an ACTIVE warehouse manager of the organisation. Otherwise the response is 400 `INVALID_MANAGER_IDS` with `invalidIds`.
- **Re-sending the roster is safe.** Managers already on the roster are always accepted, even ones suspended since.
- **An edit never removes anything.** Listed managers and commodities are added. To remove them, use:
  - `DELETE /admin/managers/:managerId/warehouses/:warehouseId`
  - `DELETE /admin/warehouses/:id/commodities/:commodityId`

**What the FE does today.**
- **Location:** `src/components/warehouse-management/add-warehouse/add-warehouse-form.tsx:137-151` leaves `location` out when it's blank, so creating a warehouse returns 400 (FE-17).
- **Inactive managers can be picked:**
  - the form's picker lists managers of every status (`useManagers({ limit: 200 })`, `:94`);
  - the assign modal has Inactive and Suspended tabs (`src/components/warehouse-management/assign-managers-modal.tsx:28-33`).
  - Picking a non-active manager shows only "Could not assign managers" (`src/hooks/admin-warehouses/use-warehouse-managers.ts:85`).
- **Deselecting does nothing:** the edit drawer lets you deselect managers and commodities (`:306-342`), but submit only sends the edit, so nothing is removed. The warehouse's managers panel has no remove action.
- **FE-16:** the edit drawer doesn't pre-fill the commodity list (`src/hooks/admin-warehouses/use-admin-warehouse.ts:55-63`).

**Change.**
- Make `location` required when creating a warehouse.
- Offer only ACTIVE managers. If `INVALID_MANAGER_IDS` comes back, name the managers in `invalidIds`.
- In the edit drawer, pick one of these:
  - compare against what was loaded and call the DELETE endpoints for anything removed;
  - make existing entries non-removable in the drawer, and add remove actions on the panels.
- Fix FE-16 so the drawer shows what is already linked.

**Done when:**
- creating a warehouse without a location shows a field error;
- suspended managers don't appear in the pickers;
- removing a manager from the edit drawer either works or isn't offered there.

## 6. Commodity and storage-fee forms · before launch

**Commodity** (`POST /admin/grading/commodities`, form at `src/components/settings-setup/tenant-admin/add-commodity-modal.tsx`):

| Field | Rule | What the FE does today |
|---|---|---|
| `gradingLogic` | `PERCENTAGE`, `SCORE` or `PASS_FAIL` | Offers `CUSTOM`, which the BE never supported: it was a 500 and is now a 400. Remove it (`src/api/types/grading.ts:8, 91-96`) (FE-18) |
| `numberOfGrades` | whole number, 1–10 | Accepts decimals, so 2.5 returns 400. Set `allowDecimal={false}` |
| `standardBagWeightKg` | greater than 0 (minimum 0.001) | Accepts 0 (`:202`), which now returns 400. Use a minimum of 0.001, or treat 0 as blank |
| `name`, `code`, `description` | up to 80, 40 and 500 characters | No limits |

Once a commodity has receipts, its unit can't change (409 `COMMODITY_UNIT_LOCKED`). Once it has grading parameters, its grade count can't change (409 `COMMODITY_GRADES_LOCKED`). No FE screen edits commodities today, so this only matters when one is added.

**Storage fee** (`POST` and `PATCH /admin/storage-fees`, form at `src/components/settings-setup/tenant-admin/add-fee-policy-modal.tsx`):

| Field | Rule | What the FE does today |
|---|---|---|
| `gracePeriodDays` | whole number, 0–3650 | Accepts decimals (`:339-353`), which return 400 |
| `rate` | 0 to 1,000,000,000 | No upper limit |
| `latePenaltyPct` | 0–100 | OK |
| `currency` | three capital letters | OK (`NGN`, `USD`, `EUR`, `GBP`) |
| `warehouseId`, `commodityId` | leave out for "all" when creating; **send `null` on edit to go back to "all"** | On edit, clearing them sends nothing, so a policy can never go back to "all". If that is the only change, the body is `{}`, and the form reports success (`:143-189`) |
| `gracePeriodDays`, `latePenaltyPct` on edit | `null` means none (0) | Clearing sends nothing |

**Done when:** grade counts and grace days can't be entered as decimals, and clearing the warehouse on a policy saves it as "All warehouses".

## 7. Error bodies · before launch

Every error now looks like this:

```json
{
  "state": "error",
  "status": 409,
  "code": "ALREADY_EXISTS",
  "field": "slug",
  "message": "A record with this slug already exists.",
  "technicalMessage": "A record with this slug already exists.",
  "requestId": "3f2c9a1e-…"
}
```

- **`message`** is always a string. Validation failures read "Validation failed: name should not be empty. …". Keep showing `message`. In production, `technicalMessage` is generic for server errors.
- **`requestId`** appears in every error body. The same value is in the `X-Request-Id` response header, which CORS exposes.
  - Show it as "Reference: …" on "Something went wrong" toasts, so support can find the log line. The FE contract doc already promised this.
  - `notifyError` doesn't show it today (`src/lib/notifications.ts:120-127`).
- **`field`** on `ALREADY_EXISTS` is the API field name, in camelCase.
  - `useCreateTenant` suppresses the toast for any conflict that has a `field` (`src/hooks/admin-global/use-tenants.ts:98-103`), but the form only shows `name` and `slug` inline. So a clash on any other field is silent.
  - Show a toast for fields the form doesn't display.
- **Error types:** update the out-of-date ones, `ApiErrorResponse` (`src/api/types/common.ts:9-16`) and `ApiErrorPayload` (`src/lib/notifications.ts:7-21`).

**Codes you may now see:**

| Code | Status | Meaning | Suggested UI |
|---|---|---|---|
| `ALREADY_EXISTS` | 409 | Unique value taken; `field` names it | Inline on that field, otherwise a toast |
| `NOT_FOUND` | 404 | The record is gone | Toast, then refresh the list |
| `INVALID_REQUEST` | 400 | An invalid value, usually a filter or query parameter | Toast |
| `RELATED_RECORD_CONFLICT` | 409 | Depends on, or is used by, another record | Toast |
| `CONCURRENT_UPDATE` | 409 | Someone changed it at the same moment | "Please try again" |
| `VALUE_TOO_LONG` | 400 | A value is over the column limit | Toast; add a max length to the input |
| `FILE_NOT_ACCEPTED` | 400 | The link isn't from our upload, is the wrong kind, or is from another organisation | "Upload the file again" |
| `FILE_NOT_FOUND` | 400 | The uploaded file is gone | "Upload the file again" |
| `INVALID_SUBJECT_USER` | 400 | `subjectUserId` isn't a user in your organisation | Only if you send `subjectUserId`, which the FE doesn't today |
| `INVALID_MANAGER_IDS` | 400 | Not active warehouse managers of this organisation; see `invalidIds` | Name them (§5) |
| `COMMODITY_UNIT_LOCKED`, `COMMODITY_GRADES_LOCKED` | 409 | Commodity already in use | Not reachable from the FE today |
| `PIN_INCORRECT`, `PASSWORD_INCORRECT` | 403 | Wrong PIN or password | Already handled (§9) |

## 8. Multi-role users keep their chosen role (FE-3) · before launch

**What changed in the backend.** `/me/pledges…` and `/me/release-requests…` now need the CLIENT role. For a user with several roles, `X-Active-Role` must be `CLIENT`. Anyone else gets 403 "Forbidden resource", with no code.

**What the FE does today.**
- The screens themselves are client-only already.
- **The chosen role resets.** Every `/users/me` refetch sets the active role back to the highest one (`src/hooks/auth/use-me.ts:37-45`, `src/contexts/auth-context.tsx:103-123`). So a tenant admin acting as a client is flipped back after a reload, or after changing their PIN or 2FA.
- **An open drawer can then fail.** The drawer lives outside `RouteGuard` (`src/components/providers/index.tsx:33`), so an open "New pledge" drawer can then submit as a tenant admin and get 403.

**Change.** Keep the chosen role across refetches while it is still in `roles`, and close the drawer when the role or route changes.

## 9. Wrong PIN or password is 403 now · works; polish

**What changed in the backend.** A wrong current PIN, account password or current password now returns 403 with `PIN_INCORRECT` or `PASSWORD_INCORRECT`. It used to be 401, which the interceptor treated as an expired session and signed the user out.

**What the FE does today.** Nothing global handles 403, so the existing code-specific branches now run:
- the PIN check's `mapErrorToCopy`;
- the change-password handler in `src/components/settings-setup/password-settings.tsx`.

No change is required.

**Polish, since these paths now run:**
- In `src/components/settings-setup/password-settings.tsx`, three handlers await without `try/catch`, which leaves unhandled promise rejections: `handleSet` (`:499-503`), `handleChange` (`:505-519`) and 2FA enable `handleConfirm` (`:759-763`).
- 2FA disable shows two identical toasts (`src/hooks/security/use-security.ts:137` and `src/components/settings-setup/password-settings.tsx:849-851`).
- A wrong PIN on trade and withdrawal shows both the inline message and a toast. Pick one.

## 10. Credentials modal · nice to have

**What changed in the backend.** Manager create and reset responses include `credentials: { email, temporaryPassword, loginUrl }`, where `loginUrl` is `${FRONTEND_URL}/sign-in`. `managerCode` is on `manager`, not on `credentials`.

**What the FE does today.** `src/components/managers/manager-credentials-modal.tsx:35-60` shows neither the link nor the code, because it looks for the code under `credentials`. The modal also says the manager "will be asked to set their own password on first sign-in" (`:73-80`), but no such flow exists yet (SEC-09 in the plan).

**Change.**
- Show a copyable "Sign-in link" and include it in "Copy all".
- Read `managerCode` from `manager`.
- Correct the text.

---

## Checked, no change needed

- **Uploads.** Every flow uses the right kind: PROFILE_PHOTO, ID_DOCUMENT, CLIENT_DOCUMENT, LICENSE_DOC, AGREEMENT_DOC and COURT_ORDER. `subjectUserId` is never sent, no field accepts a typed-in URL, and edit forms that send a stored link back unchanged are accepted.
- **Notification settings** use `GET` and `PATCH /users/me/preferences` with `emailNotifications` and `smsNotifications`, which matches the backend.
- **Email links.** Reset links are `/reset-password?token=…`, which matches the page (`src/components/auth/reset-password/reset-password.tsx:38`). Sign-in links use `/sign-in` and `/warehouse-sign-in`.
- **Removed endpoints.** The FE calls none of them: `POST /admin/clients`, `POST /roles/assign/:userId`, and `/admin/grading-parameters` and `/admin/storage-fee-policies`.
- **Nested `warehouse` objects** in receipts, withdrawals, trades, loans and transactions no longer include the desk login fields (`email`, `mustChangePassword`, `passwordSetAt`). The FE doesn't read them. The tenant admin's own `GET /admin/warehouses/:id` still has them.
- **Manager activate, deactivate and suspend** return a smaller object. The FE refetches anyway.
- **Grading parameters.** Threshold keys "Grade 1…N" and numeric values match. Parameter edit, apply-to-warehouses, score preview and receipt approval (`{ notes }`) match too.

## Found while checking, not caused by phase 0

These are tracked in the backend plan. Some need both teams.

- **Edits that report success but change nothing, or lose data** (FLOW-14):
  - **Manager edit drawer.** `warehouseIds` is dropped, because the backend doesn't accept it on edit (P2-43). The drawer says "Manager updated" while the manager keeps their old warehouses. Until the backend supports it, use assign and remove on the manager page.
  - **Organisation client edit.** The form doesn't load existing documents or directors (`src/components/warehouse-manager-dashboard/register-client-form/index.tsx:131-230`), and the backend replaces both lists on edit. So uploading one document in edit mode deletes the others. Don't send `documents` or `directors` on edit until this is fixed.
  - **Warehouse edit drawer deselection** (§5).
- **Fields can't be cleared on edit.** The licence, manager photo and client photo/ID can't be cleared: the FE sends nothing instead of `""` or `null`.
- **Pickers miss managers.** Manager pickers ask for `limit=200`, but the backend caps it at 100.
- **Number inputs** (check by hand): typing "0.5" may wipe the field. Mantine emits `"0."` mid-typing, and the forms turn strings into `""`. This affects thresholds and late-penalty %.
- **Photos that need the token don't load in a plain `<img>`:**
  - the manager form preview (`src/components/managers/add-manager/profile-photo-dropzone.tsx:97-101`);
  - the desk's manager picker (`src/components/auth/warehouse-sign-in/warehouse-sign-in.tsx:400-408`). The desk isn't signed in there, so show initials until the backend offers a pre-login avatar.
- **Rate limit.** The client lookup reports it as 403, which the FE treats as the rate limit (`src/hooks/wm/use-identifier-preflight.ts:77-83`). The backend plans to move rate limits to 429 (P2-40). We'll coordinate that change.

## Local development

- **Email links in dev.** They use `FRONTEND_URL` from the backend `.env`, and it should be the FE dev server, `http://localhost:3003`. With it unset, the backend falls back to that address outside production.
- **Tests.** The backend's phase 0 behaviour is covered end to end by `secure-store-BE/test/phase0-security.e2e-spec.ts`. The file header shows how to run it against a throwaway database.
