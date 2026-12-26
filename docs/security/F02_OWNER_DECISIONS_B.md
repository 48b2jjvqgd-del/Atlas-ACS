# F-02: owner decisions B-1 to B-4 and C7 target dates

Written for: the owner. **Date:** 25 December 2026. **Status: awaiting your decisions. Nothing here is decided.**

Each section gives the facts, the options and their effects, and the author's recommendation where the author has
a basis for one. Where the decision depends on facts only you or your advisers have (legal requirements, who is on
call), there is no recommendation, and nothing has been assumed. Please reply with the reference and your choice.

## B-1 Approval freshness limit

**Question.** How recently must an approver have signed in, measured by the verified token's `auth_time`, for an
approval to be accepted?

**Facts.**

- Open since 9 December (ADR-039; AM-14 cannot pass without it).
- The database accepts 30 seconds to 24 hours (`ops.approval_policy`).
- Staging and production are configured to refuse every approval until a value is recorded
  (`ATLAS_APPROVAL_FRESHNESS_SECONDS`).
- The tests use 300 seconds, labelled as a test value.
- The approval request lasts 24 hours and an approval 4 hours (D-11). Freshness applies only at the moment of
  deciding.

| Option        | Effect                                                                                                               |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| 5 minutes     | Approvers almost always re-authenticate with their hardware key to approve. Strongest against a stolen session       |
| 15 minutes    | Re-authentication for most approvals; tolerates reading the request before deciding                                  |
| 60 minutes    | Rarely needs a fresh sign-in; a session stolen within the hour can approve, if the thief also holds the hardware key |
| Another value | Any value from 30 s to 24 h                                                                                          |

**Recommendation: 5 minutes,** combined with a step-up (`prompt=login`, `max_age=300`) on the approval screen
(B2.6). Approvals are rare and high-impact, and the step-up makes a short limit cheap for the approver.

## B-2 Alert destinations and escalation

**Question.** Where do alerts go, who is on call, and who is escalated to?

**Facts.**

- Alertmanager routes alerts to two receivers:
  - `security-on-call`: areas security, tenant-isolation and privileged-access;
  - `platform-on-call`: everything else.
- Neither receiver has a destination, so **no alert reaches anyone**.
- Alerting is not operational, and it will not be described as operational until a notification has actually
  been delivered and acknowledged in a test.

**Needed from you:**

1. A destination for each receiver (for example a paging service, chat channel or email list) and how its
   credential is held. It must be a secret outside the repository.
2. The person or role on call for each, and their hours.
3. Who is escalated to, and after how long without acknowledgement.

**No recommendation:** the author does not know your on-call arrangements. Once you name them, the author will
configure them and run a delivery test, which is the only evidence that alerting works.

## B-3 Retention periods D-2 and D-3

**Question.** Are 30 days for dead-letter payloads (D-2) and 400 days for metadata (D-3) confirmed by legal or
compliance advice?

**Facts.**

- Both are your decisions of 9 December, and both are implemented. Triggers refuse any earlier deletion.
- The author's assessment is not legal advice ([F02_SLICE_B_DESIGN.md](F02_SLICE_B_DESIGN.md), section 6):
  - PCI DSS requires at least 12 months of audit-log history, which 400 days exceeds.
  - Dead letters hold audit events, which by design carry no card data.
  - Payloads carry user ids and display names.
- Not known to the author: contractual terms with issuers or schemes, national retention or erasure rules that
  apply to you, and whether a regulator expects dead-letter metadata to count as audit records.
- The audit trail's own retention is separate, and not decided by D-2 or D-3.

| Option                                  | Effect                                                |
| --------------------------------------- | ----------------------------------------------------- |
| Confirm D-2 and D-3 after advice        | PR-7 closes                                           |
| Change them on advice                   | A migration changes the two intervals and their tests |
| Keep them for development; decide later | Production stays blocked (PR-7)                       |

**No recommendation on the periods.** This needs advice from someone who knows your legal and contractual
obligations.

## B-4 The ninth-pass design document

**Question.** May the document "ATLAS F-02 – ninth-pass design validation" (9 December 2026) be added to the
repository?

**Facts.** It is the only place where T1–T12, K1–K13, B1–B24, O-1 to O-3 and R-01 to R-12 are defined, and the
only definition of what break-glass retirement removes. SECURITY_MODEL states that a gate can pass only when its
definitions are in the repository. Until then, AM-06 (in part), AM-07, AM-09, AM-16, AM-17, AM-18 and AM-22 cannot
be assessed, and B2.3 and B2.5 cannot be built without inventing definitions.

| Option                               | Effect                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------- |
| Add it as it is                      | Unblocks the gates and B2.3/B2.5. It becomes public while the repository is public (C9) |
| Add only the definitions it contains | Same, with less text; you or the author extract them and you confirm the extract        |
| Keep it outside                      | Those gates and B2.3/B2.5 stay blocked                                                  |

**Recommendation: add the definitions,** after C9 is settled if you do not want them public.

## D-B2-1 and D-B2-2, raised by the B2 plan

- **D-B2-1 (offboarding).** Accept ADR-041 (still _Proposed_), and change the offboarding request into a two-person
  decision record as ADR-041 already anticipates ([F02_B2_PLAN.md](F02_B2_PLAN.md), B2.4). Should cancellation
  during the grace period stay single-person? The author recommends yes, because it only restores the earlier
  status.
- **D-B2-2 (retirement scope).** What break-glass retirement removes or ends. Comes from B-4, or from you if the
  document does not say.

## C7 Residual-risk target dates

You approved the residual risks for individual assessment. The target dates in
[F02_OWNER_APPROVAL.md](F02_OWNER_APPROVAL.md), section H, are the author's proposals. Please confirm or change
each, and name an owner if it should not be you:

| Ref       | Risk (short)                                                   | Severity   | Proposed date | Depends on                     |
| --------- | -------------------------------------------------------------- | ---------- | ------------- | ------------------------------ |
| R-1a–R-1d | VK-4 residuals (O3 operator not-before, O4 alerts and runbook) | Low–Medium | 31 Jan 2027   | B-2 for the O4 alerts; D-18    |
| R-2       | identity-platform-service holds `manage-users`                 | High       | 28 Feb 2027   | —                              |
| R-3       | Migrator can bypass RLS and audit guards                       | Medium     | 28 Feb 2027   | A production deployment design |
| R-4       | Broker administrator credential (D-19)                         | Medium     | 28 Feb 2027   | A production deployment design |
| R-5       | custody-service holds both logins (D-20)                       | Low        | At B2 review  | —                              |
| R-6       | Platform process reaches its schema platform-wide              | Medium     | 31 Jan 2027   | B-2                            |
| R-7       | A service can declare any issuer it knows (ADR-034)            | Medium     | 31 Mar 2027   | Architectural work             |
| R-8       | Shared-member inference (ADR-043)                              | Low        | 28 Feb 2027   | —                              |
| R-9       | No notification reaches a person                               | High       | 31 Jan 2027   | **B-2**                        |
| R-10      | Compromised custody-service can assert any identity            | Medium     | At B2 review  | —                              |
| R-11      | Repository public                                              | Low        | 31 Jan 2027   | C9                             |

Dates that depend on a decision above cannot be met until that decision is made.

## Other open decisions, for completeness

- **C9:** repository visibility. Held: Actions minutes near the private quota; secret scanning would be lost.
- **Production RabbitMQ image:** D-12 approved 4.4.1 for development and test only.
- **D-18:** production Valkey configuration.
- **Pushes:** the commits after `54886cb` are local until you authorise a push.
