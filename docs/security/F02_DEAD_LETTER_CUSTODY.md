# Dead letters: tenant-isolation finding and ADR-039 milestone

Written for: the owner, who decides whether and how to authorise this work.

**Date:** 16 December 2026. **Finding:** dead letters had **no tenant isolation**. Under the owner's
direction, missing isolation must be remediated before F-02 closes, so this blocked the closure of F-02.

## Status (17 December 2026): slice A implemented

_Implemented, Tested; not Independently verified._ The owner authorised slice A on 16 December 2026. It is
commit `5961b37` on `security/f02-tenant-isolation`, tested on RabbitMQ 4.4.1 (pinned by digest) in an
isolated stack; no shared infrastructure was touched. Each step's "done when", and what shows it:

| Step | Done when                                                         | Result                                                                                                                                                       |
| ---- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1   | Every other service is refused on the dead-letter queue           | Passed: consume, get and purge refused for all six other service users; also topology changes, the default and dead-letter exchanges, and a forged `user-id` |
| A2   | Tenant A cannot reach B's or platform rows, in any state          | Passed: no table privilege for either login; functions refuse another issuer's context, a two-issuer context and platform scope for issuer rows              |
| A3   | A crash at each step loses nothing                                | Passed: unacknowledged until committed; a failed store and a process stop leave the message on the queue; a redelivery is stored once                        |
| A4   | Replay without permission refused; audit event in the right chain | Passed: 403 without `platform.dead-letters.replay`; the replay event lands in the owner's chain, with operator and reason; all-or-nothing across owners      |

Tests: `tests/integration/dead-letter-custody.test.ts` (24), plus the catalogue, credential and topology
tests. Weakening tests: 9 of 10 mutations were detected; the tenth is equivalent (see
`tests/evidence/f02/dead-letter-mutations.txt`). Deviations from the approved design that need the owner's
decision are listed in DECISIONS.md, ADR-039 "Slice A"; the most important is that one person can replay
(two-person approval is slice B), so slice A is not fit for production.

_Update (22 December 2026)._ The database now enforces this: single-person replay is refused (`DL403`)
unless the environment is explicitly development, test or simulation (`ops.allowed_approval_mode`). The
functions are owned by NOLOGIN `atlas_ops_definer`, and the limit of 3 replays is counted per lineage in the
database (commit `03bdc37`). Present state of every deviation: DECISIONS.md, ADR-039, "Resolution of the
deviations (22 December 2026)".

The finding below is kept as it was written.

A dead letter is an event that a consumer could not process after its retries. Today the only such queue is
`audit-service.activity-recorded.v2.dlq` in RabbitMQ. It can hold audit events of every issuer.

## What was checked

Read from the code and configuration at `8a1a997`; the later commits on this branch do not change it except
where stated.

| Question                 | Answer        | Evidence                                                                                                                                                                                                           |
| ------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tenant ownership         | **Partly**    | The issuer is named only inside the event (`tenantid`). The queue holds all issuers together, and nothing checks or enforces the value                                                                             |
| Row-level security       | **No**        | The messages are in RabbitMQ, not PostgreSQL                                                                                                                                                                       |
| Restricted access        | **No**        | One shared broker account with administrator rights. Every service in Compose receives it except issuer-service (removed with the D-9 split), so any other compromised service can read, change or empty the queue |
| Authorised replay        | **No**        | `messaging-topology replay` needs only the broker address. It asks for no approval and identifies no person                                                                                                        |
| Audit of access, replay  | **No**        | A dead-lettering is logged and counted. Reading, replaying or purging leaves no audit record                                                                                                                       |
| Reachable by an issuer   | No path found | No API reads the queue, and no issuer has broker access                                                                                                                                                            |
| Events set aside earlier | Yes, isolated | Events the relay could not publish stay in the outbox tables, which have row-level security                                                                                                                        |

**Why this counts as missing.** F-02 requires protection enforced at the data store. No issuer can reach the
queue through the product, but nothing at the broker would stop one issuer's events from being read or
replayed together with another's by anyone holding the shared account.

## Milestone M-039: dead-letter custody

The design is approved (ADR-039); its 22 acceptance gates are in
[SECURITY_MODEL](SECURITY_MODEL.md#f-02-implementation-acceptance-matrix) and its activities, F02-S0 to
F02-S7, in the ROADMAP. It is tracked here as its own milestone, separate from database tenant isolation.

**Slice A: isolation. Needed before F-02 closes.** The smallest part that removes the finding:

| Step | Work                                                                                                                                             | Activity              | Done when                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| A1   | A broker user per service with least-privilege rights; no administrator account in any service. Only a custody identity may read dead letters    | F02-S4 (part)         | Tests show every other service is refused on the dead-letter queue                                                |
| A2   | A PostgreSQL custody table: tenant column taken from the event, row-level security, no direct access for services                                | F02-S1, F02-S2 (part) | Tenant A cannot read, change or delete tenant B's or platform rows, in any state; catalogue test covers the table |
| A3   | Ingest from the queue into custody; the queue is emptied only after the row is committed                                                         | F02-S5 (part)         | A crash at each step loses nothing                                                                                |
| A4   | Replay through a function only: one tenant at a time, by a named operator with a reason, recorded in the audit trail. The direct tool is retired | F02-S3, F02-S5 (part) | Replay without permission is refused; each replay has an audit event in the right chain                           |

**Slice B: the rest of ADR-039.** Two-person approval, request digests, hardware-key sign-in, discard,
retention, the offboarding decision and break-glass retirement. The owner can schedule it independently of
F-02; until it is done, replay in slice A has single-person authorisation and must not be used in
production.

## Decisions needed from the owner

1. **Authorise slice A**, or state that F-02 may close without it. The ROADMAP requires separate
   authorisation for each activity, so it has not been started.
2. **Approve the RabbitMQ 4.4.1 image for this branch.** The approved digest is in the main working tree, not
   here; slice A's broker tests should run on it.
3. **Set the approval freshness limit** (slice B only): how recently an approver must have signed in.

**Until then.** The local stack holds synthetic data only. Do not deploy a shared broker with the single
account.
