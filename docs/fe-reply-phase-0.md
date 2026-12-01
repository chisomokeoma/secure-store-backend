# Backend reply: phase 0 frontend alignment

**For:** secure-store-fe engineers.
**Replies to:** your "Phase 0: frontend alignment" note (24 September 2026).
**Backend:** branch `fix/phase-0-containment` in secure-store-BE, carrying phases 0 and 1. It is not merged or deployed yet.

We checked your note against the backend. Every choice you made matches how the backend behaves. One of your requests is done; the others are scheduled, or waiting on a product decision (marked **to be confirmed**).

## Your choices

1. **The warehouse edit drawer edits details only.** Fine. Managers and commodities are added and removed only through the panels.
2. **Lockout copy points to Reset password.** Correct. `POST /admin/warehouses/:id/credentials/reset-password` writes a new password and forces a change at the next sign-in, so anyone who knew the old password is locked out. It needs a desk email first, and returns 400 without one.
3. **"Password change pending" only once credentials exist.** Correct. `mustChangePassword` is true before a desk has any credentials.
4. **A cleared grace period or late penalty goes as 0.** Fine. `0` works on both backends, and `null` now means the same on the branch.
5. **Grade count starts at 2.** See "Grade count" below: one grade is meaningful.
6. **Organisation client edit leaves directors and documents alone.** Right until the backend half of FLOW-14 lands (see below).
7. **Assign warehouses needs an active manager.** Matches the backend.
8. **The desk credentials reveal builds its own sign-in link.** The backend now returns one (below). Keep yours as a fallback if you like.

## Your requests

| Request | Answer |
|---|---|
| `loginUrl` on warehouse credentials | **Done** on the branch. `credentials.loginUrl` is `${FRONTEND_URL}/warehouse-sign-in` in the responses of both `PATCH /admin/warehouses/:id/credentials` and `POST /admin/warehouses/:id/credentials/reset-password`. |
| A pre-login avatar for the desk picker | Keep initials (**to be confirmed**). At that step the desk only holds a select token, which can't fetch `/files`. Photos can come once object storage issues short-lived signed links (INF-01 in the plan). |
| FLOW-14: directors and documents on organisation client edit | Scheduled for backend phase 2. The backend will return the existing directors and documents on edit, and will apply an edit without dropping what it doesn't include. We'll tell you when the form can offer them again. |
| P2-43: `warehouseIds` on manager edit | Proposal: assign and unassign stay the only way (**to be confirmed**). They carry their own checks and force the desk password change. The backend ignores `warehouseIds` on edit. |
| SEC-09: forced password change at first sign-in | Planned for backend phase 3. We'll tell you when it lands, so the credentials copy can say so again. |
| P2-40: rate limits as 429 | After launch, or together with SEC-06 in phase 3. We'll tell you before it changes; until then the client lookup's 403 stays as it is. |

## Grade count: one grade is meaningful

The scorer treats `PERCENTAGE`, `SCORE` and `PASS_FAIL` the same way. Each parameter has one threshold per grade, and a sample gets the best grade whose thresholds it meets, or `REJECTED` when it meets none. The grading logic is stored and shown, but it doesn't change scoring.

So with one grade, a sample is either "Grade 1" or `REJECTED`, which is exactly a pass/fail commodity. The backend accepts 1–10 grades. We suggest lowering the form's minimum to 1, at least for `PASS_FAIL` (**to be confirmed** by product).

## Next

`fe-handoff-phase-1.md` in this folder is new since your note. It covers:
- quantity inputs limited to 3 decimal places (whole numbers for bags and units);
- at most 20 lines per release request;
- the new 409 conflict codes;
- a line on the offboarding confirmations saying pending pledges will be rejected;
- codes that are now unique per organisation.
