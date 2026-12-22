# F-02 independent review package

Written for: the independent reviewer, who did not write this change.

**Status: the independent review has not taken place.** Everything here comes from the author of the
change. Please treat the author's tests and statements as claims to check. The owner asked for independent
security verification before F-02 is recommended for closure. Nothing the author, or an assistant working
for the author, has done counts as that verification.

Updated 21 December 2026 for `security/f02-tenant-isolation` at `23fae32` and the document commits after it.

## Update, 22 December 2026 (later): pushed, PR #38 merged, slice B B1 added

The six commits listed in the next section were pushed on the owner's authorisation (C1). The remote branch is at `a33c2f8`, and
CI run `50938153006` passed all 8 jobs. PR #38 is merged into `main` (`b7baa4a`). Slice B increment B1 follows
in local commits, **not yet pushed**. Please also review:

- the migration `ops/20261222090000_custody-two-person-approval.sql`: the binding of decisions to the digest
  (foreign key and `CHECK`), the trigger transition graph, the revalidation in `lock_approved_request` and
  the execute functions, and the retention triggers. Can an executor, a superuser short of disabling
  triggers, or the custody logins skip a step?
- `services/custody-service/src/requests.ts`: whether the identity and `auth_time` passed to the database
  can be trusted (residual R-01 in the design), and whether the refusals that are audited are the right ones;
- the narrowing of AM-04 (canonical form for strings only), which needs your acceptance;
- `infrastructure/monitoring/`: whether the alert rules match the metrics. The receivers have no destination
  yet (owner decision B-2).

## Update, 22 December 2026

Since `84a11b6` (the last pushed commit), six commits have been added, five of them with code. **They have
not been pushed yet.** Until the owner authorises a push, the remote branch and pull request #37 do not
include them. Review the branch only after it shows these commits:

| Commit    | Content                                                                                                                                                                                                                                                                    | Please                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `203f485` | Work recovered from `main`'s uncommitted working tree: the VK-4 sign-out correction (gateway, Lua, portal, CI job), the D-12 RabbitMQ 4.4.1 pin and its evidence, VK-1/VK-2 evidence. See `docs/security/recovery/F02_RECOVERY_MANIFEST.md` for how each change was chosen | Review in full, against the 14 December findings (below)        |
| `03bdc37` | ADR-039 deviations 1, 2 and 6: NOLOGIN `atlas_ops_definer` owns the custody functions; single-person replay refused (`DL403`) unless the environment is explicitly non-production; replay limit counted per lineage in the database; reason refuses control characters     | Review in full                                                  |
| `3573568` | Deviation 4: read-only `messaging-topology preflight` and `F02_LEGACY_DLQ_CUTOVER.md`                                                                                                                                                                                      | Review the difference                                           |
| `0ad716a` | Monitoring foundations: `atlas_platform_scope_declared_total`, six Prometheus alert rules with promtool tests. No Alertmanager                                                                                                                                             | Review that the rules match the metrics and the routine reasons |
| `45b7976` | identity-platform-service: event cursor safe with several replicas (`SKIP LOCKED`, monotonic); failed sign-in events read in pages so a burst is not lost                                                                                                                  | Review in full                                                  |
| Next      | Documents only: ADR-039 deviation resolutions, ADR-043 correction, register, this package, `F02_OWNER_APPROVAL.md`                                                                                                                                                         | Confirm no code change                                          |

### The 14 December review of VK-4 and D-12

An earlier independent review exists. Its findings are recorded, as the owner relayed them, in
[reviews/2026-12-14-VK4-D12-INDEPENDENT-REVIEW-FINDINGS.md](reviews/2026-12-14-VK4-D12-INDEPENDENT-REVIEW-FINDINGS.md).
It covered only VK-4 and D-12, as they stood on 14 December, in `main`'s working tree. It did not cover the
remediation that followed, or any F-02 commit. Its findings stand as stated and are not re-graded here.

| Finding | Subject (summary; the record holds the wording)                 | Author's response                                                                                                                                                                   | Evidence                                                                                                                            | Needs                                                 |
| ------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| A1      | Pending-revocation capacity edge case                           | Bound `SESSION_PENDING_REVOCATION_MAX`; on overflow, refuse sessions issued before the cutoff until it expires                                                                      | `gateway-session-revocation.test.ts` (capacity reached; unqueued id; recovery; restart residual documented); two mutations detected | Independent verification                              |
| A2      | Cross-instance failure policy                                   | Not closed by code. Residual exposures (a) to (d) documented in `VK4_REMEDIATION_REVIEW.md`                                                                                         | —                                                                                                                                   | Owner: D-17                                           |
| A3      | Durability and configuration                                    | Edge cases tested against real Valkey. Durability after a crash not established                                                                                                     | 29 of 29 tests on a disposable Valkey, none skipped (22 December)                                                                   | Owner: D-18 (production); independent verification    |
| A4      | CI coverage                                                     | CI job `session-revocation` starts a disposable Valkey and fails if any test was skipped                                                                                            | `.github/workflows/ci.yml`                                                                                                          | **Has never run on GitHub**: needs an authorised push |
| A5      | Severity and register                                           | The reviewer recommended Medium provisionally; distinct identifier D-16 proposed for the D-11 collision; register separates defect, residuals and tests                             | —                                                                                                                                   | Owner: D-11 (proposed identifier D-16)                |
| B1      | RabbitMQ `rabbit_fifo_dlx_sup` restart-intensity event on 4.4.1 | Analysed 14 December (`F02_S0_RABBITMQ_DIGEST.md` section 8): the mechanism is in code identical in 4.4.0 and 4.4.1, so not attributable to 4.4.1; the healthcheck cannot detect it | Not seen in the isolated 4.4.1 broker log on 22 December (5 starts, including the broker-restart test)                              | Independent verification; AM-17 runs check the log    |

