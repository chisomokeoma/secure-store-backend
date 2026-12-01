# Backend phase 3: what the frontend needs to change

**For:** secure-store-fe engineers.
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, uncommitted, not deployed.
**Background:** the backend items from two reviews, done in batches:
- the backend's [improvement-review.md](improvement-review.md) (items R-01…R-75);
- your `improvement-plan.md` (items S-, B-, F-).

Where an item has an ID in both, both are given. This note grows with each batch; the newest is last.

**If you run the backend yourselves: migrate after pulling.** Run `npm run db:migrate` against your database before starting the API. Until the six phase 3 migrations are applied, sign-in answers 500 "Something went wrong", because the API reads columns that don't exist yet. Then sign in again: tokens from before phase 3 answer 401 `SESSION_EXPIRED`.

---

## Batch 3A: crashes, abuse and integrity (7 November 2026)

### Summary

| # | Change | Your plan | When |
|---|---|---|---|
| 1 | Rate limits answer 429 `RATE_LIMITED` with `Retry-After` | B-3, B-4 (SEC-06) | **Before launch** |
| 2 | Email can be unavailable: 503 `EMAIL_UNAVAILABLE` | B-20 | **Before launch** |
| 3 | A busy database answers 503 `SERVICE_BUSY` | B-16 | Recommended |
| 4 | Deposit dates must be in a window: `DEPOSIT_DATE_OUT_OF_RANGE` | — (R-04) | **Before launch** |
| 5 | A withdrawal submitted twice creates one request | B-2 | Check |
| 6 | Stub routes answer 501, and `POST /auth/refresh` is gone | S-10 (R-13) | Check |
| 7 | Stored files: 404 for anything but a file, and `no-store` | B-31 part (R-01) | Check |
| 8 | Quantities on a client's transactions for managers are numbers again | — (R-11) | Check |
| 9 | Preflight answers are cached for 2 hours | (R-15) | Nothing to do |

All new codes are in [api-error-codes.md](api-error-codes.md), with a changelog entry dated 7 November.

### 1. Rate limits · before launch

Every route now has a limit per client address, and these have their own:

| Route | Limit |
|---|---|
| `POST /auth/login`, `POST /auth/warehouse-login` | 10 per 15 minutes per email; 30 per 5 minutes per address |
| `POST /auth/warehouse-login/change-password`, `/select-manager` | 30 per 5 minutes per address (the PIN lockout still applies) |
| `POST /auth/forgot-password` | 3 per hour per email; 10 per hour per address |
| `POST /auth/reset-password` | 20 per hour per address |
| `POST /me/transactions/request-otp`, `POST /manager/clients/:id/transactions/request-otp`, `POST /financier/otp/request` | 5 per 10 minutes per user, per purpose (and per client, for a manager) |
| `GET /manager/clients/lookup` | 10 per minute per manager. It was a 403 with no code |

Over a limit, the answer is **429** with:

```json
{ "state": "error", "status": 429, "code": "RATE_LIMITED", "message": "…", "retryAfterSeconds": 540 }
```

The same number is in the `Retry-After` header, which CORS now exposes.

**Your side:**
- **Copy and a countdown.** Show copy for `RATE_LIMITED` with a countdown from `retryAfterSeconds`, on sign-in, the desk, forgot-password, and every "send code" button.
- **No automatic retry.** Don't retry a 429; your plan's F-10 covers this.
- **Forgot-password keeps one answer.** Over its limit, it answers 429 like the others; otherwise it still always answers the same way, whether or not the address exists.

### 2. When email is down · before launch

If a code or link can't be handed to the mail queue (Redis is down), the request answers **503** `EMAIL_UNAVAILABLE` with `retryAfterSeconds: 60`, instead of hanging.

- **Nothing was sent.** An earlier code or link the person already has still works.
- **Covered routes:** every "send code" route, and the global admin's "send reset link".
- **Not forgot-password,** which keeps its generic answer so it can't reveal which addresses exist.

