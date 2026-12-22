# Legacy (version-1) queue drain and cutover for F-02

Written for: the operator who first deploys the F-02 consumers onto a broker that ran an earlier
ATLAS release, and the reviewer of ADR-039 slice A deviation 4.

**Status (21 December 2026).** No ATLAS release has ever been deployed to production; Stage 1A holds
only synthetic data (ADR-033). The brokers this applies to today are developer and CI brokers. The
procedure must still be followed exactly the first time a broker that ran a pre-F-02 release is
switched, and it is the procedure for any future deployment. It has been exercised only against the
isolated F-02 test broker (`preflight`, read-only); it has **not** been run against the shared
development broker or any real broker.

## Why it is needed

Before F-02, a version-2 consumer drained the version-1 queues (`<base>`, `<base>.retry.<n>`) itself
(ADR-038). In ADR-039 slice A every service has its own broker user, and those users may not touch
version-1 queues. A slice A consumer therefore **does not drain them**. Anything left there would wait
unprocessed, and dead letters left in `<base>.dlq` would never reach custody.

## Facts the procedure relies on

| Fact                                                                                                                                                     | Where                                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Every move is copy-with-publisher-confirm, then acknowledge at the source: interrupted, a message may be copied twice, never lost                        | `moveMessages`, `packages/service-kit/src/messaging-migration.ts` |
| `retire` refuses while a version-1 main or delay queue holds a message or has a consumer, re-checks after unbinding, and deletes only empty queues       | `retireLegacyQueues`                                              |
| Version-1 dead letters are moved into `<base>.v2.dlq` with `x-atlas-dead-lettered-from`, then custody takes them in                                      | `retireLegacyQueues`, `services/custody-service/src/ingest.ts`    |
| Custody holds them as `unverified`: the operator's broker user moved them, not their producer. They are kept and listed, **never replayable** in slice A | `ops.ingest_dead_letter`; ADR-039 slice A                         |
| Custody recognises a message delivered twice (same subscription, bytes and replay count) and stores it once                                              | `ops.dead_letter` constraint `dead_letter_once`                   |
| Consumers are idempotent by event id (ADR-037), so a duplicate from an interrupted move is absorbed                                                      | ADR-037                                                           |

## Procedure

All commands use `pnpm --filter @atlas/service-kit messaging-topology` with `RABBITMQ_URL` set to a
**broker administrator** of the target broker. No service's own broker user can run them. Keep the
output of every step: it is the audit evidence.

1. **Inventory (read-only).** `preflight > before.json`. Record, per subscription, every version-1
   queue with its message and consumer counts, and `legacyDeadLetters`. Also record custody's
   `GET /v1/dead-letters/summary` (platform permission `platform.dead-letters.read`).
2. **Drain with the previous release.** If `consumersMaySwitch` is `false`, keep (or start) the
   previous release's consumers until every version-1 main and delay queue is empty. Delay queues
   expire into `<base>` by themselves (at most the longest retry delay). Repeat `preflight` until
   `consumersMaySwitch` is `true`, then stop the previous release's consumers and run `preflight`
   once more: it must still be `true` with no version-1 consumer. **Do not deploy the F-02 consumers
   before this.** Do not purge anything.
3. **Switch consumers.** Deploy the F-02 services. New events go only to version-2 queues.
4. **Retire the legacy queues.** `retire`. It refuses (exit 1) rather than deletes anything that holds
   a message; read the reason and go back to step 2. On success it reports `deadLettersMoved`.
5. **Reconcile.** `preflight --require-retired > after.json` must exit 0. In custody's summary, the
   count of `unverified` dead letters must have grown by `legacyDeadLetters` from step 1 (more only if
   other unverified messages arrived meanwhile: compare `GET /v1/dead-letters?owner=platform`
   entries whose stored headers carry `x-atlas-dead-lettered-from: <base>.dlq`). A shortfall means a
   message is still on a queue: nothing is deleted while it holds messages, so run `retire` again.
6. **Record.** Keep `before.json`, `after.json`, the `retire` output and both summaries with the
   change record. Custody's own audit trail records every summary and list call.

## Failed messages and rollback

- **A move or retire step fails** (broker restart, lost connection): run it again. Interrupted moves
  can duplicate, not lose; custody and consumers absorb duplicates.
- **Roll back before step 4:** redeploy the previous release. Its consumers drain version 1 again, and
  `rollback` moves version-2 messages back into `<base>`. After step 4 the version-1 queues are gone;
  a rollback re-creates them through `rollback`, which moves every version-2 message into `<base>`.
- **Legacy dead letters** stay in custody either way. Replaying one needs a verified producer, so it
  waits for ADR-039 slice B (or an owner-approved, reviewed one-off procedure). This is a conscious
  trade-off: an operator cannot inject events by moving messages, at the price that pre-F-02 dead
  letters cannot be replayed through slice A.

## Automated checks

- `cutoverReadiness` and the `preflight` command (exit code 1 when not ready), unit-tested in
  `packages/service-kit/src/cutover-readiness.test.ts`.
- `retire`, `rollback` and the move semantics: `tests/integration/messaging-migration.test.ts`.
- Ingest of unattributable messages as `unverified`, and duplicates stored once:
  `tests/integration/dead-letter-custody.test.ts`.
