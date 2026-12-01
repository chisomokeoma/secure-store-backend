# SecureStore backend: go-live readiness plan

**Audience:** secure-store-BE engineers. Items marked **FE** need the frontend team as well.
**Baseline:** `secure-store-BE@a87ac57` (`main`, clean working tree). Frontend: the `secure-store-fe` working tree as of 24 September 2026 (an uncommitted rebuild on top of `9d9e2dc`). All `path:line` references are to these trees.
**Builds on:** the frontend team's pre-launch contract (`secure-store-fe/docs/backend-prelaunch-contract.md`). Its IDs (SEC-, INF-, AUTH-, SCOPE-, FEAT-, DATA-, API-, CLEAN-, PROD-) keep their meaning here. This document adds new items, and records where that contract needs widening or correcting.
**Prepared:** 24 September 2026.
**Status (8 November 2026):** phases 0 to 2, and most of phase 3, are implemented on branch `fix/phase-0-containment`, which is not yet merged or deployed. §5.1 to §5.4 cover phases 0 to 3: what changed, where it went further or less far than planned, and what the FE and operations need to know. The FE team's lists are `docs/fe-handoff-phase-0.md`, `-phase-1.md`, `-phase-2.md` (2A), `-phase-2b.md`, `-phase-2c.md`, `-phase-2d.md` and `-phase-3.md`. FLOW-14 and FE-19…FE-26 were added on the day of phase 0, after checking the FE against the branch. Everything else in this document describes the baseline.

The plan has two parts, in the order we will work them:

- **Part A — Logic and security.** The leaks and broken flows to close so that every role's end-to-end journey works and can't be abused.
- **Part B — Deployment and operations.** What it takes to run this safely in production.

Then come the execution plan, the decisions we need from product, and one acceptance checklist.

## Severity

| Level | Meaning |
|---|---|
| **P0 (launch blocker)** | Security hole; credential, cross-user or cross-tenant exposure; loss of inventory, collateral or money integrity; or a core flow that cannot work at all. |
| **P1 (before or at launch)** | A core flow is broken or wrong for some users or cases; an accountability gap; or a production-readiness gap. |
| **P2 (post-launch)** | Consistency, cleanup and performance. |

