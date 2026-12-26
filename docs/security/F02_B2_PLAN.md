# F-02 slice B, increment B2: implementation plan

Written for: the owner, who authorises each step, and the independent reviewer.

**Date:** 25 December 2026. **Status: plan only. Nothing here is implemented.** Increment B1 is described in
[F02_SLICE_B_DESIGN.md](F02_SLICE_B_DESIGN.md). Gate definitions are in [SECURITY_MODEL.md](SECURITY_MODEL.md),
"F-02 implementation acceptance matrix". The owner decisions this plan depends on are in
[F02_OWNER_DECISIONS_B.md](F02_OWNER_DECISIONS_B.md).

## What B2 must deliver

| Step | Deliverable                                      | Gates               | Can start                                                     |
| ---- | ------------------------------------------------ | ------------------- | ------------------------------------------------------------- |
| B2.1 | Catalogue test over the `pg_rewrite` rule tree   | AM-15               | **Now**: no open decision                                     |
| B2.2 | Execution race of at least 1,000 iterations      | AM-06               | **Now**, for the B1 operations; the claim model needs B-4     |
| B2.3 | Crash matrix K1–K13                              | AM-07, AM-22        | **After B-4**: K1–K13 are defined only outside the repository |
| B2.4 | Two-person offboarding decision record           | AM-13, AM-18 (part) | **After D-B2-1** (ADR-041 and the changed offboarding flow)   |
| B2.5 | Break-glass retirement                           | AM-13, AM-18        | **After B-4 and D-B2-2** (what retirement removes)            |
| B2.6 | `hwk` for approvers in a production-shaped realm | AM-14               | Build now; **cannot pass before B-1**                         |

Each step is a separate commit series with its own tests and weakening run. A step's design changes are put to
the reviewer before its code.

## B2.1 Catalogue test over the rule tree (AM-15)

**Now:** `database-tenant-isolation.test.ts` classifies every table and checks policies, owners and grants. It
does not read view definitions. So a view that joins a tenant table into a place RLS does not reach would only be
caught if it also appeared in a list.

**Build:**

- Read every view's and rule's `pg_rewrite.ev_action` as the node tree. Use `pg_node_tree` text from the
  catalogue; no parser library is added. Collect every relation and function it references.
- Fail closed on any node tag the walker does not know.
- Refuse `reg*` and `oid` columns in tenant tables.
- Cross-check the result against `pg_depend`, so a reference the walker missed fails as a mismatch.
- Catalogue the custody tables (`ops.*`) like every other schema.
- Add negative fixtures, created in a transaction and rolled back: a view over a tenant table without
  `security_invoker`, a rule that rewrites into another tenant's table, an unknown node, and an `oid` column.
  Each must fail the test.

**Done when:** every negative fixture fails it, the real catalogue passes, and weakening runs (drop the unknown-tag
refusal, drop the `pg_depend` cross-check) are detected.

## B2.2 Execution race (AM-06)

**Build:** a test that runs at least 1,000 iterations. Each creates and approves a request, then races
`execute`, `cancel` and the expiry sweep, with randomised start offsets, against the isolated stack.

- **Every iteration:** exactly one terminal state; the replay or discard happens at most once; the audit events
  agree with that state; no empty or inconsistent result. Diagnostics are captured on failure.
- **At the end:** outcome counts are recorded in the evidence (how many executed, cancelled, expired).

**Limit:** AM-06 names a claim/revoke/execute race (O-1, N9-05, N9-06). B1 executes synchronously and has no
separate claim. If the ninth-pass model needs a claim step (D-4 send window, D-5 auto-resend), this step covers the
B1 operations only until B-4 provides the definitions.

**Done when:** 1,000 iterations pass in CI on the isolated stack, with counts recorded. A weakening that removes
the `FOR UPDATE` lock in `lock_approved_request` is detected.

## B2.3 Crash matrix (AM-07, AM-22)

**Blocked on B-4.** AM-07 names crash points K1–K13, and AM-22 relies on R-06. Both are defined in the ninth-pass
document, which is not in the repository. Writing a crash matrix without the definitions would mean inventing the
points.

**Once B-4 is met:**

- Kill custody-service (`SIGKILL`) at each point, for example between commit and publish, or after publish before
  the outbox is marked.
