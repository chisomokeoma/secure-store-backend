# docs

Go-live documentation for secure-store-BE. The backend work is on branch `fix/phase-0-containment` (phases 0, 1 and 2). It is not merged or deployed yet.

## For the frontend team

**Reference (always current):** [api-error-codes.md](api-error-codes.md) lists every error `code` the backend returns, with status, meaning and extra fields. The codes are a stable contract.

Read these in order. The newest is last.

| File | What it covers | Status |
|---|---|---|
| [fe-handoff-phase-0.md](fe-handoff-phase-0.md) | Phase 0 (security fixes): what the FE needs to change | Done by the FE |
| [fe-reply-phase-0.md](fe-reply-phase-0.md) | The backend's answers to your phase 0 alignment note | Answered |
| [fe-handoff-phase-1.md](fe-handoff-phase-1.md) | Phase 1 (integrity): quantity precision, release-request cap, conflict codes, offboarding, per-organisation codes | Done by the FE |
| [fe-reply-phase-1.md](fe-reply-phase-1.md) | The backend's answers to your phase 1 notes: stable codes, the missing codes, dashboard ids | Answered |
| [fe-handoff-phase-2.md](fe-handoff-phase-2.md) | Phase 2, batch 2A (security): `ORG_OFFBOARDED`, `SELF_APPROVAL_NOT_ALLOWED`, bank offboarding and suspension, who can read stored files | Done by the FE |
| [fe-handoff-phase-2b.md](fe-handoff-phase-2b.md) | Phase 2, batch 2B (access): the desk PIN, the depositor's code on on-behalf actions, PIN lockout, codes tied to their request, manager scope, trades | Done by the FE |
| [fe-handoff-phase-2c.md](fe-handoff-phase-2c.md) | Phase 2, batch 2C (flows): withdrawal cancel, collateral from any receipt, the marketplace, suspended banks, admin recovery, client export, storage-fee codes, edit merges | Done by the FE, except §9 (document editing, later) |
| [fe-handoff-phase-2d.md](fe-handoff-phase-2d.md) | Phase 2, batch 2D (the rest): reference prices, where clients pay, fees and the late fee, deposits needing a fee policy, the global admin's lien search, sign-in 401/403, the desk's warehouse, units on rows | Done by the FE |
| [fe-reply-phase-2.md](fe-reply-phase-2.md) | The backend's answers to your phase 2 reply: `selfApprovalBlocked`, reference-price follow-ups, grading and trade codes, the depositor's code tied to quantity and price, and the review seed | Answered |
| [improvement-review.md](improvement-review.md) | Pre-launch review of both repos: 75 improvements by priority and owner (4 new launch blockers, 2 of them yours), the plan's FE items still open, and our answer to your question F (§8) | New |
| [fe-handoff-phase-3.md](fe-handoff-phase-3.md) | Phase 3 (the improvement work from both reviews), by batch. 3A: rate limits (`RATE_LIMITED`), email and database unavailable (`EMAIL_UNAVAILABLE`, `SERVICE_BUSY`), deposit date range, stub routes, stored files. 3B: server-side sessions and sign-out (`SESSION_EXPIRED`), links instead of temporary passwords, one password rule, security notices and event emails, PIN locks. 3C: search on the bank's lists, paged pending approvals, masked identifiers with an audited KYC read, field errors (`VALIDATION_FAILED`), `Idempotency-Key`, the setup checklist, public config, terms acceptance. 3D/3E: your question F (codes in the log or Mailpit), codes by SMS, body-parser codes, health checks; and what's still to come | New, growing |

These markdown files are the source of truth. Anything published elsewhere earlier is a copy.

## For the backend team

- [backend-overview.pdf](backend-overview.pdf): the backend in plain words, for anyone. It covers what we built, who can do what, how it's kept safe, whether sign-in can be tampered with, what going live needs, and the decisions still open. Its source is [backend-overview.html](backend-overview.html); edit that, then print it to PDF again.
- [backend-go-live-plan.md](backend-go-live-plan.md): the audit, the phase plan, the decisions still needed, and the acceptance checklist. §5.1 to §5.4 record what phases 0, 1, 2 (batches 2A to 2D) and 3 (batches 3A to 3E) changed.
- [improvement-review.md](improvement-review.md): the review after phase 2, of both repos. It adds items R-01 to R-75 (§2 to §4), re-checks the phase 3 items and corrects the plan (§6), and adds decisions D-18 and D-19 (§7).
