# Dead letters: tenant-isolation finding and ADR-039 milestone

Written for: the owner, who decides whether and how to authorise this work.

**Date:** 16 December 2026. **Finding:** dead letters have **no tenant isolation**. Under the owner's
direction, missing isolation must be remediated before F-02 closes, so **this blocks the closure of F-02**.
Nothing in this document is implemented.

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
