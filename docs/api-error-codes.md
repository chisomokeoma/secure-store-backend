# API error codes

**For:** secure-store-fe engineers.
**Covers:** every `code` the backend returns on branch `fix/phase-0-containment`, as of 7 November 2026.

## The contract

- **`code` is stable.** We won't rename or remove a code without telling you first, in the changelog at the bottom of this file. New codes are added here in the same change that introduces them.
- **`message` is for developers and logs.** It can include ids and statuses, and it can change at any time. Show your own copy for each code, as you do now.
- **The list is enforced by a test.** `src/common/error-codes.spec.ts` fails if the backend emits a code that isn't listed here, or if a listed code is no longer emitted.
- **Extra fields are part of the contract too.** Every place that returns a code carries the extra fields listed for it, and we won't rename or drop one without telling you here first.

Every error body looks like this; some codes add extra fields (listed below):

```json
{ "state": "error", "status": 409, "code": "RELEASE_ALREADY_PENDING", "message": "…", "technicalMessage": "…", "requestId": "3f2c…", "lienId": "…", "available": "2" }
```

**Branch on `code`, not on the HTTP status.** Several codes come back as 400 when a check fails before anything happens, and as 409 when the record changed while the request was in flight. The status column shows both where that applies.

## Any endpoint

These come from the database layer, so any write can return them.

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `ALREADY_EXISTS` | 409 | A unique value is already taken | `field` (API field name, e.g. `slug`, `clientCode`) |
| `NOT_FOUND` | 404 | The record no longer exists | |
| `INVALID_REQUEST` | 400 | An invalid value reached the database, usually a filter or query parameter | |
| `RELATED_RECORD_CONFLICT` | 409 | Depends on a record that doesn't exist, or is still used by another | |
| `CONCURRENT_UPDATE` | 409 | Someone changed the same record at the same moment; try again | |
| `VALUE_TOO_LONG` | 400 | A value is longer than its column allows | |
| `RATE_LIMITED` | 429 | Too many requests: sign-in, reset links, one-time codes and identity lookups have their own limits per account or user, and every route has a limit per address. Wait `retryAfterSeconds` (also in the `Retry-After` header) | `retryAfterSeconds` |
| `SERVICE_BUSY` | 503 | The database is too busy to take the request; try again shortly. Nothing was changed | `retryAfterSeconds` |
| `VALIDATION_FAILED` | 400 | The body or query failed validation. `message` joins every problem; `errors` lists them by field, with nested fields as paths (`personalInfo.contactEmail`), so a form can mark each input | `errors` (`[{ field, messages }]`) |
| `IDEMPOTENCY_KEY_INVALID` | 400 | The `Idempotency-Key` header isn't 8 to 128 letters, digits, dashes, underscores, dots or colons | |
| `IDEMPOTENCY_KEY_REUSED` | 422 | This `Idempotency-Key` was already used for a different request (a different body). Use a new key per submission | |
| `IDEMPOTENCY_IN_PROGRESS` | 409 | A request with this `Idempotency-Key` is still being processed; try again shortly. A retry once it's done gets its answer | `retryAfterSeconds` |
| `PAYLOAD_TOO_LARGE` | 413 | The request body is larger than the API accepts | |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | The request body's format or encoding isn't supported | |
| `INVALID_REQUEST_BODY` | 400 | The request body couldn't be read (e.g. malformed JSON) | |
| `NOT_IMPLEMENTED` | 501 | The route exists but the feature isn't available yet: the receipt PDF and download (decision D-14), and the commodity export | |