**Your side:** copy for `EMAIL_UNAVAILABLE`: "We couldn't send the email just now. Try again in a minute." Keep the earlier code's input open.

### 3. A busy database · recommended

When no database connection is free within 15 seconds, any route answers **503** `SERVICE_BUSY` with `retryAfterSeconds` (and `Retry-After`). Nothing was changed.

**Your side:** a "busy, try again" message.
- **Queries:** a query may retry it once.
- **Mutations:** don't retry them automatically.

### 4. Deposit dates · before launch

A deposit, or an edit to one, may be dated only from 30 days back up to today, counted in Lagos days. This covers:
- `POST /manager/deposits`;
- the manager's `PATCH /manager/deposits/:receiptId`;
- the admin's `PATCH /admin/receipts/:id/deposit-edit`.

Outside that range the answer is 400 `DEPOSIT_DATE_OUT_OF_RANGE`, with `earliest` and `latest` as `YYYY-MM-DD`.

Why: storage is charged from this date. A typo of next year made storage free, and an old date overcharged.

**Your side:** limit the date pickers to that range, and show the code's copy with the two dates.

### 5. A withdrawal submitted twice · check

Two creates for the same receipt at the same moment (a double click, a retry, a second tab) now make one withdrawal. The other answers 409 `PENDING_WITHDRAWAL_EXISTS` with `existing`, which you already resume from. Nothing to change if your handling covers that code.

### 6. Stub routes · check

| Route | Now |
|---|---|
| `GET /receipts/:id/pdf`, `GET /receipts/:id/download` | 501 `NOT_IMPLEMENTED` (receipt documents are decision D-14) |
| `GET /commodities/:id/export` | 501 `NOT_IMPLEMENTED` |
| `POST /auth/refresh` | Removed: there are no refresh tokens. Sessions are covered in batch 3B |

They used to answer 200 with placeholder text. You don't call them; don't start.

### 7. Stored files · check

