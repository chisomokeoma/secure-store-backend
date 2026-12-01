# SecureStore: pre-launch improvement review

**For:** secure-store-BE and secure-store-fe engineers. Every item names its owner: **BE**, **FE** or **Both**.
**Date:** 7 November 2026.
**Trees reviewed:**
- Backend: branch `fix/phase-0-containment`. Phases 0–2 are done; the work is uncommitted and not deployed.
- Frontend: branch `chore/prelaunch-overhaul`, uncommitted, last changed 26 September 2026.

**Paths:** backend paths are under `src/`. Paths marked **FE** are under the frontend's `src/components/` unless they start with `app/` or `src/`.
**Builds on:** [backend-go-live-plan.md](backend-go-live-plan.md), whose IDs keep their meaning here. This review:
- adds items R-01 to R-75;
- lists the plan's FE items that are still open;
- corrects some phase 3 entries (§6).

## Summary

**The core is sound.** Phases 0–2 closed the exposures, made the ledger atomic and fixed the broken journeys. On the frontend, the types are strict. Every one of its 221 API calls has a backend route, and the request bodies we compared all match. What's left is not a rebuild. It's mostly small fixes, in four groups:

1. **Four new launch blockers (P0), all small:**
   - Any signed-in user can crash the API with one file request (R-01).
   - The sign-in page can forward people to another website (R-02).
   - Bank and platform lists stop at 20 rows, so a bank's older pending pledges can expire unseen (R-03).
   - A deposit dated in the future makes its storage free (R-04).
2. **Screens that show the wrong thing or nothing** (R-19 to R-24):
   - fee dates a day late;
   - notification text blank;
   - sections that never render;
   - screens that stay stale after a manager acts.
3. **Robustness and safety nets:**
   - what happens when Redis or the mail server has a bad minute;
   - shared-desk sessions and timeouts;
   - error pages, monitoring and tests.

   See R-05 to R-18 and R-25 to R-37.
4. **Polish** that makes the product feel faster and more professional:
   - caching;
   - consistent money and dates;
   - URLs that keep their filters;
   - accessibility;
   - a setup checklist for new organisations.

   See R-38 and §4.

| | P0 | P1 | P2 | Total |
|---|---|---|---|---|
| BE | 2 | 11 | 16 | 29 |
| FE | 2 | 17 | 15 | 34 |
| Both | 0 | 6 | 6 | 12 |
| **Total** | **4** | **34** | **37** | **75** |

**Also still a launch blocker:** the plan's SEC-06 (rate limits), which is more urgent than its checklist status suggests. Today anyone can use up the platform's daily email quota, and every flow that needs an emailed code stops with it (§6).

**Suggested order:**
1. **Now:** R-01 to R-04, then SEC-06.
2. **With the phase 3 work:** the backend P1s (§3.1, mostly S) and the corrections in §6.
3. **Frontend, before staging sign-off:** §3.2 to §3.5 (mostly S), then R-38.
4. **After launch:** §4, roughly in the order listed.

---

## 1. How to read this

| Level | Meaning |
|---|---|
| **P0 (launch blocker)** | A security hole, a crash anyone can cause, wrong money, or records people can't reach |
| **P1 (before or at launch)** | Users or admins will hit it early, or a production safety net is missing |
| **P2 (after launch)** | Speed, consistency, polish and developer experience |

**Effort:** **S** is under half a day, **M** one to two days, **L** three days or more.

**Checking:**
- We confirmed every P0 and most P1s in the code by hand; R-01 and R-02 were also reproduced.
- The rest come from reading the code, and each gives its file and line.
- *Verify* marks the few that depend on facts we couldn't see from the code, such as browser autofill or the database's collation.

---

## 2. P0: fix before launch

### R-01 · BE · S — One request can crash the API

**What happens.**
- `GET /files/*key` pipes the file into the response with no error handling (`storage/storage.controller.ts:156`).
- A read error is therefore an unhandled stream error, and that ends the Node process. `main.ts` handles only unhandled promise rejections.
- Everyone on that instance is cut off until it restarts.

**How anyone signed in can trigger it.**
- They ask for an upload folder instead of a file, for example `client-documents/<tenant>/<user>/2026-11`.
- The access check reads that as an unattached file from the caller's own organisation, and allows it (`storage/storage-access.service.ts:56, 74`).
- `fs.stat` succeeds on the folder (`storage/local.provider.ts:61`), and the read then fails with `EISDIR`. We reproduced the crash in Node.
- Other read errors do the same: permissions, too many open files. So will a connection dropped mid-download, once files move to object storage (INF-01).

**Fix.**
- Answer 404 unless `stat.isFile()`.
- Send the file with `stream.pipeline(src, res, cb)` or Nest's `StreamableFile`, which handle errors.
- Accept only keys whose last segment is `<uuid>.<ext>`.

**Done when** a folder key answers 404 and the process stays up after a read error, with an e2e test for both.

### R-02 · FE · S — Sign-in can forward people to another website

**What happens.**
- After sign-in, `postLoginPath` follows `?next=` when it starts with `/` and the next character isn't `/` or `\` (FE `src/lib/session.ts:43-49`).
- `?next=/%09/evil.example` passes that check. The router resolves it with `new URL()`, which drops the tab, so the target becomes `https://evil.example/`, and Next navigates there (`node_modules/next/dist/client/components/app-router-instance.js:206-218`).
- Someone already signed in is sent there at once (FE `providers/route-guard.tsx:79`).
- So one emailed link is enough to show a convincing "your session expired, sign in again" page on a look-alike domain. We reproduced the URL resolution in Node.

**Fix.** Compare origins, not characters:

```ts
const u = new URL(next, window.location.origin);
return u.origin === window.location.origin ? u.pathname + u.search + u.hash : "/dashboard";
```

The desk sign-in uses the same helper (FE `auth/warehouse-sign-in/warehouse-sign-in.tsx:249`), so the fix covers it too.

**Done when** `?next=/%09/evil.example`, `?next=//evil.example` and `?next=/\evil.example` all land on `/dashboard`.

### R-03 · FE · S–M — Bank and platform lists stop at 20 rows

**What happens.** These screens send no `page` or `limit`, so the backend answers with its default of 20 rows. The screens show no pager, and their search and status filters look only at those 20:
- **The bank's pledge and release requests** (FE `app/(application)/pledge-requests/page.tsx:72-104`).
- **The bank's lien portfolio and its warehouses** (FE `lien-operations/lien-portfolio.tsx:116-131`, `financier-warehouses/index.tsx:57-59`).
- **Both tabs of `/financiers`** (FE `financier-management/index.tsx:67-99`). Its "Linked warehouses" modal filters the newest 20 links across *all* banks down to one bank, so most banks show "No warehouses yet" (FE `financier-management/financier-warehouses-modal.tsx:26-38`).
- **A client's receipts for one commodity** (FE `commodity-mgmnt/commodity-mgmnt-setup.tsx:44-46`).