### Trust boundaries

```mermaid
flowchart LR
  subgraph Issuer side
    IU[Issuer user] --> GW
  end
  subgraph Platform side
    PU[Platform user, MFA] --> GW
  end
  GW[api-gateway<br/>sessions in Valkey] -->|service token| IS[issuer / identity / audit-service<br/>tenant login, RLS]
  GW -->|platform routes only| PS[*-platform-service<br/>platform login, recorded scope]
  GW -->|platform routes only| CS[custody-service<br/>both ops logins]
  IS --> PG[(PostgreSQL<br/>forced RLS)]
  PS --> PG
  CS --> PG
  IS -->|own broker user, user-id checked| MQ[(RabbitMQ 4.4.1)]
  PS --> MQ
  MQ -->|dead-letter queues, custody only| CS
  PS -->|realm-management| KC[Keycloak]
  OP[Operator: broker admin, migrator] -.->|outside the services| MQ
  OP -.-> PG
```

The boundaries to test are: the issuer side and the platform side at the gateway; one issuer against
another in PostgreSQL; tenant process and platform process (D-9); one service's broker user against
another's; and the operator credentials, which no service holds.

### Threats in scope

Covered: a malicious issuer user, and a compromised tenant-facing service process, attempting to read or
change another issuer's data, to obtain platform scope, to impersonate another service on the broker, or to
read or replay dead letters. An issuer learning whether an email address has an account (D-15). A
signed-out session that stays usable (VK-4).

Not covered: a compromised platform process acting inside its own recorded scope (accepted by ADR-042, now
alerted on); a compromised operator or migration job; a compromised Keycloak; a service that declares an
issuer it knows the id of (ADR-034, tracked separately); production configuration, which does not exist.

### Further questions

7. Can `atlas_ops_definer`, or a caller of its functions, reach anything outside `ops`? Can an
   environment that is not explicitly development, test or simulation end up with `single-person` listed?
8. Does the lineage count (subscription and payload digest) hold when two requests for the same lineage
   run concurrently, or when a release's outcome is unknown?
9. Does the VK-4 overflow guard fail closed in every path, including gateway restart?
10. Can several identity-platform-service replicas lose or duplicate a failed sign-in audit event?

### Reproducing the author's checks

```bash
pnpm install --frozen-lockfile --offline
pnpm typecheck && pnpm lint && pnpm test
# Isolated infrastructure: set COMPOSE_PROJECT_NAME and other ports if another stack is running
docker compose up -d postgres valkey rabbitmq && pnpm db:provision && pnpm db:migrate
pnpm exec vitest run --project integration
# VK-4: a disposable Valkey, as in the CI job session-revocation
ATLAS_DEFECT_VALKEY_URL=redis://:<password>@127.0.0.1:16399/0 pnpm exec vitest run --project integration \
  tests/integration/gateway-session-revocation.test.ts tests/integration/gateway-audit-defects.test.ts
docker run --rm -v "$PWD/infrastructure/monitoring/prometheus:/p:ro" --entrypoint promtool prom/prometheus \
  test rules /p/rules/atlas-isolation.test.yml
```

The author's results for these on 22 December are in [F02_OWNER_APPROVAL.md](F02_OWNER_APPROVAL.md),
section D. They are claims to check.

### Findings template

Add one row per finding in your own document:

| ID  | Severity (Critical/High/Medium/Low/Info) | Component | Commit | Description | Reproduction | Recommendation |
| --- | ---------------------------------------- | --------- | ------ | ----------- | ------------ | -------------- |

Verdict per part: database isolation; D-9 (three splits); D-15 with F-08; dead-letter custody with the
22 December hardening; VK-4 remediation; monitoring foundations. For each: pass, pass with findings, or fail.

### Remediation tracking

The developer adds one row per finding, and the reviewer confirms each fix:

| Finding | Fix commit | Test that would have caught it | Reviewer confirmed (name, date) |
| ------- | ---------- | ------------------------------ | ------------------------------- |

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
