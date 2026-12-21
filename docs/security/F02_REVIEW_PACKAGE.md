# F-02 independent review package

Written for: the independent reviewer, who did not write this change.

**Status: the independent review has not taken place.** Everything here comes from the author of the
change. Please treat the author's tests and statements as claims to check. The owner asked for independent
security verification before F-02 is recommended for closure. Nothing the author, or an assistant working
for the author, has done counts as that verification.

Updated 21 December 2026 for `security/f02-tenant-isolation` at `23fae32` and the document commits after it.

## What to review

The branch is pushed. Draft pull request #37 shows it against `main`; it must not be merged until the owner
authorises it.

| Commit    | Content                                                                                              | Please                                             |
| --------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `8a1a997` | Database tenant isolation, the platform login, the first versions of D-9 and D-15                    | Review in full                                     |
| `8a541c0` | issuer-platform-service; invitations processed in the background (owner decisions of 15 December)    | Review the difference                              |
| `8979c24` | Merge with F-08 (#34): issuer administrators counted without disclosing invitations (D-15)           | Review the conflict resolution in identity-service |
| `5f1b37e` | identity- and audit-service split: no process that answers issuer requests holds a platform login    | Review in full                                     |
| `5961b37` | ADR-039 slice A: broker user per service, authenticated senders, dead-letter custody, audited replay | Review in full                                     |
| `23fae32` | Fix to `5961b37`: challenge-engine's Valkey connection; test of every service's connections          | Review the difference                              |
| Others    | Merges of `main` (#35, #32, #33, #34) and of the vite fix (#38, not yet on `main`); documents        | Confirm there is no other code change              |

```bash
git fetch origin main security/f02-tenant-isolation
git diff origin/main...origin/security/f02-tenant-isolation --stat   # everything that would be merged
git show --stat 5f1b37e 5961b37
```

A verdict on an earlier commit alone does not cover the code that would be merged.

To run the checks, follow `.github/workflows/ci.yml`; a machine with Docker and Node 24 is enough. GitHub
Actions runs all six jobs on every push to the branch.

## Files

| Asked for                              | Where                                                                                                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Completion report                      | [F02_COMPLETION_REPORT.md](F02_COMPLETION_REPORT.md)                                                                                                                                                                                                         |
| Decisions                              | [DECISIONS.md](../decisions/DECISIONS.md): ADR-042, ADR-043, ADR-039 "Slice A" with its deviations, the ADR-038 amendment, ADR-036                                                                                                                           |
| Assessment, dead-letter finding        | [F02_TI_ASSESSMENT.md](F02_TI_ASSESSMENT.md), [F02_DEAD_LETTER_CUSTODY.md](F02_DEAD_LETTER_CUSTODY.md)                                                                                                                                                       |
| Security model, RLS coverage, register | [SECURITY_MODEL.md](SECURITY_MODEL.md), "Privileged-access register (D-9)": P1 to P11                                                                                                                                                                        |
| Migrations                             | `database/migrations/*/202612140*` to `202612171*`; the `ops` schema is new                                                                                                                                                                                  |
| Platform logins and processes          | `packages/contracts/src/services.ts`, `packages/service-kit/src/config.ts`, `database/src/roles.ts`, `services/*-platform-service/`                                                                                                                          |
| Gateway routing                        | `services/api-gateway/src/upstream-service.ts`                                                                                                                                                                                                               |
| Broker                                 | `infrastructure/docker/rabbitmq/` (users, topology, healthcheck), `packages/service-kit/src/messaging.ts`                                                                                                                                                    |
| Custody                                | `services/custody-service/`, `database/migrations/ops/20261217091000_dead-letter-custody.sql`                                                                                                                                                                |
| Adversarial tests                      | `tests/integration/`: `database-tenant-isolation`, `dead-letter-custody`, `identity-*`, `invitations`, `issuer-role-ceiling`, `offboarding-isolation`, `database-security`; `platform-scope.test.ts`, `topology.test.ts`, `scripts/compose-secrets.test.mjs` |
| Test evidence                          | [tests/evidence/f02/](../../tests/evidence/f02/README.md), with the weakening tests of both rounds                                                                                                                                                           |

## Questions worth most of the time

1. Can code in issuer-, identity- or audit-service get or use a platform login by a route the tests do not
   cover? Consider the network, the identity provider, the gateway, principal resolution and the
   `append_platform_denial` functions.
2. identity-platform-service now resolves every principal and holds the identity provider's administration
   role. Is its exposure acceptable, and does `upstream-service.ts` list completely what each process serves?
3. Can a tenant context read or change another issuer's row in any table, including `ops`? Consider views,
   foreign keys, error messages and every `SECURITY DEFINER` function, especially those in `ops`, which are
   bound only by forced RLS.
4. Can one service publish an event that a consumer accepts as another's, or read or replay dead letters?
   Consider `user-id`, `x-atlas-producer`, the transfer and replay exchanges, and the broker administrator.
5. Can an issuer tell a new account from an existing one by any sequence of calls, now that F-08 counts
   administrators? Consider roles, withdrawal, the status route, repeated invitations and the audit trail.
6. Are slice A's seven deviations from the approved ADR-039 design acceptable for closing F-02, given that
   one person can replay (two-person approval is slice B)?

## Recording the result

Please record your name, the date, the commits reviewed, findings with severity, and a verdict per part:
database isolation, D-9 (all three splits), D-15 with F-08, and dead-letter custody. Add them as a new
document; do not edit this one or the reviewed commits.