After the 20th row, records can't be seen or found. A bank's older pending pledges can expire without anyone seeing them.

The backend defaults are in:
- `pledges/pledges.service.ts:629` and `release-requests/release-requests.service.ts:315`;
- `liens/liens.service.ts:72` and `warehouse-links/warehouse-links.service.ts:168, 550`;
- `financier-orgs/financier-orgs.service.ts:355` and `commodities/commodities.service.ts:118`.

**Fix.**
- Send `page` and `limit`, and draw the pager from `meta`, as the client's own pledge and release lists already do.
- Server-side search for these lists, and a bank filter for the links modal, are R-17. Until R-17 lands, label the search box "Filter this page".

### R-04 · BE · S — A deposit dated in the future makes its storage free

**What happens.**
- `dateOfDeposit` is checked only for being a date (`warehouse-manager/dto/wm.dto.ts:376, 419`). That applies when the deposit is created and when it's edited, including after approval.
- Fee days are clamped at zero (`storage-fees/storage-fees.service.ts:58`). So typing 2027 instead of 2026 makes a receipt's storage free for a year.
- A date far in the past overcharges instead.

**Fix.**
- Refuse a date after today (Lagos time), or more than a set window back (30 days, say), with a coded 400 such as `DEPOSIT_DATE_OUT_OF_RANGE`. Add the code to `api-error-codes.md` with the change.
- The FE date picker applies the same limits.

### Plan items that also block launch

These aren't new. They're listed so all the launch blockers are in one place.

| ID | What | Status |
|---|---|---|
| SEC-06 | Rate limits on sign-in, codes and password reset | ◐: only the PIN lockout has landed. More urgent than it looks (§6) |
| SEC-09 | No temporary passwords; no secrets kept in Redis | ☐. §6 adds two places it misses |
| OPS-01 | Build, test and deploy pipeline | ☐ |
| OPS-02 | Safe production bootstrap | ☐ |
| OPS-03 | Validated configuration | ◐ |
| INF-01 / OPS-05 | Object storage; keys instead of URLs | ☐ |

---

## 3. P1: before or at launch

### 3.1 Backend robustness

**R-05 · BE · S — Code and reset-link requests hang while Redis is down.**
- **Problem:**
  - The request waits for its email to be queued.
  - The queue connection keeps ioredis's defaults, an offline queue and retries. So the request hangs for minutes, then fails with 500.
  - If Redis was down at boot, the request waits until Redis returns.
  - The rest of the API keeps working.
- **Where:** `email/email.service.ts:119-133`; `app.module.ts:58-70`.
- **Fix:**
  - Give the queue producer `enableOfflineQueue: false` and a 2–3 s timeout, as BullMQ advises for production.
  - Answer 503 with a code (for example `EMAIL_UNAVAILABLE`), so the FE can say "try again in a minute".

**R-06 · BE · S — Failed emails are retried for only about 15 seconds.**
- **Problem:**
  - Five attempts with exponential backoff from 1 s means waits of 1, 2, 4 and 8 s. The code comment says the retries stretch to about 10 minutes.
  - So a mail-server problem lasting more than 15 seconds permanently loses one-time codes, reset links and welcome emails.
- **Where:** `email/email.service.ts:103-106, 128-131`; `email/email.processor.ts:67-79`.
- **Fix:**
  - Set a retry policy per type of email: welcome and reset emails can wait 10 minutes, but one-time codes can't.
  - Mark malformed jobs as permanent failures (`UnrecoverableError`).
  - Alert when an email finally fails.

**R-07 · BE · S — The NIN/BVN lookup rate limit never triggers.**
- **Problem:**
  - The 10-per-minute counter is a field on `WarehouseManagerService`.
  - That service depends on the request-scoped `WarehouseScopeService`, so Nest builds a new one on every request, and the counter always starts empty.
- **Where:** `warehouse-manager/warehouse-manager.service.ts:747`; `warehouse-manager/warehouse-scope.service.ts:22`.
- **Fix:**
  - Now: make the counter module-level.
  - With SEC-06: move it to Redis and answer 429.

**R-08 · Both · S — NIN and BVN travel in a URL.**
- **Problem:**
  - The duplicate-client check calls `GET /manager/clients/lookup?identifier=<NIN or BVN>` each time a full 11-digit number is entered.
  - Query strings end up in proxy, CDN and APM logs. These identifiers are sensitive personal data under the NDPA.
- **Where:** FE `src/api/endpoints/wm.ts:132-135`; BE `warehouse-manager/warehouse-manager.controller.ts:113`.
- **Fix:**
  - BE: add `POST /manager/clients/lookup` with the identifier in the body, and retire the GET after the FE moves.
  - FE: switch to the POST.

**R-09 · BE · S — Some lists accept any page size.**
- **Problem:**
  - `/receipts`, `/withdrawals`, `/trades` and `/admin/activities` parse `limit` with no upper bound, so `?limit=10000000` loads the whole scope into memory.
  - `/admin/clients` isn't paged at all.
- **Where:** `receipts/receipts.service.ts:39-40`; `withdrawals/withdrawals.service.ts:82-83`; `trades/trades.service.ts:53-54`; `admin/services/admin-activity.service.ts:12-13`; `admin/services/admin-client.service.ts:8-37`.
- **Fix:**
  - One shared pagination DTO for every list: default 20, maximum 100, and 400 on a bad value.
  - Remove the ones the FE doesn't call (R-62).
  - Add INF-04 to phase 3 (§6).

**R-10 · BE · S — A "to" date drops that day from the admin's transactions and exports.**
- **Problem:**
  - The FE sends `to=2026-10-31`.
  - The backend keeps only rows at or before midnight UTC at the start of that day, so a "1–31 October" export misses 31 October.
- **Where:** `warehouse-manager/warehouse-manager.service.ts:1859-1862`; FE `transaction-reports/tenant-admin/tenant-admin-transaction-reports.tsx:39-45`.
- **Fix:**
  - Treat a date-only `to` as the end of that day in Lagos time.
  - Use the same rule as P2-31's fix for the trend charts.

