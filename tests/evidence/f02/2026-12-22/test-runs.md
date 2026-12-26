# Test runs, 22 December 2026

Author's runs on the isolated stack (Compose project separate from the shared one), commit 45b7976.

## Integration, full run

passed 287, failed 0, skipped 30, total 317

- tests/integration/audit-integrity.test.ts: passed 7
- tests/integration/broker-restart.test.ts: skipped 1
- tests/integration/database-security.test.ts: passed 35
- tests/integration/database-tenant-isolation.test.ts: passed 58
- tests/integration/dead-letter-custody.test.ts: passed 29
- tests/integration/gateway-audit-defects.test.ts: skipped 3
- tests/integration/gateway-session-revocation.test.ts: skipped 26
- tests/integration/gateway-sessions.test.ts: passed 11
- tests/integration/identity-escalation.test.ts: passed 7
- tests/integration/identity-tenant-isolation.test.ts: passed 17
- tests/integration/idp-event-cursor.test.ts: passed 2
- tests/integration/invitations.test.ts: passed 16
- tests/integration/issuer-role-ceiling.test.ts: passed 43
- tests/integration/messaging-migration.test.ts: passed 7
- tests/integration/messaging-resilience.test.ts: passed 4
- tests/integration/migration-verification.test.ts: passed 5
- tests/integration/offboarding-isolation.test.ts: passed 9
- tests/integration/outbox-ordering.test.ts: passed 7
- tests/integration/outbox-resilience.test.ts: passed 2
- tests/integration/postgres.test.ts: passed 6
- tests/integration/rabbitmq.test.ts: passed 5
- tests/integration/rate-limit-store.test.ts: passed 1
- tests/integration/service-readiness.test.ts: passed 2
- tests/integration/synthetic-data.test.ts: passed 6
- tests/integration/valkey-outbox.test.ts: passed 5
- tests/integration/valkey.test.ts: passed 3

## VK-4 and VK-1/VK-2, dedicated disposable Valkey

passed 29, failed 0, skipped 0, total 29

- tests/integration/gateway-audit-defects.test.ts: passed 3
- tests/integration/gateway-session-revocation.test.ts: passed 26

## Broker restart (run separately, `ATLAS_BROKER_RESTART_TEST=1`)

passed 1, failed 0. It restarted only the isolated broker (`docker compose ps -q rabbitmq` resolved to the
isolated project's container). It is the one test the full run skips outside CI.

Together, the three runs above cover all 317 integration tests: 317 passed, none skipped.

## Other checks

| Check                                                 | Result                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------ |
| `pnpm format:check`, `pnpm lint`, `pnpm typecheck`    | Pass                                                                     |
| `pnpm test` (unit)                                    | 421 of 421 (43 files)                                                    |
| `pnpm build`; `pnpm test:smoke`                       | Pass; 21 of 21                                                           |
| Contract JSON Schema export                           | Pass, no tracked file changed                                            |
| `node scripts/audit-gate.mjs`                         | Pass (vite 8.3.8 already on this branch)                                 |
| `db:provision`, `db:migrate`, `db:status`             | Pass; "single-person dead-letter replay: listed (ATLAS_ENV=development)" |
| `db:rollback --owner issuer`, then `db:migrate`       | Pass                                                                     |
| promtool: `check config`, `check rules`, `test rules` | Pass (6 rules)                                                           |
| `docker compose config -q`                            | Valid                                                                    |
| `messaging-topology preflight` (isolated broker)      | Ready; 0 legacy dead letters ([preflight.json](preflight.json))          |
| gitleaks 8.28.0, `git` mode, all refs (88 commits)    | No leaks found                                                           |
| Weakening tests                                       | 10 of 10 detected ([mutations.txt](mutations.txt))                       |

**Not run locally:** the full-stack system tests and browser journeys (CI jobs "Full stack" and "Portal E2E").
Their Compose ports clash with the owner's running stack, which was not stopped. They run on GitHub once the
commits are pushed. The CI jobs `session-revocation` and `monitoring-rules` are new and have never run on
GitHub.