`GET /files/*key` answers:
- **404** for anything that isn't a stored file (a folder, a guessed name).
- For a file, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff` and a sandboxing `Content-Security-Policy`.

Because files are no longer cached by the browser, keep each file's object URL in memory for the page's life (your plan's F-25 and our R-43) rather than fetching it per row.

### 8. Quantities · check

`GET /manager/clients/:id/transactions` returned withdrawal and trade `quantity` as strings for a while; they're numbers again, like everywhere else.

### 9. Preflight caching · nothing to do

CORS answers carry `Access-Control-Max-Age: 7200`, so browsers skip most preflight requests.

---

## Batch 3B: sessions and accounts (7 November 2026)

### Summary

| # | Change | Your plan | When |
|---|---|---|---|
| 1 | Sessions end on the server: sign-out, idle time, a shift's length | F-8, B-10 (AUTH-01, D-18) | **Before launch** |
| 2 | No more temporary passwords: accounts get a link to set their own | B-1 (SEC-09) | **Before launch** |
| 3 | One password rule, with a code: `PASSWORD_TOO_WEAK` | B-9 | **Before launch** |
| 4 | Security notices, in the app and by email; event emails | B-15, S-5 | Recommended |
| 5 | PIN locks get longer; password re-checks are limited | B-9 | Check |
| 6 | Bodies of the PIN, two-factor, attach and reject routes are validated | B-9 | Check |
| 7 | An unknown email takes as long to refuse as a wrong password | B-33 | Nothing to do |

### 1. Sessions · before launch

Every sign-in now starts a session on the server, and the token names it. A session ends at the first of:

| | Personal sign-in | Desk (`/auth/warehouse-login`) |
|---|---|---|
| Length | 24 hours | 10 hours (one shift) |
| Idle (no request) | 15 minutes for staff and banks, 30 for clients | 15 minutes |
| Also ends when | signed out, the password changes or is reset, the account is disabled, the organisation suspended, the bank offboarded | the same, and when the desk password is reset or the desk's roster changes |

**What changed on the wire:**
- **Sign-in tells you the session.** `POST /auth/login` and `POST /auth/warehouse-login/select-manager` return `session: { expiresAt, idleTimeoutSeconds }` beside `access_token`. Drive your idle timer and the "expiring soon" warning from these instead of fixed numbers (your F-8).
- **A real sign-out.** `POST /auth/logout` (with the token) ends that session on the server; its token stops working at once. Other sessions of the same person stay. Call it on sign-out, then clear local state.
- **An ended session answers 401 `SESSION_EXPIRED`** on any route. Treat it like any 401: sign out and go to sign-in.
- **When the account itself can't be used, the code says why** (403, on any route):
  - `USER_INACTIVE`: the account was disabled;
  - `TENANT_SUSPENDED`: the organisation was suspended (staff only; clients keep working);
  - `ORG_OFFBOARDED`: the bank was offboarded (as before).

  Sign out and show that code's copy.
- **A password change keeps the session that made it**, and ends every other one. A reset from a link ends them all.
- **Tokens from before this change are refused** with `SESSION_EXPIRED`, so everyone signs in once after the deploy.

**Your side:**
- Call `POST /auth/logout` on sign-out.
- Use `session.idleTimeoutSeconds` for the idle sign-out, with your 60-second warning. The server enforces the same limit, so a tab left open or a closed laptop can't outlive it.
- Handle `SESSION_EXPIRED`, and the three 403 codes above, on any route.

### 2. Links instead of temporary passwords · before launch

Nobody but the account's owner ever sees a password now. When someone else creates an account, the owner gets an email with their sign-in email and a **link to set their password**, valid for 72 hours. This covers:
- a client registered by a manager;
- a manager added by a tenant admin;
- a tenant admin added at onboarding or later;
- a bank user.

**Responses changed:**

| Route | Before | Now |
|---|---|---|
| `POST /manager/clients` | `credentials: { email, tempPassword }` | `credentials: { email }`, `invite: { sentTo, expiresAt } \| null` |
| `POST /admin/managers` | `credentials: { email, temporaryPassword, loginUrl }` | `credentials: { email, loginUrl }`, `invite` |
| `POST /admin/managers/:id/reset-password` | a new temporary password | `credentials: { email, loginUrl }`, `passwordLink: { sentTo, expiresAt, purpose }`. The password isn't changed: the manager sets one from the link |
| `POST /admin/tenants`, `POST /admin/tenants/:id/admins` | `credentials: { email, temporaryPassword }` | `credentials: { email }`, `invite` |
| `POST /admin/financiers`, `POST /admin/financiers/:id/users` | `credentials: { email, temporaryPassword }` | `credentials: { email }`, `invite` |
| `POST /admin/users/:userId/password-reset` | `{ sentTo }` | `{ sentTo, expiresAt, purpose }` |

- **`sentTo` is masked**, e.g. `n***@example.com`.
- **`invite` is null** when the email couldn't be sent (`EMAIL_UNAVAILABLE`); the account is created anyway.
- **`purpose` is `INVITE`** for someone who has never signed in, else `RESET`.

**Sending another link:**
- **A client:** `POST /manager/clients/:id/password-link` (the client's manager, or a tenant admin) sends an invite or a reset and answers `{ passwordLink }`. It's audited.
- **A manager:** the admin's reset route above.
- **Anyone else:** the global admin's password-reset route.

**A contact email is needed.**
- Creating a client without `email`, or a manager without `personalInfo.contactEmail`, answers 400 `CONTACT_EMAIL_REQUIRED`: the link needs somewhere to go.
- Sending a link to an account with no contact email answers the same.

**The link** goes to your `/reset-password?token=…`, with `&invite=1` for an invite. `POST /auth/reset-password { token, newPassword }` spends either kind, once.

**Your side:**
- The credential modals say "We've emailed them a link to set their password", with `invite.sentTo`. Show "The email couldn't be sent" with a "Send link again" button when `invite` is null.
- The reset-password page reads `invite=1`: "Set your password" instead of "Reset your password".
- Require an email when registering a client, and a contact email when adding a manager, and show copy for `CONTACT_EMAIL_REQUIRED`.

### 3. One password rule · before launch

Every new password needs at least 8 characters, with an upper-case letter, a lower-case letter and a digit:
- one set from a link;
- a changed password (`/users/me/change-password`, `/me/change-password`);
- the desk's.

Otherwise the answer is 400 `PASSWORD_TOO_WEAK`. A link used to accept 6 characters.

**Your side:** the same rule in your forms, and copy for the code.

### 4. Notices · recommended

**Security notices** go to the owner in the app and by email, whatever their email preference. The new notification types are:

| Type | When |
|---|---|
| `PASSWORD_CHANGED` | The password was changed, or set from a link |
| `TRANSACTION_PIN_CHANGED` | A PIN was set, changed or removed |
| `TRANSACTION_PIN_LOCKED` | Too many wrong PINs locked it |
| `TWO_FACTOR_CHANGED` | Two-factor was turned on or off |
| `CONTACT_EMAIL_CHANGED` | An admin changed the contact email. The old address is emailed too |

`BANK_DETAILS_CHANGED` and `PAYMENT_ACCOUNT_CHANGED` are now emailed as well.

**Event emails** go unless the person turned email notifications off (`emailNotifications: false` in preferences):
- pledge created, accepted or rejected;
- deposit approved or rejected;
- withdrawal approved or dispatched;
- release approved;
- warehouse link requested.

**Your side:**
- Icons and copy for the five new types in the drawer. They link to nothing; open Settings → Security if you like.
- The email preference now does something: say so beside the toggle.

### 5. Locks and limits · check

- **PIN locks get longer.** Five wrong PINs in a row lock the PIN for 15 minutes, as before. The next lock lasts an hour, then 24 hours each time, until a right PIN resets the count. `PIN_LOCKED` still carries `retryAfterSeconds`, which can now be up to a day. `PIN_INCORRECT`'s message names the length of the next lock.
- **The owner is told when the PIN locks** (`TRANSACTION_PIN_LOCKED`).
- **Password re-checks are limited.** The routes that ask for the account password again allow 5 tries per 15 minutes per person, counted across all of them. Then they answer 429 `RATE_LIMITED`. They are:
  - changing the password;
  - setting, changing or removing the PIN;
  - turning two-factor on or off.

### 6. Validated bodies · check

These routes now take a validated body:

| Route | Body |
|---|---|
| `POST`, `PATCH` and `DELETE /me/transaction-pin` | `password`, `pin`, `currentPin`, `newPin` |
| `POST /me/two-factor/enable`, `/disable` | `password`, `otp` |
| `POST /me/change-password` | the same body as `/users/me/change-password`: `currentPassword`, `newPassword`, `otp` |
| `POST /manager/warehouses/:warehouseId/clients/attach` | `clientId` must be a UUID; `reason` is optional, at most 500 characters |
| `DELETE …/clients/:clientId/attach` | optional `reason` |
| `POST /admin/receipts/:id/reject` | `rejectionReason` |
| `POST /admin/withdrawals/:id/reject` | `reason` |

Every field must be a string; anything else is a 400. A missing field still gets its own code, as before (for example `PASSWORD_REQUIRED`). Nothing to change if you already send strings.

---

## Batch 3C: lists, search and the contract (7 November 2026)

### Summary

| # | Change | Your plan | When |
|---|---|---|---|
| 1 | Search on the bank's lists; a bank filter on warehouse links | F-3 (R-17) | **Before launch** |
| 2 | Pending approvals: only what the admin can act on, paged | B-19 | **Before launch** (the shape changed) |
| 3 | Masked identifiers in the client detail; the full values by request | B-12 | **Before launch** (the edit form) |
| 4 | Validation errors name the field: `VALIDATION_FAILED` with `errors` | B-37 (R-59) | Recommended |
| 5 | `Idempotency-Key` on creates | S-8 | Recommended |
| 6 | NIN/BVN lookup by POST | B-33 (R-08) | Recommended |
| 7 | "To" dates include the whole day (Lagos time) | (R-10) | Check |
| 8 | Page sizes capped at 100; bad values ignored | B-23 (R-09) | Check |
| 9 | Account numbers must be 10 digits | F-17 (R-18) | Check |
| 10 | `GET /config/public`: the rules the FE copies today | (R-51) | Recommended |
| 11 | `GET /admin/setup-status`, and `pinSet` on managers | F-21 (R-38) | Recommended |
| 12 | Terms acceptance | S-3 | When legal has the text |
| 13 | A client is told when another warehouse is given their record | B-13 | Recommended |
| 14 | `pledgeable=true` on the client's receipts | (R-74) | Recommended |
| 15 | Security headers on every answer; API docs off in production | INF-02 | Nothing to do |

### 1. Search on the bank's lists · before launch

`GET /financier/pledges`, `/financier/release-requests` and `/financier/liens` take `search`. Every word must match:
- **Pledges and liens:** the client's name, the receipt number or the warehouse.
- **Release requests:** the client's name or a receipt number on the request.

"Ada Okafor" finds Ada Okafor. With `page` and `limit`, as your F-3 plans, rows past 20 are reachable.

`GET /admin/warehouse-links` takes `financierOrgId`, for one bank's "Linked warehouses".

`GET /admin/transactions` and its export take `search`: the reference, the client's name or the commodity.

### 2. Pending approvals · before launch

`GET /admin/receipts/pending-approvals`:
- **Lists only what a tenant admin acts on:** deposits awaiting approval, and withdrawals (and legacy loans) holding goods until approved. Liens, listings and pledges are decided by others and no longer appear.
- **Is paged,** oldest first, and **answers `{ data, meta: { page, limit, total, totalPages } }`** like `GET /admin/receipts`. It was a bare array.

**Your side:** read `data` and page it.

### 3. Masked identifiers · before launch

`GET /manager/clients/:id` now masks the following, showing the last 4 characters (e.g. `*******8901`):
- `nationalId`;
- `bank.accountNumber`;
- the representative's `idNumber`;
- each director's `bvn`, `nin` and `idNumber`.

Mothers' maiden names are masked in full. The answer carries `kycMasked: true`.

`GET /manager/clients/:id/kyc` returns the full values, for the edit form. It has the same scope as the detail, and every read is audited: `nationalId`, `bankAccountNumber`, `idNumber`, `mothersMaidenName`, and `directors[{ id, bvn, nin, idNumber, mothersMaidenName }]`.

A masked value sent back unchanged in `PATCH /manager/clients/:id` is ignored, so the real value stays.

**Your side:** fill the edit form from `/kyc`, and show the masked values everywhere else.

### 4. Field errors · recommended

Every validation failure now answers 400 `VALIDATION_FAILED`, with:

```json
{ "code": "VALIDATION_FAILED", "message": "Validation failed: bankAccountNumber must be 10 digits", "errors": [{ "field": "bankAccountNumber", "messages": ["bankAccountNumber must be 10 digits"] }] }
```

- **Nested fields are paths:** `personalInfo.contactEmail`, `directors.0.nin`.
- **`message` is unchanged** from before.

**Your side:** one helper that maps `errors` onto form fields (your F-17 and B-37).

### 5. `Idempotency-Key` · recommended

These creates take an `Idempotency-Key` header:
- `POST /manager/deposits`, `/manager/clients`, `/manager/clients/:id/withdrawals` and `/manager/clients/:id/trades`;
- `POST /withdrawals`, `/trades`, `/me/pledges` and `/me/release-requests`.

Send a fresh value (a UUID) per submission, and the same one when retrying it.

| Situation | Answer |
|---|---|
| A retry with the same key | The first answer again, with `Idempotency-Replayed: true`. Nothing is created twice |
| The same key with a different body | 422 `IDEMPOTENCY_KEY_REUSED` |
| The first is still running | 409 `IDEMPOTENCY_IN_PROGRESS`, `retryAfterSeconds` |
| A malformed key (8 to 128 letters, digits, `-_.:`) | 400 `IDEMPOTENCY_KEY_INVALID` |

Keys last 24 hours, per user and route. A request that failed isn't kept, so it can be retried.

### 6. The NIN/BVN lookup by POST · recommended

`POST /manager/clients/lookup { identifier, warehouseId? }` answers exactly like the GET, which puts the identifier in the URL, where proxy and APM logs keep it. The GET still works, with `Deprecation: true`. Both share one limit. Switch to the POST.

### 7. Whole days · check

A plain date in `to` (`2026-10-31`) now includes that whole day in Lagos time, and `from` starts at Lagos midnight. This covers the staff transaction lists and exports, the client's transactions, and custom chart periods. "1–31 October" used to miss the 31st.

### 8. Page sizes · check

Every list caps `limit` at 100. This now includes `/receipts`, `/withdrawals`, `/trades` and `/admin/activities`, which had no cap. A non-numeric or negative `page` or `limit` falls back to the default instead of failing.

### 9. Account numbers · check

`bankAccountNumber` on `POST /manager/clients` must be 10 digits; anything else is a `VALIDATION_FAILED` for that field. `PATCH /manager/clients/:id` also accepts the masked value from the detail, and ignores it.

### 10. `GET /config/public` · recommended

No sign-in is needed:

```json
{
  "currency": "NGN", "timeZone": "Africa/Lagos", "tradeListingDays": 14, "depositBackdateDays": 30,
  "withdrawalPaymentWindowMinutes": 30, "oneTimeCodeMinutes": 10, "pinAttemptsBeforeLock": 5,
  "password": { "minLength": 8, "rule": "…" }, "termsVersion": null,
  "sessions": { "personalHours": 24, "deskHours": 10, "staffIdleMinutes": 15, "clientIdleMinutes": 30 },
  "uploads": { "CLIENT_DOCUMENT": { "maxBytes": 15728640, "allowedMimeTypes": ["…"] }, "…": {} }
}
```

Read these instead of hard-coding them: the 14-day listing, upload sizes, the password rule. The handling fee stays per organisation, in payment settings.

### 11. Setup status, and `pinSet` · recommended

`GET /admin/setup-status` (tenant admins) answers `{ complete, items }`. Each item has a `key`, `done`, and what's missing:

| `key` | Missing |
|---|---|
| `warehouses` | `active` (count) |
| `commodities` | `withoutGrading` (`{ id, name }`) |
| `feePolicies` | `unpriced` (`{ warehouseId, warehouse, commodityId, commodity }`): deposits there are refused |
| `paymentAccount` | `warehousesWithout` |
| `referencePrices` | `unpriced` (count) |
| `managers` | `warehousesWithoutManagerWithPin`: nobody there can sign in at the desk |
| `deskCredentials` | `warehousesWithout` |

`GET /admin/managers` rows carry `pinSet`.

**Your side:** the setup checklist on the tenant admin's dashboard (your F-21).

### 12. Terms acceptance · when legal has the text

- **The current version** is set on the backend (`TERMS_VERSION`, e.g. `2026-11-01`). `GET /config/public` gives it as `termsVersion`. While it's unset, nothing is required.
- **`GET /users/me`** carries `termsAcceptance: { version, acceptedVersion, required }`.
- **`POST /users/me/accept-terms { version }`** records the acceptance and its time. Another version answers 400 `TERMS_VERSION_MISMATCH` with `currentVersion`.

**Your side:** while `required`, show the notice and terms and ask for acceptance (your S-3). The backend doesn't block other routes.

### 13. Attach notices · recommended

Attaching a client to another warehouse is audited, and tells the client in the app and by email (`CLIENT_ATTACHED`, a security notice): "Managers at <warehouse> can now see your details…".

**Your side:** an icon and copy for the type.

### 14. Pledgeable receipts · recommended

`GET /receipts?pledgeable=true` returns only the client's receipts that a pledge can be made from (active and approved). Use it for the new-pledge picker, with search and paging, instead of loading 100 receipts and filtering.

### 15. Headers · nothing to do

Every answer carries the standard security headers (helmet). Swagger (`/api/docs`) is off in production unless switched on.

---

## Batches 3D and 3E: speed, operations and SMS (8 November 2026)

### Summary

| # | Change | Your plan | When |
|---|---|---|---|
| 1 | Your question F: read codes locally without a mail server | S-7 (R-16) | Available now |
| 2 | Depositors get their codes by SMS too: `smsTo` on code requests | S-9 (decision D-19) | Recommended |
| 3 | A body the API can't read answers 413, 415 or 400 with a code | (R-66) | Check |
| 4 | Fewer duplicate notices | (R-70, INF-03) | Nothing to do |
| 5 | Health checks; `GET /` answers JSON | OPS-07 | Nothing to do |
| 6 | `GET /admin/clients` is paged | (R-09) | Nothing to do |

### 1. Question F: codes without a mail server · available now

You asked us to either seed staging or give you a development mail setting. We've done the setting now, and we'll seed staging once it exists. There are two ways to read codes and links locally:

- **In the backend log:** `EMAIL_TRANSPORT=log` writes every email, codes and links included, to the backend's log instead of sending it. It's refused in production.
- **In a local inbox:**
  - `docker compose --profile local up -d` starts Postgres (port 55432) and Mailpit next to Redis.
  - Set `SMTP_HOST=localhost` and `SMTP_PORT=1025`, and read the mail at `http://localhost:8025`.