**R-11 · BE · S — Some quantities arrive as strings again.**
- **Problem:** `GET /manager/clients/:id/transactions` returns withdrawal and trade quantities as raw decimals, which serialize as strings. This is a side effect of DATA-01.
- **Where:** `warehouse-manager/warehouse-manager.service.ts:1429, 1455`.
- **Fix:**
  - `toNum` both values, like every other quantity.
  - Add them to the e2e checks that assert numbers.

**R-12 · BE · S — Error details are shown unless `NODE_ENV` is exactly "production".**
- **Problem:**
  - A 500 puts the raw exception message, Prisma internals included, in `technicalMessage`, unless `NODE_ENV` is set to "production".
  - Today it isn't set, and nothing checks it at boot.
- **Where:** `common/filters/global-exception.filter.ts:62-72`.
- **Fix:**
  - Show details only when `NODE_ENV` is "development".
  - Add `NODE_ENV` to the validated configuration (OPS-03).

**R-13 · BE · S — Stub routes answer 200 with placeholder data.**
- **The stubs:**
  - `POST /auth/refresh` returns the access token `new-token-here` (`auth/auth.controller.ts:57`).
  - `POST /auth/logout` does nothing (`:65`).
  - `GET /receipts/:id/pdf` and `/download` return a line of text (`receipts/receipts.controller.ts:85, 93`).
  - `GET /commodities/:id/export` returns text too (`commodities/commodities.controller.ts:78`).
- **Problem:** a client that trusts these breaks quietly.
- **Fix:**
  - Remove them, or answer 501 until they're built.
  - Refresh comes with AUTH-01, and the PDF with D-14.

**R-14 · BE · S — `npm run test:e2e` can reach the live database.**
- **Problem:**
  - `test/app.e2e-spec.ts` is a scaffold left from project setup. It boots the whole app with `.env`, which points at the Neon database, and starts the email worker and the crons. It also fails, because it expects "Hello World!".
  - The phase suites are guarded against this; this one isn't.
  - The 9 failing unit suites are scaffolds too: each only checks `toBeDefined` and can't resolve its dependencies.
- **Fix:** delete the scaffold specs and the five empty modules (`financiers`, `warehouses`, `warehouse-receipts`, `reports`, `tenants`). The test run is then green and safe, which OPS-01 needs.

**R-15 · BE · S — Every API call pays an extra round trip.**
- **Problem:**
  - The API is on another origin, and every call sends `Authorization`, so the browser checks first with a preflight request.
  - `enableCors` sets no `maxAge`, so Chrome remembers that check for only about 5 seconds. Most calls pay an extra 100–300 ms on mobile.
- **Where:** `app.setup.ts:28-38`.
- **Fix:**
  - `maxAge: 7200`.
  - Turn on compression at the proxy (§6, INF-02).

**R-16 · BE · S — A development mail setting.**
- **Problem:**
  - Email goes only through SMTP (`email/email.processor.ts:36-60`).
  - Without credentials, every job fails, and a developer never sees the code they need. This is the FE's question F (§8).
- **Fix:**
  - Add `EMAIL_TRANSPORT=log`, which writes each email's subject and text to the backend log. Refuse it when `NODE_ENV` is "production".
  - Or add Mailpit to `docker-compose.yml`.

**R-17 · Both · S–M — Search on the server, where lists are long.**
- **Problem:**
  - The bank's pledge, release and lien lists and the admin's transaction report search only the rows on screen (R-03; FE `tenant-admin-transaction-reports.tsx:77-99`).
  - `/admin/transactions` takes no `search` (`admin/controllers/admin-transactions.controller.ts:44-52`).
  - The report's "Client ID" box wants a raw id.
- **Fix:**
  - BE: add `search` to those routes, and a bank filter to `GET /admin/warehouse-links`.
  - FE: debounced server search, and a client picker instead of the id box.

**R-18 · Both · S — The client's payout account number isn't checked.**
- **Problem:** it's free text in the registration form and in the DTO. The admin's payment-account modal already requires 10 digits.
- **Where:** FE `warehouse-manager-dashboard/register-client-form/step3-bank-details.tsx:73-82`; BE `warehouse-manager/dto/wm.dto.ts:216`.
- **Fix:** 10 digits (NUBAN) on both sides, with a numeric keyboard on phones.

### 3.2 Frontend: screens that show the wrong thing or nothing

**R-19 · FE · S — Fee coverage dates show the day after.**
- **Problem:**
  - `feeLockedThrough` and the quote's `throughDate` are an exclusive end: midnight at the start of the next day (`storage-fees/storage-fees.service.ts:66-74`).
  - Formatted directly, a withdrawal planned for 22 May reads "Paid through 23 May". The client's own payment step says 22 May.
- **Where:** FE `withdrawal-management/withdrawal-detail-modal.tsx:137-148, 237-241`; `receipt-management/tenant-admin/receipt-details-modal.tsx:611-612`; `request-withdrawal/fee-utils.ts:154-174`; `request-withdrawal/step2-withdrawal-summary.tsx:387`.
- **Fix:**
  - One `formatEndDay()` helper that subtracts a millisecond and formats in Lagos time, or show `plannedDate`.
  - Optionally, the BE adds a date-only `feeCoversThrough`, so no client needs to know the end is exclusive.

**R-20 · FE · S each — Close the plan's FE items that are still open.**

| Item | Still wrong | Where (FE) |
|---|---|---|
| FE-10 | **Notifications:**<ul><li>The text is blank: the drawer renders `message`, but the backend sends `body`.</li><li>Deep links have no case for `pledge`, `release_request`, `lien`, `warehouse_link`, `tenant`, `warehouse` or `financier_org`, so most bank and platform notifications go nowhere.</li><li>The receipt and withdrawal pages don't read the `?receipt=`/`?id=` targets they're sent to.</li></ul> | `notifications/notification-drawer.tsx:33-66, 132` |
| FE-13 | The manager's withdrawal modal reads `receiptLineage` and `ledgerTrail` as arrays, but they're objects, so those two sections never render. `wm-transaction-detail-modal.tsx:81-140` already handles this shape | `withdrawal-management/withdrawal-detail-modal.tsx:304-308, 418, 432` |
| FE-15 | The client's receipt strip (Total / Available / Withdrawn) never renders | `receipt-management/receipt-detail-modal.tsx:249-253, 299` |
| FE-12 | The admin's grading preview reads fields the backend doesn't send, so its own resolver decides the grade, not the backend's verdict | `grade-preview-modal.tsx:347-354` |
| FE-11 | "Processor" is offered but isn't a backend client type, so create answers 400. COMPANY and OTHER aren't offered | `src/api/types/wm.ts:776-781` |
| FE-14 | Tenant admins see "Invite a colleague", which answers 403 | `financier-management/financier-team-modal.tsx:228-231` |