## Sign-in and accounts

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `TENANT_SUSPENDED` | 403 | Sign-in refused: the user's organisation is suspended. Also returned by every step of the warehouse desk sign-in, and by any route to a staff session the suspension ended | |
| `USER_INACTIVE` | 403, 400 | Sign-in refused: the account is disabled (403), also from any route once that ends its sessions. Sending a password link to a disabled account gets 400 | |
| `ORG_OFFBOARDED` | 403 | The user's bank has been offboarded. Returned at sign-in, and on every `/financier` route to a token issued before the offboarding | |
| `CANNOT_DISABLE_SELF` | 400 | An admin tried to disable their own account | |
| `SESSION_EXPIRED` | 401 | The session behind the token has ended: signed out, a new password, a changed desk, past its length (a day; a desk shift of 10 hours), or idle too long (15 minutes for staff and desks, 30 for clients). Sign in again | |
| `TERMS_VERSION_MISMATCH` | 400 | Accepting terms other than the current version. `currentVersion` is the one to show and accept | `currentVersion` |
| `CONTACT_EMAIL_REQUIRED` | 400 | The account has no contact email, so the link to set its password can't be sent. Creating a client or a manager needs one | |

## PIN, OTP and password

These are the `SEC_ERR` codes, the only ones that belong in the PIN/OTP check.

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `PIN_FORMAT_INVALID` | 400 | The PIN is not the right number of digits | |
| `PIN_NOT_SET` | 400 | A PIN is needed but the account has none | |
| `PIN_ALREADY_SET` | 400 | Setting a PIN when one exists; use change-PIN | |
| `PIN_REQUIRED` | 400 | This action needs the transaction PIN (at the warehouse desk: the manager's own PIN) | |
| `PIN_INCORRECT` | 403 | Wrong PIN | `attemptsRemaining` |
| `PIN_LOCKED` | 429 | Five wrong PINs in a row: the PIN is locked for 15 minutes, even for the right PIN | `retryAfterSeconds` |
| `PIN_REUSED` | 400 | The new PIN is the same as the current one | |
| `PIN_LOCKED_BY_2FA` | 400 | The PIN can't be cleared while 2FA is on | |
| `OTP_FORMAT_INVALID` | 400 | The OTP is not the right number of digits | |
| `OTP_REQUIRED` | 400 | This action needs an OTP | |
| `OTP_INVALID` | 400 | Wrong OTP | `attemptsRemaining` |
| `OTP_EXPIRED` | 400 | No live code: it expired, none was requested, it was requested for a different receipt, pledge or release request (or, for a code a manager asked for, a different quantity, price or amount), or it was already used | |
| `OTP_EXHAUSTED` | 400 | Too many wrong attempts; request a new code | |
| `PASSWORD_REQUIRED` | 400 | This action needs the account password | |
| `PASSWORD_INCORRECT` | 403 | Wrong current or account password | |
| `PASSWORD_TOO_WEAK` | 400 | A new password (set from a link, changed, or the desk's) needs at least 8 characters with an upper-case letter, a lower-case letter and a digit | |
| `EMAIL_UNAVAILABLE` | 503 | A code or link couldn't be sent just now (the email queue is down). Nothing was sent, and an earlier code or link still works. Not returned by forgot-password, which always answers the same way | `retryAfterSeconds` |

## Uploaded documents and photos

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `FILE_NOT_ACCEPTED` | 400 | The link isn't from our upload, is the wrong kind of file, belongs to another organisation, or is another bank's agreement | |
| `FILE_NOT_FOUND` | 400 | The uploaded file is gone; upload it again | |
| `INVALID_SUBJECT_USER` | 400 | `subjectUserId` isn't a user in your organisation | |

## Quantities

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `QUANTITY_PRECISION` | 400 | More than 3 decimal places, or not a whole number for a BAG or UNIT commodity | |
| `QUANTITY_INVALID` | 400 | Zero or negative | |

## Clients and deposits (warehouse manager)

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `CLIENT_ALREADY_ATTACHED` | 409 | The client is already attached to this warehouse | `attachmentId` |
| `CLIENT_NOT_ATTACHED` | 400 | Deposit refused: attach the client to the warehouse first | |
| `NIN_ALREADY_IN_USE`, `BVN_ALREADY_IN_USE` | 409 | Another client in the organisation has this NIN or BVN | `field`, `existingClientCode` |
| `RECEIPT_CHANGED` | 409 | The deposit was approved or changed while being edited; reload and edit again | |
| `DEPOSIT_DATE_OUT_OF_RANGE` | 400 | A deposit, or an edit to one, dated after today or more than 30 days back (Lagos days). `earliest` and `latest` are the allowed range, as `YYYY-MM-DD` | `earliest`, `latest` |
| `DEPOSIT_FAILS_GRADING` | 400 | A deposit, or an edit to one, whose measurements fail grading. `failingParameters` names the grading parameters that failed | `failingParameters` |

## Approvals (tenant admin)

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `SELF_APPROVAL_NOT_ALLOWED` | 403 | Maker-checker: the admin who recorded a deposit, or confirmed a withdrawal's payment, can't approve it; another admin must | |

## Withdrawals

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `PENDING_WITHDRAWAL_EXISTS` | 409 | This client already has a withdrawal awaiting payment on this receipt; resume it | `existing` |
| `RECEIPT_NOT_ACTIVE` | 409 | The receipt isn't an active, approved receipt any more (held, closed or awaiting approval), so it can't be withdrawn from, listed or lent against. Also returned when confirming a withdrawal's payment if the receipt changed meanwhile | |
| `INSUFFICIENT_AVAILABLE_QUANTITY` | 409 | More than is available on the receipt | `available`, `unit` |
| `WITHDRAWAL_NOT_PENDING_PAYMENT` | 409 | Confirm payment or cancel: already confirmed, rejected or expired | |
| `STORAGE_FEE_POLICY_MISSING` | 400 | No storage fee policy covers this warehouse and commodity; a tenant admin must set one up. Also returned by a deposit (`POST /manager/deposits`), since the goods couldn't be withdrawn | |
| `FEE_POLICY_UNIT_MISMATCH` | 400 | The fee type can't price this commodity: a per-tonne or per-bag fee on a UNIT or METER commodity, or a missing bag weight or density. Also returned when creating such a policy, and by a deposit the policy can't price | |
| `WITHDRAWAL_NOT_AWAITING_APPROVAL` | 409 | Approve: rejected or changed first | |
| `WITHDRAWAL_NOT_REJECTABLE` | 409 | Reject: already completed | |
| `WITHDRAWAL_NOT_APPROVED` | 409 | Dispatch: rejected or dispatched first | |

## Pledges

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `RECEIPT_NOT_PLEDGEABLE` | 404, 400 | Not your receipt (404), or not an active, approved receipt (400): pledge from the lot's active receipt | |
| `INSUFFICIENT_AVAILABLE_VOLUME` | 400 | More than is available to pledge | `available` |
| `FINANCIER_NOT_ONBOARDED` | 400, 409 | The bank isn't onboarded at the receipt's warehouse (create: 400), or left the warehouse or was suspended or offboarded before acceptance (accept: 409) | |
| `PLEDGE_NOT_PENDING` | 400, 409 | Already accepted, rejected, cancelled or expired | |
| `PLEDGE_EXPIRED` | 400 | Accept refused: the pledge is past its expiry | |
| `PLEDGE_INTERNAL_STATE_ERROR` | 400 | The pledge record is inconsistent; contact support | |
| `NO_PRICE_ON_FILE` | 404 | No reference price for the commodity, so there's no valuation (hide the price row) | |

## Release requests and liens

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `DUPLICATE_LIEN_LINES` | 400 | A lien appears more than once in one request | |
| `LIEN_NOT_FOUND` | 400, 409 | The lien doesn't exist or isn't this client's with this bank | `lienId` (create) |
| `LIEN_FINANCIER_MISMATCH` | 400 | The lien belongs to a different bank than the request | `lienId` |
| `LIEN_NOT_ACTIVE` | 400, 409 | The lien is released, or its goods are no longer held | `lienId` (create) |
| `QUANTITY_EXCEEDS_LIEN` | 400, 409 | More than the lien still holds | `lienId`, `available` |
| `RELEASE_ALREADY_PENDING` | 409 | Create: part of this lien is already in another pending request | `lienId`, `available` |
| `RELEASE_REQUEST_NOT_PENDING` | 400, 409 | Already approved, rejected or cancelled | |
| `LIEN_ALREADY_RELEASED` | 400 | Force release: the lien was already released normally | |

## Banks and warehouse links

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `FINANCIER_ORG_SUSPENDED` | 403 | The bank is suspended, so it can't accept pledges (or request their `PLEDGE_ACCEPT` code), onboard or offboard warehouses, or change its settings. Everything else still works, including rejecting pledges and deciding release requests | |
| `FINANCIER_ORG_NAME_TAKEN` | 409 | A bank with this name exists | |
| `WAREHOUSE_LINK_ALREADY_PENDING` | 409 | Onboarding: a request for this warehouse is already awaiting approval | `existingLinkId` |
| `WAREHOUSE_LINK_ALREADY_ACTIVE` | 409 | Onboarding: this warehouse is already onboarded with the bank | `existingLinkId` |
| `LINK_NOT_PENDING` | 409 | Tenant admin approve or reject: already decided | |
| `LINK_NOT_ACTIVE` | 409 | Bank offboarding: the link is already offboarded | |
| `ACTIVE_LIENS_EXIST` | 409 | Offboarding refused while live liens exist | `activeLienCount` |

## Trades and loans

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `TRADE_NOT_LISTED` | 409 | Settle or cancel: the trade isn't listed any more, because it was settled, cancelled or lapsed | |
| `LOAN_STATE_CHANGED` | 409 | Approve, reject or repay: the loan was decided or changed first | |

## Warehouses, managers and grading

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `INVALID_MANAGER_IDS` | 400 | Not active warehouse managers of this organisation | `invalidIds` |
| `COMMODITY_UNIT_LOCKED` | 409 | The commodity has receipts, so its unit can't change | |
| `COMMODITY_GRADES_LOCKED` | 409 | The commodity has grading parameters, so its grade count can't change | |
| `PRICE_UNIT_MISMATCH` | 400 | A reference price must be per the commodity's own unit | `expectedUnit` |
| `PRICE_DATE_IN_PAST` | 400 | A reference price can't start in the past; it applies from now or a later date | |
| `PRICE_ALREADY_EFFECTIVE` | 409 | Only a scheduled price can be cancelled; one in effect stays in the history, so set a new price instead | |

## Organisations (global admin)

| Code | Status | Meaning | Extra fields |
|---|---|---|---|
| `TENANT_NAME_TAKEN` | 409 | An organisation with this name exists | |
| `TENANT_SLUG_TAKEN` | 409 | The slug is taken, or none could be derived from the name | |
| `INTERNAL_TENANT_CANNOT_BE_SUSPENDED` | 400 | SecureStore's own organisation can't be suspended | |

## Errors without a code

- **400, "Validation failed: …":** the request body didn't pass validation. The message lists the fields.
- **401:** not signed in, or the token is no longer valid. At `/auth/login` and the desk's first step, a wrong email or password.
- **403, "Forbidden resource":** the signed-in role may not use this endpoint.
- **404:** the record isn't there, or isn't visible to you. A stored file you may not read also answers 404, like a missing one.
- **500, "Something went wrong. Please try again.":** unexpected. Show the `requestId` so support can find the log line.

## Changelog

- **7 November 2026 (batch 3D):** added `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE` and `INVALID_REQUEST_BODY` (R-66): a body the parser can't take answered 500.
- **7 November 2026 (batch 3C):** added `VALIDATION_FAILED` (with `errors`) for every validation failure, which used to answer 400 with no code; `IDEMPOTENCY_KEY_INVALID`, `IDEMPOTENCY_KEY_REUSED` and `IDEMPOTENCY_IN_PROGRESS` for the `Idempotency-Key` header (S-8); and `TERMS_VERSION_MISMATCH` (S-3).
- **7 November 2026 (batch 3B):** added `SESSION_EXPIRED`, `CONTACT_EMAIL_REQUIRED` and `PASSWORD_TOO_WEAK`. `USER_INACTIVE`, `TENANT_SUSPENDED` and `ORG_OFFBOARDED` can now come from any route, as 403: the session ended because the account was disabled, the organisation suspended or the bank offboarded.
- **7 November 2026:** added `RATE_LIMITED` (SEC-06), `EMAIL_UNAVAILABLE` (R-05), `SERVICE_BUSY` (B-16), `NOT_IMPLEMENTED` (R-13) and `DEPOSIT_DATE_OUT_OF_RANGE` (R-04), from the improvement review. The NIN/BVN lookup's limit now answers 429 `RATE_LIMITED`; it was a 403 with no code. A 429 or 503 also sends a `Retry-After` header.
- **25 September 2026:** added `DEPOSIT_FAILS_GRADING` (with `failingParameters`), `RECEIPT_NOT_ACTIVE`, `PRICE_DATE_IN_PAST` and `PRICE_ALREADY_EFFECTIVE` (your phase 2 reply, asks C, D and E). `TRADE_NOT_LISTED` now also answers a cancel or settle of a trade that isn't listed (it was a 400 with no code). `QUANTITY_EXCEEDS_LIEN` carries `lienId` and `available` at approval too. `OTP_EXPIRED` also covers a manager's code used for other terms. `FINANCIER_ORG_SUSPENDED` describes what a suspended bank can still do since 2C (ask B). Extra fields are now part of the contract.
- **24 September 2026:** added `PRICE_UNIT_MISMATCH` (phase 2, MT-01). Sign-in (AUTH-02): `USER_INACTIVE`, `TENANT_SUSPENDED` and `ORG_OFFBOARDED` now answer **403**, not 400, and a wrong email or password **401**; the desk's `TENANT_SUSPENDED` is 403 too. `STORAGE_FEE_POLICY_MISSING` and `FEE_POLICY_UNIT_MISMATCH` also come from a deposit (FEE-03, decision D-5) (batch 2D).
- **24 September 2026:** added `STORAGE_FEE_POLICY_MISSING` and `FEE_POLICY_UNIT_MISMATCH` (phase 2, FLOW-11). `WITHDRAWAL_NOT_PENDING_PAYMENT` also comes from the new withdrawal cancel, `TRADE_NOT_LISTED` also covers a lapsed listing, and `RECEIPT_NOT_PLEDGEABLE` now means the receipt isn't an active, approved one (batch 2C).
- **24 September 2026:** added `PIN_LOCKED` (phase 2, AZ-05). `PIN_INCORRECT` now carries `attemptsRemaining`. `OTP_EXPIRED` also covers a code used for a different request than it was requested for, or used twice (AZ-09). `TENANT_SUSPENDED` also comes from the warehouse desk sign-in (AZ-06).
- **24 September 2026:** added `ORG_OFFBOARDED` (phase 2, SEC-08). `FINANCIER_ORG_SUSPENDED` moved to "Banks and warehouse links", since every `/financier` route returns it, not only pledges. `FILE_NOT_ACCEPTED` also covers another bank's agreement.
- **24 September 2026:** added `SELF_APPROVAL_NOT_ALLOWED` (phase 2, SEC-05).
- **24 September 2026:** first complete list. It includes `RELEASE_ALREADY_PENDING`, `WAREHOUSE_LINK_ALREADY_PENDING` and `WAREHOUSE_LINK_ALREADY_ACTIVE`, which the phase 0 and phase 1 notes had left out.