- Assert custody state, that nothing is lost, and that duplicates stay within the bound.
- Use a fault-injection hook compiled only into test builds and refused at start when `ATLAS_ENV` is production.

## B2.4 Two-person offboarding decision record (AM-13, AM-18 in part)

**Now:** ADR-041, still _Proposed_. One person with `issuer.status.manage` requests offboarding; the issuer
becomes `offboarding`, and issuer-platform-service completes it after the grace period.

**Proposed change** (needs owner decision D-B2-1; ADR-041 already anticipates it):

- Requesting offboarding becomes a privileged request on the B1 model, extended to a third action, `offboard`.
  It lives in a new `issuer.offboarding_decision` table rather than `ops`, because the issuer schema owns the
  tenant.
- The request is bound to an RFC 8785 digest of
  `{action, issuer, reason, requestedBy, request, statusBefore}`.
- It is approved by a second person, with the same freshness and `hwk` rules, and executed once.
- Execution sets `offboarding`, with the grace period. Completion records the time it succeeded, which starts
  the D-9 cooling-off.
- `offboarded` without an executed decision record is refused by the database, which closes "status alone is not
  proof".
- Cancellation within the grace period stays single-person, because it only restores the earlier status. That is
  for the owner to confirm in D-B2-1.

**Tests:** self-approval refused; digest mismatch refused; a direct `offboarded` refused; grace period and
cancellation unchanged; cross-tenant isolation of the decision rows; audit events in the issuer's trail.

## B2.5 Break-glass retirement (AM-13, AM-18)

**Blocked on B-4 and D-B2-2.** The repository does not define what retirement does: which records it removes or
keeps, in which schemas, and whether it ends the issuer's custody. It records only the approval rules:

- two people;
- the approver differs from the requester and from both offboarding approvers (D-8);
- refused until 7 calendar days after the offboarding decision was executed (D-9);
- bound to the offboarding decision's digest;
- an outbox snapshot recorded (R-07).

**Once defined:** a privileged request bound to the offboarding decision's digest, with `CHECK` and foreign-key
binding. The D-8 exclusion and the D-9 delay are enforced in the definer function from the stored decision rows,
not from the caller. A snapshot of what the approvers cannot see (the gateway's Valkey outbox depth, the broker
queue depths) is recorded in the request and shown to both approvers. F-03 stays open for what the snapshot cannot
cover.

**Tests:** `offboarded` alone refused; each D-8 exclusion refused; refusal at 7 days less 1 second and acceptance
after 7 days (fixtures with backdated rows, as in B1, without clock shifting); snapshot present in the digest;
idempotent execution.

## B2.6 `hwk` in a production-shaped realm (AM-14)

**Now:** the dev realm has WebAuthn disabled. Production approvals are refused because `require_hwk` is set and
the freshness limit is unset.

**Build:**

- A realm template for staging and production, not imported into the development stack, with:
  - a WebAuthn (passwordless or second-factor) policy that requires user verification and allows only
    attestation-checked authenticators;
  - the authenticator's AMR reference mapped to `hwk`, and OTP mapped to `otp`;
  - `max_age` and `prompt=login` honoured on the approval step-up.
- A browser test with a virtual WebAuthn authenticator (Playwright, Chrome DevTools Protocol), in a dedicated CI
  job against that realm. It must show:
  - a WebAuthn sign-in yields `amr` containing `hwk`;
  - an OTP-only approver is refused;
  - step-up gives a new `auth_time`;
  - refresh keeps `auth_time`.
- The freshness test uses the owner's B-1 value once decided. Until then the test value is labelled as a test
  value, as in B1.

**Cannot pass before B-1.** Production configuration does not exist. The template is checked by the test, not
deployed.

## Order and evidence

1. B2.1 and B2.2, now.
2. B2.6 build, in parallel.
3. B2.4 after D-B2-1.
4. B2.3 and B2.5 after B-4 (and D-B2-2).

For each step the evidence is the same as B1's: integration tests in CI, a weakening run with byte-for-byte
restore, an evidence file under `tests/evidence/f02/`, and a review question added to
[F02_REVIEW_PACKAGE.md](F02_REVIEW_PACKAGE.md). No gate is recorded as passed until the independent reviewer has
checked it.