FE-10 and FE-15 are on the staging sign-off journeys (plan §3.11). FE-9 stays after launch (R-64).

**R-21 · FE · S — Screens stay stale after a manager acts.**
- **Problem:**
  - An on-behalf withdrawal invalidates nothing. Confirming its payment refreshes only the client's own keys, so the client page underneath still shows the receipt at full quantity.
  - Dispatch refreshes only withdrawals, although it uses up the receipt. Its toast even says "The receipt is updated".
  - Deposits miss the manager's transactions list.
  - The backend's 409s stop a wrong action, so this is stale display, not bad data.
- **Where:** FE `src/hooks/withdrawals/use-create-withdrawal.ts:29-50`, `use-confirm-withdrawal-payment.ts:20-25`; `src/hooks/wm/use-wm-dispatch-withdrawal.ts:18-20`, `use-create-wm-deposit.ts:27-37`; `src/hooks/trades/use-create-trade.ts:34-39`.
- **Fix:** one `invalidateWmStock(clientId?)` helper, used by all of them.

**R-22 · FE · S — The admin's manager page links to a page admins can't open.**
- **Problem:**
  - Clicking a client on a manager's page goes to `/clients/:id?managerId=…`, but `/clients` is for managers only, so the route guard silently sends the admin to the dashboard.
  - The backend already lets tenant admins read `GET /manager/clients/:id`.
- **Where:** FE `managers/manager-clients-table.tsx:130-132`; `src/config/route-access.ts:31`.
- **Fix:** allow tenant admins on `/clients/:id` in its read-only `managerId` mode.

**R-23 · FE · S — People with two roles can't switch on a phone.**
- **Problem:** the role switcher is hidden below 640 px, and neither the account menu nor the mobile drawer offers a switch.
- **Where:** FE `shared/role-switcher.tsx:84`.
- **Fix:** add "Switch role" to the account menu.

**R-24 · FE · S — The deposit form's client picker stops at 100 clients.**
- **Problem:** the picker loads the newest 100 clients and searches them in the browser.
- **Where:** FE `client-details/deposit-commodity-form/index.tsx:102-111`.
- **Fix:** a server-searched select (`useWmClients({ search })`).

### 3.3 Sessions and security

**R-25 · FE · S–M — Browser tabs don't share sign-in changes.**
- **Problem:** every request reads the token from `localStorage`, but each tab keeps its own user, cache and expiry timer. Nothing listens for the `storage` event.
- **Effects at a shared desk:**
  - Manager B signing in in a second tab silently turns the first tab into B's session. That tab still shows A's name and data, but anything done there is recorded as B.
  - Later, the first tab's timer for A's token signs B out.
  - A role switch in one tab changes the `X-Active-Role` the other tabs send.
- **Where:** FE `src/lib/axios-config.ts:97-139`; `src/contexts/auth-context.tsx:216-235`.
- **Fix:**
  - Listen for `storage` changes to `token` and `user`. If the token is removed, clear the cache and go to sign-in; if it's replaced, clear the cache and reload.
  - Let the expiry timer act only while its token is still the stored one.
  - Keep the active role per tab in `sessionStorage`.

**R-26 · Both · M — Sessions never time out for inactivity, and sign-out stays in the browser.**
- **Problem:**
  - Tokens last 24 hours, desk sessions included (`auth/token-config.ts:6`).
  - The FE never signs out an idle user, and never calls logout. Logout is only a client-side redirect, so some in-memory state carries into the next person's session.
  - A bank officer or desk manager who walks away stays signed in for up to a day.
- **Fix:**
  - FE: an idle timer shared across tabs (the last activity time in `localStorage`), with a 60-second warning.
  - BE: a shorter desk token, and real revocation through AUTH-01 (decision D-13).
  - Decide the lengths (D-18 in §7).

**R-27 · FE · S — Uploads, downloads and exports time out after 30 seconds.**
- **Problem:**
  - One axios instance with `timeout: 30_000` serves everything.
  - A 15 MB licence takes about 60 s on a 2 Mbps phone connection, so it fails with "Request timed out".
  - There's no progress bar, and no way to cancel.
- **Where:** FE `src/lib/axios-config.ts:168`; `src/api/endpoints/storage.ts`.
- **Fix:**
  - A per-request timeout for uploads, downloads and exports (for example 30 s plus 10 s per MB).
  - `onUploadProgress` and an AbortController cancel.

**R-28 · FE · S — Queries retry errors that won't change.**
- **Problem:**
  - The query client keeps TanStack's default of 3 retries, 403 and 404 included. A forbidden or missing page shows a skeleton for about 7 s before the error, and once SEC-06 lands, 429s get retried straight away.
  - `refetchOnWindowFocus: false` means queue screens never refresh when someone comes back to the tab.
- **Where:** FE `providers/index.tsx:37-42`. `src/hooks/admin-financiers/use-admin-liens.ts:54-56` already has the right rule.
- **Fix:**
  - Retry only network errors, 5xx, 408 and 429, at most twice.
  - `staleTime: 30_000`.
  - `refetchOnWindowFocus: true`.

**R-29 · FE · S — The ID card claims its QR code verifies identity.**
- **Problem:**
  - The QR holds plain, unsigned JSON (`id`, name, email and phone). Nothing scans or checks it, anyone can make one, and a lost card can't be revoked.
  - The card shows for every role.
  - This is the plan's DATA-02, still present.
- **Where:** FE `settings-setup/id-card.tsx:69, 151, 163`.
- **Fix:**
  - Drop the "verify" wording and the QR, or put only an opaque reference in it.
  - Show the card to clients only.
  - A signed card with a verify page is an idea for later (§5).

**R-30 · FE · S · *verify* — The desk-credentials form may fill in the admin's own password.**
- **Problem:**
  - "Warehouse email" and "Password" sit side by side with no `autocomplete`. Chrome may fill in the admin's saved sign-in, which "Save credentials" would then make the shared desk password.
  - The settings PIN fields aren't masked, and Mantine marks them as one-time codes.
- **Where:** FE `warehouse-management/warehouse-credentials-panel.tsx:153-170`; `settings-setup/password-settings.tsx:287-330, 979-998`.
- **Fix:**
  - `autoComplete="off"` on the desk email and `"new-password"` on the password.
  - `current-password` and `new-password` in settings.
  - `mask` on PINs.

