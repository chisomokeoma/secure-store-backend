# Backend reply: phase 1 frontend notes

**For:** secure-store-fe engineers.
**Replies to:** your notes after implementing `fe-handoff-phase-1.md` (24 September 2026).
**Backend:** branch `fix/phase-0-containment`. It is not merged or deployed yet.

## 1. Conflict codes are stable

Showing your own copy is the right call. [api-error-codes.md](api-error-codes.md) now lists every code the backend returns, with its HTTP status, meaning and any extra fields.

- **Codes won't change silently.** We won't rename or remove a code without telling you in that file's changelog.
- **A backend test enforces the list.** It fails if the backend emits a code that isn't listed, or lists one it no longer emits.
- **`message` stays developer text.** It may include ids and statuses, and it can change.

## 2. `RELEASE_ALREADY_PENDING`

Yes: creating a release request returns it (409, with `lienId` and `available`) when part of the lien is already in another pending request. It's in the full list now.

Two onboarding codes our notes had also left out are there too: `WAREHOUSE_LINK_ALREADY_PENDING` and `WAREHOUSE_LINK_ALREADY_ACTIVE` (409, with `existingLinkId`).

## 3. `/financier/dashboard` rows now say which commodity and organisation they are

- `byCommodity` rows add `commodityId`, `tenantId` and `tenantName`.
- `byWarehouse` rows add `tenantId` and `tenantName`, since warehouse names can repeat across organisations too.

The existing fields are unchanged. Rows were already separate per organisation; they just didn't say which.