P0 and P1 items have four parts: **Evidence**, **Impact**, **Fix**, and **Done when** (for P1, only where the test isn't obvious). P2 items are in a register table (§3.9).

---

## 1. Summary

**We are not ready to go live.** All 35 items in the frontend contract reproduce at the baseline, and most of them reach further than that contract describes. This audit adds **13 new launch blockers** (10 in the application, 3 in deployment), **40 new P1 items** and a P2 register.

| | P0 | P1 | P2 |
|---|---|---|---|
| Frontend contract items (all still open) | 11 | 14 | 10 |
| New in this plan — application | 10 | 32 | 47 |
| New in this plan — deployment | 3 | 8 | 1 |

What is actually wrong, in plain terms:

1. **The API hands out secrets.** Detail endpoints return the warehouse desk's bcrypt password hash to clients and managers (EXP-01), and clients' password and PIN hashes to warehouse managers (EXP-02). The desk login lets whoever holds the password pick any manager on the roster (AZ-05). So one cracked hash becomes a warehouse-manager session.
2. **Admins can write around the ledger and across tenants.** Nine endpoints pass the raw request body into Prisma (AZ-01). That includes nested writes that change a receipt's status or quantity with no inventory event, for example releasing a bank's lien. Assigning managers accepts any user id, so a tenant admin can obtain a manager session in *another* tenant (AZ-02). `POST /admin/clients` creates accounts with the fixed password `ChangeMe123!` (AZ-03).
3. **The collateral state machine is not safe under concurrency or retry.**
   - Accept racing cancel can leave a lien over goods that are free to withdraw (INT-01).
   - A retried release approval corrupts the lien balance (INT-02).
   - Quantities with 4 decimal places round into 3-decimal receipts, which mints volume (INT-03).
4. **A second tenant cannot operate.** Client codes, commodity names and warehouse codes are unique across the whole platform, but they are numbered or named per tenant. Every new tenant's first client registration fails (FLOW-01).
5. **Everyday flows break end to end.**
   - A mistyped PIN logs the user out (FLOW-02).
   - Cancelling a pending withdrawal is forbidden to the people who actually do it (FLOW-03).
   - "Request release" finds no liens (FLOW-04).
   - Dashboards don't show pledged or liened stock (FLOW-05).
   - The trade marketplace returns 404 (FLOW-06).
   - A manager, once unassigned, can never be reassigned to the same warehouse (FLOW-07).
   - Welcome emails for new clients and tenant admins link to a page that doesn't exist (FLOW-12).
   - Tenant admins can't save changes to a warehouse from the UI (FLOW-13).
6. **Fees can be wrong by orders of magnitude.** A per-bag policy counts kilograms as bags (FEE-01), the configured grace period is ignored (FEE-02), and the amount the client paid is never recorded (FEE-03).
7. **Deployment:**
   - There is no build, test or deploy pipeline (OPS-01).
   - The production seed creates the platform tenant as suspendable, with a known admin password (OPS-02).
   - Configuration falls back to `localhost` silently. Password-reset emails would link to `http://localhost:3001` (OPS-03).

**Recommended order:** contain the exposure first (§5, phase 0). These are small, contained changes: projections, deleting endpoints, typed DTOs and the JWT/token fixes. Then make the ledger transitions atomic (phase 1), then fix flows and scope (phase 2). Deployment work runs in parallel from day one (phase 3). Staging verification with the frontend team gates the cutover (phase 4).

---

## 2. Status of the frontend contract items

Every item was re-checked at the baseline. **Confirmed** means it reproduces as written. **Extended** means it reproduces, and the fix must also cover the places listed here. **Corrected** means the contract says something that isn't so.

| ID | Status | What changes |
|---|---|---|
| SEC-01 | Confirmed | Also generate a new `JWT_SECRET` for production. With no revocation (AUTH-01), that is the only way to kill tokens minted before launch (OPS-11). |
| SEC-02 | **Extended** | Much wider than tenant-wide reads:<br>• `/me/pledges` and `/me/release-requests` use `JwtAuthGuard` only (`src/pledges/pledges.me.controller.ts:34`, `src/release-requests/release-requests.me.controller.ts:30`).<br>• With no `sub`, `clientId: undefined` is dropped, so an intermediate token can **list and cancel every pledge and release request on the platform** (`pledges.service.ts:504, 529-531`; `release-requests.service.ts:241, 265-267`).<br>• `/me/dashboard`, `/me/activity-trend`, `/me/transactions/stats` and `/me/inventory/*` also go tenant-wide.<br>Fix: add `@Roles('CLIENT')` to both collateral controllers, and make services fail closed on a missing user id. |
| SEC-03 | **Extended** | The same gap exists on loans (`loans.service.ts:108-111`). The 2FA check and notifications use the caller or `:id`, not `receipt.clientId` (`withdrawals.service.ts:309-315, 478…`). `/withdrawals/calculate` reveals another client's receipt quantity and deposit date (`:224-236`). The client create routes have no `@Roles('CLIENT')`. |
| SEC-04 | Confirmed | — |
| SEC-05 | **Extended** | `POST /withdrawals/:id/complete` lets any WM dispatch any approved withdrawal in the tenant (`withdrawals.controller.ts:200-213`; see AZ-04). The "approver ≠ confirmer" rule has nothing to compare until actors are recorded (AUD-01). |
| SEC-06 | **Extended** | Beyond rate limits: OTP use and the attempt counter are not atomic (AZ-09), and the lookup limiter answers 403 instead of 429 (`warehouse-manager.service.ts:645-647`). |
| SEC-07 | **Extended** | `subjectUserId` goes into the object key unvalidated (`storage.service.ts:206-217`). Validate it first, otherwise the key's tenant segment can't be trusted for the proposed tenant check. |
| SEC-08 | **Extended** | Complete guard list: `pledges.service.ts:75`, `release-requests.service.ts:75`, `liens.service.ts:49`, `warehouse-links.service.ts:75`, `financier-self.service.ts:76`. `POST /financier/otp/request` and `GET /financier/me` have no org check at all. Offboarding ignores PENDING pledges (INT-07). |
| SEC-09 | **Extended** | More places return temporary passwords:<br>• client create (`warehouse-manager.service.ts:455`)<br>• manager create and reset (`managers.service.ts:493-497, 662-667`)<br>• desk credentials (`admin-warehouse.service.ts:603, 637`)<br>Rendered emails holding temporary passwords, OTP codes and reset links are kept in Redis, up to 1,000 failed jobs (`email.service.ts:116-128`). Users are never forced to change a temporary password. The tenant-admin welcome email reuses the client template ("Your warehouse manager has created…"). |
| SEC-10 | **Extended** | Also map Prisma errors: unique violations and not-found become 500s today in several flows (ROB-02). |
| INF-01 | **Extended** | Entities store absolute URLs built from `STORAGE_PUBLIC_BASE_URL`, so moving storage or the domain breaks them. Existing rows point at `http://localhost:3010/…` (OPS-05). |
| AUTH-01 | Confirmed | Decide option A or B (decision D-13). |
| AUTH-02 | **Extended** | The "401 means session expired" contract is already broken outside login (FLOW-02). Suspension is bypassed by multi-role users and the desk login (AZ-06). |
| AUTH-03 | Confirmed | — |
| SCOPE-01 | **Extended** | Almost every route open to GLOBAL_ADMIN reads the placeholder tenant. Beyond the contract's list, that covers:<br>• `/admin/activities`, `/admin/clients`, `/admin/reports/*`, `/admin/transactions/*`<br>• the grading and storage-fee routes, `/admin/managers/*`, `/admin/warehouse-links/*`<br>• `/transactions/*`, `/dashboard/*`, the generic lists<br>• withdrawal, loan and trade decisions, and `/manager/*`<br>Today the GA can act on SecureStore's own operations: approve its withdrawals, create its managers, set its desk credentials. The force-release fix must use `lien.tenantId` for the ledger call, the audit row and notifications (`admin-liens.service.ts:74-126`). See decision D-7. |
| SCOPE-02 | **Extended** | The write path stamps the placeholder tenant onto the link (`warehouse-links.service.ts:364`). TA approval, client pledge lookups and rollups all key off `link.tenantId`. Set it from `warehouse.tenantId`, and authorize approval by the warehouse's tenant. |
| SCOPE-03 | Confirmed | — |
| INF-02 | Confirmed | Also disable `/admin/email/test` in production (P2-05). |
| INF-03 | **Extended** | The withdrawal cleanup cron notifies rows it didn't actually expire (`withdrawals.cleanup.service.ts:98-111`). The pledge cron has no batch limit, no logging and no overlap guard (P2-23). |
| INF-04 | **Extended, and corrected** | Also unbounded:<br>• the transaction collector, which loads the tenant's whole history on every list and dashboard call (`warehouse-manager.service.ts:1462-1504`)<br>• `/admin/clients` (no pagination)<br>• `/admin/activities` (limit uncapped)<br>• the GA overview, which loads every active lien<br>**Correction:** `/admin/warehouses` and `/admin/managers` already cap `limit` at 100 (`admin-warehouse.service.ts:34`, `managers.service.ts:87`). So the FE's 200-row pickers are already truncated today. |
| FEAT-01 | Confirmed | — |
| FEAT-02 | Confirmed | Pairs with FEE-03 (record what was paid). |
| DATA-01 | **Extended** | Decimal *places* matter as much as the column type (INT-03). |
| API-01 | **Extended** | Validation errors arrive as one joined string (`global-exception.filter.ts:32-34`), so no form can highlight fields. Return `errors[]`. |
| API-02, API-03 | Confirmed | — |
| API-04 | **Corrected** | `/users/me` already returns `roles[]` (`users.service.ts:114`). Still missing: `tenantId` and `warehouseId`. This matters today: the FE copies both from `/users/me`, so every refetch overwrites them with `undefined` (FE `src/contexts/auth-context.tsx:118-126`). |
| API-05 | **Extended** | The CANCELLED filter on `/receipts` *includes* SPLIT parents (`receipts.service.ts:44` is overwritten at `:53-54`). |
| API-06, API-08 | Confirmed | — |
| API-07 | **Extended** | Windows don't align with their buckets, `range=3m` silently returns `[]`, and a date-only `to` excludes that day (P2-31). |
| API-09 | Confirmed | Detail responses must also stop returning raw rows (EXP-01). |
| DATA-02 | **Extended** | The printable card says its QR code "can be scanned to verify your identity" (FE `settings-setup/id-card.tsx:69, 151, 163`). The QR is unsigned JSON, and there is no verification endpoint. Either sign it and add a verify route, or remove the claim. |
| CLEAN-01 | **Extended** | Also: a stale tracked `prisma/generated/prisma/client/schema.prisma`; a boilerplate README. The CLEAN-01 note about `/admin/tenants/:id/managers` returning TAs is correct (`admin-tenants.service.ts:453-455`); the GA spec §9.4 is the stale one. |
| PROD-01 | **Extended** | `CreateTradeDto` has no `pricePerUnit` (`trades.dto.ts:6-18`), so validation strips the price before it reaches the service. |
| Contract table "Error codes the FE branches on" | **Corrected** | The FE has no branch for most of the collateral codes listed (`RECEIPT_NOT_PLEDGEABLE`, `LIEN_NOT_ACTIVE`, `ACTIVE_LIENS_EXIST`, …). `ORG_OFFBOARDED` is never thrown. See FE-2 and FE-8. |

---

## 3. Part A — Logic and security

### 3.1 Credentials and data exposure (EXP)

#### EXP-01 — Warehouse desk password hashes are returned by the API · P0
- **Evidence:** `Warehouse` holds the shared desk login `email` and `passwordHash` (`prisma/schema.prisma:553-556`). No projection or global `omit` removes them (`src/prisma/prisma.service.ts:16-23`). They reach:
  - **Clients:** `GET /me/transactions/:type/:id` includes `receipt.warehouse` and returns the raw row as `record` (`src/me/me.service.ts:188-244`).
  - **Any WM in the tenant, and TA/GA:**
    - `GET /manager/transactions/:type/:id` and `GET /transactions/:id` (`warehouse-manager.service.ts:1642-1697`)
    - `GET /admin/receipts/:id` (`admin-receipt.service.ts:289-321`, returned via `{ ...r }` at `:161-168`)
  - **TA/GA:**
    - the warehouse list, detail and PATCH (`admin-warehouse.service.ts:89-91`, `:448`)
    - `GET /admin/managers/:id/warehouses` (`managers.service.ts:238-253`)
    - `GET /admin/storage-fee-policies` (`admin-config.service.ts:47-51`)
- **Impact:** a client can take the bcrypt hash of their warehouse's desk password and guess it offline. The password rule is only 8 characters with mixed case and a digit. With it they can sign in at the desk and pick any manager on the roster (AZ-05), which is a full warehouse-manager session.
- **Fix:**
  1. Add a Prisma global omit in `PrismaService`: `omit: { user: { password: true, transactionPinHash: true }, warehouse: { passwordHash: true } }` (available since Prisma 6.2; the repo is on 6.19.3). The auth code opts back in per query with `omit: { passwordHash: false }` or an explicit `select`.
  2. Replace every raw `record:` and `...r` spread with explicit projections. For a warehouse that is `{ id, name, code, location }`.
  3. At go-live, force every desk password to rotate (`mustChangePassword = true` on all warehouses). These hashes have been served in every environment so far.
- **Done when:**
  - An e2e "secret scanner" walks the responses of every GET the FE uses, for each role, and fails on any key named `password`, `passwordHash`, `transactionPinHash`, `codeHash` or `tokenHash`.
  - `grep -rn "warehouse: true" src` shows no serialized path.

#### EXP-02 — Client and manager password and PIN hashes are returned by the API · P0
- **Evidence:**
  - `GET /admin/withdrawals/pending` (roles WM, TA, GA) uses `include: { client: true }`, which is the full User row (`admin-withdrawal.service.ts:37-48`; `admin-withdrawal.controller.ts:11, 19-23`).
  - Manager activate, deactivate and suspend return the updated User row without a `select` (`managers.service.ts:548-561`).
  - `POST /admin/clients` returns the created row (`admin-client.service.ts:79-94`).
  - The hashes are at `prisma/schema.prisma:419` and `:448`.
- **Impact:** any warehouse manager receives the bcrypt hash of each paying client's password and 4-digit PIN. A 4-digit PIN has 10,000 possible values, so its hash falls offline in minutes. That defeats the PIN step-up on transactions.
- **Fix:** the global omit from EXP-01, plus explicit selects on these three paths. If current data is carried into production, require affected clients to reset their PIN.
- **Done when:** the secret scanner from EXP-01 passes for `/admin/withdrawals/pending` and the manager status actions.

#### EXP-03 — Document URLs are stored unvalidated, and the frontend sends its bearer token to them · P0 · FE
- **Evidence:**
  - Backend:
    - `OnboardWarehouseDto.agreementDocUrl` is only `@IsString() @MinLength(1)` (`financier-orgs/dto/financier-orgs.dto.ts:144-146`). It is stored as given (`warehouse-links.service.ts:362-370`) and listed to TA/GA.
    - `ForceReleaseDto.courtOrderDocUrl` is `@IsString() @IsNotEmpty()` (`admin-liens/dto/force-release.dto.ts:20`). The comment at `:12-16` says the storage layer validated it; nothing does. It is stored at `admin-liens.service.ts:90`.
    - `licenseDocUrl` and `logoUrl` on tenants and financier orgs are the same.
    - `StorageService.assertOwnedUrls` exists (`storage.service.ts:164-189`), but only `users.service.ts:36` and `warehouse-manager.service.ts:249, 2896` call it.
  - Frontend:
    - `DocumentViewerModal` fetches the stored URL through the shared axios instance (`secure-store-fe/src/components/shared/document-viewer-modal.tsx:44-45`).
    - The request interceptor adds `Authorization: Bearer …` to every request (`src/lib/axios-config.ts:79-83`), and axios uses an absolute URL as given.
- **Impact:**
  - A URL supplied by a financier user makes a TA's or GA's browser send its bearer token to that host when they click View. The token is valid for 24 hours and can't be revoked (AUTH-01).
  - A force-release audit record can point at nothing.
- **Fix:**
  - Backend:
    - Accept a storage *key*, not a URL.
    - Verify it with `assertOwnedUrls`, the kind's key prefix (`agreement-docs/`, `court-orders/`, `license-docs/`, …) and an existence check.
    - Persist keys (see OPS-05).
  - Frontend:
    - Attach `Authorization` only when the request's origin is the API origin.
    - Sandbox the viewer `<iframe>` (`document-viewer-modal.tsx:107`).
- **Done when:** onboarding with `https://example.org/a.pdf` returns 400, and the FE viewer sends no `Authorization` header off-origin.

#### EXP-04 — Financiers see stock value and client counts for warehouses they aren't approved at · P1
- **Evidence:** `GET /financier/warehouses` lists links of every status and computes rollups for each (`warehouse-links.service.ts:150-193`). Those rollups are built from every receipt in the warehouse (`:222-259`). Onboarding creates a PENDING link without approval (`:320-374`).
- **Impact:** a bank can request onboarding at every warehouse and read their total stock value and client counts, before approval and after rejection.
- **Fix:** return rollups only for ACTIVE links, and `null` otherwise.

#### EXP-05 — Every tenant admin can list every bank's staff · P1
- **Evidence:** the class-level `@Roles('TENANT_ADMIN','GLOBAL_ADMIN')` (`financier-orgs.controller.ts:51`) also covers `GET /admin/financiers/:id/users` (`:111-118`). That route returns login aliases, contact emails and phone numbers (`financier-orgs.service.ts:347-361`).
- **Fix:** make it GLOBAL_ADMIN only, or return only name and status to TAs (decision D-7).

#### EXP-06 — After a trade settles, the seller keeps seeing the buyer's activity on the lot · P1
- **Evidence:**
  - Settlement re-owns the seller's node in place (`inventory-ledger.service.ts:950-957`).
  - The seller's `GET /me/transactions/TRADE/:id` returns the full lineage and event timeline, with no owner filter (`me.service.ts:227-250`; `inventory-query.service.ts:295-309`). That includes pledge metadata such as the financier id (`pledges.service.ts:458`).
- **Fix:** mint a new node for the buyer and mark the sold node `TRADED_OUT` (decision D-9), or cut the lineage for non-owners. Filter encumbrance leaves by `clientId`.

### 3.2 Authorization and scoping (AZ)

#### AZ-01 — Raw request bodies are written straight into Prisma · P0
- **Evidence:**
  - `ValidationPipe({ whitelist: true, transform: true })` (`src/main.ts:65`) only filters class-typed bodies. `@Body() body: any` passes through untouched.
  - Affected routes:

    | Route | Controller | Service |
    |---|---|---|
    | `POST /admin/warehouses`, `PATCH /admin/warehouses/:id` | `admin-warehouse.controller.ts:133-147` | `admin-warehouse.service.ts:383-392` (spread), `:448` (`data: dto`) |
    | commodity create/update, parameter update | `grading.controller.ts:65, 76, 114, 125` | `grading.service.ts:40, 61, 136` |
    | fee policy create/update | `storage-fees.controller.ts:85, 94` | `storage-fees.service.ts:62-63, 87` |
    | `POST /admin/clients` | `admin-client.controller.ts:25` | — |

  - The generated update inputs for Warehouse and Commodity accept nested `receipts` writes (`receipts?: ReceiptUpdateManyWithoutWarehouseNestedInput` in `node_modules/.prisma/client/index.d.ts`), and the unchecked inputs accept `tenantId`.
- **Impact:** a tenant admin can:
  - change receipts' status, quantity or owner through a warehouse or commodity PATCH, with no inventory event. For example, releasing a bank's lien without the bank.
  - move a fee policy or warehouse into another tenant;
  - set the desk `passwordHash` directly.

  Unknown fields also produce 500s.
- **Fix:**
  - Give every body a typed DTO, and build Prisma `data` field by field.
  - Set `forbidNonWhitelisted: true`.
  - Add a lint rule that rejects `@Body()` typed `any`.
  - Optional defence in depth: a database trigger that rejects `UPDATE` of `receipts.quantity`, which the schema already documents as write-once.
- **Done when:** `PATCH /admin/warehouses/:id` with `{ "tenantId": "…" }` or `{ "receipts": { … } }` returns 400, and the lint rule passes.

#### AZ-02 — A tenant admin can obtain a warehouse-manager session in another tenant · P0
- **Evidence:**
  - `assignManagers` and `createWarehouse` (`managerIds`) insert assignment rows for any user ids. Only the warehouse is tenant-checked (`admin-warehouse.service.ts:502-536, 411-419`).
  - `selectManager` matches the assignment on the *warehouse's* tenant but never compares it with `manager.tenantId` (`warehouse-auth.service.ts:130-146`). It then signs `tenantId: manager.tenantId` (`:159-166`).
  - Roster user ids are returned to anyone with a desk credential (`:227-236`).
- **Impact:** a TA of tenant A can:
  1. add a manager of tenant B to A's warehouse roster;
  2. sign in at A's desk (the TA controls that credential);
  3. receive a 24-hour session as B's manager, inside tenant B.
- **Fix:**
  - Validate ids: same tenant, WAREHOUSE_MANAGER role, ACTIVE.
  - Add `manager: { tenantId: payload.tenantId }` to both queries in `warehouse-auth.service.ts`.
  - Run a one-off SQL check for assignment rows whose tenant differs from the manager's.
- **Done when:** assigning a user from another tenant returns 400, and `select-manager` with a mismatched assignment returns 401.

#### AZ-03 — `POST /admin/clients` creates accounts with a fixed password · P0
- **Evidence:** `bcrypt.hash(dto.password || 'ChangeMe123!', 10)` (`admin-client.service.ts:77`). Login aliases are predictable (`firstname.lastname@securestore.com`, `:41-58`). The route is open to TA and GA (`admin-client.controller.ts:11, 23-25`). The FE never calls it; client registration uses `POST /manager/clients`.
- **Impact:** any client created here without a password can be signed into by anyone who knows their name.
- **Fix:** delete the route and its service method.
- **Done when:** the route returns 404.

#### AZ-04 — Warehouse managers aren't limited to their warehouses outside the `/manager` lists · P1
- **Evidence:**
  - WM is in `PRIVILEGED_ROLES` (`src/common/scope.util.ts:6-10`). So `/receipts`, `/receipts/:id`, `/withdrawals`, `/trades`, `/loans/:id` and `/dashboard/*` are tenant-wide for a WM.
  - Three WM detail methods skip `WarehouseScopeService`:
    - `/manager/receipts/:id` (`warehouse-manager.service.ts:1157-1159` → `inventory-query.service.ts:170-171`)
    - `/manager/withdrawals/:id` (`:1388-1398`, which also returns the client's email)
    - `/manager/transactions/:type/:id` (`:1631-1699`)
  - `POST /withdrawals/:id/complete` allows WM with no scope check (`withdrawals.controller.ts:200-213`). The WM's own dispatch route does check scope (`warehouse-manager.service.ts:3153`).
- **Impact:** a manager at warehouse A can read other warehouses' clients, receipts and withdrawals, and dispatch warehouse B's approved withdrawal.
- **Fix:**
  - Decision D-1 (recommended: assigned warehouses only).
  - Remove WM from `PRIVILEGED_ROLES` and apply `WarehouseScopeService` in the generic services.
  - Scope the three detail methods.
  - Remove WM from `/withdrawals/:id/complete`.

#### AZ-05 — Warehouse desk: identity is self-declared, and the shared password isn't always rotated · P1
- **Evidence:**
  - `select-manager` needs only a rostered manager id (`warehouse-auth.service.ts:125-183`).
  - Only the warehouse-centric assign path forces a password rotation (`admin-warehouse.service.ts:529-535`). The manager-centric assign and unassign paths don't (`managers.service.ts:580-638`), and the FE's manager screen uses those.
  - The 10-minute change token is reusable (`warehouse-auth.service.ts:99-122`).
- **Impact:**
  - Anyone with the desk password can act as any rostered manager.
  - A removed manager still knows the password.
  - Attribution of deposits and dispatches rests on who the user *said* they were, which weakens SEC-05.
- **Fix:**
  - Require a per-manager secret (a personal PIN or password) at the select step (decision D-12).
  - Rotate on every roster add or remove, from any path. Centralise assignment changes in one service.
  - Make the change token single-use.

#### AZ-06 — Suspending a tenant doesn't stop its staff · P1
- **Evidence:**
  - The only tenant-status check is in `/auth/login` (`auth.service.ts:88-100`). The desk path never loads the tenant (`warehouse-auth.service.ts:52-183`).
  - Any user who also holds CLIENT is exempt (`auth.service.ts:90, 94`), yet their token carries all their roles (`:102-108`).
- **Fix:**
  - Check tenant status in all three desk steps.
  - For a SUSPENDED EXTERNAL tenant, issue CLIENT-only tokens, or refuse staff roles.

#### AZ-07 — Tenant-admin routes accept other tenants' ids · P1
- **Evidence:**
  - The grading-parameter upsert keys on `(commodityId, name)` with no commodity-tenant check (`admin-config.service.ts:24-44`).
  - `commodityIds` on warehouse create (`admin-warehouse.service.ts:394-408`) and `warehouseIds` in grading (`grading.service.ts:158-178`) are not validated.
  - Ledger idempotency keys carry no tenant (`RECEIPT:${id}:approve|reject`, `admin-receipt.service.ts:506, 563`). A replay returns the other tenant's receipt (`inventory-ledger.service.ts:51-54, 84-89`), and notifications are looked up without a tenant (`admin-receipt.service.ts:509-545`).
- **Impact:** given another tenant's id, a TA can change that tenant's grading thresholds or read one of its receipts. The other tenant's users then receive notifications stamped with the wrong tenant.
- **Fix:**
  - Tenant-check every foreign id.
  - Prefix ledger idempotency keys with the tenant id, and verify the tenant on replay.

#### AZ-08 — Staff can withdraw or list a client's goods without the client's confirmation · P1 · decision D-2
- **Evidence:** `assertTransactionAuth` returns immediately when the client's 2FA is off (`security.service.ts:451`), and 2FA is off by default (`schema.prisma:450`). This covers the on-behalf routes `/manager/clients/:id/withdrawals` and `/manager/clients/:id/trades`.
- **Impact:** a manager can file a depositor's withdrawal or trade listing. Once a TA approves it, the goods leave with nothing from the depositor.
- **Fix (recommended):**
  - Always require an OTP sent to the depositor for on-behalf withdrawals and trades, the way `PLEDGE_ACCEPT` and `RELEASE_APPROVE` already force one (`security.service.ts:259-263`).
  - Bind the OTP to the specific request.

#### AZ-09 — Step-up (PIN and OTP) gaps · P1
- **Evidence:**
  - **OTP use isn't atomic.** `consumeOtp` reads, then updates without a condition (`security.service.ts:375-420`). One code can authorise two concurrent requests, and parallel wrong guesses can slip past the 5-attempt cap.
  - **Pledges have no step-up.** `POST /me/pledges` strips `pin` and `otp`, because `CreatePledgeDto` doesn't declare them (`pledges.dto.ts:22-35`), and it never calls `assertTransactionAuth`.
  - **On-behalf confirm-payment ignores its OTP.** The route has no body (`withdrawals.controller.ts:150-169`), so the OTP the FE collects is ignored. That leaves a live WITHDRAWAL code with the manager for 10 minutes.
  - **Financier OTPs aren't tied to a request.** They ignore `resourceId` (`pledges.financier.controller.ts:125-132`), and report a 300-second lifetime for codes that actually last 600 seconds (`security.service.ts:18`).
  - **The WM OTP request accepts any purpose,** including CHANGE_PASSWORD (`warehouse-manager.controller.ts:505`).
  - **OTPs are spent before the business checks run** (`withdrawals.service.ts:309-315`), so a request that fails validation burns the code.
- **Fix:**
  - Consume atomically: `updateMany({ where: { id, usedAt: null, attempts: { lt: 5 } } })`, then check the count.
  - Bind codes to a resource id.
  - Enforce PIN and OTP on pledge create.
  - Consume the OTP at on-behalf confirm-payment, or drop the FE step.
  - Validate the purpose.
  - Consume the OTP inside the business transaction, after validation passes.

### 3.3 Inventory and collateral integrity (INT)

The ledger's core is sound: holds lock the row, run in a serializable transaction and re-check status (Appendix A). The problems are in the **callers**. Business rows and ledger steps are written in separate transactions, and status changes are unconditional writes.

**Shared fix (do this first):** give the ledger methods an optional transaction parameter. `transferAndRelease` already does this via `withinTx`. Then add one helper that performs a conditional status transition (`updateMany({ where: { id, status: expected } })`, abort when the count is 0) together with the ledger step, in the same serializable transaction. INT-01 to INT-06 all use it.

#### INT-01 — Accept racing cancel, reject or expiry can create a lien over free goods · P0
- **Evidence:**
  - `release()` accepts any held status, including `HELD_LIEN` (`inventory-ledger.service.ts:464-470, 509-537`; `inventory.types.ts:70-76`).
  - Cancel reads the status (`pledges.service.ts:528-538`), releases the leaf (`:541-549`), then writes CANCELLED unconditionally (`:551-554`). Reject (`:734-752`) and the expiry cron (`:800-810`) follow the same pattern.
  - Accept flips the leaf to `HELD_LIEN` in one transaction (`:667-674`), then creates the Lien and sets ACCEPTED in a second one (`:677-699`).
- **Impact:** if a cancel, reject or expiry lands between accept's two commits, the leaf returns to ACTIVE, and accept still creates an ACTIVE lien over it. The bank then holds a lien on goods the client can withdraw. That lien can never be released, because release needs a held leaf, and it blocks offboarding permanently.
- **Fix:**
  - Run each transition in one transaction: a conditional `pledge.updateMany({ where: { id, status: 'PENDING' } })`, the ledger step, and (for accept) the lien insert.
  - Give `release()` an expected status: pledge paths may release only `HELD_PLEDGE_PENDING`, and lien paths only `HELD_LIEN`.
- **Done when:** a concurrency test running 20 parallel accept/cancel pairs always ends in one of two states:
  - ACCEPTED, with the leaf `HELD_LIEN` and a lien; or
  - CANCELLED, with the leaf ACTIVE and no lien.

  Never a mix of the two.

#### INT-02 — Release approval isn't atomic, and a retry corrupts the lien balance · P0
- **Evidence:**
  - Create checks each line on its own, so duplicate `lienId` lines pass (`release-requests.service.ts:136-189`). The DTO has no uniqueness rule or size cap (`dto/release-requests.dto.ts:43-47`).
  - Approve loads each lien once (`:364-381`) and consumes the OTP (`:412-416`). It then loops with a separate transaction per line (`:418-456`), and finally sets APPROVED unconditionally (`:458-465`).
  - On retry, finished ledger steps replay through their idempotency key without changing anything. But `remainingQuantity: line.lien.remainingQuantity.minus(line.quantity)` (`:451`) subtracts the quantity a second time.
- **Impact:** the code comment tells operators to retry after a failure (`:354-356`). Any mid-loop failure followed by a retry records less lien remaining than the goods still held. A later "full" release then frees the whole leaf, and the bank loses collateral. Duplicate lines leave requests half-applied and stuck.
- **Fix:**
  - Approve in one transaction:
    - lock the request and its liens;
    - sum the lines per lien;
    - recompute from fresh state;
    - take `remainingQuantity` from the held leaf's actual quantity.
  - Reject duplicate `lienId`s, and add `@ArrayMaxSize`.
- **Done when:**
  - Duplicate lines return 400.
  - A forced failure after line 1, followed by a retry, leaves `lien.remainingQuantity` equal to the held leaf's quantity.

#### INT-03 — Quantities with more than 3 decimal places mint or destroy volume · P0
- **Evidence:**
  - `Receipt.quantity` is `Decimal(18,3)` (`schema.prisma:689`), but Pledge, Lien and ReleaseRequestLine quantities are `Decimal(20,4)` (`:1518, 1583, 1656`).
  - The DTOs accept 4 decimal places (`pledges.dto.ts:27`; `release-requests.dto.ts:24`). Withdrawal, trade and deposit quantities are unbounded numbers (`withdrawals.dto.ts:7-8`; `warehouse-manager/dto/wm.dto.ts:345`).
  - The ledger writes each child's raw value (`inventory-ledger.service.ts:115, 131-140, 655, 674`), and Postgres rounds each one to 3 places independently.
- **Impact:** children stop summing to their parent. For example, a client pledges 0.0005 of a 10.000 leaf:
  - It is stored as 0.001 held plus 10.000 remainder.
  - Cancelling returns 0.001, so the client gains 0.001 per cycle, as often as they like.

  The domain audit reproduced this and turned 10.000 into 11.000 over 1,000 cycles. Liens recorded to 4 places also drift away from their 3-place leaves, which can make a valid release impossible.
- **Fix:**
  - Reject more than 3 decimal places at every DTO that reaches a receipt, and whole numbers only for BAG and UNIT.
  - Assert the same in the ledger: `qty.decimalPlaces() <= 3`, and primary + remainder = parent before commit.
  - Migrate the collateral columns to `(18,3)`.
  - Run `InventoryReconService` on a schedule, parameterising its SQL first (P2-12).
- **Done when:** `"0.0005"` returns 400 at every entry point, and reconciliation passes on a staging copy.

#### INT-04 — Withdrawal, release, loan, link and force-release transitions aren't conditional or atomic · P1
- **Evidence:** each of these reads the status, then writes unconditionally, with the ledger step in its own transaction:
  - withdrawal confirm (`withdrawals.service.ts:629-664`), approve (`:690-710`) and reject (`:766-798`)
  - release-request approve, reject and cancel (`release-requests.service.ts:458-465, 498-506, 275-281`)
  - loans (`loans.service.ts:196-283`)
  - warehouse-link approve and reject (`warehouse-links.service.ts:511, 606`)
  - force release, which spans two transactions (`admin-liens.service.ts:74-101`)
- **Impact:** examples from the withdrawal flow:
  - A reject racing a confirm leaves a REJECTED withdrawal whose goods stay held.
  - An approve racing a reject leaves an APPROVED withdrawal whose hold was released. Dispatch then fails forever, and the goods can be spent again.
- **Fix:** the shared fix above.

#### INT-05 — Creating a pledge, trade or loan can leave goods locked with no record · P1
- **Evidence:** each of these commits the ledger hold first, then inserts the business row separately:
  - pledges (`pledges.service.ts:449-478`)
  - trades (`trades.service.ts:136-163`)
  - loans (`loans.service.ts:126-155`)
- **Impact:** if the process fails between the two steps, the volume stays held forever. Nothing references it, so nothing can release it.
- **Fix:** insert the row inside the hold transaction.

#### INT-06 — Dispatch marks goods withdrawn before computing the fee · P1
- **Evidence:**
  1. `consume` commits (`withdrawals.service.ts:836-841`).
  2. `resolvePolicy` and `calculateFee` run next, and either can throw (`:846-862`).
  3. COMPLETED is written last (`:865-873`).
- **Impact:** if the policy was changed after approval, the goods are recorded as gone while the request stays APPROVED, and every retry fails. A later reject leaves the request REJECTED with the goods already gone.
- **Fix:** compute the fee first, falling back to the fee locked at payment (FEE-03). Then consume and write COMPLETED in one transaction.

#### INT-07 — Offboarding ignores pending pledges; accept doesn't re-check the link or org · P1 · decision D-4
- **Evidence:**
  - Link offboarding counts only liens (`warehouse-links.service.ts:414-431`); org offboarding does the same (`financier-orgs.service.ts:460-477`).
  - Accept never re-reads the link or the org (`pledges.service.ts:628-699`).
  - The GA table's `lienCount` counts only ACTIVE liens, not PARTIALLY_RELEASED ones (`financier-orgs.service.ts:612`).
- **Impact:** a bank can offboard a warehouse, or be offboarded, and then accept its pending pledges. That creates liens under a terminated relationship.
- **Fix:**
  - In the accept transaction, require an ACTIVE link and an ACTIVE org.
  - On offboard, auto-reject pending pledges (releasing their holds) or block the offboard (decision D-4).
  - Count PARTIALLY_RELEASED liens in `lienCount`.

### 3.4 Broken end-to-end flows (FLOW)

#### FLOW-01 — A second tenant can't register clients or create commodities · P0
- **Evidence:**
  - `ClientProfile.clientCode` is unique across the platform (`schema.prisma:810`), but codes are numbered per tenant: `count({ where: { tenantId } })` produces `CLT-<year>-<n+1>` (`warehouse-manager.service.ts:96-100`), with no retry.
  - `Commodity.name` and `Commodity.code` are unique across the platform (`schema.prisma:576, 586`), while commodities are created per tenant (`grading.service.ts:39-41`).
  - `Warehouse.code` is also unique across the platform (`:541`).
  - Unique violations surface as 500s (SEC-10).
- **Impact:**
  - Every new tenant's first client gets `CLT-2026-0001`, which already exists, so registration fails. It keeps failing, because the tenant's count never increases.
  - A second tenant can't create "Maize".
  - This is hidden today only because one tenant operates.
- **Fix:**
  - A migration to per-tenant uniqueness: `@@unique([tenantId, clientCode])`; `[tenantId, name]` and `[tenantId, code]` on Commodity; `[tenantId, code]` on Warehouse. Drop the platform-wide constraints.
  - Generate client codes from a per-tenant sequence, or retry on a unique violation.
  - Map unique violations to 409 (ROB-02).
- **Done when:** in an e2e test, two tenants each register their first client and each create "Maize".

#### FLOW-02 — A wrong PIN or current password logs the user out · P1
- **Evidence:**
  - The backend returns 401 for:
    - `PIN_INCORRECT` (`security.service.ts:108, 470`)
    - a wrong current password (`users.service.ts:156`; `me.service.ts:830`)
  - The FE ends the session on any 401 outside `/auth/*` (FE `src/lib/axios-config.ts:101-109`).
- **Impact:** a mistyped PIN during a withdrawal, or a mistyped current password, signs the user out and loses the form.
- **Fix:** return 403 with codes `PIN_INCORRECT` and `PASSWORD_INCORRECT`. Keep 401 for authentication only.

#### FLOW-03 — Clients and managers can't cancel a pending withdrawal · P1 · FE
- **Evidence:**
  - The FE's "Cancel" and "Cancel & start over" call `POST /withdrawals/:id/reject` (FE `src/hooks/withdrawals/use-cancel-pending-withdrawal.ts:31`).
  - That route is TA/GA only, and it has no body, so the reason is also dropped (`withdrawals.controller.ts:186-197`).
- **Impact:** clients and managers get 403. The request sits until the cron removes it, 30 to 40 minutes later.
- **Fix:**
  - Add `POST /withdrawals/:id/cancel` for the owner or an assigned manager: PENDING_PAYMENT only, conditional, recording the actor and reason.
  - The FE switches to it.

#### FLOW-04 — "Request release" finds no liens when opened from the liened receipt · P1
- **Evidence:**
  - Encumbrance only works when given the tree's root. It looks up liens by `receipt.rootReceiptId = <queried id>` and pledges by `receiptId = <queried id>` (`pledges.service.ts:104-200`).
  - `/receipts` hides SPLIT nodes (`receipts.service.ts:44`), so the FE passes a leaf id (FE `receipt-detail-modal.tsx:516-521`; `request-release-modal.tsx:32-56`).
  - Separately, receipt detail returns `warehouse: { name, location }` but no `warehouseId` (`inventory-query.service.ts:216-248`). The FE passes `data?.warehouseId` to the financier picker (FE `receipt-detail-modal.tsx:638`), so "Pledge to financier" on a receipt never loads the list of financiers.
- **Impact:**
  - Opening the liened receipt shows "liened 40" and "No active liens", and no release can be requested.
  - Pledging from the receipt view is blocked. Only the `/financing` page works.
- **Fix:**
  - Resolve by tree: liens whose `receiptId` is one of the caller's `HELD_LIEN` leaves under `node.rootReceiptId`; pledges by `heldReceiptId`; `releasePending` by `lienId`.
  - Return `warehouseId` on receipt detail.
  - In `createPledge`, accept only ACTIVE leaves (remove the SPLIT and PENDING_APPROVAL allowance at `pledges.service.ts:376-380`).

#### FLOW-05 — Client and admin position views ignore pledges and liens · P1
- **Evidence:**
  - "Pledged" counts `HELD_LOAN` only (`me.service.ts:460-462`).
  - `/me/transactions` maps PLEDGE to LOAN (`:146-148`), and the stats return `pledges: loans` (`:287`).
  - The commodity breakdown excludes `HELD_PLEDGE_PENDING` and `HELD_LIEN` (`dashboard.service.ts:112-130`).
  - The TA dashboard summary counts ACTIVE only (`warehouse-manager.service.ts:1973-2035`).
  - The stock summary uses ACTIVE + HELD_LOAN + HELD_TRADE (`admin-report.service.ts:8-18`).
- **Impact:** a client with 60 of 100 MT under lien sees "Pledged 0", "Stored 40 MT" and an empty Pledges tab. The TA dashboard under-reports the warehouse by 60 MT.
- **Fix:**
  - Adopt one stock model in a shared constant:
    - available = ACTIVE;
    - encumbered = broken down by hold type;
    - in-warehouse = available + encumbered.
  - Expose it through the currently unused `InventoryQueryService.getBalance` (`inventory-query.service.ts:21-66`).
  - Add pledges and release requests to `/me/transactions`.

#### FLOW-06 — The trade marketplace returns 404, sellers can't delist, and the price is dropped · P1 · FE
- **Evidence:**
  - The FE calls `GET /trades/listings` (FE `src/api/endpoints/trades.ts:14`). No such route exists, so `GET /trades/:id` catches it and returns 404 (`trades.controller.ts:110-119`).
  - Cancel is TA/GA only (`:95-107`), and a listing holds the whole receipt with no expiry (`trades.service.ts:136-145`).
  - `CreateTradeDto` has no `pricePerUnit` (`trades.dto.ts:6-18`).
- **Fix:**
  - Add a listings endpoint, or switch the FE to `GET /trades`.
  - Let the seller cancel (conditional, releasing the hold), and give listings an expiry.
  - Settle pricing through decision D-9.

#### FLOW-07 — A manager, once unassigned, can never be reassigned to that warehouse · P1
- **Evidence:** `@@unique([warehouseId, managerId])` (`schema.prisma:670`) combined with a soft unassign (`managers.service.ts:624-638`). Reassignment calls `createMany` without `skipDuplicates` (`admin-warehouse.service.ts:519-526`; `managers.service.ts:604-612`), which hits a unique violation and returns 500.
- **Fix:** reactivate the existing row (set `unassignedAt` to null and refresh `assignedBy`/`assignedAt`), or use a partial unique index on active rows. Either way, the desk password rotation from AZ-05 applies.

#### FLOW-08 — A suspended bank can't process releases, so clients' collateral is frozen · P1 · decision D-3
- **Evidence:** release list, detail, approve and reject reject SUSPENDED orgs (`release-requests.service.ts:70-82`; `liens.service.ts:49-54`). The schema contract says the opposite: "existing liens remain visible and approvable" (`schema.prisma:229-231`; `financier-orgs.controller.ts:125`).
- **Fix:** for SUSPENDED orgs, allow reads, release decisions and the OTP request. Keep blocking accept, onboarding and settings.

#### FLOW-09 — There's no way to add or recover a tenant admin after onboarding · P1
- **Evidence:**
  - A TA is created only inside `createTenant` (`admin-tenants.service.ts:229-239`).
  - `/admin/users` has only disable and enable (`admin-users.controller.ts:39-62`).
  - Forgot-password goes to the stored contact email.
- **Impact:** if the first admin's email is mistyped, or the only admin leaves, the tenant is unmanageable without direct database access.
- **Fix:** all audited:
  - `POST /admin/tenants/:id/admins` (invite another TA)
  - a GA reset that sends a set-password email
  - a GA contact-email edit

#### FLOW-10 — Client CSV export fails · P1 · FE
- **Evidence:**
  - The client page calls `GET /transactions/export` (FE `txn-reports-setup.tsx:42-62`), which is TA/GA only (`transactions.controller.ts:25-26`).
  - The CSV comes back as a string wrapped in the JSON envelope (`transactions.service.ts:58-73`).
  - It is capped at 200 rows (`warehouse-manager.service.ts:1622-1623`), with no protection against spreadsheet formulas in cells.
- **Fix:**
  - Add `GET /me/transactions/export`.
  - Stream real CSV with the right headers, bypassing the envelope.
  - Quote per RFC 4180, and prefix any cell starting with `=`, `+`, `-` or `@` with `'`.

#### FLOW-11 — Some commodities can't be withdrawn at all · P1 · decision D-5
- **Evidence:**
  - `calculateFee` converts only METRIC_TON, KILOGRAM and BAG (`storage-fees.service.ts:157-176`). A LITRE, UNIT or METER commodity under a per-MT or per-bag policy throws at every withdrawal stage.
  - A warehouse and commodity with no policy also throws, with no error code (`:136-138`).
- **Fix:**
  - Convert LITRE using `standardDensityKgPerLitre` (already in the schema).
  - Reject incompatible unit and fee-type pairs when the policy is created.
  - Define the "no policy" behaviour (decision D-5), and add the code `STORAGE_FEE_POLICY_MISSING`.

#### FLOW-12 — Welcome emails and credential screens point at the wrong sign-in page · P1
- **Evidence:**
  - The new-client welcome email (`warehouse-manager.service.ts:404-408`) and the new tenant-admin email (`admin-tenants.service.ts:146-150`) both link to `FRONTEND_URL + '/login'`. The FE's route is `/sign-in`; there is no `/login` page (FE `app/(auth)/`).
  - Manager create and reset return a hard-coded `loginUrl: 'https://secure-store-indol.vercel.app/sign-in'` (`managers.service.ts:496, 666`).
  - Only the financier email uses `/sign-in` (`financier-orgs.service.ts:104-108`).
- **Impact:** every newly registered client and tenant admin gets a broken link in their first email. Managers are pointed at a preview deployment.
- **Fix:** build every link from one configured base (OPS-03) and the real routes (`/sign-in`, `/warehouse-sign-in`, `/reset-password`). Add a test that renders each template and checks the link.

#### FLOW-13 — Tenant admins can't save warehouse changes from the UI, and several admin forms return 500 · P1
- **Evidence:** all four are consequences of the untyped bodies in AZ-01; Prisma rejects what the FE sends.
  - The warehouse edit form sends `managerIds` and `commodityIds` with the PATCH (FE `add-warehouse/add-warehouse-form.tsx:137-150`). `updateWarehouse` passes them to `prisma.warehouse.update` (`admin-warehouse.service.ts:448`), which fails with 500.
  - Creating a warehouse without a location returns 500; `location` is optional in the form but required in the schema (`schema.prisma:535`).
  - A storage-fee policy with a blank grace period or late penalty returns 500; both are required columns (`schema.prisma:641-642`).
  - Grading logic "CUSTOM", which the FE offers, isn't in the `GradingLogic` enum (`schema.prisma:110-114`), so it returns 500.
- **Fix:**
  - The AZ-01 DTOs, with explicit defaults and validation messages.
  - Handle manager and commodity changes on edit through the dedicated assign and link endpoints (or accept them in the DTO and apply them explicitly).
  - Align the FE's options and required fields with the DTOs.

#### FLOW-14 — Some edits report success but change nothing, or lose data · P1 · FE
- **Evidence:**
  - **Manager edit.** The drawer always sends `warehouseIds` (FE `managers/add-manager/add-manager-form.tsx:224-238`), but `UpdateManagerDto` has no such field (`managers/dto/manager.dto.ts:151-163`).
    - The change is dropped while the FE says "Manager updated".
    - A manager the admin meant to take off a warehouse keeps the assignment, and with it the desk.
    - This was P2-43.
  - **Organisation client edit.**
    - The form doesn't load existing documents or directors (FE `register-client-form/index.tsx:131-230`).
    - `updateClient` deletes and re-creates both when either is sent (`warehouse-manager.service.ts:2960-3000`).
    - So uploading one document in edit mode deletes the rest. P2-47 suspected this; the code confirms it.
  - **Warehouse edit.** The drawer lets the admin deselect managers and commodities. The PATCH only adds (since phase 0; before, it failed with 500), and the drawer doesn't call the remove endpoints.
- **Fix:**
  - **BE, manager edit:** apply `warehouseIds` through the roster helpers (add and remove, with desk rotation), or reject the field so the FE can't believe it saved.
  - **BE, client edit:** merge client documents and directors by id instead of replacing them.
  - **FE:** FE-21; and don't send documents or directors on client edit until the BE merges. The FE team reports both done (the edit drawers no longer send `warehouseIds`, `documents` or `directors`), so no more data is lost; what remains is the backend half.
- **Done when:** every edit screen either applies each change it shows or doesn't offer it.

### 3.5 Money (FEE)

#### FEE-01 — The per-bag fee counts kilograms when a bag weight is missing · P1
- **Evidence:** `toBags` divides by `bagWeightKg ?? 1` (`storage-fees.service.ts:170-174`). The bag-weight check runs only on create, and only when the policy names a commodity (`:51-60`). It doesn't run on update or in the admin-config create path (`admin-config.service.ts:54-70`).
- **Impact:** a tenant-default PER_BAG_PER_WEEK policy at ₦50, applied to 10 MT stored 4 weeks, bills 10,000 "bags" (₦2,000,000) instead of about ₦40,000.
- **Fix:** throw when the bag weight is missing, and validate on policy create and update.

#### FEE-02 — Grace period, late penalty and billing frequency are shown but never applied · P1 · decision D-6
- **Evidence:** `calculateFee` uses only the fee type and rate (`storage-fees.service.ts:143-188`). The FE shows "N-day grace, X% late penalty" next to the fee (FE `fee-utils.ts:131-141`).
- **Fix:** apply them as defined in decision D-6, or stop displaying them.

#### FEE-03 — The fee is recomputed at dispatch and the amount paid is never recorded · P1 · decision D-5
- **Evidence:**
  - Create stores a provisional fee (`withdrawals.service.ts:442-458`).
  - Confirm records no amount and no payer (`:656-664`).
  - Dispatch overwrites the fee using the current policy, then tells the client the "final fee" after the goods have left (`:865-883`).
- **Fix:**
  - Add `paidAmount`, `paidAt` and `paymentConfirmedById`.
  - Either lock the fee through `plannedDate` at payment (recommended), or record the difference as a balance due that must be settled before consume.

### 3.6 Accountability (AUD)

#### AUD-01 — Actions are recorded without who did them, and key events aren't audited · P1
- **Evidence:**
  - `/withdrawals/:id/approve`, `/reject` and `/complete` pass no actor or reason (`withdrawals.controller.ts:180-213`), so `approvedById` is null. Trade settle and cancel, and loan approve, reject and repay, are the same.
  - The admin-tenants controller never injects the caller. `tenant.created` is stored with `userId: null` (`admin-tenants.service.ts:261`), and suspend and reactivate have no actor either.
  - `financier.created` is attributed to the newly created bank user (`financier-orgs.service.ts:223`).
  - Nothing is logged for financier edits or invites; for managers' edits to client bank details and next of kin (`warehouse-manager.service.ts:2775-2993` — only deposit edits are audited, `:3691`); or for pledge and release decisions.
  - Audit writes are fire-and-forget, after the commit.
- **Fix:**
  - Pass `@CurrentUser('id')` everywhere.
  - Add `createdById` and `paymentConfirmedById`.
  - Write the ActivityLog row in the same transaction as the change.
  - Notify the client when their bank details change.

### 3.7 Platform (MT)

#### MT-01 — Valuations are empty in production · P1
- **Evidence:** only the demo seed writes `CommodityPrice` rows (`prisma/seed.financier.ts:218`). `CommodityPricesService.setPrice` has no callers (`commodity-prices.service.ts:65-96`). Every valuation loop skips a commodity with no price.
- **Impact:** pledge valuations are null, and the GA's lien-value and stored-value KPIs read 0.
- **Fix:**
  - Add reference-price endpoints (FE spec §4.3), validating that the unit matches the commodity's unit and checking the currency.
  - Report how many commodities have no price.

### 3.8 Robustness (ROB)

#### ROB-01 — A database error in a notification helper can crash the process · P1
- **Evidence:**
  - `notifyTenantAdmins` and `notifyWarehouseManagers` do an unguarded lookup (`notifications.service.ts:183-231`).
  - Callers use `void …` with no `catch`: `withdrawals.service.ts:465, 666, 727, 884, 1125`; `trades.service.ts:173, 276`; `loans.service.ts:157, 271, 501`.
  - Node exits on an unhandled rejection by default, and nothing in `src` installs a handler.
- **Fix:**
  - Catch errors inside the helpers.
  - Add a process-level handler that logs the rejection and reports it (OPS-08).

#### ROB-02 — Prisma errors become 500s with internals · P1 · extends SEC-10
- **Evidence:** unique violations in FLOW-01, FLOW-07, force-release double submits and tenant names; not-found errors elsewhere. The filter only understands `HttpException` (`global-exception.filter.ts:24`).
- **Fix:** add a Prisma exception mapping:
  - P2002 → 409, with the field;
  - P2025 → 404;
  - validation errors → 400.

### 3.9 P2 register (post-launch)

| ID | Issue | Evidence | Fix |
|---|---|---|---|
| P2-01 | Password policy is inconsistent: reset allows 6 characters | `auth.service.ts:23`; `auth.dto.ts:22-24` vs `users.service.ts:163` | One policy (≥10 characters, breach check) |
| P2-02 | Login timing reveals which login aliases exist | `auth.service.ts:49` returns before bcrypt | Dummy bcrypt compare |
| P2-03 | OTP stored as unsalted SHA-256 of 6 digits | `security.service.ts:283, 535` | HMAC with a server secret |
| P2-04 | Upload MIME type trusted from the client; extension from the client's filename | `storage.service.ts:79, 220-225` | Magic-byte check; extension from MIME; `nosniff` |
| P2-05 | `/admin/email/test` open to every TA; reveals `TEST_EMAIL_TO` | `email.controller.ts:33, 57-60` | GA-only, and disabled in production |
| P2-06 | A TA can re-enable a manager the GA disabled; nothing stops the last GA being disabled | `managers.service.ts:548-574`; `admin-users.service.ts:37-42, 100-106` | Separate GA lock; keep ≥1 active GA |
| P2-07 | Handlers read raw JWT roles, ignoring `X-Active-Role` | `loans.controller.ts:95`; `withdrawals.controller.ts:137, 161`; `warehouse-manager.controller.ts:574, 588` | Use `effectiveRoles` everywhere |
| P2-08 | Clients can rename their legal name with no step-up or audit | `users.dto.ts:3-18`; `users.service.ts:54-62` | Decision D-8 |
| P2-09 | `WITHDRAWAL_BLOCKED_BY_LIEN` fires before the ownership check and names the wrong user | `withdrawals.service.ts:337-343, 517-553` | Check ownership first |
| P2-10 | Admins can reject paid or approved withdrawals with no refund record | `withdrawals.service.ts:740-800` | Refund state, or block rejection after approval |
| P2-11 | TA activity feed exposes GA identity and platform-event metadata | `admin-activity.service.ts:17-27` | Platform events use `tenantId: null`; project the feed |
| P2-12 | Reconciliation SQL interpolates `tenantId` | `inventory.recon.ts:93-106` | Parameterise before scheduling it (INT-03). **Done in phase 1** |
| P2-13 | Child receipt numbers lose their lineage for about 1 in 2,700 receipts. When the 8 hex characters are all letters, `-[A-Z]+$` strips them, so the base becomes `WR-<year>` | `inventory.tx.ts:79-81`; `inventory-ledger.service.ts:223-225` | Store the base, or derive it from the root row |
| P2-14 | A double-submitted deposit creates two receipts (random idempotency key) | `warehouse-manager.service.ts:3413` | Client-supplied idempotency key |
| P2-15 | Ledger primitives trust their callers: release/consume/transfer accept any held status; `transferOwnership` has no status check. **Phase 1:** release, consume, approveHold, transferAndRelease, releasePartial and transitionPledgeToLien now require the expected status and owning transaction; `transferOwnership` (unused) is unchanged | `inventory-ledger.service.ts:464-470, 509-567, 856-962` | Expected-status and owning-transaction checks |
| P2-16 | Receipt expiry is never set or enforced; reconciliation never runs | `warehouse-manager.service.ts:3404-3421`; `inventory-ledger.service.ts:967` | Decision D-15; schedule reconciliation |
| P2-17 | Force release leaves pending release requests stuck; a double submit returns 500. **Phase 1:** a double submit returns the existing result; stuck requests remain (their approval now fails cleanly with `LIEN_NOT_ACTIVE`) | `admin-liens.service.ts:58-101`; `release-requests.service.ts:393-401` | Cancel those requests in the same transaction; lock the lien |
| P2-18 | Duplicate warehouse links possible; approve and reject unconditional; no TA/GA offboard | `warehouse-links.service.ts:339-374, 511, 606` | Partial unique index; conditional writes; offboard endpoint |
| P2-19 | NIN/BVN uniqueness race; document `scopeRefId` not validated | `warehouse-manager.service.ts:527-581, 2978-2981` | Partial unique indexes; validate the reference |
| P2-20 | Two simultaneous settlements to different buyers both report success; buyer not validated | `trades.service.ts:228-289` | Re-read after transfer; require an ACTIVE CLIENT buyer |
| P2-21 | Legacy loans: amount and financier editable without step-up; no client cancel | `loans.service.ts:387-406` | Decision D-10 (retire `/loans`) |
| P2-22 | Notification writes inside a transaction swallow errors, which aborts the transaction | `notifications.service.ts:129-178` | Don't catch inside a transaction; write after commit |
| P2-23 | Pledge cron has no batch limit, no logging and no overlap guard | `pledges.service.ts:779-835`; `pledges.cleanup.service.ts:23` | Batch, log, `waitForCompletion` |
| P2-24 | A warehouse can be set INACTIVE while holding stock, which blocks desk login | `admin-warehouse.service.ts:443-448` | Block while in-warehouse stock exists |
| P2-25 | `numberOfGrades` unvalidated: 0 makes a commodity ungradeable, a negative value returns 500 | `grading.scorer.ts:40-43` | DTO range; re-validate thresholds on change. **Done in phase 0** (§5.1) |
| P2-26 | Fee math: negative days for future deposit dates, currencies mixed, no rounding | `storage-fees.service.ts:151-153`; `withdrawals.service.ts:434` | Clamp at 0; carry the currency; round to minor units |
| P2-27 | "Under lien" includes pending deposits and non-lien holds; "Cancelled" includes SPLIT parents | `inventory.types.ts:78-111`; `me.service.ts:301, 393-399` | Separate buckets |
| P2-28 | "Last 2 months" deltas count split children as new stock | `me.service.ts:338-371`; `warehouse-manager.service.ts:1978-1993` | Count roots or events |
| P2-29 | Quantities summed across units; utilisation is a raw sum labelled MT | `warehouse-manager.service.ts:2031-2035, 2203-2208`; `dashboard.service.ts:199-211, 340-366`; `admin-report.service.ts:51-58` | Group by unit; use `sumInMt` |
| P2-30 | Provenance shown for split children (approver, manager, grade) is wrong | `inventory-query.service.ts:175-275` | Read these from the root |
| P2-31 | Trend windows misaligned; `range=3m` returns `[]`; date-only `to` excludes that day | `me.service.ts:725-789`; `dashboard.service.ts:158-171` | Align to bucket starts; validate the range |
| P2-32 | GA aggregates: `receiptCount` counts every node; "issued" counts pending and rejected deposits; people counts include disabled users; utilisation capped at 100 | `admin-tenants.service.ts:342, 686-691`; `admin-overview.service.ts:39-41, 71-81, 106-111, 470` | Count roots or live leaves; ACTIVE users only |
| P2-33 | `/admin/activity` severity filter hides rows it labels INFO | `admin-overview.service.ts:519-551` | Always write a severity |
| P2-34 | Lien list prices every row with the first row's tenant | `liens.service.ts:104-108` | Key prices by tenant and commodity |
| P2-35 | Recent-activity titles ignore status; `period` ignored | `dashboard.service.ts:302-324`; `dashboard.controller.ts:47-52` | Derive from status; implement `period` |
| P2-36 | Unvalidated query params (status enums, NaN pages, bad dates) return 500 | e.g. `pledges.service.ts:505`; `release-requests.service.ts:242`; `withdrawals.service.ts:53`; `trades.service.ts:33`; `admin-tenants.service.ts:296-300`; `me.service.ts:142` | Query DTOs (`@IsEnum`, `@IsInt`, `@IsDateString`). **Since phase 0** invalid enums return 400 `INVALID_REQUEST`, not 500; the DTOs are still needed |
| P2-37 | Unbounded arrays (directors, documents, release lines, `measurements`) | `wm.dto.ts:233-245, 327-349`; `release-requests.dto.ts:43-47` | `@ArrayMaxSize`; key caps |
| P2-38 | Tenant create: a missing `firstAdmin` returns 500; names aren't case-insensitive; login alias can be an invalid email (`j..doe@…`) | `admin-tenants/dto/admin-tenants.dto.ts:51-60`; `admin-tenants.service.ts:57-63, 177-185, 208-211` | `@IsDefined`; normalise; restrict alias characters |
| P2-39 | Unbounded loads and N+1 queries on the GA overview and network pages | `admin-overview.service.ts:83-95, 197-213, 257-329, 371-490` | SQL aggregates; pagination |
| P2-40 | Errors the FE has to parse from message text | `inventory.types.ts:25-31`; `storage-fees.service.ts:136-138`; `warehouse-manager.service.ts:3400, 3619, 645-647` | Add codes; use 429 for rate limits |
| P2-41 | Notification preferences stored from `@Body() body: any` and never read | `me.controller.ts:368-372`; `me.service.ts:871-877` | Typed DTO; honour or remove. **Phase 0 typed the body**; honour or remove is still open |
| P2-42 | A hybrid TA+WM acting as WM can still deposit anywhere (raw roles in `assertWarehouseScope`) | `warehouse-manager.service.ts:102-108` | Pass effective roles (P2-07) |
| P2-43 | Manager edit silently drops `warehouseIds` (not in `UpdateManagerDto`) though the FE sends them | `managers/dto/manager.dto.ts:151-163` | Accept them and apply, or remove them from the form. **Moved to FLOW-14 (P1)** |
| P2-44 | Manager permission toggles are stored but never enforced (nothing reads `User.permissions`) | `managers.service.ts:444, 531` | Enforce them, or remove them from the UI |
| P2-45 | Receipt approval `notes` and withdrawal/loan reject `reason` are discarded | `admin-receipt.service.ts:494-498`; `withdrawals.controller.ts:187-197`; `loans.controller.ts:121` | Persist them (AUD-01) |
| P2-46 | `/admin/receipts` ignores `search`. An unrecognised status value is silently dropped, so the FE's PLEDGED/LIEN/TRADED filters return every receipt. "Pending approvals" includes held nodes a TA can't act on | `admin-receipt.service.ts:200-290` (filter at `:218-231`), `:327-375`; same filter in `admin-warehouse.service.ts:252-264` | Implement search; return 400 for an unknown status and publish the options; list only PENDING_APPROVAL roots |
| P2-47 | WM client detail nests organisation data under `organization` and omits `nin`, `bvn`, `description` and `state`, so the edit form can't show them (confirm in a browser that edits preserve directors and documents) | `warehouse-manager.service.ts:2604-2745` | One client projection shared by detail and edit. **The edit data loss is confirmed and tracked as FLOW-14** |

### 3.10 Frontend items found during this audit (for the FE team)

| ID | Item | Evidence | Pairs with |
|---|---|---|---|
| FE-1 | The document viewer and `AuthedImage` attach the bearer token to any absolute URL; the viewer renders any content type in an unsandboxed iframe from a same-origin `blob:` URL. Send the token only to `/store/v1/files/` on the API origin; render only images and PDFs | `document-viewer-modal.tsx:44-45, 107`; `authed-image.tsx:56-58`; `axios-config.ts:79-83` | EXP-03 |
| FE-2 | Coded errors from withdrawal and pledge create go to the 2FA gate, which isn't rendered when 2FA is off. `PENDING_WITHDRAWAL_EXISTS`, `INSUFFICIENT_*` and the pledge codes show nothing; the "resume" modal is unreachable | `step2-withdrawal-summary.tsx:201-228`; `transaction-auth-gate.tsx:120`; `new-pledge-form.tsx:188-192`; `pledge-modal.tsx:113-117` | — |
| FE-3 | The persona switcher appears to revert to the highest role after `/users/me` refetches (found by reading the code; confirm in a browser) | `auth-context.tsx:103-123`; `use-me.ts:37-45` | API-04 |
| FE-4 | Cancel uses the reject route | `use-cancel-pending-withdrawal.ts:31` | FLOW-03 |
| FE-5 | Marketplace uses `/trades/listings`; trade cancel is shown to a TA acting as a client | `marketplace-listings.tsx:22, 29-34` | FLOW-06 |
| FE-6 | Client export calls a TA-only route | `txn-reports-setup.tsx:42-62` | FLOW-10 |
| FE-7 | Financier OTP countdown shows 300 s; codes last 600 s | `pledge-review-drawer.tsx:67-80` | AZ-09 |
| FE-8 | Contract corrections: the error-code list, API-04, `ORG_OFFBOARDED`, and the GA spec §9.4 | see §2 | — |
| FE-9 | Tokens are kept in `localStorage` and there is no Content-Security-Policy, so any XSS exposes the session | `axios-config.ts:9`; `next.config.ts:3-6` | post-launch |
| FE-10 | Notification text never shows: the BE sends `body`, the drawer renders `message`. Most deep links go to pages the role can't open, or to a non-existent `/loan` | FE `notification-drawer.tsx:23-40, 92`; BE `notifications.service.ts:70-81` | — |
| FE-11 | Client type `PROCESSOR` is offered but isn't a BE `ClientType`: create and update return 400, the list filter returns 500. Either add it to the enum (a migration, product call) or remove it from the FE | FE `api/types/wm.ts:29, 778`; `schema.prisma:280-285` | FLOW-13 |
| FE-12 | The TA grading preview reads fields the BE doesn't return (`gradeLabel`, `grade`, `score`, `passed` vs `computedGrade`, `failingParameters`, `perParameter`) | FE `grade-preview-modal.tsx:345-353`; `grading.scorer.ts:93-123` | — |
| FE-13 | The WM withdrawal detail modal expects top-level fields and arrays; the BE returns nested objects, so most sections are blank | FE withdrawal detail modal; `warehouse-manager.service.ts:1400-1433` | API-09 |
| FE-14 | "Invite a colleague" on the financier team modal is shown to TAs, who get 403 | FE `financier-team-modal.tsx:220-231` | EXP-05 |
| FE-15 | The client receipt detail's Total / Available / Withdrawn strip never renders: `quantity` arrives as a string and `quantityAvailable` is absent | FE `receipt-management/receipt-detail-modal.tsx:249-253, 299`; `inventory-query.service.ts:224` | API-03 |
| FE-16 | The TA warehouse-detail normaliser overwrites the commodity and manager lists with `undefined`, so the edit form pre-fills neither | FE `hooks/admin-warehouses/use-admin-warehouse.ts:48-67` | FLOW-13 |
| FE-17 | The add-warehouse form leaves `location` out when it's blank, but a warehouse needs one. Since phase 0 the BE answers 400 with a message (it was a 500); make the field required | FE `add-warehouse-form.tsx:141` | FLOW-13 |
| FE-18 | Grading logic `CUSTOM` is offered but isn't a BE `GradingLogic`. Since phase 0 it returns 400 (it was a 500); remove the option | FE `api/types/grading.ts:8, 95` | FLOW-13 |
| FE-19 | A stored token the BE refuses sends public pages to `/sign-in`: `AuthSessionSync` calls `/users/me` everywhere, and the 401 handler redirects. After the deploy (every token refused), the emailed reset link and `/warehouse-sign-in` land on `/sign-in`. **Ship with the BE deploy** | FE `providers/index.tsx:29-30`; `axios-config.ts:91-113`; `route-guard.tsx:63-73` | SEC-02, OPS-11 |
| FE-20 | Desk forced password change: the form checks only length (the BE also needs upper, lower and a digit); an empty roster still says "pick yourself"; a 401 at select leaves a stale list. Admin screens don't say a roster change forces a new desk password, or show `mustChangePassword`. **Ship with the BE deploy** | FE `warehouse-sign-in.tsx:93-97, 110-113, 141` | EXP-01, AZ-05 |
| FE-21 | Warehouse pickers offer inactive managers, and `INVALID_MANAGER_IDS` / `invalidIds` are shown only as a generic toast. The edit drawer's deselection does nothing, because the PATCH only adds | FE `add-warehouse-form.tsx:94, 306-342`; `assign-managers-modal.tsx:28-33` | AZ-02, FLOW-14 |
| FE-22 | Inputs accept values the BE refuses: decimal grade counts and grace days, and a bag weight of 0. A fee policy can't go back to "all" (send `null`) | FE `add-commodity-modal.tsx`; `add-fee-policy-modal.tsx:143-189, 339-353` | FLOW-13 |
| FE-23 | Error handling: `requestId` isn't shown; `ALREADY_EXISTS` on a field the form doesn't show is silent (tenant create); the error types are stale | FE `notifications.ts:7-21, 120-127`; `use-tenants.ts:98-103` | SEC-10 |
| FE-24 | Now that a wrong PIN or password doesn't sign out: three settings handlers lack `try/catch`, 2FA disable shows two toasts, and trade/withdrawal show a wrong PIN twice | FE `password-settings.tsx:499-519, 759-763, 849-851` | FLOW-02 |
| FE-25 | The credentials modal doesn't show `loginUrl`, reads `managerCode` from the wrong object, and promises a first-sign-in password change that doesn't exist | FE `manager-credentials-modal.tsx:35-80` | FLOW-12, SEC-09 |
| FE-26 | Smaller items. Edit forms can't clear the licence, photos or ID. Pickers ask for `limit=200` (the BE caps at 100). Typing "0.5" may wipe a number input. Photos that need the token are rendered with a plain `<img>` | FE `profile-photo-dropzone.tsx:97-101`; `warehouse-sign-in.tsx:400-408` | P2 |

### 3.11 End-to-end journeys and what blocks them

This is the staging sign-off list. A journey passes when it completes on staging for its role with the listed items fixed. Each journey also needs one negative test: the same action by the wrong role or tenant, which must fail.

| Role | Journey | Blocked by |
|---|---|---|
| All | Sign in, stay signed in, sign out | AUTH-01, AUTH-02, FLOW-02, SEC-01, SEC-02 |
| All | Settings: password, PIN, 2FA, profile photo | FLOW-02, AZ-09, SEC-06, SEC-07, OPS-05 |
| All | Notifications: read them and open the linked item | FE-10, SEC-02 |
| Client | Request a withdrawal, pay, get it approved and dispatched | SEC-03, AZ-09, FLOW-03, FLOW-11, INT-03, INT-04, INT-06, FEE-01…03, FEAT-02, FE-2 |
| Client | Pledge to a bank; see it on the dashboard | INT-01, INT-03, AZ-09, FLOW-04, FLOW-05, MT-01, FE-2 |
| Client | Request a release and get it approved | FLOW-04, INT-02, FLOW-08 |
| Client | List a receipt for trade, and cancel it | FLOW-06, SEC-03, INT-05 |
| Client | Reports, detail and export | EXP-01, FLOW-05, FLOW-10, API-06/07/09 |
| WM | Desk sign-in and pick yourself | AZ-02, AZ-05, AZ-06, EXP-01, SEC-02 |
| WM | Register a client or attach an existing one; the client signs in from the welcome email | FLOW-01, FLOW-12, FE-11, SEC-09, AUD-01 |
| WM | Deposit, grade, get it approved | INT-03, SEC-05, P2-14 |
| WM | Withdrawal or trade on a client's behalf | AZ-08, AZ-09, SEC-03, FLOW-03 |
| WM | Dispatch an approved withdrawal | INT-06, AZ-04, FEE-03 |
| TA | Warehouses, managers and desk credentials | AZ-01, AZ-02, AZ-05, FLOW-07, FLOW-13, EXP-01, EXP-02 |
| TA | Approve and reject deposits and withdrawals | SEC-05, AUD-01, INT-04 |
| TA | Fee policies and grading | AZ-01, AZ-07, FEE-01, FEE-02, FLOW-01, FLOW-13, FE-12 |
| TA | Approve a bank's warehouse link | SCOPE-02, EXP-03, INT-07 |
| Financier | Onboard a warehouse | SCOPE-02, EXP-03, EXP-04, SEC-08 |
| Financier | Accept or reject pledges | INT-01, INT-07, AZ-09, SEC-08 |
| Financier | Approve or reject releases | INT-02, INT-04, FLOW-08 |
| GA | Onboard a tenant, whose admin signs in from the welcome email and registers a client | FLOW-01, FLOW-09, FLOW-12, OPS-02, SEC-09 |
| GA | Suspend and reactivate a tenant | AZ-06, OPS-02 |
| GA | Financier orgs: create, invite, suspend, offboard | SEC-08, INT-07, AUD-01, EXP-05 |
| GA | Force-release a lien with a court order | SCOPE-01, SCOPE-03, EXP-03, INT-04, P2-17 |
| GA | Overview and network pages | MT-01, SCOPE-01, P2-32 |

---

## 4. Part B — Deployment and operations

### 4.1 Where we are today

- **Deployment artefacts:** none in the repo. There is no Dockerfile, Procfile, CI configuration or deployment document, and `README.md` is the Nest starter.
- **Build and tests:**
  - The build doesn't type-check: `nest-cli.json` uses SWC with `"typeCheck": false`.
  - `npx tsc --noEmit` passes today, with 0 errors. That is worth keeping.
  - Unit tests: 9 of 17 suites fail. They are scaffold "should be defined" tests with missing providers; 35 of 44 tests pass.
  - There are no end-to-end tests for authentication or scoping. The ledger e2e test needs a live database.
- **Migrations:** all 21 apply cleanly to an empty Postgres 16. This was checked in a throwaway container on 24 September. One drift: `activity_logs.tenant_id` is `ON DELETE RESTRICT` in the database but `SET NULL` in the schema (migration `20260723100000_ga_alignment_and_utilisation:38` made the column nullable without changing the foreign key).
- **Database:** Neon, accessed through the pooled endpoint. `docker-compose.yml:1-3` says dev and prod both live on Neon. The Prisma datasource has no `directUrl`.
- **Queue:** BullMQ on Redis, for email only. The email worker and the two `@Cron` jobs run inside every API process.
- **Email:** SMTP through a Gmail account (the defaults are `smtp.gmail.com:465`).
- **Storage:** local disk (INF-01).
- **Dependencies:** `npm audit --omit=dev` reports 10 vulnerabilities, 7 of them high.
  - Seven are fixable with `npm audit fix`: multer, nodemailer, js-yaml, qs, body-parser, `@nestjs/platform-express` and `@nestjs/swagger`. multer (upload handling) and nodemailer (email) are on the request path.
  - The other three (`prisma`, `@prisma/config`, `deepmerge-ts`) come from the Prisma CLI toolchain and need a major upgrade (Prisma 7). They run at migrate time, not on the request path.
- **Runtime:** no Node version is pinned (no `engines` or `.nvmrc`); the development machine runs Node 26.

### 4.2 Target production setup

These are requirements, not a vendor choice:

| Component | Requirement |
|---|---|
| **API** | Containers, 2 or more replicas, behind a TLS load balancer. Health checks, rolling deploys, `trust proxy`, `TZ=UTC`. |
| **Worker** | One replica of the same image in worker mode, running the BullMQ email worker and the scheduled jobs. Or keep them in the API behind a Redis lock (INF-03). |
| **Postgres** | A Neon production project separate from dev, with its own credentials. The pooled URL for the app and a direct URL for migrations. Point-in-time restore, with a tested restore. |
| **Redis** | Managed, TLS, private network, `maxmemory-policy noeviction`, persistence. |
| **Object storage** | A private S3-compatible bucket, streamed through the API or served with short-lived signed URLs. |
| **Email** | A transactional provider (SES, Postmark, Resend, Mailgun) on a domain we own, with SPF, DKIM and DMARC. |
| **Secrets** | The platform's secret manager. Nothing is copied from local `.env` files. |
| **Observability** | Structured logs, error tracking, uptime checks, and alerts on 5xx, queue failures and cron failures. |
| **Staging** | Built by the same pipeline and configured like production. The FE's staging build points at it. |

### 4.3 Items

#### OPS-01 — There is no build, test or deploy pipeline · P0
- **Fix:**
  - A Dockerfile: multi-stage; Node 22 LTS; `npm ci`, `prisma generate`, build, prune dev dependencies; non-root user; `TZ=UTC`.
  - CI:
    - `npm ci`, then `tsc --noEmit`, then lint (without `--fix`)
    - unit tests
    - e2e tests against Postgres and Redis service containers
    - `prisma migrate diff`, failing on drift
    - `npm audit --omit=dev`
    - build the image
  - Fix or delete the scaffold tests.
  - Add the regression tests named in the P0 "Done when" lines: the secret scanner, the concurrency tests and the cross-tenant tests.
- **Done when:** a pull request runs green, and an image built by CI runs on staging.

#### OPS-02 — Production data bootstrap is unsafe · P0
- **Evidence:**
  - `seed.prod.ts` creates the `securestore` tenant without a `type`, so it defaults to EXTERNAL. On an empty database, the INTERNAL backfill (`migrations/20260723200000_tenant_type_internal_external/migration.sql:29`) runs before the tenant exists and updates nothing. The GA could then suspend SecureStore's own operations.
  - `seed.prod.ts` also creates `tenant@securestore.com` / `Password@1` (`prisma/seed.prod.ts:45-71`).
  - `package.json` → `prisma.seed` points at the demo seed, which `prisma migrate reset` and `prisma db seed` run automatically. Its upsert moves existing users into the demo tenant, resets their roles (`prisma/seed.ts:100-117`), and creates GLOBAL_ADMIN `admin@securestore.com` / `Demo@123`.
  - `seed.financier.ts` creates a demo bank with a personal inbox and demo prices.
  - `seed.global-admin.ts`:
    - anchors the GA to "the first tenant";
    - prints the temporary password;
    - defaults the contact email to a personal inbox;
    - refers to a `prisma:seed` script that doesn't exist;
    - runs through `npx tsx`, which isn't a dependency.
- **Fix:**
  - One idempotent `bootstrap:prod` script that creates:
    - the roles;
    - an INTERNAL platform tenant;
    - the first GA, invited with a set-password email and no printed password.
  - Demo seeds refuse to run unless `NODE_ENV=development` and `ALLOW_DEMO_SEED=1`.
  - Remove `prisma.seed`, or point it at a dev-only script.
- **Done when:** bootstrapping an empty database yields an INTERNAL platform tenant, one GA with a pending set-password link, and no known passwords.

#### OPS-03 — Configuration is unvalidated and falls back to localhost · P0
- **Evidence:** these fall back silently:
  - `FRONTEND_URL` → `http://localhost:3001` (the API's own port), used in welcome and reset email links (`admin-tenants.service.ts:147`; `auth.service.ts:263`; `financier-orgs.service.ts:105`; `warehouse-manager.service.ts:405`)
  - `STORAGE_PUBLIC_BASE_URL` → `http://localhost:3010/store/v1`
  - `REDIS_URL` → localhost
  - `SMTP_HOST` → `smtp.gmail.com`
  - CORS → localhost (INF-02)
  - `JWT_SECRET` → `'supersecret'` (SEC-01)
- **Fix:**
  - Use `@nestjs/config` with one schema (zod or joi).
  - In production, refuse to boot when a required value is missing.
  - Remove the fallback literals from services.
- **Done when:** starting with `NODE_ENV=production` and a required variable missing exits non-zero and names the variable.

#### OPS-04 — Redis and the queue aren't production-ready · P1
- **Evidence:**
  - The `REDIS_URL` parser keeps only host, port, user and password (`src/app.module.ts:57-70`). A `rediss://` URL loses TLS, so TLS-only managed Redis won't connect.
  - Email jobs carry the rendered body (temporary passwords, OTPs, reset links), and up to 1,000 failed jobs are kept.
  - The worker and crons run in every replica.
- **Fix:**
  - Pass TLS options, or hand the URL to ioredis unchanged.
  - Use a private network, `noeviction` and persistence.
  - Enqueue ids and render at send time, or keep far fewer failed jobs.
  - Run a single worker process (see §4.2).

#### OPS-05 — Stored file URLs are absolute and environment-specific · P1 · extends INF-01
- **Evidence:** URLs are built from `STORAGE_PUBLIC_BASE_URL` and stored (`storage.service.ts:131-133`). `isOwnedUrl` accepts only the current base (`:140-153`). Everything uploaded so far points at `http://localhost:3010/store/v1/files/…`.
- **Fix:**
  - Store keys and build URLs when reading.
  - Run a one-off migration that rewrites stored URLs to keys and copies the files to the bucket. Affected columns:
    - `users.profile_photo_url`
    - `client_profiles.profile_photo_url`, `client_profiles.id_document_url`
    - `client_documents.url`
    - `financier_orgs.license_doc_url`, `financier_orgs.logo_url`
    - `tenants.logo_url`
    - `warehouse_links.agreement_doc_url`
    - `force_releases.court_order_doc_url`

#### OPS-06 — Email delivery · P1
- **Evidence:**
  - Mail goes out through a Gmail account, which has daily sending limits and weak deliverability, and is tied to one person.
  - Login aliases use `@securestore.com`, hard-coded in five services (`admin-tenants.service.ts:62`, `managers.service.ts:35`, `admin-client.service.ts:47`, `financier-orgs.service.ts:54`, `warehouse-manager.service.ts:75`).
  - When a user has no contact email, `resolveDeliveryEmail` sends to the alias instead (`email.recipient.ts:36-46`).
  - On 24 September, `securestore.com` resolved to a live website and published no MX record.
- **Impact:** unless we control `securestore.com`, reset links and OTPs for users without a contact email go to a third party's servers.
- **Fix:**
  - Move to a transactional provider on a domain we own, with SPF, DKIM and DMARC.
  - Make the alias domain configurable, and use one we own (or a non-routable one such as `.invalid`).
  - Never send mail to an alias: fail closed and show "no contact email on file".

#### OPS-07 — No health checks or graceful shutdown · P1
- **Evidence:**
  - `GET /store/v1` returns "Hello World!", and there is no readiness check.
  - There is no `enableShutdownHooks()` (`src/main.ts`).
  - `PrismaService` has no `onModuleDestroy`, and the pool is never closed (`src/prisma/prisma.service.ts:16-28`).
  - The BullMQ worker isn't drained, so deploys cut requests off and can resend emails.
- **Fix:**
  - Add `/health` (liveness) and `/health/ready` (database and Redis ping), outside authentication.
  - Enable shutdown hooks, and close the pool and the worker on shutdown.

#### OPS-08 — Observability · P1
- **Fix:**
  - Structured JSON logs (pino) with a request id, redacting `Authorization`, passwords, PINs, OTPs, temporary passwords and NIN/BVN.
  - Error tracking for 5xx responses and unhandled rejections.
  - Alerts on the 5xx rate, failed queue jobs, cron failures and database pool saturation. SEC-10 covers the exception filter itself.

#### OPS-09 — Database operations · P1
- **Fix:**
  - Add `DIRECT_URL` (`directUrl` in the datasource) for `prisma migrate deploy`.
  - Size the pool: replicas × pool size must stay within Neon's limits (the default is 10 per instance). Set statement and idle timeouts.
  - Add a migration that closes the `activity_logs` drift.
  - Use a separate production project with point-in-time restore, and test a restore.
  - Keep every migration compatible with the previous app version (expand, then contract), since Prisma has no down migrations.

#### OPS-10 — Dependencies and runtime · P1
- **Fix:**
  - Run `npm audit fix` before launch; that covers multer, nodemailer, qs, js-yaml, body-parser and the two Nest packages.
  - Schedule the Prisma 7 upgrade after launch; it clears the three CLI-toolchain advisories.
  - Add the audit to CI.
  - Pin Node 22 LTS (`engines`, `.nvmrc`, the Docker base image).
  - Set `TZ=UTC`.

#### OPS-11 — Secrets and cutover hygiene · P1
- **Evidence:** the local, untracked `.env` holds live Neon credentials, a Gmail app password and a Paystack secret key.
- **Fix:**
  - Production uses its own values from the secret manager. Rotate anything that has been shared.
  - Generate a new production `JWT_SECRET`. This also invalidates every token minted before launch (AUTH-01).
  - Force desk passwords to rotate (EXP-01).
  - Disable Swagger (INF-02) and `/admin/email/test` in production.

#### OPS-12 — Repository hygiene · P2
- **Fix:**
  - Remove the stale tracked `prisma/generated/prisma/client/schema.prisma`. It is old generator output and differs from the real schema.
  - Replace the starter README with setup and runbook notes.
  - Archive the outdated docs (CLEAN-01).

Already in the frontend contract and still needed for launch: INF-01 (object storage), INF-02 (Swagger, CORS, helmet, trust proxy), INF-03 (crons and limiters per replica), SEC-06 (Redis-backed throttling) and AUTH-01 (revocation).

### 4.4 Environment variables

| Variable | Required in prod | Today | Notes |
|---|---|---|---|
| `NODE_ENV` | yes | unset | New. Drives config validation and disables Swagger, demo seeds and the test email route. |
| `PORT` | no | 3001 | — |
| `DATABASE_URL` | yes | Neon pooled | App connections. |
| `DIRECT_URL` | yes | — | New. Migrations only (OPS-09). |
| `JWT_SECRET` | yes | fallback `'supersecret'` | At least 32 bytes; new for production (SEC-01, OPS-11). Since phase 0 the API refuses to start without it. |
| `CORS_ORIGINS` | yes | localhost fallback | Production FE origin; must allow `X-Active-Role` (INF-02). |
| `FRONTEND_URL` | yes | fallback `http://localhost:3001` | Used in email links (OPS-03). Since phase 0 it is required when `NODE_ENV=production`; elsewhere it falls back to `http://localhost:3003` (the FE dev server) with a warning. |
| `REDIS_URL` | yes | localhost fallback | Must support `rediss://` (OPS-04). |
| `SMTP_*` or provider API key | yes | Gmail | OPS-06. |
| `STORAGE_PROVIDER`, bucket settings | yes | — | New (INF-01). |
| `STORAGE_PUBLIC_BASE_URL` | until keys-only | `http://localhost:3010/store/v1` | OPS-05. |
| `STORAGE_LOCAL_DIR` | no (dev only) | `./uploads` | — |
| `PAYSTACK_SECRET_KEY` | no | set locally | Bank list only; falls back to a static list. |
| `PLEDGE_TTL_DAYS` | no | 7 | — |
| `TRADE_LISTING_TTL_DAYS` | no | 14 | New (FLOW-06). Days a marketplace listing stays open before the expiry job takes it down. |
| `TEST_EMAIL_TO` | no | — | Leave unset in production. |
| `LOGIN_ALIAS_DOMAIN` | yes | hard-coded | New (OPS-06). |
| `TZ` | yes | unset | `UTC`. |
| `LOG_LEVEL`, error-tracking DSN | recommended | — | OPS-08. |

### 4.5 Data: start fresh or promote the current database · decision D-11

**Option A — fresh production database.** Recommended if the current Neon data is test or demo data.
1. `prisma migrate deploy` using the direct URL.
2. `bootstrap:prod` (OPS-02).
3. The GA onboards tenants through the UI.

**Option B — promote the current database.** Needed if it already holds real customer data. Rehearse on a Neon branch first, then:
1. `prisma migrate status` and `deploy`, then close the drift.
2. Set `securestore` to INTERNAL.
3. Remove the demo tenant, demo users and seed accounts. Reset any account created with a seeded password.
4. Rewrite stored file URLs to keys and copy the files (OPS-05).
5. Force all desk passwords to rotate, and require PIN resets where hashes were exposed (EXP-01, EXP-02). Migration `20260924120000_force_warehouse_desk_password_rotation` rotates the desk passwords; PIN resets are still a manual decision.
6. Audit assignment rows whose tenant differs from the manager's (AZ-02).
7. Find pledge, lien and release quantities with 4 decimal places, and repair them (INT-03).
8. Run `InventoryReconService.verifyAll` and resolve any failure.
9. Then promote the branch.

### 4.6 Release pipeline and cutover runbook

**Every release:**
1. CI green on `main`, then the image is built and tagged.
2. `prisma migrate deploy` runs against staging with `DIRECT_URL`.
3. Deploy to staging and run the smoke suite (below).
4. Promote the same image to production.
5. Migrate, then do a rolling deploy of the API and the worker.
6. Run the smoke suite again and watch the alerts for 30 minutes.

**Smoke suite.** One of each, run on staging and production:
- sign-in for every role, plus the desk sign-in;
- deposit, then approval;
- withdrawal: create, confirm, approve, dispatch;
- pledge: create, accept, release request, approve;
- file upload and view;
- OTP and reset emails delivered;
- GA creates a tenant, and its TA signs in and registers a client (this proves FLOW-01).

**Cutover.**
- **T-7:** freeze features; the P0/P1 fixes are merged. Staging is built from the pipeline, and the FE verifies the §3.11 journeys.
- **T-3:** rehearse the data step (§4.5) on a copy.
- **T-1:** create the production resources and secrets; verify the email domain; set DNS and TLS.
- **T-0:**
  1. migrate;
  2. bootstrap (or promote);
  3. deploy the API and worker;
  4. run the smoke suite;
  5. point the FE at production;
  6. monitor.
- **T+1:** review errors, queue failures and cron runs; confirm that backups ran.

**Rollback:**
- For the app, redeploy the previous image; migrations are backward compatible (OPS-09).
- For data, fix forward, or use point-in-time restore. Decide in advance who can call a restore.

### 4.7 Monitoring and backups (minimum)

- Uptime checks on `/health/ready` from outside.
- Alerts:
  - 5xx rate above baseline;
  - failed email jobs;
  - pledge or withdrawal cron errors;
  - reconciliation failures (once scheduled);
  - database connection saturation.
- Point-in-time restore on the production database, with a restore drill before launch.
- Redis persistence enabled. Losing the queue loses unsent emails, not data.

---

## 5. Execution plan

Sizes are relative: **S** is under half a day, **M** one to two days, **L** three days or more. Dates follow once owners are assigned. Phases 0–2 run in sequence; phase 3 runs in parallel from day one.

| Phase | Goal | Items |
|---|---|---|
| **0 — Contain** | Stop the exposures. Small, contained changes. | EXP-01 (M), EXP-02 (S), AZ-03 (S), AZ-01 + FLOW-13 (M), AZ-02 (S), EXP-03 backend (M), SEC-01 (S), SEC-02 incl. extension (S), SEC-04 (S), SEC-10 + ROB-02 (M), ROB-01 (S), FLOW-02 (S), FLOW-12 (S) |
| **1 — Integrity** | Ledger transitions become atomic and conditional; quantities exact. | Transaction-aware ledger foundation (L), INT-01 (M), INT-02 (M), INT-03 (M), INT-04 (M), INT-05 (S), INT-06 (S), INT-07 (M), FLOW-01 migration (M) |
| **2 — Flows and scope** | Every journey in §3.11 works for the right people. | SEC-03/05/07/08 incl. extensions, AZ-04…09, EXP-04…06, FLOW-03…11, FLOW-14, FEE-01…03, AUD-01, MT-01, SCOPE-01…03, AUTH-02/03, API-06/08, FEAT-02, DATA-01 |
| **3 — Deploy** (parallel) | A repeatable, observable production environment. | OPS-01…11, INF-01…04, SEC-06, SEC-09, AUTH-01, the §4.5 data decision; from 7 November, the backend items of the improvement review and of the FE's improvement plan (§5.4) |
| **4 — Verify** | Staging sign-off with the FE team. | §3.11 journeys, negative tests, smoke suite, data rehearsal |
| **5 — Cut over** | Go live. | §4.6 runbook |
| **After launch** | Scheduled clean-up. | P2 register (§3.9), API-01…05/07/09 as versioned contract changes, FE-9 |

**If the date can't move.** These P1 items can ship behind a mitigation, with the gap recorded as a known issue:

| Item | Mitigation |
|---|---|
| FLOW-06 | Hide the marketplace list; settle trades through the TA. |
| FLOW-10 | Hide client export. |
| MT-01 | Hide valuation figures. |
| FEE-02 | Remove the grace and penalty text from the UI. |
| FLOW-11 | Use FLAT_RATE policies for LITRE, UNIT and METER commodities. |
| EXP-04 | Return no rollups at all. |

**Nothing in P0 is a candidate for mitigation.**

### 5.1 Phase 0 status

All 13 phase 0 items are implemented on `fix/phase-0-containment`. The branch is not merged, deployed or verified on staging yet, so the checklist's **Verified by** column stays empty.

**How it was verified:**
- `tsc --noEmit` is clean.
- New unit suites cover:
  - token config and the JWT strategy;
  - fail-closed scoping;
  - the error filter and the Prisma error mapping;
  - the roster helpers;
  - the upload checks.

  The 9 scaffold suites that failed at the baseline still fail, for the same dependency-injection reason (OPS-01).
- `test/phase0-security.e2e-spec.ts` runs 60 checks over HTTP against the real app. It uses a throwaway Postgres and Redis with all migrations applied, and it skips itself unless `E2E_DATABASE_URL` points at localhost. The file header has the commands. To confirm the checks aren't vacuous, we reverted the `typ` check, the global omit and the roster fix on purpose; the suite failed each time.
- The SWC production build was started with `NODE_ENV=production`:
  - stray body fields were stripped;
  - no hashes appeared in responses;
  - a failed start exited with code 1.

**Checked against the FE (24 September).** Every phase 0 behaviour change was traced through the FE working tree. Its flows keep working, apart from validation cases that used to return 500 or save bad data. The check turned up five BE problems, now fixed on the branch:
- **A warehouse edit failed** whenever a manager on its roster had been suspended. The edit form sends the whole roster back, and the new roster check refused the suspended manager. Managers already on the roster are now left alone.
- **Two stored-link fields were never checked (EXP-03):** manager `profilePhotoUrl`, and client `profilePhotoUrl` and `idDocumentUrl` on edit. The FE fetches both with the viewer's token, so both are now checked like the other document links.
- **Saves could be blocked by old links.** Edit forms send the stored link back unchanged, so a legacy link would have blocked every save of that record. An unchanged link is now accepted as-is.
- **Clearing a fee policy's grace period or penalty returned 400.** `null` now means none.
- **`ALREADY_EXISTS` named database columns** (`client_code`) instead of API fields (`clientCode`). It now uses the API names.

The FE's work list is `docs/fe-handoff-phase-0.md`, tracked as FE-1…FE-3 and FE-17…FE-26 in §3.10. FE-19 (a dead token on public pages) and FE-20 (the desk's forced password change) should ship with the BE deploy.

**Different from the plan:**
- **AZ-01: `forbidNonWhitelisted` is not enabled.** The FE sends some fields that DTOs don't declare: pledge `pin` and `otp` (AZ-09), and manager `warehouseIds` (P2-43). Rejecting unknown fields would start returning 400 on those screens. Instead:
  - every body is a DTO class;
  - services build Prisma `data` field by field;
  - unknown fields are stripped.

  The lint rule is replaced by an architecture test, `src/common/request-bodies.spec.ts`, which fails on any `@Body()` that isn't a `…Dto` class. The "Done when" is met in substance: a PATCH with `tenantId`, `passwordHash` or nested `receipts` changes nothing. It returns 200 rather than 400. Revisit after AZ-09 and P2-43.
- **EXP-01 rotation is a migration.** `20260924120000_force_warehouse_desk_password_rotation` sets `must_change_password` on every desk that has a password.

**Done early, because the code was already open:**
- **FLOW-07, done.** Re-assigning a manager reactivates the soft-deleted assignment row.
- **AZ-05, partly done.**
  - Done: every roster add or remove, from either admin screen, now marks the desk for a password change at its next sign-in. All assignment changes go through `src/managers/warehouse-roster.ts`.
  - Limit: whoever signs in next with the current password makes that change, so it doesn't lock out someone who has just left the roster. Setting new credentials does. The per-manager secret (D-12) closes this.
  - Still open: the per-manager secret and the single-use change token.
- **AZ-07, partly done.**
  - Done: warehouse `commodityIds`, grading `applyToWarehouses` ids and fee-policy targets are now tenant-checked. The unused legacy `/admin/grading-parameters` and `/admin/storage-fee-policies` routes are deleted, which removes the cross-tenant grading upsert.
  - Still open: tenant-prefixed ledger idempotency keys.
- **SEC-07, partly done.**
  - Done: `subjectUserId` must be a user in the uploader's tenant.
  - Still open: the `/files` read check.
  - Carry into SCOPE-02: agreement uploads are checked against the uploader's tenant. Once a bank can link a warehouse in another tenant, the check must keep using the uploader's tenant, not the warehouse's.
- **OPS-03, partly done.**
  - Done: the API refuses to start without a `JWT_SECRET` of at least 32 characters, and in production without `FRONTEND_URL`. A failed start now exits non-zero instead of leaving a process that isn't listening.
  - Still open: the config schema.
- **P2-25, done.** Grade count is bounded to 1–10. A commodity's unit and grade count are locked once receipts or parameters use them.
- **P2-41, partly done.** The body is typed; the preferences are still never read.
- **P2-36, mitigated.** Invalid enum values now return 400 `INVALID_REQUEST` instead of 500. Query DTOs are still needed.
- **CLEAN-01, partly done.** The legacy config routes and their DTOs are deleted.
- **Error codes.**
  - Unique violations return 409 `ALREADY_EXISTS`.
  - Missing records return 404 `NOT_FOUND`.
  - Rejected document links return 400 `FILE_NOT_ACCEPTED`, `FILE_NOT_FOUND` or `INVALID_SUBJECT_USER`.
  - Every error body carries `requestId`, and every response has the same value in an `X-Request-Id` header, which CORS exposes.

**At deploy:**
- Every user signs in again once. Tokens issued before the deploy have no `typ` and are refused. The FE already treats that 401 as an expired session.
- Every warehouse desk must set a new password at its next sign-in (the migration above). Tell warehouse staff before cutover.
- `JWT_SECRET` must be at least 32 characters, or the API won't start.
- Ship FE-19 and FE-20 with this deploy. Otherwise, on deploy day, emailed reset links and desk sign-ins bounce to the personal sign-in page, and desks fail the forced password change.

**FE status (24 September):** the FE team's "Phase 0: frontend alignment" note reports every item in `docs/fe-handoff-phase-0.md` done: FE-1, FE-2, FE-3 and FE-16…FE-26. The one item still waiting is the rate limit reported as 403, which waits on P2-40. The FE changes work against both the baseline and the branch, so the two deploys can happen in either order. FLOW-02 is confirmed in the FE code: nothing global handles a 403, so `PIN_INCORRECT` and `PASSWORD_INCORRECT` reach the forms.

Their requests to the backend (answered in `docs/fe-reply-phase-0.md`; `docs/README.md` lists the FE docs in reading order):
- **Done:** `loginUrl` on the desk credential responses (`${FRONTEND_URL}/warehouse-sign-in`), from `PATCH …/credentials` and `POST …/credentials/reset-password`.
- **A pre-login avatar for the desk's manager picker.** Recommendation: initials until object storage can issue short-lived signed links (INF-01). The desk isn't signed in at that step, so it can't fetch a photo.
- **P2-43.** The FE no longer sends `warehouseIds` on manager edit. Recommendation: assign and unassign stay the only way, and P2-43 closes.
- **FLOW-14.** Organisation-client edit now leaves directors and documents out, and the FE locks those fields. The backend half, loading or merging them, is phase 2.
- **SEC-09 and P2-40.** Tell the FE when they land, so the credentials copy and the rate-limit handling can change.
- **Grade count.** The FE's form minimum is 2. The scorer treats every grading logic as thresholds per grade, so a one-grade commodity is exactly pass/fail: "Grade 1" or REJECTED. Recommendation: allow 1.


### 5.2 Phase 1 status

All nine phase 1 items are implemented on the same branch, `fix/phase-0-containment`. The branch is not merged, deployed or verified on staging yet.

**What changed:**
- **Ledger foundation.**
  - Every ledger operation accepts the caller's transaction.
  - `withTransition` (in `src/inventory/inventory.tx.ts`) runs a conditional status change and the ledger step in one serializable transaction. It changes the business row first and the receipt leaves second. With that fixed order, concurrent flows can't deadlock.
  - `release`, `consume`, `approveHold`, `transferAndRelease`, `releasePartial` and `transitionPledgeToLien` now require the held status the caller expects. They also require the owning pledge, withdrawal, trade or loan when the leaf records one.
  - Splits are checked to conserve quantity before commit.
- **INT-01.** Pledge accept, cancel, reject and expiry are each one transaction. They go through one shared helper (`src/pledges/pledge-transitions.ts`), and accept creates the lien from the leaf's actual quantity.
- **INT-02.** Release approval is one transaction.
  - It locks the request's liens in id order, sums lines per lien, and reads what is still liened from the held leaf.
  - Each lien's remaining quantity is set from the leaf the ledger leaves behind.
  - Create refuses duplicate liens and more than 20 lines.
- **INT-03.** Quantities are checked in two places. The DTOs allow at most 3 decimals. The services and the ledger refuse more than 3 decimals, and non-whole numbers for BAG and UNIT, with `QUANTITY_PRECISION`. Migration `20260924130000_collateral_quantity_precision` moves pledge, lien and release-line quantities to `Decimal(18,3)`.
- **Reconciliation.**
  - The recon SQL is parameterised (P2-12).
  - A new `verifyHolders` cross-checks live liens, pending pledges and paid withdrawals against the goods they hold, and flags held goods that nothing live can release.
  - `InventoryReconScheduler` runs both checks hourly and logs any failure at ERROR.
- **INT-04.** These are now conditional and atomic:
  - withdrawal confirm, approve and reject;
  - release-request approve, reject and cancel;
  - loan approve, reject and repay;
  - link approve, reject and offboard;
  - force release (a double submit returns the existing result).
- **INT-05.** Pledge, trade and loan creation insert their row inside the hold transaction.
- **INT-06.** Dispatch works out the fee first; consuming the goods and marking COMPLETED happen together. Falling back to a fee locked at payment is FEE-03 (phase 2).
- **INT-07.**
  - Accept requires an ACTIVE link and an ACTIVE bank inside its transaction.
  - Offboarding a link or a bank rejects its pending pledges and releases their goods in the same transaction (D-4, as recommended; please confirm).
  - `lienCount` counts PARTIALLY_RELEASED liens too.
- **FLOW-01.**
  - Migration `20260924130100_per_tenant_unique_codes` makes client codes, commodity names and codes, and warehouse codes unique per tenant.
  - Client codes are numbered from the highest existing code for the tenant and year, and a clash with a simultaneous registration is retried.

**Found and fixed on the way:**
- **Serialization failures were never retried.** The ledger's retry never recognised the pg driver adapter's serialization error (Prisma `P2034`), so every contended transaction failed outright, including ones that should have succeeded on retry. `withSerializableTx` now retries `P2034`, up to 5 times with growing backoff. The concurrency tests fail without this fix.
- **Deposit edits could land on approved receipts.** A deposit edit racing an approval could change the quantity of an approved receipt. The edit is now conditional on the status it checked (409 `RECEIPT_CHANGED`).
- **Trade settlement locked in the wrong order.** It locked the leaf before the trade row, the opposite of every other flow; the order is now consistent.

**How it was verified:**
- `tsc --noEmit` is clean.
- New unit tests cover the quantity rules and `withTransition`, including the `P2034` retry.
- `test/phase1-integrity.e2e-spec.ts` runs 17 checks against a throwaway Postgres:
  - 20 simultaneous accept/cancel pairs;
  - withdrawal confirm/reject and approve/reject races;
  - release approval failing after its first lien and then being retried;
  - offboarding racing acceptance;
  - 0.0005 at every entry point;
  - two tenants each registering their first client and creating "Maize".

  Every race ends in exactly one consistent state, and reconciliation passes after each group.
- The suite passed three runs in a row. The phase 0 suite (60 checks) and the existing ledger e2e suite (6 checks, run against the throwaway database) also pass.
- **The tests aren't vacuous.**
  - Removing the accept-side link check fails its test.
  - Removing both the PENDING condition and the ledger's expected-status check fails the race test.
  - Either check alone still keeps the state consistent.
- The SWC production build started in production mode and refused duplicate release lines and 0.0005.
- **The migrations apply cleanly** on an empty database (24 in total). The precision guard aborts on a table holding `4.0005` and passes on clean data.

**Not included:**
- The remaining difference between the migrations and `schema.prisma` is a pre-existing `activity_logs` foreign-key action. That belongs to OPS-09.

**At deploy:**
- Migration `20260924130000` refuses to run while any pledge, lien or release-line quantity has a 4th decimal place. Repair those first (§4.5 step 7).
- Run `verifyAll` and `verifyHolders` on the promoted data before cutover. Anything the old code left half-applied shows up there.
- The reconciliation cron runs on every API replica, which is harmless because it is read-only. It belongs with INF-03's single-runner work.

**FE:** `docs/fe-handoff-phase-1.md`. It covers quantity inputs, the 20-line cap, the new 409 codes, the offboarding copy and per-tenant codes.

### 5.3 Phase 2 status

Phase 2 runs in four batches:
- **2A, security:** SEC-03, SEC-05, SEC-07, SEC-08. Implemented on `fix/phase-0-containment`; not merged, deployed or verified on staging.
- **2B, authorization and exposure:** AZ-04…09, EXP-04…06. Implemented on the same branch (below).
- **2C, flows:** FLOW-03…11, FLOW-14. Implemented on the same branch (below).
- **2D, the rest:** FEE-01…03, AUD-01, MT-01, SCOPE-01…03, AUTH-02/03, API-06/08, FEAT-02, DATA-01. Implemented on the same branch (below).

Batches 2B to 2D needed decisions D-1, D-2, D-3, D-5, D-6, D-7, D-9, D-10 and D-12 (§6). All were confirmed as recommended on 24 September 2026. Batch 2D raised D-17 (whether a late fee must be paid before the goods leave), implemented as recommended; confirm it.

**What changed in batch 2A:**
- **SEC-03.**
  - Withdrawal, trade and loan creation look the receipt up by `{ id, tenantId, clientId }` before the 2FA check. Another client's receipt is "not found" (404), so the 2FA check and notifications always concern the receipt's owner.
  - `POST /withdrawals/calculate` is limited to the caller's own receipts for clients; staff still quote any receipt in their tenant.
  - `POST /withdrawals`, `POST /trades` and `POST /loans` are CLIENT-only. The on-behalf routes already check the manager's warehouse scope, and the service now also matches the receipt to the named client.
- **SEC-05.**
  - Warehouse managers are off the admin approval routes: withdrawal approve and reject, deposit approve, reject and edit, and `POST /withdrawals/:id/complete`. Managers dispatch through `/manager/withdrawals/:id/dispatch`, which checks their warehouse.
  - Maker-checker in the services: the actor on a deposit's `DEPOSIT` event can't approve it, and the actor on a withdrawal's `HOLD_PLACED` event (who confirmed the payment) can't approve that withdrawal. Both answer 403 `SELF_APPROVAL_NOT_ALLOWED`.
- **SEC-07.** `GET /files/*key` answers 404 unless the reader can see a record that uses the file (`src/storage/storage-access.service.ts`).
  - The key's prefix says which records can use the file, and the key's tenant segment scopes the lookups. Attaching another organisation's file to your own record therefore grants nothing.
  - A file nothing uses yet (an upload whose form isn't saved) is readable within the uploading organisation, so previews work.
  - Global admins read everything. The full rules are in `docs/fe-handoff-phase-2.md` §5.
- **SEC-08.**
  - One check, `assertFinancierOrgUsable`, now guards every `/financier` route: the five services, `POST /financier/otp/request` and `GET /financier/me`. An offboarded bank gets 403 `ORG_OFFBOARDED`. A suspended bank gets `FINANCIER_ORG_SUSPENDED` everywhere except `/financier/me`, which it needs to explain the suspension; FLOW-08 (D-3) will widen what a suspended bank may do.
  - Offboarding a bank, in its one transaction, also deactivates its users and closes its warehouse links. Pending requests read as rejected, and active links as offboarded, with the admin recorded as the decider.
  - Sign-in refuses users of an offboarded bank with 400 `ORG_OFFBOARDED`, even one re-enabled by hand. Tokens issued before the offboarding stay valid for up to 24 hours, but every `/financier` route refuses them; revoking them is AUTH-01.

**Found and fixed on the way:**
- **One withdrawal approve route recorded no approver.** `POST /withdrawals/:id/approve`, the route the FE uses, never passed the admin to the service. Approvals through it stored no `approvedById`, and would have skipped the maker-checker check. Both routes now pass the admin, and the service requires one.
- **A bank could reuse another bank's agreement.** All bank users sit in one tenant, so the upload check couldn't tell banks apart, and a link grants read access to its agreement. Onboarding now refuses an agreement already on another bank's link (`FILE_NOT_ACCEPTED`).
- **Offboarding a bank left its links open.** A tenant admin could still approve an offboarded bank's onboarding request, and the tenant admin's list kept showing its links as active.

**How it was verified:**
- `tsc --noEmit` is clean.
- `src/storage/storage-access.service.spec.ts` checks 45 read decisions over a two-organisation fixture, including files attached to a record in another organisation.
- `test/phase2-flows.e2e-spec.ts` runs 25 checks against a throwaway Postgres: every SEC-03 create path, the manager 403s, both self-approval refusals and the second admin's approval, the file matrix for a client ID document and a bank agreement, and an offboarded and a suspended bank.
- **The tests aren't vacuous.** Removing any one of these fails at least one check: the withdrawal self-approval check, the OFFBOARDED branch, the user deactivation, the file check in the controller, or the agreement reuse check.
- The phase 0 (61), phase 1 (18) and ledger (6) suites still pass. The error-code contract test passes with `ORG_OFFBOARDED` added to `docs/api-error-codes.md`.

**At deploy:**
- Banks already offboarded before this change keep active users and open links. Close them: set their users to `DEACTIVATED` and their PENDING and ACTIVE links to `OFFBOARDED`. Sign-in and the route checks refuse those users either way.

**FE:** `docs/fe-handoff-phase-2.md`. It covers `ORG_OFFBOARDED`, `SELF_APPROVAL_NOT_ALLOWED`, the offboarding copy, the suspended-bank state, and the file rules.

**Batch 2B (authorization and exposure), implemented on the same branch:**
- **AZ-04** (D-1). The shared read routes (`/receipts`, `/withdrawals`, `/trades`, `/loans/:id`, `/dashboard/*`) now take an access scope from one resolver (`src/common/access-scope.ts`): the whole tenant for tenant and global admins, the assigned warehouses for a manager, and their own records for anyone else. A manager with no assignment sees nothing. `/manager/receipts/:id`, `/manager/withdrawals/:id` and `/manager/transactions/:type/:id` check the warehouse too. Out-of-scope records answer 404. `PRIVILEGED_ROLES` and `@ClientScopeId()` are gone.
- **AZ-05** (D-12). The desk's select step needs the chosen manager's own PIN: the transaction PIN they set in Settings (4 digits; D-12 allowed 4–6). Five wrong PINs in a row lock the PIN for 15 minutes (429 `PIN_LOCKED`), for every PIN check, not only the desk; each check takes an attempt before comparing, so parallel guesses can't beat the limit. The forced password-change token works once. Roster changes already forced a desk password change on every path (phase 0).
- **AZ-06.** All three desk steps refuse a suspended external tenant (`TENANT_SUSPENDED`). At `/auth/login`, a user of such a tenant who is also a client gets a CLIENT-only token; `/users/me` and `/auth/me` list only the roles the session can use. Tokens issued before a suspension still work until they expire (AUTH-01).
- **AZ-07.** Ledger idempotency keys are stored per tenant (`<tenantId>:<key>`), and a replay only ever returns the caller's own tenant's result. Keys recorded before this change still replay, in their own tenant. The receipt approve and reject notifications look the receipt up within the tenant.
- **AZ-08** (D-2). An on-behalf withdrawal, trade or loan always needs the depositor's OTP, whatever their 2FA setting. The manager requests it for one receipt (`resourceId`, now required), and the email tells the depositor what the code approves.
- **AZ-09.**
  - Codes are checked atomically: each check takes one of the five attempts before comparing, and a code is spent inside the business transaction, once. A request that fails its own checks leaves the code usable.
  - Codes can be tied to the thing they approve (`TransactionOtp.resourceId`, migration `20260924140000`): a receipt, a pledge or a release request. The bank's codes must be, and the bank's OTP request now reports the real 600-second lifetime.
  - Pledge creation enforces the PIN and a LOAN code when the client has 2FA on (the FE already sent them; the DTO dropped them).
  - The manager's OTP request accepts only WITHDRAWAL, TRADE and LOAN. The on-behalf confirm-payment OTP is dropped rather than consumed: the depositor now confirms at creation (AZ-08), and the FE removes that step.
- **EXP-04.** `/financier/warehouses` shows stock value and client counts only for ACTIVE links.
- **EXP-05** (D-7). `/admin/financiers/:id/users` gives global admins everything; tenant admins get names, photos and statuses only.
- **EXP-06** (D-9). Settling a trade closes the seller's lot as TRADED_OUT and mints the buyer a new root receipt (`sourceTxnType` TRADE), so every receipt tree has one owner. A client's trade detail shows only their own receipt and their side of the ledger trail, and the encumbrance counts only the caller's receipts. Deposit counts and lists use `DEPOSIT_ROOT`, which leaves out trade-minted roots; migration `20260924140200` marks older roots as deposits. The unused in-place `transferOwnership` is removed.

**How 2B was verified:**
- `tsc --noEmit` is clean.
- `src/common/access-scope.spec.ts` covers the scope resolver.
- `test/phase2b-access.e2e-spec.ts` runs 20 checks with the real PIN and OTP code paths (codes read from a recording email stub): binding, one-spend under a race, codes surviving failed requests, capped parallel guesses, the depositor's code, the desk PIN and lockout, the single-use change token, suspension, manager scoping, the bank figures and staff list, and a settled trade.
- The ledger suite gained a cross-tenant replay check (7 checks). The phase 0, 1 and 2A suites still pass (61, 18 and 25).
- **The tests aren't vacuous.** Removing any of these fails at least one check: the attempt cap, the once-only spend guard, the depositor requirement, manager scoping, the suspended-staff role filter, the trade-root exclusion from deposits, the owner filter on the trail, the ACTIVE-only rollups, the tenant filter on replay.
- The SWC production build started and answered the scoped routes and the desk PIN step.

**At deploy (2B):**
- **Every manager needs a PIN before they can use the desk.** A manager without one gets `PIN_NOT_SET` at the select step and must sign in with their own account and set it in Settings first.
- Migration `20260924140200` sets `source_txn_type = 'DEPOSIT'` on existing roots that have none.

**FE (2B):** `docs/fe-handoff-phase-2b.md`.

**Batch 2C (flows), implemented on the same branch:**
- **FLOW-03.** `POST /withdrawals/:id/cancel`: the owning client, an admin, or a manager assigned to the receipt's warehouse closes a withdrawal that isn't paid yet. It's REJECTED with the reason, as the expiry job does; conditional (409 `WITHDRAWAL_NOT_PENDING_PAYMENT` once paid); the canceller is written to the activity log before replying. The permission check is shared with confirm-payment.
- **FLOW-04.** The encumbrance resolves any receipt of a lot to its root and reports the caller's part: liens by the caller's HELD_LIEN leaves, pending pledges by `heldReceiptId`, release-pending by lien. Receipt detail returns `warehouseId` and `commodityId`. A pledge must come from an ACTIVE, approved receipt, up to its own quantity (`RECEIPT_NOT_PLEDGEABLE`, `INSUFFICIENT_AVAILABLE_VOLUME`).
- **FLOW-05.** One stock model (`IN_WAREHOUSE_STATUSES`, `PLEDGED_STATUSES` in `inventory.types.ts`): in the warehouse = ACTIVE + every HELD_*. It now drives the dashboard's commodity breakdown and drill-downs, the TA summary, the stock report, the manager dashboard's volumes and utilisation, and the commodity detail (`total`, plus new `available` and `pledged`). The client's "Pledged" counts pledges and liens. `/me/transactions` lists PLEDGE and RELEASE rows (PLEDGE no longer means legacy loans, which are LOAN), with detail views for both, and the stats' `pledges` counts pledges (`loans` is separate).
- **FLOW-06** (D-9). `GET /trades/listings` is the marketplace: open, unexpired listings with the seller and price; a manager sees their warehouses'. `CreateTradeDto` requires `pricePerUnit` (stored with `totalPrice`). The seller can delist through `POST /trades/:id/cancel`. Listings lapse after `TRADE_LISTING_TTL_DAYS` (14 by default; migration `20260924140300` adds `trades.expires_at`); a lapsed listing can't be sold, and a 10-minute job takes lapsed listings down and releases their goods.
- **FLOW-07** was already fixed in phase 0 (roster reactivation).
- **FLOW-08** (D-3). A suspended bank keeps its reads (dashboard, liens, pledges, release requests, warehouses, settings), can reject pledges, and decides release requests, including the RELEASE_APPROVE code. Accepting pledges, onboarding and offboarding warehouses, and changing settings stay blocked.
- **FLOW-09.** Global admins can add another tenant admin (`POST /admin/tenants/:id/admins`, the same way as the first one at onboarding), send a user the reset link (`POST /admin/users/:id/password-reset`; 400 `USER_INACTIVE` for a disabled account), and correct a contact email (`PATCH /admin/users/:id/contact-email`). Each is written to the activity log.
- **FLOW-10.** `GET /me/transactions/export` returns a real `text/csv` file of every matching transaction, not one page. Cells are quoted per RFC 4180, and text a spreadsheet would run as a formula gets a leading apostrophe (`src/common/csv.ts`). The admin's `/transactions/export?format=csv` is a file now too; the response interceptor passes `StreamableFile` through.
- **FLOW-11.** Fees convert LITRE through the commodity's density, and refuse (400 `FEE_POLICY_UNIT_MISMATCH`) what can't be priced: UNIT or METER under a per-tonne or per-bag fee, or a missing bag weight or density. That's checked when a commodity-specific policy is created too. The per-bag fee no longer divides by a 1 kg "bag" when the bag weight is missing. No policy is 400 `STORAGE_FEE_POLICY_MISSING`. Requiring a tenant default policy at onboarding (D-5) is left to FEE-03.
- **FLOW-14.** Manager edit refuses `warehouseIds` (400, pointing at the assign and unassign routes) instead of dropping it. Client edit merges directors and documents by id: an entry with `id` updates it (or deletes it with `remove: true`; removing a director removes its documents), an entry without `id` is new, and anything not mentioned stays. New and changed document links must be our uploads. The warehouse edit's deselection is FE-21.

**How 2C was verified:**
- `tsc --noEmit` is clean. New unit tests cover fee pricing for every unit (`storage-fees.units.spec.ts`) and the CSV rules (`csv.spec.ts`).
- `test/phase2c-flows.e2e-spec.ts` runs 20 checks, one or more per item. All five phase suites (145 checks) and the ledger suite (7) pass together.
- **The tests aren't vacuous.** Each of these mutations fails a check: cancelling a paid withdrawal, the encumbrance reading only the given receipt, selling a lapsed listing, refusing a suspended bank's approval, pricing litres without the density.
- The Docker VM stopped responding mid-run. The suites then ran on a throwaway Postgres 16.9 and Redis started from the scratchpad.

**At deploy (2C):**
- Migration `20260924140300` adds `trades.expires_at`. Listings made before it have none and don't lapse.
- Set `TRADE_LISTING_TTL_DAYS` if 14 days isn't right.

**FE (2C):** `docs/fe-handoff-phase-2c.md`.

**Batch 2D (the rest), implemented on the same branch:**
- **AUTH-02.** A wrong email or password at `/auth/login` is 401. A known but blocked account is 403 with its code: `USER_INACTIVE`, `TENANT_SUSPENDED`, `ORG_OFFBOARDED`. The desk's `TENANT_SUSPENDED` is 403 too. Sign-in emails are trimmed and lower-cased, as every stored sign-in email already is.
- **AUTH-03.** `/users/me` and `/auth/me` return `warehouseId` for a desk session, and `/users/me` also returns `warehouse { id, name, code }`. `/users/me` now returns `tenantId` too, so half of API-04 is done. `/manager/clients/lookup` defaults to the desk's warehouse. `typ` isn't exposed: every access token is `access`, so it says nothing; a desk session is the one with a `warehouseId`.
- **API-06.** Every transaction row names its warehouse (`warehouseName`), and carries `unit` and `commodityId`. That covers `/admin/transactions`, `/transactions`, `/manager/transactions` and the client's `/me/transactions`. The staff CSV exports gained unit and warehouse columns, and the client export a Warehouse column.
- **API-08.** Commodity breakdown rows are `{ commodityId, name, quantity, unit }`.
- **SCOPE-01** (D-7).
  - Force-release works in every tenant. The ledger, audit row, activity log and notifications use the lien's tenant; the court order is checked against the admin's own uploads.
  - Global admins no longer use organisation routes, reads included. Those reads only ever showed the placeholder tenant. The organisation routes are the `/admin/*` operations, `/manager/*`, `/transactions`, the dashboards, and withdrawal, loan and trade decisions. The shared lists (`/receipts`, `/withdrawals`, …) show a global admin no organisation's records.
  - The global admin's screens call none of these, which was checked against the FE. Two reads stay open to them and cover every tenant: `GET /admin/warehouse-links` and the liens (SCOPE-03). A link's approval stays with the warehouse's own tenant admins.
  - Tenant-admin notifications no longer go to global admins.
- **SCOPE-02.**
  - A bank sees the active warehouses of every active tenant, with `tenantId` and `tenantName`, and can onboard any of them.
  - The link belongs to the warehouse's tenant: that tenant's admins approve it, and its clients see the bank in the pledge picker.
  - The bank's own list covers every tenant, and prices its rollups in each warehouse's tenant. The agreement upload is still checked against the bank's own tenant.
- **SCOPE-03.** Two routes, both for global admins only:
  - `GET /admin/liens` searches every tenant by receipt number, client name, bank name or lien id, and filters by `status`, `financierOrgId` and `tenantId`.
  - `GET /admin/liens/:id` returns one lien with its tenant, warehouse and force-release.
- **MT-01.** Tenant admins manage reference prices:
  - `PUT /admin/reference-prices` sets one. It must be in the commodity's own unit (400 `PRICE_UNIT_MISMATCH` otherwise), in NGN, and effective from now or later. It's audited.
  - `GET /admin/reference-prices` lists every commodity with its current price and counts those with none (`unpriced`). With `?commodityId`, it shows that commodity's history and scheduled prices.
  - The global admin's overview adds `collateral.unpricedLiens`: liens its value leaves out.
- **FEAT-02.** Tenant admins set where clients pay:
  - An organisation account, and optionally one per warehouse, through `/admin/payment-settings` (a 10-digit NUBAN).
  - Each change is audited and told to the tenant's admins (`PAYMENT_ACCOUNT_CHANGED`), since a changed account is where fees would go astray.
  - Withdrawal create and `GET /withdrawals/:id` return `paymentDestination`: the warehouse's account, else the organisation's, else null.
- **DATA-01.**
  - The storage types change:
    - Withdrawal, trade and loan quantities are `Decimal(18,3)`, and their money is `Decimal(18,2)`: migration `20260924150000`.
    - Fees, trade totals and loan interest are worked out in exact decimals.
    - The handling fee is a tenant setting (`withdrawal_handling_fee`, 10,000 by default, which was the hard-coded amount).
  - The wire format is unchanged. These amounts still go out as JSON numbers, because the FE adds them up; moving them to strings is API-03, to be agreed with the FE. The new routes (liens, reference prices, payment settings) use decimal strings.
- **FEE-01** was done in FLOW-11. A missing bag weight is refused rather than counted as 1 kg. Commodity policies are checked on create and update; tenant defaults are checked when a fee is priced.
- **FEE-02** (D-6). The first `gracePeriodDays` of storage are free. The late penalty applies to storage after the paid-for period. Billing frequency is display-only.
- **FEE-03** (D-5).
  - The fee covers storage through the end of the planned day. The quote takes `plannedDate` so it gives the same figure. The planned date must be today or later.
  - The fee's terms are stored with the withdrawal. Confirming payment records `paidAmount`, `paidAt` and `paymentConfirmedById`, and locks the fee through the planned day (`feeLockedThrough`).
  - Dispatch no longer recomputes the fee. Collecting after the locked day adds a `lateFee`: the extra storage at the quoted terms, plus the penalty. It is recorded, shown to the manager (fee quote) and told to the client, and it doesn't hold up dispatch (decision D-17).
  - A deposit needs a fee policy that can price it: the same two codes a withdrawal gets. This meets D-5's "a default policy before operating".
- **AUD-01.**
  - Every withdrawal, loan and trade decision records its actor, and the rejection reasons are kept (P2-45). The new withdrawal fields are `createdById`, `paymentConfirmedById`, `rejectedById`, `dispatchedById` and `dispatchedAt`; trades get `createdById` (migration `20260924150100`). The withdrawal detail returns them as `actors`.
  - The activity log is written in the same transaction as the change for all of these:
    - withdrawals, loans and trades
    - deposit approval and rejection (with the approval notes)
    - pledge and release decisions, and warehouse-link decisions
    - tenant onboarding, suspension and reactivation, and adding a tenant admin
    - bank onboarding, edits, suspension, reactivation, offboarding and invites
    - the global admin's user actions, reference prices and payment settings
  - Tenants and banks are now attributed to the global admin who onboarded them.
  - A manager's edit to a client is logged with the fields it changed. Bank details show by name and the last four digits. When bank details change, the client is told (`BANK_DETAILS_CHANGED`).

**Found and fixed on the way:**
- **The staff transaction exports stopped at 200 rows.** Both `/transactions/export` and `/admin/transactions/export` read a page capped at 200. The admin one also built its CSV without the formula protection FLOW-10 added. Both now export every row through the shared CSV writer.
- **The ledger e2e suite used `.env`'s database.** It built its Prisma client from `DATABASE_URL`, which `prisma.service.ts` loads from `.env`, so `npm run test:e2e` could write test data to the shared database. It now reads only `E2E_DATABASE_URL`, on localhost, like the phase suites, and skips otherwise.
- **Trade settlement and delisting recorded no actor** in the ledger.
- **The withdrawal reject route dropped the admin and the reason**, so the client was never told why.

**How 2D was verified:**
- `tsc --noEmit` is clean. The fee unit tests cover grace, the late fee, the end of the planned day and exact decimals.
- `test/phase2d.e2e-spec.ts` runs 21 checks, one or more per item, on the real sign-in, desk, HTTP and ledger paths. With the six other suites, 173 e2e checks pass.
- **The tests aren't vacuous.** Undoing any of these fails at least one check: the 401, the email normalisation, the desk warehouse, the row's warehouse name, the lien's own tenant, the link's warehouse tenant, D-7 on approvals, the price unit check, the warehouse account, numbers on the wire, grace days, the quoted fee terms, the paid amount, the deposit policy check, the rejecter, the bank-details notice, the onboarding actor.
- The SWC production build started and answered the new routes. The migrations were diffed against the schema on a scratch database.

**At deploy (2D):**
- Migrations `20260924150000` to `20260924150300`:
  - column types change in place, rounding to 3 places for quantities and 2 for money;
  - new withdrawal, trade, tenant and warehouse columns;
  - two notification types.
- **Each tenant admin must:**
  - check the handling fee;
  - enter the payment account, or clients see no account;
  - set reference prices, or valuations stay empty;
  - have a fee policy that covers every commodity before its managers take deposits.
- Withdrawals from before the change have no fee terms or payment record. Dispatching them uses the current policy for any late fee, or none if there's no policy.
- Before promoting an existing database (D-11), check that no sign-in email has capitals. Sign-in now lower-cases what's typed, and every create path stores it lower-case.
- Separate from 2D, the migrations and the schema disagree on the `activity_logs.tenant_id` foreign key (`ON DELETE SET NULL` in the schema). This was already so at HEAD. The next `prisma migrate dev` will generate it; fix it deliberately (OPS-09).

**FE (2D):** `docs/fe-handoff-phase-2d.md`.

**After the FE's phase 2 reply (25 September 2026).** The FE team reports phase 2 done on their side, except 2C §9 (document editing, later), and made six asks (`secure-store-fe/docs/backend-reply-phase-2.md`). All six are answered in `docs/fe-reply-phase-2.md`:
- **A.** Tenant-admin receipt rows carry `selfApprovalBlocked`: the caller recorded the deposit, or confirmed the payment of the withdrawal holding it.
- **B.** The `FINANCIER_ORG_SUSPENDED` row now matches FLOW-08.
- **C.** Reference prices:
  - the list gives each commodity's `next` scheduled price;
  - of two prices starting at the same moment, the one set later applies;
  - a scheduled price can be cancelled (`DELETE /admin/reference-prices/:id`; 409 `PRICE_ALREADY_EFFECTIVE` once in effect);
  - a past start is 400 `PRICE_DATE_IN_PAST`.
- **D.** Failed grading on a deposit or deposit edit is 400 `DEPOSIT_FAILS_GRADING` with `failingParameters`.
- **E.** Trades and on-behalf codes:
  - **The depositor's code now carries the terms** (an AZ-08 follow-up). The manager's code request names the quantity (withdrawal), the price (listing) or the amount (loan); the email states them; and the code is stored against the receipt plus those terms, so it can't be spent on others.
  - **Trade and receipt codes.** Cancelling or settling a trade that isn't listed is 409 `TRADE_NOT_LISTED`. A receipt that isn't active and approved is 409 `RECEIPT_NOT_ACTIVE`, for listing, withdrawing and the ledger's hold, with no receipt id in the message.
  - **Trade responses** give `expiresAt` and `unit`, and the global admin's staff list gives `contactEmail`.
- **F.** `npm run seed:fe-review` (`prisma/seed.fe-review.ts`) builds every case they listed into a fresh database. It refuses production, and needs the target database named. A hosted environment waits for phase 3.
- **Found on the way:**
  - `QUANTITY_EXCEEDS_LIEN` at release approval lacked `lienId` and `available`, which the FE reads.
  - `GET /admin/receipts/:id` returned its embedded withdrawal and loan amounts as strings after DATA-01.
  - Both are fixed. `api-error-codes.md` now makes the extra fields part of the contract.
- **Verified:**
  - 7 new e2e checks (180 e2e checks pass across the seven suites).
  - Mutation checks: undoing any change fails a check, except the scheduled-price guard, which is enforced twice.
  - The seed was walked through the built app.
  - No migrations.
- **FE before launch:** send `quantity` or `pricePerUnit` with the on-behalf code request. Without it, on-behalf withdrawals and trades can't get a code.

### 5.4 Phase 3 status

On 7 November 2026 phase 3 took in two more lists:
- our improvement review, `docs/improvement-review.md` (R-01…R-75);
- the FE team's improvement plan, `secure-store-fe` `improvement-plan.md` (S-, F- and B- items).

It ran in five batches, all on `fix/phase-0-containment`. None is merged, deployed or verified on staging. The FE's list is `docs/fe-handoff-phase-3.md`, and the new error codes are in `docs/api-error-codes.md`.

| Batch | Covers |
|---|---|
| **3A, robustness** | <ul><li>The review's backend P0s: R-01 (a folder key crashed `/files`) and R-04 (a future deposit date made storage free)</li><li>SEC-06 rate limits</li><li>A withdrawal submitted twice (B-2)</li><li>The database pool, with `SERVICE_BUSY` (B-16)</li><li>Split-receipt numbering (B-17)</li><li>Codes and links when email is down (R-05)</li><li>Honest 501 stubs (R-13) and numeric quantities (R-11)</li><li>The failing scaffold tests (R-14)</li></ul> |
| **3B, sessions and accounts** | <ul><li>AUTH-01, as server-side sessions with the D-18 limits</li><li>SEC-09 set-password links</li><li>One password rule</li><li>Security notices and event emails</li><li>Escalating PIN locks</li><li>Typed bodies on the remaining routes</li></ul> |
| **3C, lists and contract** | <ul><li>Search on the bank and transaction lists</li><li>Page caps (R-09) and paged pending approvals (B-19)</li><li>Masked identifiers (B-12)</li><li>Field-level validation errors</li><li>`Idempotency-Key` (S-8)</li><li>Client lookup by POST</li><li>Setup status (R-38), `GET /config/public` and terms acceptance (S-3)</li><li>List indexes</li></ul> |
| **3D and 3E, operations and SMS** | <ul><li>OPS-01, OPS-03, OPS-07 and INF-02, plus parts of the Redis, database and dependency items</li><li>Depositor codes by SMS (D-19)</li><li>The retention purge (R-68)</li><li>Batched expiry jobs (B-26, INF-03)</li><li>The FE's question F: codes in the log, or Mailpit</li></ul> |

D-18 and D-19 were confirmed on 7 November 2026 (§6).

**Phase 3 items:**

| Item | State | On the branch | Still open |
|---|---|---|---|
| SEC-06 | Done | <ul><li>Redis-backed limits (`@nestjs/throttler`): 600 requests a minute per address on every route.</li><li>Per-account limits on sign-in, the desk, password reset, code requests, identity lookups and password re-checks.</li><li>429 `RATE_LIMITED` with `Retry-After`.</li><li>While Redis is down, each instance counts in memory.</li></ul> | — |
| SEC-09 | Done | <ul><li>New accounts and admin resets get a set-password link, not a password. This covers tenant admins, bank users, managers and clients.</li><li>New accounts need a contact email (`CONTACT_EMAIL_REQUIRED`).</li><li>Finished and failed email jobs are removed from Redis.</li></ul> | <ul><li>The desk's one-time password is still shown to the admin.</li><li>That's by design: the desk is a shared sign-in, it must change the password at first sign-in, and each manager identifies with their own PIN (AZ-05).</li></ul> |
| AUTH-01 | Done | <ul><li>Server-side sessions: each token names a `user_sessions` row that every request checks.</li><li>Sessions end at once on sign-out, a password change or reset, a disabled account, a suspended tenant, an offboarded bank, or a desk password or roster change.</li><li>Idle and absolute limits follow D-18.</li></ul> | Refresh tokens (D-13 option A), after launch |
| OPS-01 | Partly | <ul><li>A Dockerfile (`deploy/Dockerfile`) with build, migrate and runtime stages: a non-root user, a health check and `TZ=UTC`. It sits outside the root so no host builds it on its own before go-live.</li><li>CI: types, build, unit tests, migrations, a schema-drift check, e2e, `npm audit` and the image build.</li><li>The scaffold tests are removed.</li></ul> | <ul><li>Lint isn't enforced: there are about 780 existing errors.</li><li>The image hasn't been built yet. Docker on the dev machine can't reach Docker Hub, so CI's image job will be its first build.</li><li>Then run the image on staging.</li></ul> |
| OPS-02 | Open | — | `bootstrap:prod`; guarded demo seeds |
| OPS-03 | Partly | <ul><li>Startup checks (`src/config/validate-env.ts`) list every finding at once. The API stops without `DATABASE_URL` or `JWT_SECRET`, or with a log transport in production.</li><li>Production settings only warn for now: missing or non-https FE and storage URLs, CORS origins, Redis, SMTP, a short `JWT_SECRET`, an unknown `NODE_ENV`. That way the dev server keeps starting with its settings (dev push, below).</li><li>`.env.example` lists every setting.</li><li>The check is a small module, not `@nestjs/config` with a schema library, so there's no new dependency.</li></ul> | At go-live, turn the production warnings back into refusals (go-live switches, below) |
| OPS-04 | Partly | <ul><li>`rediss://` with TLS, a database number and credentials (`src/common/redis.ts`).</li><li>No rendered email stays in Redis.</li></ul> | <ul><li>One worker for the crons and email (§4.2).</li><li>`noeviction` and persistence on the managed Redis.</li></ul> |
| OPS-05, INF-01 | Open | — | Object storage; keys instead of URLs; the URL migration |
| OPS-06 | Open | <ul><li>Retries depend on the kind of email.</li><li>A queue that can't take the job answers 503 `EMAIL_UNAVAILABLE`.</li></ul> | <ul><li>The provider and domain (D-16).</li><li>Codes for older accounts with no contact email still go to the login alias.</li></ul> |
| OPS-07 | Done | <ul><li>`/health/live`, `/health/ready` (the database) and `/health/redis`.</li><li>Shutdown closes the email worker, the database pool and Redis.</li><li>Readiness leaves Redis out. Without Redis the API degrades rather than failing: limits count in memory, idempotency fails open and email answers 503.</li></ul> | — |
| OPS-08 | Open | Every error response carries a `requestId` | Structured logs and error tracking (S-6) |
| OPS-09 | Partly | <ul><li>Pool size and timeouts (`DB_POOL_*`; 15 s to connect, room for a Neon database waking up); an exhausted pool answers 503 `SERVICE_BUSY`.</li><li>The `activity_logs` drift is closed: the schema now matches the database, so no migration was needed.</li><li>CI fails on drift.</li><li>`keepAliveTimeout` (65 s) is above the usual 60-second idle timeout of load balancers.</li></ul> | <ul><li>`DIRECT_URL` for migrations: Neon asks for a direct, unpooled connection for them.</li><li>`statement_timeout` and `idle_in_transaction_session_timeout` on the database role.</li><li>The production project, and a restore drill.</li></ul> |
| OPS-10 | Partly | <ul><li>`npm audit fix` (multer, nodemailer and others), and the audit in CI.</li><li>Node 24 in CI and the image, since Node 22 reaches end of life on 30 April 2027. There's no `engines` or `.nvmrc`, so a host building from source keeps its Node (20 or later).</li><li>`TZ=UTC` in the image.</li></ul> | <ul><li>The Prisma CLI's advisory (deepmerge-ts) needs Prisma 7, after launch.</li><li>Until then, CI fails on critical findings only.</li></ul> |
| OPS-11 | Partly | <ul><li>The image contains no `.env`.</li><li>A `.env` file is read when present, as before; it never overrides the environment.</li></ul> | <ul><li>Rotate shared secrets, and set a new `JWT_SECRET`, at cutover.</li><li>Swagger and `POST /admin/email/test` off in production (go-live switches).</li></ul> |
| INF-02 | Partly | <ul><li>helmet.</li><li>CORS from `CORS_ORIGINS`, with a 2-hour preflight cache.</li><li>Trusted proxies: unset `TRUST_PROXY` trusts this machine and private networks, as Rails does, so callers behind a host's load balancer are counted apart and a forged `X-Forwarded-For` from the internet is ignored.</li><li>Swagger on unless `SWAGGER_ENABLED=false`.</li></ul> | <ul><li>Swagger off in production (go-live switches).</li><li>Compression at the proxy.</li></ul> |
| INF-03 | Partly | <ul><li>Rate limits are shared through Redis.</li><li>Withdrawal and listing expiry move each row with a conditional update, so two instances can't expire or notify twice.</li><li>Listing expiry takes 100 rows at a time and skips a row that fails.</li></ul> | <ul><li>A batch limit on the pledge cron (P2-23).</li><li>One runner for the crons.</li></ul> |
| INF-04 | Partly | <ul><li>At most 100 rows a page on the lists in R-09.</li><li>`/admin/clients` is now paged.</li><li>The manager and admin dashboards read only the newest 8 rows of each kind.</li></ul> | The transactions pages still load the whole history through the collector (R-39, B-18) |

**Found and fixed on the way (8 November):**
- **Blank settings counted as set.** After copying `.env.example`, several readers took a blank line literally:
  - the review seed refused to start;
  - a blank `DEPOSIT_BACKDATE_MAX_DAYS` would have allowed no backdating;
  - blank `DB_POOL_*` values switched the pool's timeouts off;
  - SMTP used port 0.

  Blank now means the default, and `.env.example` comments out the optional settings.
- **Shutdown left the database pool open.** The adapter doesn't close a pool it was handed unless told to; now it is told to. This also cleared the e2e runs' recurring "Jest did not exit" warning.
- **`POST /admin/email/test` was live in production.** It no longer exists there.
- **`/admin/clients` returned every client in one response.** It's now paged. The FE doesn't call it.
- **An e2e check failed once in ten full runs, with a 404.** The cause was the test setup, not the app. On macOS, a test server bound to `::` can share a port with another process's `127.0.0.1` listener, such as an editor helper, and that process answers. Test servers now bind `127.0.0.1`.

**After the FE's 7 November reply:**
- Four of their asks are done: `clientCode` on `/users/me`, `GET /me/pledges/:id`, word search on `/manager/clients`, and `feesBilledAt` on the manager's withdrawal detail.
- After their 8 November update (their reply's §7), four more are done: `credentials.userId` on organisation and bank creation, the password rule on the desk password, search on the admin's warehouse links, and word-by-word search on admin transactions and `/receipts`.
- The others are answered in `docs/fe-handoff-phase-3.md` (3F).
- Tokens are now signed and verified with one named algorithm (HS256), as OWASP advises.
- `docs/backend-overview.pdf` explains the backend in plain words.

**How it was verified:**
- `tsc --noEmit` is clean, and the new files lint clean.
- 189 unit tests pass in 29 suites.
- 244 e2e checks pass in 12 suites, against a throwaway Postgres and Redis. 64 of them are new in phase 3, in five suites:

  | Suite | Checks |
  |---|---|
  | `phase3-hardening` | 34 |
  | `phase3-sessions` | 11 |
  | `phase3-accounts` | 9 |
  | `phase3-throttling` | 5 |
  | `phase3-notices` | 5 |
- The six migrations were applied to a scratch database, and diffed against the schema: no difference. The CI drift check was tested against the scratch database: it passes on the real schema and fails on a schema with an extra column.

**Dev push (2 December 2026).** Before the branch went to the shared dev server, everything that depended on a setting was made to work with the settings dev already has:
- **`.env`** is read whenever present, as on `main`. dotenv never overrides the environment.
- **Startup checks:** production settings warn instead of stopping the start (OPS-03).
- **Swagger and the test-email route** stay on, as on `main`.
- **Trusted proxies default to private networks** (INF-02). Without that, every tester behind the host's load balancer would share one address and one sign-in limit.
- **Database:** connecting may take 15 s, not 5 s.
- **Node:** no version pin, so dev keeps its Node.
- **Dockerfile:** moved to `deploy/`, so no host starts building it on its own.

The only step dev needs is the migrations (`npm run db:migrate`, below).

**Go-live switches.** Turn these back on when production is set up:
1. The production warnings in `validate-env.ts` become refusals, including a `JWT_SECRET` shorter than 32 characters.
2. Swagger off in production: set `SWAGGER_ENABLED=false`, or flip the default.
3. `POST /admin/email/test` off in production (`email.module.ts`).
4. `TRUST_PROXY` set to the load balancer's hops.
5. Node pinned on the host: the image already uses Node 24.

**At deploy (phase 3):**
- **Migrations `20261107200000` to `20261107232000`:**
  - sessions and set-password links;
  - escalating PIN locks;
  - the security notice types;
  - terms acceptance and `CLIENT_ATTACHED`;
  - list indexes.

  On large tables, create the indexes with `CREATE INDEX CONCURRENTLY` by hand first; the migration says how.
- **Everyone signs in again.** Tokens issued before the release name no session, so they get 401 `SESSION_EXPIRED`.
- **New settings,** all in `.env.example`, and all optional:
  - `TRUST_PROXY`, if the load balancer isn't on a private network;
  - `THROTTLE_IP_PER_MINUTE` and `DB_POOL_*`;
  - `TERMS_VERSION` and `DEPOSIT_BACKDATE_MAX_DAYS`;
  - `SMS_TRANSPORT`, `TERMII_API_KEY`, `SMS_SENDER_ID` and `TERMII_CHANNEL`;
  - `SWAGGER_ENABLED=false` to hide the API docs.
- **Before texts reach numbers on Do-Not-Disturb,** Termii must approve the sender ID and switch on its DND route.
- **Each release runs the image's `migrate` target once,** before the new API starts.

**Still to do in phase 3:**
- OPS-02, INF-01 with OPS-05, OPS-06 (D-16) and OPS-08.
- The rest of OPS-01, OPS-04, OPS-09, OPS-10, OPS-11, INF-03 and INF-04 (above).
- From the two improvement lists:
  - generated FE types from OpenAPI (S-4);
  - one list shape and versioning headers;
  - a verified new address and an undo link on contact-email changes;
  - the depositor's own verified contact;
  - codes for the riskiest admin actions;
  - security-event audit with request context;
  - the transaction feed in SQL;
  - streamed exports;
  - name search;
  - field-level encryption;
  - load tests.

  The last section of `docs/fe-handoff-phase-3.md` lists the ones the FE will see.
- **Older chart code** finds month starts and month buckets in the server's local time, so under `TZ=UTC` they start an hour before Lagos midnight. Moving the charts into SQL with an explicit `Africa/Lagos` (B-28) fixes this.

---

## 6. Decisions needed

| ID | Question | Recommendation |
|---|---|---|
| D-1 | Are warehouse managers limited to their assigned warehouses everywhere? | Yes (AZ-04). **Confirmed 24 September 2026.** |
| D-2 | Must a depositor confirm every on-behalf withdrawal or trade? | Yes, with an OTP to the depositor regardless of their 2FA setting (AZ-08). **Confirmed 24 September 2026.** |
| D-3 | Can a suspended bank still see liens and process releases? | Yes, as the schema contract already says (FLOW-08). **Confirmed 24 September 2026.** |
| D-4 | When a link or org is offboarded, what happens to pending pledges? | Auto-reject them and release the holds, atomically (INT-07). **Implemented this way in phase 1 (§5.2); confirm.** |
| D-5 | Which fee does the client owe, and what if no policy exists? | Lock the fee through `plannedDate` at payment. With no policy, block with a clear code, and require a tenant default policy at onboarding (FEE-03, FLOW-11). **Confirmed 24 September 2026.** |
| D-6 | What do grace period, late penalty and billing frequency mean? | Grace = free days at the start; penalty applies after `plannedDate`. Frequency is display-only until periodic billing exists (PROD-01). **Confirmed 24 September 2026.** |
| D-7 | Is the GA read-only toward tenant operations? | Yes. Remove GLOBAL_ADMIN from tenant-operational mutating routes; add explicit cross-tenant read endpoints (SCOPE-01). TAs see a bank's name and status only (EXP-05). **Confirmed 24 September 2026.** |
| D-8 | Can clients change their own legal name? | No. The WM edits it, with an audit record (P2-08). |
| D-9 | Trades: price, delisting, expiry, and what the buyer receives | The seller sets a price; the seller can delist; listings expire after N days; settlement mints a new buyer node and marks the sold one TRADED_OUT (FLOW-06, EXP-06, PROD-01). **Confirmed 24 September 2026.** |
| D-10 | Keep legacy `/loans`? | Retire it in favour of pledges and liens. The FE still shows loan approve/reject; hide it (P2-21). **Confirmed 24 September 2026.** |
| D-11 | Fresh production database or promote the current one? | Fresh, unless real customer data already exists (§4.5). |
| D-12 | How does a manager prove who they are at the shared desk? | A personal 4–6 digit PIN at the select step (AZ-05). **Confirmed 24 September 2026.** |
| D-13 | AUTH-01: option A (refresh tokens) or option B (token version)? | B for launch (smaller change, no FE work), A afterwards. **Implemented in batch 3B as server-side sessions (§5.4); confirm.** As with B, every request is checked and the FE needs no refresh flow. Sessions also give the D-18 idle limits and signing out one device. A stays the follow-up. |
| D-14 | Is the receipt PDF in launch scope (FEAT-01)? | Product call. Warehouse receipts are normally expected as documents. |
| D-15 | Do receipts expire? | If yes, set the term at deposit and schedule expiry; if no, drop `EXPIRED` from the UI (P2-16). |
| D-16 | Which email provider and sending domain, and who owns the login-alias domain? | See OPS-06. |
| D-17 | Must a late fee be paid before the goods leave? | Not for launch. The late fee (FEE-02/03) is recorded on the withdrawal, shown to the manager before dispatch and told to the client; the warehouse collects it. Holding the goods until it's paid needs a second payment step in the FE. **Implemented this way in batch 2D; confirm.** |
| D-18 | How long may a session stay idle, and how long may a desk session last? | 15 minutes idle for desks, banks and admins, 30 for clients. A desk session lasts one 10-hour shift. **Confirmed 7 November 2026; implemented in batch 3B.** |
| D-19 | Do depositors receive codes by SMS as well as email? | Yes. **Confirmed 7 November 2026; implemented in batch 3E.** Texts go through Termii, and stay off until `SMS_TRANSPORT=termii` and its key are set. **Confirm Termii as the provider.** |

---

## 7. Acceptance checklist

One row per item, in working order. **Verified by** is the engineer who confirms the fix on staging; items marked FE are confirmed by the frontend team as well. **Status:** ☐ open; ◐ partly done; ☑ branch means implemented and tested on `fix/phase-0-containment`, but not yet merged or verified on staging (§5.1).

| # | ID | Sev | Change | Size | Owner | Status | Verified by |
|---|---|---|---|---|---|---|---|
| 1 | EXP-01 | P0 | No warehouse credential fields in any response; rotate desk passwords | M | | ☑ branch | |
| 2 | EXP-02 | P0 | No user password/PIN hashes in any response | S | | ☑ branch | |
| 3 | AZ-03 | P0 | Delete `POST /admin/clients` | S | | ☑ branch | |
| 4 | AZ-01 | P0 | Typed DTOs on the nine raw-body routes; unknown fields stripped, and an architecture test instead of `forbidNonWhitelisted` (§5.1) | M | | ☑ branch | |
| 5 | AZ-02 | P0 | Validate assigned managers; tenant check at select-manager | S | | ☑ branch | |
| 6 | EXP-03 | P0 | Storage keys only for documents; FE sends token to API origin only | M | | ◐ BE on branch; FE-1 open | FE |
| 7 | SEC-01 | P0 | Fail boot without `JWT_SECRET` | S | | ☑ branch | |
| 8 | SEC-02 | P0 | Reject intermediate tokens; `/me` collateral routes CLIENT-only; fail closed | S | | ☑ branch | |
| 9 | SEC-04 | P0 | Delete `/roles/assign/:userId` | S | | ☑ branch | |
| 10 | SEC-10 / ROB-02 | P0/P1 | Log server errors; map Prisma errors; no internals in responses | M | | ☑ branch | |
| 11 | ROB-01 | P1 | Notification helpers can't crash the process | S | | ☑ branch | |
| 12 | FLOW-02 | P1 | 403 (not 401) for wrong PIN or password | S | | ☑ branch | FE |
| 13 | — | — | Transaction-aware ledger API + conditional-transition helper | L | | ☑ branch | |
| 14 | INT-01 | P0 | Pledge transitions atomic; release with expected status | M | | ☑ branch | |
| 15 | INT-02 | P0 | Release approval atomic; no duplicate lines | M | | ☑ branch | |
| 16 | INT-03 | P0 | ≤3 decimal places everywhere; ledger asserts; columns aligned | M | | ☑ branch; staging recon pending | FE |
| 17 | INT-04 | P1 | Conditional, atomic withdrawal/release/loan/link/force-release transitions | M | | ☑ branch | |
| 18 | INT-05 | P1 | Business row inserted inside the hold transaction | S | | ☑ branch | |
| 19 | INT-06 | P1 | Fee before consume; COMPLETED in the same transaction | S | | ☑ branch; the fee is locked at payment (FEE-03) | |
| 20 | INT-07 | P1 | Accept re-checks link and org; offboard handles pending pledges | M | | ☑ branch (D-4 as recommended) | FE |
| 21 | FLOW-01 | P0 | Per-tenant unique constraints; second tenant registers a client | M | | ☑ branch | |
| 22 | SEC-03 | P0 | Receipt ownership on withdrawal/trade/loan/calculate; 2FA on owner | S | | ☑ branch | |
| 23 | SEC-05 | P0 | No WM approvals or `/complete`; approver ≠ actor | S | | ☑ branch | FE |
| 24 | SEC-07 | P0 | Tenant/ownership check on `/files`; validate `subjectUserId` | M | | ☑ branch | |
| 25 | SEC-08 | P0 | Offboarded orgs blocked everywhere | S | | ☑ branch | FE |
| 26 | SEC-09 | P0 | No known passwords; set-password emails; no secrets retained in Redis | M | | ☑ branch (3B); the desk's one-time password stays by design (§5.4) | FE |
| 27 | AZ-04 | P1 | WMs limited to assigned warehouses | M | | ☑ branch (D-1) | |
| 28 | AZ-05 | P1 | Per-manager desk secret; rotate on every roster change | M | | ☑ branch (D-12: the transaction PIN) | FE |
| 29 | AZ-06 | P1 | Suspension enforced on desk login and for multi-role users | S | | ☑ branch | |
| 30 | AZ-07 | P1 | Foreign ids tenant-checked; tenant in idempotency keys | S | | ☑ branch | |
| 31 | AZ-08 | P1 | Depositor OTP on on-behalf withdrawals/trades (D-2) | M | | ☑ branch | FE |
| 32 | AZ-09 | P1 | Atomic, bound OTPs; pledge step-up; on-behalf confirm OTP | M | | ☑ branch (FE drops the confirm OTP) | FE |
| 33 | EXP-04 | P1 | Rollups for ACTIVE links only | S | | ☑ branch | |
| 34 | EXP-05 | P1 | Bank staff list GA-only | S | | ☑ branch (TAs get names and statuses, D-7) | FE |
| 35 | EXP-06 | P1 | Seller can't see the buyer's lineage | M | | ☑ branch (D-9: new receipt for the buyer) | |
| 36 | FLOW-03 | P1 | Withdrawal cancel endpoint | S | | ☑ branch | FE |
| 37 | FLOW-04 | P1 | Encumbrance by tree; release works from the liened receipt | M | | ☑ branch | FE |
| 38 | FLOW-05 | P1 | One stock model on client/TA views | M | | ☑ branch | FE |
| 39 | FLOW-06 | P1 | Listings route, seller delist, price (D-9) | M | | ☑ branch | FE |
| 40 | FLOW-07 | P1 | Manager reassignment works | S | | ☑ branch | |
| 41 | FLOW-08 | P1 | Suspended bank can process releases | S | | ☑ branch (D-3) | |
| 42 | FLOW-09 | P1 | GA can add or recover a tenant admin | M | | ☑ branch | FE |
| 43 | FLOW-10 | P1 | Client export | S | | ☑ branch | FE |
| 44 | FLOW-11 | P1 | Fees for all units; coded "no policy" error | M | | ☑ branch; deposits need a policy (FEE-03, D-5) | |
| 45 | FLOW-12 | P1 | Email and credential links use the real sign-in routes | S | | ☑ branch | |
| 46 | FLOW-13 | P1 | Warehouse edit, fee policy and grading forms save without 500s | S | | ☑ branch; FE-17, FE-18, FE-21, FE-22 open | FE |
| 47 | FLOW-14 | P1 | Edits apply every change they show: manager warehouses, client documents and directors, warehouse roster | M | | ☑ branch (BE half); FE-21 open | FE |
| 48 | FEE-01 | P1 | Bag weight required for per-bag fees | S | | ☑ branch (done in FLOW-11) | |
| 49 | FEE-02 | P1 | Grace/penalty applied per D-6 | S | | ☑ branch | FE |
| 50 | FEE-03 | P1 | Paid amount recorded; fee locked per D-5 | M | | ☑ branch (late fee per D-17) | FE |
| 51 | AUD-01 | P1 | Actors on every decision; audit in the same transaction | M | | ☑ branch | |
| 52 | MT-01 | P1 | Reference-price endpoints | M | | ☑ branch | FE |
| 53 | SCOPE-01/02/03 | P1 | GA per D-7; financier links by warehouse tenant; lien search | L | | ☑ branch | FE |
| 54 | AUTH-01/02/03 | P1 | Revocation (D-13); 401/403 codes; `warehouseId` on session | M | | ☑ branch (AUTH-01 as server-side sessions, D-18) | FE |
| 55 | FEAT-01/02 | P1 | Receipt PDF (D-14); payment destination | M | | ◐ FEAT-02 on branch; FEAT-01 open (D-14) | FE |
| 56 | DATA-01, API-06, API-08 | P1 | Decimal money columns; transaction and breakdown fields | M | | ☑ branch (wire format stays numbers; strings are API-03) | FE |
| 57 | OPS-01 | P0 | Dockerfile, CI, green tests | L | | ◐ Dockerfile and CI on branch, tests green; lint not enforced; image not yet built or run on staging | |
| 58 | OPS-02 | P0 | Safe `bootstrap:prod`; demo seeds guarded | M | | ☐ | |
| 59 | OPS-03 | P0 | Validated config; no localhost fallbacks | M | | ☑ branch | |
| 60 | INF-01 / OPS-05 | P0 | Object storage; keys not URLs; URL migration | M | | ☐ | FE |
| 61 | SEC-06 / INF-03 / OPS-04 | P0/P1 | Redis-backed throttling; single worker; TLS Redis | M | | ◐ SEC-06 and TLS Redis on branch; single worker and the pledge cron open | |
| 62 | INF-02 | P1 | Swagger off, CORS strict, helmet, trust proxy | S | | ☑ branch | |
| 63 | OPS-06 | P1 | Transactional email on an owned domain; no alias delivery | M | | ☐ (D-16); new accounts now need a contact email | |
| 64 | OPS-07 / OPS-08 | P1 | Health, graceful shutdown, logs, error tracking, alerts | M | | ◐ OPS-07 on branch; OPS-08 open | |
| 65 | OPS-09 / OPS-10 / OPS-11 | P1 | DB ops, dependency fixes, secrets rotated | M | | ◐ pool, drift, audit, Node 24 and production switches on branch; `DIRECT_URL`, role timeouts, restore drill, Prisma 7 and secret rotation open | |
| 66 | FE-1…FE-26 | — | Frontend items in §3.10 (owned by the FE team; FE-19 and FE-20 ship with the phase 0 deploy) | — | FE | ◐ Re-checked 7 November (improvement review §6). Fixed: FE-1…FE-4, FE-6, FE-7, FE-17…FE-26. Open: FE-9 (after launch), FE-10…FE-15 (FE-13 for lineage and the ledger only). Not re-checked: FE-5, FE-8, FE-16 | FE |
| 67 | — | — | Staging sign-off on every §3.11 journey | M | | ☐ | FE |
| 68 | — | — | Cutover per §4.6 | — | | ☐ | |
| 69 | INF-04 | P1 | Bounded lists: page caps; the transaction collector (added 8 November 2026) | M | | ◐ caps, `/admin/clients` and the dashboards on branch; the collector open (R-39) | |

---

## Appendix A — What we checked and found sound

This is so nobody spends time re-auditing these:

- **Ledger core.** `hold` takes a row lock (`SELECT … FOR UPDATE`), runs in a serializable transaction with retry, and re-checks status, `isParent` and quantity. Two concurrent holds on one leaf can't both win, and the e2e test shows 1 winner out of 8. Idempotency keys are deterministic per transaction step, backed by a unique index. SPLIT parents can't be transacted.
- **Tenant filters.** Almost every lookup filters by the JWT tenant. The cross-tenant problems are the specific ones listed above.
- **Client-to-client isolation.** With a normal client token, no receipt, withdrawal, loan, trade, pledge or release request can be read or changed across clients.
- **Financier org scoping.** Every `/financier/*` query is scoped to the caller's org.
- **Password reset.** 32-byte random tokens, SHA-256 at rest, 30-minute TTL, single use; earlier tokens are invalidated; the response is identical whether or not the account exists.
- **OTPs.** Bound to a purpose, 6 digits, 10-minute TTL, 5 attempts, newest code only. The atomicity gap is AZ-09.
- **PIN, 2FA and password changes** require the current password, and an OTP where designed.
- **Profile updates** can't change email, roles, tenant or bank details. `contactEmail` is deliberately not self-editable.
- **Email templates** escape user-provided values.
- **Deposit preconditions:**
  - the manager is assigned to the warehouse;
  - the client is a CLIENT of the tenant and is attached;
  - the commodity belongs to the tenant and is linked to the warehouse;
  - quantity is greater than 0;
  - grading is validated.

  Deposit edits are audited, and restricted by status.
- **Tenant creation** is atomic: the tenant, its first admin and the role link are created in one transaction. INTERNAL tenants can't be suspended.
- **Withdrawal error bodies.** `PENDING_WITHDRAWAL_EXISTS` and `INSUFFICIENT_AVAILABLE_QUANTITY` carry `existing`, `available` and `unit` as the FE expects. The FE-side gap is FE-2.

## Appendix B — Method and coverage

- **How the audit was split.** Seven domain audits read their scope in full:
  - auth and security
  - inventory and deposits
  - withdrawals, trades and loans
  - collateral and financiers
  - warehouse-manager and tenant-admin operations
  - client views and dashboards
  - global admin and tenant lifecycle

  A separate pass mapped all 207 frontend API call sites against the 239 backend routes, including roles, payloads and error codes.
- **Verification.**
  - Every P0 and P1 item was re-read against the cited code at the baseline.
  - A few secondary locations inside P1 items (for example the trade and loan halves of INT-05) rest on the domain audits. Each of those was confirmed by a second audit or by the FE map.
  - P2 items come from the domain audits, with file:line evidence, and were spot-checked.
- **Deployment checks that were actually run:**
  - `tsc --noEmit`
  - the unit test suite
  - `npm audit --omit=dev`
  - applying all migrations to a throwaway Postgres 16 container and diffing the result against `schema.prisma`
  - a DNS lookup for `securestore.com`

  No application was run and no shared database was touched.
- **Not covered:**
  - load and performance testing;
  - a penetration test by a third party (recommended after the P0 fixes);
  - frontend code beyond its integration points with the backend;
  - hosting-provider specifics, because the platform isn't chosen yet.