**R-31 · FE · S — The API address isn't checked at build time.**
- **Problem:**
  - A missing `NEXT_PUBLIC_API_BASE_URL` logs only a warning in the browser, and calls then go to the Next server.
  - File URLs must share the API's origin, or every photo and document quietly shows the fallback (FE-1's guard). The backend's `STORAGE_PUBLIC_BASE_URL` falls back to localhost.
- **Where:** FE `src/lib/axios-config.ts:15-23, 59-69`; BE `storage/storage.service.ts:286-290`.
- **Fix:**
  - Fail the build without the variable, or without `https://` in production.
  - Add "file origin matches API origin" to the cutover checklist (OPS-05).

### 3.4 Forms and actions

**R-32 · FE · S–M — Long forms in drawers close without asking.**
- **Problem:**
  - The shared drawer has no title or close button, and some wizards have no way out on step 1 (the on-behalf withdrawal and trade).
  - Clicking outside, pressing Esc or navigating anywhere throws away a four-step registration with KYC uploads, without asking.
  - Switching between Individual and Organisation wipes the form.
- **Where:** FE `providers/drawer-provider.tsx:30-35, 86-123`; `warehouse-manager-dashboard/register-client-form/index.tsx:629-636, 876-882`.
- **Fix:**
  - A standard drawer header with a close button.
  - An `isDirty` check that asks "Discard this registration?" on close, Esc, an outside click or a route change, and `beforeunload` while a wizard has unsaved input.

**R-33 · FE · M — The manager's two main forms check fields only by toast.**
- **Problem:**
  - Client registration and deposit validate only on "Continue". They report one error at a time in a toast, so no field is highlighted.
  - About 80 labels aren't linked to their inputs, so fields have no accessible name, and clicking a label doesn't focus its field.
  - Required fields aren't marked.
- **Where:** FE `warehouse-manager-dashboard/register-client-form/index.tsx:523-559`; `client-details/deposit-commodity-form/index.tsx:166-186`; `register-client-form/step1-personal-information.tsx:82-103` (the same pattern in the other steps).
- **Verify:** the Toaster is `unstyled` (`providers/index.tsx:62-72`), so these raw toasts may show as bare text. Check in a browser.
- **Fix:** `@mantine/form` with yup and inline errors, as withdrawal step 1 already does.

**R-34 · FE · S — Some serious actions run on one click.**
- **The actions:**
  - the platform admin suspending a bank (`financier-management/financiers-table.tsx:183-188`);
  - deactivating a fee policy, which can stop deposits being priced (`settings-setup/tenant-admin/storage-fee-settings.tsx:217-221`);
  - dispatching goods, which can't be undone (`withdrawal-management/withdrawal-detail-modal.tsx:481`);
  - cancelling a pending pledge (`receipt-encumbrance-panel.tsx:118`).
- **Fix:** the existing confirmation modal, saying what will happen. For example: "Dispatch 12.5 MT of maize to Ada Obi?"

### 3.5 Safety nets

**R-35 · FE · S — No error pages.**
- **Problem:**
  - There is no `error.tsx`, `global-error.tsx` or `not-found.tsx` anywhere under `app/`.
  - A rendering error replaces the whole app with Next's "Application error: a client-side exception has occurred", and an unknown URL gets the plain default 404.
- **Fix:**
  - `app/(application)/error.tsx` inside the app shell, with "Try again", "Back to dashboard" and the request reference.
  - `app/global-error.tsx`.
  - A branded `not-found.tsx`.

**R-36 · Both · M — Nobody hears about errors.**
- **Problem:** the FE reports no errors anywhere, and the backend's error tracking (OPS-08) is still open.
- **Fix:**
  - An error tracker for both, such as Sentry.
  - Scrub tokens, emails and query strings before sending.
  - Tag each FE error with the backend's `X-Request-Id`, so a user's report leads straight to the log line.

**R-37 · Both · M–L — Tests that run where everyone can see them.**
- **Problem:**
  - The FE repo has no tests and no test runner.
  - The browser checks the FE reports aren't in the repo, and they run against mocks written from the same reading of the backend, which is how the drift in R-20 got through.
  - Neither repo has CI.
- **Fix:**
  - FE: a Playwright smoke suite in the repo with one journey per role, following the plan's §3.11 list.
  - Run it against seeded staging.
  - CI in both repos: type check, lint, build, the backend's unit tests, and the e2e suites on a throwaway database (OPS-01).

### 3.6 Guidance for new organisations

**R-38 · FE · M (BE optional, S) — A setup checklist.**
- **Problem:**
  - A new tenant admin lands on a dashboard of zeros, with only "Add manager".
  - Nothing tells them that:
    - deposits fail without a storage-fee policy;
    - clients see no payment account until payments are set up;
    - valuations stay blank without reference prices;
    - a manager can't use the desk without a PIN.
  - A manager finds the missing fee policy only after submitting a deposit.
- **Where:** FE `tenant-admin-dashboard/tenant-admin-dashboard.tsx:101-193`.
- **Fix:**
  - A dismissible "Set up your organisation" card, built from data the FE already loads: warehouses, commodities and grading, fee policies, payment destination, reference prices (`unpriced`) and managers. Each item links to its settings tab.
  - A "Secure your account" card (password, PIN, 2FA) for clients and managers who haven't set a PIN.
  - Warn about a missing fee policy on the first step of the deposit form.
  - BE, if you'd rather make one call: `GET /admin/setup-status`, plus `pinSet` on each manager.

---

## 4. P2: after launch