**To run the review seed locally:**
1. Copy `.env.example` to `.env`; every setting is listed there, with local defaults.
2. Run `npm run dev:setup` (migrations and the client).
3. Run the seed: `DATABASE_URL=… FE_REVIEW_TARGET=localhost:55432/securestore FE_REVIEW_PASSWORD=… npm run seed:fe-review`. `fe-reply-phase-2.md` §6 has the details.

### 2. Codes by SMS · recommended

With SMS switched on (`SMS_TRANSPORT`), a client with a Nigerian mobile number gets each one-time code by text as well as email. This covers their own codes and the codes a manager asks for on their behalf.

- **The text** names the code, how long it lasts and, for a manager's request, what it approves.
- **Code requests answer `smsTo`**, the masked number (e.g. `+234803***4567`), or null when no text was sent. `channel` stays `email`.
- **Staff get codes by email only.**

**Your side:** "Code sent to n***@example.com and +234803***4567" when `smsTo` is set.

### 3. Unreadable bodies · check

These used to answer 500:

| Code | Status | When |
|---|---|---|
| `PAYLOAD_TOO_LARGE` | 413 | The body is too large |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | An unsupported format or encoding |
| `INVALID_REQUEST_BODY` | 400 | Malformed JSON, for example |

**Your side:** copy for the three codes.