### 4.1 Speed

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-39 | BE · M | The transaction collector loads the tenant's whole history on every transactions page, and on the manager and admin dashboards just to show 8 rows (`warehouse-manager.service.ts:1690-1847`; `dashboard.service.ts:34-36`). This is INF-04 | One SQL `UNION ALL … ORDER BY created_at DESC LIMIT … OFFSET` with a separate count. For the dashboards, four `take: 8` queries merged |
| R-40 | BE · S | Missing indexes for the busiest filters | `(tenant_id, created_at DESC)` on receipts, withdrawals, loans, trades and activity_logs (INF-04); partial indexes for root receipts and pending approvals; `pledges(financier_org_id, status, created_at DESC)`, and the same on release_requests; `client_profiles(tenant_id, national_id)` and `(tenant_id, id_number)` |
| R-41 | BE · S · *verify* | Each receipt split looks up sibling numbers with `receipt_number LIKE '<base>-%'` across all tenants, inside a SERIALIZABLE transaction. Without a usable index, that's a full scan that makes concurrent splits conflict (`inventory/inventory.tx.ts:169-179`) | Run `EXPLAIN` on staging. Look siblings up by the indexed `rootReceiptId` |
| R-42 | BE · M | Charts, the ageing report and the platform overview load raw rows and bucket them in JavaScript (`admin-report.service.ts:37-62`; `dashboard.service.ts:185-200`; `me.service.ts:960-980`) | `GROUP BY date_trunc(…, created_at AT TIME ZONE 'Africa/Lagos')` in SQL |
| R-43 | Both · M | Photos are downloaded at full size (up to 8 MB) for 24–44 px avatars, once per table row, and never cached. The backend sends no `Cache-Control` or `ETag` (`storage.controller.ts:150-156`; FE `shared/authed-image.tsx:41-85`) | BE: `Cache-Control: private, max-age=86400`, an `ETag` and a small avatar size. FE: one shared, cached object URL per file, and shrink photos before upload |
| R-44 | FE · S–M | Caching. Only 7 list hooks keep the previous page while the next loads, so tables flash a skeleton. `/users/me` is fetched under two keys. Detail and list keys don't nest, so invalidations miss (`src/hooks/wm/use-wm-withdrawal-detail.ts:8-9`). Picker modals fetch while closed. Requests ignore TanStack's abort signal | `keepPreviousData` for every list; one `queryOptions` factory per area, with the detail nested under the list (as liens and tenants already do); `enabled: opened`; pass `{ signal }` to axios |
| R-45 | FE · S | The app shell (route guard, sidebar, header) is in `app/(application)/template.tsx`, so it remounts on every navigation: the bell refetches and the sidebar resets. The drawer and auth context values are rebuilt on every render (`drawer-provider.tsx:97-100`; `src/contexts/auth-context.tsx:185-193`) | Move the shell to `layout.tsx`; `useMemo`/`useCallback` for the context values |
| R-46 | FE · S | Bundle size, estimated without a build. `/dashboard` imports all five role dashboards and their charts; nothing uses `next/dynamic`; `react-icons` is a dependency with no imports; each iconsax icon ships six variants; `framer-motion` sits in the shell for two indicators | `next/dynamic` per role; remove `react-icons`; `optimizePackageImports: ['iconsax-reactjs']`; `LazyMotion` or CSS |
| R-47 | FE · M | Queues update only when reopened | When the 30-second notification check returns something new, refresh the queries it relates to (approvals, withdrawals, pledges). Move to server-sent events later |

### 4.2 Consistency

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-48 | FE · M | At least 14 money formatters, six of them called `formatNaira`, give different results: "₦1,250.5" on the client's summary, "₦1,250.50" for the manager, no ₦ on one table, "₦0" for missing values. 61 `toLocaleString()` calls follow the browser's locale | One `formatMoney()` in `src/lib/format.ts`: en-NG, kobo only when present, "—" when missing |
| R-49 | Both · S (FE), M (BE) | Dates. The FE formats in the device's time zone, mixes date-input styles, and has six "today" helpers. The BE uses UTC days for fees and the server's local time for "this month" (`warehouse-manager.service.ts:2381-2382`; `admin-overview.service.ts:42`) | FE: `timeZone: "Africa/Lagos"` in `formatDate`, one `todayLagos()` and one date-input preset. BE: one Lagos-day helper |
| R-50 | FE · S | Copy. "Tenant" reaches users ("your warehouse's tenant admin verifies the payment"); a suspended client shows as "Inactive"; "Settings → Password" points to a tab called "Security"; "Could not" and "Couldn't" are mixed | One copy pass: "organisation" and "administrator", raw statuses into `StatusBadge` |
| R-51 | Both · S | The FE hard-codes values the backend owns: the 14-day listing period, the ₦10,000 handling fee, upload kinds and sizes, and "₦" where the API sends `currency` | BE: one `GET /config/public`. FE: read it, and keep local copies only as fallbacks |

### 4.3 Navigation, accessibility and phones

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-52 | FE · M | Filters, tabs, search and page live only in component state. Back from a detail page lands on page 1 with filters cleared, and a refresh or a shared link loses them (e.g. FE `app/(application)/clients/page.tsx:37-41`). Lien enforcement's `?lien=` is the good example | A small `useUrlState` hook, and `?open=<id>` for detail modals. Bookmarks then work as saved filters |
| R-53 | FE · S | Every tab has the same title; breadcrumbs say "Details"; signed-in pages aren't marked noindex | A `title.template` plus per-route titles (e.g. "Clients · SecureStore"); record names in breadcrumbs; `robots: { index: false }` |
| R-54 | FE · S | Keyboard and screen readers. Clickable rows can't be reached by keyboard (`ui/data-table.tsx:112-119`), and some tables have no other way in, such as the lien search. 23 of 48 modals have no accessible name; tabs expose no selected state; PIN inputs are all named "PinInput"; there's no `<main>` or skip link; `text-gray-400` (2.5:1) is used for real text | Render the first cell as a link or button when rows are clickable; `title` on modals; `aria-selected`; PIN `ariaLabel`; `<main>` and a skip link; `gray-500` |
| R-55 | FE · S–M | Phones. Tables keep a 720 px minimum width, so a client's receipts scroll sideways at 375 px (`ui/data-table.tsx:47, 68`). 14 px inputs make iOS zoom in | Apply the minimum width from `md` up and stack secondary fields in the first cell; 16 px inputs below `sm` |
| R-56 | FE · S | Errors and offline. Error toasts, including the ones with a request reference, last 4 s with no copy button. Errors from file and CSV requests arrive as Blobs, so their codes are lost (`src/lib/notifications.ts:65-115`). Offline, lists show "Nothing here yet" and paused actions fire later. Upload fields show raw axios text | 10 s or sticky error toasts with a copy button; parse JSON Blob errors in the interceptor; an offline banner; `networkMode: 'always'` for money actions |

### 4.4 Admin productivity

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-57 | Both · M | Admins repeat steps. Each approval means reopening the queue. No column sorts. CSV export exists only on the two transaction reports. The platform activity log filters by severity only | FE: "Approve and open next"; `/` to focus search. BE: sorting, and exports for the lien portfolio, admin receipts and manager clients; actor, organisation and date filters on the activity log |