### 4. Fewer duplicate notices · nothing to do

- **Blocked withdrawals:** a bank is told about a blocked withdrawal on a lien at most once an hour per lien.
- **Expired requests:** an expired withdrawal request is notified exactly once, even with several API instances.

### 5. Health checks · nothing to do

`GET /store/v1/health/live`, `/health/ready` (the database) and `/health/redis` are for the platform. `GET /store/v1/` answers `{ service, health }` instead of "Hello World!".

### 6. `GET /admin/clients` is paged · nothing to do

You don't call it today. If you do, it takes `page` and `limit` (at most 100) and answers `{ data, meta }` like the other lists, newest first.

---

## Still to come from the backend

These are in your plan or ours, and aren't done yet. Each will get its own section here when it lands.

- **Decisions first:**
  - D-13 (the refresh-token follow-up);
  - D-14 (the receipt PDF and its verification page, S-10);
  - D-15 (receipt expiry);
  - B-8 (two-factor sign-in for privileged roles);
  - B-11 (clients' PIN by default).
- **Contract:**
  - generated types from OpenAPI (S-4);
  - one list shape and versioning headers (B-38, B-39);
  - each notification's intended role (S-5).
- **Security:**
  - an undo link and a verified new address on contact-email changes (B-5);
  - the depositor's own verified contact (B-6);
  - codes for the riskiest admin actions (B-7);
  - security-event audit with request context (B-14).
- **Speed and data:**
  - the staff transaction feed in SQL, with pledges and releases (B-18);
  - charts in SQL (B-28);
  - reference prices in one query (B-22);
  - streamed exports (B-42);
  - search by name with trigrams (B-43).
- **Operations:**
  - object storage (INF-01);
  - structured logs and error tracking (S-6, OPS-08);
  - the production bootstrap (OPS-02).

---

## Batch 3F: your 7 November asks (8 November 2026)

This answers §3 of your `backend-reply-improvement-review.md`. Most of it landed in 3A to 3E above; these are the rest.

### New

| Ask | What changed |
|---|---|
| R-29 | `GET /users/me` gives `clientCode` for clients, and `null` for staff. |
| Deep links | `GET /me/pledges/:id` returns one of the client's pledges, in the same shape as the list. Anyone else's pledge is 404. |
| R-24 | `GET /manager/clients?search=` matches every typed word, each against the code, first name, last name or email, so "Ada Obi" finds Ada Obi. You can now send the whole text. |
| FE-13 | `GET /manager/withdrawals/:id` gives `feesBilledAt`, set at dispatch. A null means the fee is still an estimate. |

### Not now, and why

| Ask | Answer |
|---|---|
| FE-10, S-5: a typed `target` and the intended role on notifications | After launch. Keep mapping `relatedEntityType`. |
| A human reference on liens | After launch. Keep the id with its copy button. |
| FE-15: totals over the whole receipt tree | After launch. Keep "—" where a child was split again. |
| R-38: fee-policy coverage for the deposit form | A deposit without a policy already answers `STORAGE_FEE_POLICY_MISSING`, and the setup checklist names the gap. |
| R-19: a date-only `feeCoversThrough` | Not planned. Your UTC formatting is right. |
| R-43: caching on `/files` | **Deliberately no.** Documents (ID cards, agreements) stay `no-store`, because desk computers are shared. Cache in memory for the session, as you do. |
| R-51: the handling fee in `/config/public` | It's set per organisation, so it isn't public. Withdrawal quotes carry it as `handlingFee`. |
| R-37: staging with one account per role | Comes with the deployment work. |

### Your 8 November asks (§7 of your reply)

All four are done:

| Ask | What changed |
|---|---|
| The new person's id | `POST /admin/tenants` and `POST /admin/financiers` answer `credentials: { userId, email }`, so "Send link again" can target `userId`. |
| The desk password rule | `PATCH /admin/warehouses/:id/credentials` refuses a password that breaks the rule, with 400 `PASSWORD_TOO_WEAK`. A short one gets the same code, not `VALIDATION_FAILED`. |
| Search on `GET /admin/warehouse-links` | `search`: every word must match the bank, the warehouse or the warehouse code. |
| Word-by-word search | On `/admin/transactions` (and the manager's transactions), every word must match the reference, the client or the commodity. On `/receipts`, including `pledgeable=true`, every word must match the receipt number, the commodity, or the warehouse's name or code. |

### Still on your side

From your §7, not urgent:
- `Idempotency-Key` on creates. Locked buttons cover the double click, but not a retry after a dropped connection.
- Reading `/config/public` instead of constants.
- Marking each field from `errors`.
- A live countdown on `RATE_LIMITED`.
- Terms acceptance, once legal has the text.

Also, after you've read 3F: `clientCode`, `GET /me/pledges/:id` and the manager's word search are live, so your §3 workarounds for them can go.