### 4.5 Contract and developer experience

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-58 | Both · M–L | FE types are written by hand (27 files, about 6,000 lines, 61 `[key: string]: unknown`), which is how the R-20 drift compiled. Generating them from Swagger would cover request bodies now, but only about 42 of 248 handlers declare a response type. The Swagger plugin probably doesn't run under SWC with `typeCheck: false` (`nest-cli.json`) | BE: turn on the plugin's metadata, describe the response envelope, and add response DTOs, starting with the drifted endpoints. Generate the spec in CI (Swagger stays off in production, INF-02). FE: `openapi-typescript` in CI, failing on a diff |
| R-59 | BE · S | Validation errors arrive as one joined string (`global-exception.filter.ts:94`), so no form can highlight the field. This is API-01, but it can ship as an addition | Add `errors: [{ field, message }]` beside `message`. FE: one `applyFieldErrors()` helper, which also serves `ALREADY_EXISTS` with `field` |
| R-60 | BE · M | Lists come in three shapes: `{data, meta}`, `{items, total, page, limit, totalPages}`, and bare arrays (`/trades/listings` fixed at 200 rows) | One envelope, as a versioned change alongside API-02/03 |
| R-61 | BE · S | `whitelist` silently drops fields a DTO doesn't declare and still answers 200. That's how FLOW-14 went unnoticed (`app.setup.ts:45`) | Log the dropped keys outside production |
| R-62 | BE · S | Routes nobody calls: duplicates of routes the FE uses (`/auth/me`, `GET`/`PATCH /me`, `/admin/withdrawals/*`, `/transactions*`, `GET /trades`, `GET /withdrawals`, `GET /admin/clients`, `/admin/activities`, `/dashboard/recent-activities`) and `/admin/email/test` (P2-05) | Remove them once no other client uses them; fewer routes to secure |
| R-63 | FE · S | Housekeeping:<ul><li>24 of 224 endpoint wrappers are unused, plus some exports.</li><li>`commodity-management/` and `commodity-mgmnt/` are different roles' screens with near-identical names.</li><li>`eslint-config-next` 15.2.1 sits beside next 15.5, and `next lint` is deprecated.</li><li>There's no Prettier or Node version pin.</li></ul> | Delete the dead code; name folders by role; bump the lint config and move to the ESLint CLI; add Prettier and `engines` |
| R-64 | FE · S–M | FE-9: the token sits in `localStorage` with no Content-Security-Policy; there's no HSTS either (`next.config.ts:8-16`) | Ship `Content-Security-Policy-Report-Only` first, then enforce it; HSTS unless the host sets it |

### 4.6 Backend hygiene

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-65 | BE · S | Crons:<ul><li>One listing that fails to expire is retried every run, and an unexpected error aborts the whole batch (`trades.service.ts:496-556`).</li><li>The withdrawal cleanup has no try/catch or batch limit.</li><li>No job records when it last ran.</li><li>Reconciliation logs counts but no ids.</li></ul> | Catch and log per row; record a last-run time per job so "didn't run" can alert; ids in reconciliation failures (with INF-03) |
| R-66 | BE · S | An oversize or badly encoded request body answers 500 and logs an error, instead of 413 or 415 | Map errors that carry a `status` to that status |
| R-67 | BE · S | Uploads are held whole in memory (up to 25 MB) before the per-kind limit is checked (`storage.module.ts:33-37`) | Apply the kind's size limit before parsing, and stream to object storage (with INF-01) |
| R-68 | BE · S | Nothing ever deletes old one-time codes, reset tokens, notifications or lookup audits | A daily purge, with retention periods agreed per table |
| R-69 | BE · M | A double click creates two pledges, trades or loans when 2FA is off, because their ids are random server-side. The pending-withdrawal check can race (P2-14, extended) | An `Idempotency-Key` header kept for a day; a partial unique index on pending withdrawals per receipt |
| R-70 | BE · S | Bank users are notified one insert at a time, and every blocked withdrawal attempt notifies every bank user again (`pledges.service.ts:956-969`) | `dispatchMany`, and de-duplicate repeats |
| R-71 | BE · S | `GET /manager/clients/:id` returns directors' NIN and BVN and full account numbers to every manager who can open the client, although only the edit form needs them (`warehouse-manager.service.ts:2943-2946, 3000-3001`) | Mask them in the detail; send the full values only to the edit form |
| R-72 | BE · L | `warehouse-manager.service.ts` is 4,299 lines and request-scoped, which makes four other services and their controllers request-scoped too | Move the transaction query into its own singleton service that takes the scope as a parameter, then split the rest by area |

### 4.7 Smaller frontend items

| ID | Owner · effort | Item | Fix |
|---|---|---|---|
| R-73 | FE · S | The session timer trusts the device clock: a clock running a day fast signs the user out straight after sign-in, in a loop (`src/contexts/auth-context.tsx:165-170`) | Time it from the token's `exp − iat`, measured from when the token arrived |
| R-74 | Both · S | The new-pledge form loads the newest 100 receipts of any status and filters them in the browser, so older active receipts can't be pledged (FE `pledge-financing/new-pledge-form.tsx:88`) | BE: a pledgeable filter on `/me/receipts` (the manager already has `/manager/clients/:id/pledgeable-receipts`). FE: use it |
| R-75 | FE · S | Also:<ul><li>The notification drawer's "Unread" tab filters only the latest 20.</li><li>Removing the last row of the last page leaves an empty page with no pager (`ui/data-table.tsx:167`).</li><li>The withdrawal print view `document.write`s the receipt number unescaped.</li><li>CSV object URLs are revoked straight after `click()`.</li></ul> | Unread from the server; clamp the page; build the print view with the DOM; revoke after a short delay |

---

## 5. Ideas for an outstanding experience

These are optional, and they're product calls. Each builds on what exists; none is an overhaul.

- **A receipt certificate that banks and buyers can check.**
  - A PDF warehouse receipt (D-14), with a QR code that opens a public page saying whether the receipt is genuine, active and free of liens.
  - This is what turns a receipt into collateral people trust, and it fixes R-29 properly.
- **Codes by SMS or WhatsApp.**
  - Depositors are mostly on phones, and an emailed code is slow for them. Every on-behalf withdrawal and trade now needs one.
  - An SMS option for depositor codes and key alerts (D-19).
- **An authenticator app for staff and bank users.** Codes from an authenticator app (TOTP) instead of email for 2FA: faster, and independent of the mail server.
- **Live queues.** Server-sent events after R-47, so approvals, withdrawals and pledges appear without a refresh.
- **Statements.** A periodic storage statement per client and warehouse (PROD-01): what's stored, what's owed, what's paid.
- **Notification preferences that work.** They're stored but never read (P2-41). Honour them, or remove the screen.

---

## 6. Phase 3 items re-checked, and corrections to the plan

| Item | Finding |
|---|---|
| **SEC-06** | **Still a launch blocker; only the PIN lockout has landed, so ◐ overstates it.**<ul><li>There's no throttler anywhere.</li><li>`POST /auth/forgot-password` needs no sign-in, and sends an email for any known address. Login aliases are guessable (`first.last@…`).</li><li>The `CHANGE_PASSWORD` code has no cooldown.</li><li>Every on-behalf action and every bank approval needs an emailed code, so using up the daily mail quota stops them all, for every tenant.</li></ul>Fix: `@nestjs/throttler` with Redis storage before launch, keyed by IP and email, and by user and purpose; 429 with `Retry-After`; `trust proxy` (INF-02) |
| **SEC-09** | Two more places:<ul><li>The last 100 *completed* email jobs keep their rendered bodies, codes and passwords included (`email.service.ts:130`).</li><li>Welcome-email failures for tenant admins and bank users are swallowed with no log (`admin-tenants.service.ts:150-159`; `financier-orgs.service.ts:117-126`).</li></ul> |
| **INF-04** | **Missing from the phase 3 list and from §7.** Add it: the page-size caps (R-09) before launch, the collector (R-39) after |
| **OPS-03** | Add `NODE_ENV` (R-12) |
| **OPS-07** | The readiness check should depend on the database only. If it pings Redis, a Redis outage takes every replica out of rotation, even though the API still serves without it (R-05) |
| **OPS-09** | <ul><li>The pg pool runs on defaults: 10 connections, no connection timeout, no statement timeout (`prisma/prisma.service.ts:29-37`). The `connection_limit` and `pool_timeout` URL parameters don't apply with the pg adapter.</li><li>Set `max`, `connectionTimeoutMillis` and `idleTimeoutMillis`, plus `statement_timeout` and `idle_in_transaction_session_timeout` on the database role.</li><li>Map timeouts to 503.</li><li>Also set `server.keepAliveTimeout` above the load balancer's idle timeout, to avoid intermittent 502s.</li></ul> |
| **OPS-10** | Pin Node 24 LTS, not 22: Node 22 reaches end of life on 30 April 2027 |
| **OPS-01 / OPS-11** | Load `.env` only outside production (`main.ts:1`; `prisma/prisma.service.ts:6-8`), and add a `.dockerignore`, so a local image build can't bake in live credentials. R-14 makes the test run safe and green |
| **INF-02** | Also: CORS `maxAge` (R-15), and compression at the proxy |
| **INF-03** | There are four crons, not two: withdrawal cleanup, pledge expiry, trade expiry and reconciliation. All run on every replica |
| **P2-16** | Reconciliation now runs every hour (`inventory/inventory-recon.scheduler.ts`). Receipt expiry is still decision D-15 |
| **P2-22** | Can close: no caller passes a transaction to the notification helpers |
| **§7 row 66** | <ul><li>**Still open:** FE-9 (after launch), FE-10, FE-11, FE-12, FE-13 (lineage and ledger only), FE-14 and FE-15.</li><li>**Fixed:** FE-1 to FE-4, FE-6, FE-7 and FE-17 to FE-26.</li><li>**Not re-checked:** FE-5, FE-8 and FE-16.</li></ul> |

---

## 7. Decisions needed

**Still open from the plan (§6 there):**

| ID | Question | Recommendation |
|---|---|---|
| D-11 | A fresh production database, or promote the current one? | Fresh, unless real customer data already exists |
| D-13 | AUTH-01: refresh tokens (A) or a token version (B)? | B for launch, A afterwards. B also makes logout real (R-26) |
| D-14 | Is the receipt PDF in launch scope? | Yes if possible: it's the basis of §5's first idea. Until then, R-13 makes the stub honest |
| D-15 | Do receipts expire? | If not, drop `EXPIRED` from the UI |
| D-16 | Email provider, sending domain, and who owns the login-alias domain? | Decide before SEC-06 and OPS-06 |
| D-4, D-8, D-17 | Implemented as recommended | Confirm |

**New:**

| ID | Question | Recommendation |
|---|---|---|
| D-18 | How long may a session stay idle, and how long may a desk session last? | Sign out after 15 minutes idle for desks, banks and admins, and after 30 minutes for clients. A desk token lasts one shift (10 hours) |
| D-19 | Do depositors receive codes by SMS as well as email? | Email for launch; add SMS for depositor codes soon after |

---

## 8. The FE's question F: the review seed

You asked whether we'd seed staging, or give you a development mail setting so you can run `npm run seed:fe-review` locally.

**Our recommendation is both.**
- **Now:** R-16 adds `EMAIL_TRANSPORT=log`. You can then run the seed on a local throwaway database and read the depositor's codes in the backend log, with no inbox needed.
- **Once staging exists (phase 3):** we seed it there too, and you test against a deployed build.

---

## 9. Already solid

Keep these as they are.

**Frontend:**
- **Types and code:**
  - TypeScript is strict, with no `as any`, one `any` and no `@ts-ignore`.
  - There's no TODO, FIXME or `console.log`.
  - There's no `dangerouslySetInnerHTML`, and no production source maps.
- **The API contract:**
  - Every API call has a backend route.
  - Role gating matches the backend's, except FE-14.
  - About 30 request bodies compared field by field all match.
- **The token and files:**
  - The token goes only to the API origin, and file auth only to `/store/v1/files/` (FE-1 holds).
  - The document viewer renders only images and PDFs, and revokes its object URLs.
- **Requests and refreshing:**
  - Concurrent 401s collapse into one redirect.
  - A stale-record 409 refreshes the screen.
  - Mutations are never retried.
  - Polling pauses in hidden tabs.
- **Screens:**
  - Submit and money buttons are disabled while their request runs.
  - Icon-only buttons are labelled.
  - Status badges pass WCAG AA contrast.
  - Reduced motion is respected.

**Backend:**
- **Notifications:** a notification failure can't break a request (ROB-01).
- **Errors:**
  - Every request has an id, in `X-Request-Id` and in error bodies.
  - Prisma errors map to coded 4xx responses.
- **Startup:** boot fails without `JWT_SECRET` or `FRONTEND_URL`.
- **The ledger:** reconciliation runs every hour and logs failures at ERROR.
- **Exports:** CSV exports escape formula cells.

---

## 10. Method

**How we reviewed.** We read both trees, without running them, in four areas:
- the frontend's data layer and sessions;
- the frontend's experience, forms and accessibility;
- the frontend's quality and security, and the API contract between the two;
- the backend's performance and operations.

**What we confirmed.**
- We checked every P0 and most P1s in the code ourselves.
- R-01 and R-02 were also reproduced in Node.
- Nothing ran against a shared database.

**Not covered:**
- load testing;
- bundle sizes from a real build (§4.1's figures are estimates from the dependencies);
- browser checks, marked *verify*.
