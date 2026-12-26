# Roadmap

Each stage ends with a review; the next stage starts only after the project owner approves it. Stage
identifiers are referenced by the portal's placeholders, the compliance matrix and other documents, so
changing them requires updating those references. Final stage structure approved at the Stage 0 final
review (ADR-022).

| Stage | Name                                                                  | Status                                                                                                    |
| ----- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 0     | Independent platform foundation                                       | **Approved** (final review 2026-11-08)                                                                    |
| 1A    | Platform security and issuer foundations                              | **Complete**: merged to `main` (PR #7, `04f57b2`); four findings remain open as Stage 1B entry conditions |
| 1B    | ACS protocol foundation and simulated Visa/Mastercard DS connectivity | Planned — **not started**                                                                                 |
| 2     | Fraud and decision engine                                             | Planned                                                                                                   |
| 3     | Challenge engine                                                      | Planned                                                                                                   |
| 4     | Compliance engine                                                     | Planned                                                                                                   |
| 5     | Reporting and analytics                                               | Planned                                                                                                   |
| 6     | Demonstration and performance testing                                 | Planned                                                                                                   |
| 7     | Migration, authorised scheme integration and certification            | Planned                                                                                                   |

Each stage is independent and has its own acceptance criteria. In particular, fraud/decisioning (2) and
challenge (3) are **not** part of Stage 1B.

## Stage 0 — Independent platform foundation

Monorepo; 13 service skeletons on a shared service kit; versioned contracts; Docker Compose
infrastructure (PostgreSQL, Valkey, RabbitMQ, Keycloak, Mailpit, Prometheus, Grafana); database migration
tooling; portal shell; security, testing and CI foundations; Codespaces configuration; documentation.
_No business logic._

## Stage 1A — Platform security and issuer foundations

Goal: no sensitive domain functionality is built until identity, isolation, least privilege and
auditability are in place and tested. Includes issuer administration and RBAC.

**Status: complete.** Stage 1A implementation and remediation are complete. PR #7 was merged into
`main` with merge commit `04f57b26b5db934c7402a484195f87d7c364395e`; all six CI jobs had passed on
its head (`e5a78d3`, run 44409816635). Merging did **not** resolve the outstanding findings:
F-02, F-04, F-08 and the shared RabbitMQ credentials remain open and are mandatory Stage 1B entry
conditions ("Stage 1B entry conditions" below). ADR-024 to ADR-038 remain _Proposed_. The owner
has approved the F-02 design for dead-letter custody, replay, discard and break-glass retirement
(ADR-039, _Accepted (design)_, 2026-12-09); it is not implemented, its 22 acceptance gates are open,
it does not cover `issuer.outbox`, `identity.outbox` or `identity.user_account`, and entry condition
1 stays open ("F-02 design status and proposed implementation sequence" below). **Stage 1B has not started.**

_Update 22 December 2026:_ the owner approved slice A as the F-02 dead-letter baseline (D-21). Slice B is
part of the same programme, and increment B1 (two-person replay and discard, retention) is implemented on
the F-02 branch. F-02 stays open until an independent review confirms its requirements. Stage 1B has not
started.

| #   | Deliverable                                                                                                                                                                                                                                                                           | Acceptance evidence                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | **Keycloak OIDC authentication in the portal**: authorisation code + PKCE; secure session handling (backend-for-frontend or secure cookies); sign-out; MFA for platform administrators                                                                                                | E2E sign-in and sign-out against Keycloak; no tokens in browser storage                                        |
| 2   | **Backend-enforced RBAC**: identity-service roles and granular permissions; every API route declares its required permission; deny by default; permission-driven portal navigation                                                                                                    | Unit tests per permission; API tests proving `403` without permission                                          |
| 3   | **Issuer administration and tenant isolation**: issuer-service tenant registry API (`/v1/tenants`), onboarding lifecycle, issuer configuration basics; tenant-scoped repository conventions; PostgreSQL row-level security as defence in depth                                        | Integration tests per tenant-scoped table                                                                      |
| 4   | **Tenant identity from verified claims only**: tenant context derived from validated token claims mapped by identity-service; client-supplied tenant IDs are never trusted and must match an authorised tenant                                                                        | Tests that tamper with path, query, body and header tenant IDs                                                 |
| 5   | **Cross-tenant access tests**: an automated suite in which a principal of tenant A receives `404` for every tenant B resource, across every tenant-scoped endpoint                                                                                                                    | Suite runs in CI; new endpoints must be added to it                                                            |
| 6   | **Per-service database credentials and restricted permissions**: a migrator role plus one role per service, limited to its own schema (see [DATA_MODEL.md](../architecture/DATA_MODEL.md#mandatory-gate-per-service-credentials-and-restricted-permissions--implemented-in-stage-1a)) | Integration tests proving each role is denied every other schema                                               |
| 7   | **Service-to-service authentication**: OAuth 2.0 client-credentials tokens (Keycloak locally) with a per-callee audience, validated by the service kit; per-route caller authorisation; mTLS design. Company PKI and token infrastructure integration is Stage 7                      | Tests rejecting missing, expired, wrong-audience and wrong-caller tokens                                       |
| 8   | **Audit foundations for sensitive configuration changes**: `configuration-changed` events written through a transactional outbox; append-only audit-service store with a per-tenant hash chain                                                                                        | Tests proving a change cannot commit without its audit event, and that audit rows cannot be updated or deleted |
| 9   | **RabbitMQ reconnection and resilience**: automatic reconnect and consumer resubscription, bounded publisher retry, retry with back-off via delay queues, poison-message handling, idempotent consumers                                                                               | Integration tests that restart RabbitMQ mid-flow and assert no loss and no duplicate side effects              |
| 10  | **End-to-end OpenTelemetry tracing verification**: local OTLP collector and trace backend in Compose; trace context propagated across HTTP and RabbitMQ; correlation ID recorded on spans                                                                                             | Automated test asserting one trace spans portal → gateway → service → event consumer                           |

Also in 1A: a Valkey-backed rate-limit store at the gateway.

### Stage 1A delivery status

| #   | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Evidence                                                                                                                        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Implemented: OIDC code + PKCE BFF, sessions, sign-out, TOTP for platform users                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `tests/system/authentication.test.ts`, browser journeys                                                                         |
| 2   | Implemented: permission catalogue, deny-by-default route policies, permission-driven portal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `access.test.ts`, `permissions.test.ts`, `navigation.test.ts`, `shell.spec.ts`                                                  |
| 3   | Implemented: issuer registry, lifecycle, versioned configuration, users. Tenant-isolation RLS on `issuer.tenant`, `issuer.tenant_configuration`, `identity.tenant_role_assignment` and `audit.audit_record`; `identity.role` has RLS only to keep system roles read-only (not a tenant boundary). **RLS does not yet cover all tenant-owned tables:** `issuer.outbox`, `identity.outbox` and `identity.user_account` held tenant-attributable data without tenant-isolation RLS in Stage 1A (F-02; RLS implemented and tested in the F-02 remediation, not independently verified) | `issuer-management.test.ts`, `database-security.test.ts`                                                                        |
| 4   | Implemented: tenant context from verified principals; tampering tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `tenant-isolation.test.ts`                                                                                                      |
| 5   | Implemented for every tenant-scoped endpoint (both directions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `tenant-isolation.test.ts`                                                                                                      |
| 6   | Implemented: migrator + per-service roles; append-only audit role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `database-security.test.ts`                                                                                                     |
| 7   | Implemented: client-credentials per callee, caller allow-lists; mTLS design documented                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `access.test.ts`, `service-security.test.ts`                                                                                    |
| 8   | Implemented, **with a substitution**: configuration changes emit `atlas.platform.activity-recorded.v1` (action `issuer.configuration.updated`, before/after values of allow-listed settings), not `configuration-changed.v1` (field names only, unused example contract) — ADR-028. Via transactional/Valkey outbox; hash-chained append-only store                                                                                                                                                                                                                                | `database-security.test.ts`, `audit.test.ts`                                                                                    |
| 9   | Implemented: resubscription, bounded publish retry, delayed retries, DLQ, unrouted-event retention, idempotent consumer; quorum delay queues and at-least-once dead-lettering (ADR-038). A real broker restart mid-flow loses nothing (10 of 10 consecutive local runs; passed in CI run 44400443275 on `a321ff8`)                                                                                                                                                                                                                                                                 | `messaging-resilience.test.ts` (forced connection loss), `broker-restart.test.ts` (real restart), `messaging-migration.test.ts` |
| 10  | Implemented: OTLP to Jaeger; HTTP, fetch, PostgreSQL and RabbitMQ propagation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `tracing.test.ts`                                                                                                               |
| —   | Valkey-backed rate limiting with fallback                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `rate-limit-store.test.ts`, `rate-limit.test.ts`                                                                                |

Not done in 1A (deliberately): BIN ranges (1B), authentication activity views (1B), external
anchoring of audit chain heads, session listing per user.

### Stage 1A security remediation (review findings)

| Item                                                    | Status                                                                                                                                             | Evidence                                                                        |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| F1 RLS context could be widened with `set_config()`     | Fixed: database-held, set-once context (ADR-034). Documented limit: does not contain a compromised service                                         | `database-security.test.ts`                                                     |
| F2 `is_synthetic` followed `ATLAS_ENV`                  | Fixed: always synthetic; database constraints; reserved email domains only (ADR-033)                                                               | `synthetic-data.test.ts`, `database-security.test.ts`                           |
| F3 permission scopes enforced only by the application   | Fixed: catalogue in the database, triggers, read-only system roles, migrator-side synchronisation (ADR-035)                                        | `database-security.test.ts`, `migrations.test.ts`                               |
| Gateway forwarded non-canonical paths (internal routes) | Fixed: canonical paths only, never `/internal/`                                                                                                    | `upstream-path.test.ts`, `service-security.test.ts`                             |
| Privilege escalation through platform administration    | Fixed: privilege ceiling, no self-change via invitations or held roles (ADR-036)                                                                   | `identity-escalation.test.ts`                                                   |
| Promotion to platform roles did not require MFA at IdP  | Fixed: TOTP enrolment required, sessions ended (ADR-030 amendment)                                                                                 | `identity-escalation.test.ts`, `account-lifecycle.test.ts`                      |
| Outbox reordered events after a broker outage           | Corrected in final remediation: insertion-order relay; poison set aside only when later rows publish; ordering documented as best effort (ADR-037) | `outbox-resilience.test.ts`, `outbox-ordering.test.ts`, `valkey-outbox.test.ts` |
| Session fixation / sign-out at the IdP                  | Hardened: previous session destroyed at sign-in; refresh token revoked at sign-out                                                                 | `gateway-sessions.test.ts` (fixation, added in final remediation), system tests |
| Remaining limitations                                   | Listed in [SECURITY_MODEL.md](../security/SECURITY_MODEL.md#known-limitations-after-stage-1a); Stage 1B not started                                | —                                                                               |

### Stage 1A final independent review (findings and status)

| Finding                                                                                  | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Evidence                                                              |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| F-01 Requirement 9 asks for a RabbitMQ restart mid-flow; only connection loss was tested | **Fixed (Option A, approved): quorum delay queues, at-least-once dead-lettering from delay and main queues, DLQ without delivery limit; versioned (`.v2`) queues with automatic drain of version 1, retirement and rollback tooling (ADR-038, MESSAGING.md).** The restart test reproduced the loss before the fix and passes after it: 10 of 10 consecutive local runs, and in CI run 44400443275 (`a321ff8`, all six jobs successful)                                            | `broker-restart.test.ts`, `messaging-migration.test.ts`               |
| F-02 RLS coverage overstated                                                             | Documentation corrected (per-table coverage in SECURITY_MODEL). Technical fix **open: Stage 1B entry condition**. Design for dead-letter custody, replay, discard and retirement approved by the owner (ADR-039, 2026-12-09); implementation and all 22 acceptance gates open (SECURITY_MODEL "F-02 implementation acceptance matrix"); `issuer.outbox`, `identity.outbox` and `identity.user_account`: RLS implemented and tested (ADR-042), independent verification outstanding | SECURITY_MODEL "Tenant isolation", DATA_MODEL                         |
| F-03 Gateway outbox item stranded after crash + container recreate                       | Open (before production); documented                                                                                                                                                                                                                                                                                                                                                                                                                                               | SECURITY_MODEL "Audit logging"                                        |
| F-04 One Valkey credential for every service                                             | Documented as a known limitation. Per-service Valkey ACL users: **open, Stage 1B entry condition**                                                                                                                                                                                                                                                                                                                                                                                 | SECURITY_MODEL                                                        |
| F-05 Proxy trust covers all private ranges                                               | Open (before production)                                                                                                                                                                                                                                                                                                                                                                                                                                                           | —                                                                     |
| F-06 Yarn/corepack and writable app files in runtime images                              | Open (before production)                                                                                                                                                                                                                                                                                                                                                                                                                                                           | —                                                                     |
| F-07 Audit gate accepted a missing/`null` `patched_versions`                             | Fixed: the gate requires pnpm's explicit no-fix evidence. The only exception it applied to (picomatch, GHSA-fc5q-39xc-vjpf) was **removed** in `a321ff8` after GitHub **withdrew** the advisory; this was a withdrawal, not a fix (no dependency or application code changed). No exception is in force; the audit reports 0 high, 0 critical and 2 moderate advisories (SECURITY_MODEL "Accepted dependency advisories")                                                          | `audit-gate.test.mjs`                                                 |
| F-08 No privilege ceiling for issuer roles (ADR-036)                                     | **Open: Stage 1B entry condition** (issuer-role privilege ceiling and last-issuer-administrator protection). Implementation and the revised ADR-036 are on branch `feat/f08-issuer-role-privilege-ceiling`, awaiting owner review; not accepted, not independently reviewed, and not closed                                                                                                                                                                                        | `issuer-role-ceiling.test.ts`, `identity-escalation.test.ts` (branch) |
| F-09 identity-service holds Keycloak `manage-users`                                      | Documented as a known limitation; narrower rights before production. On the F-02 branch the role moved to identity-platform-service, which answers no issuer request                                                                                                                                                                                                                                                                                                               | SECURITY_MODEL                                                        |
| F-10 Requirement 8 event substitution                                                    | Documented (row 8 above, ADR-028)                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                     |
| F-11 ADR-024 … ADR-038 still _Proposed_                                                  | Awaiting formal approver acceptance. The index and status header now list all fifteen (ADR-038 was missing); none is marked accepted                                                                                                                                                                                                                                                                                                                                               | —                                                                     |
| F-12 Malformed cookie encoding returns 500                                               | Fixed: cookie parsing never throws; malformed values are ignored, a malformed session cookie is cleared and never looked up                                                                                                                                                                                                                                                                                                                                                        | `sessions.test.ts`, `gateway.test.ts`, `gateway-sessions.test.ts`     |
| L-2 Rate-limit key from an unvalidated cookie prefix                                     | Fixed: per-session buckets only for valid sessions, keyed by HMAC under an HKDF-derived key; everything else uses the client address. Buckets are per session, not per account                                                                                                                                                                                                                                                                                                     | `sessions.test.ts`, `gateway-sessions.test.ts`                        |
| L-5 `PLATFORM_MFA_REQUIRED=false` without an environment guard                           | Fixed: the setting is removed; platform MFA is mandatory in every environment with no kill switch (ADR-030 amendment)                                                                                                                                                                                                                                                                                                                                                              | `access.test.ts`, `config.test.ts`                                    |
| Session fixation not covered by a test                                                   | Fixed (test only; behaviour unchanged): a planted, live session id is destroyed at sign-in and a fresh id is issued                                                                                                                                                                                                                                                                                                                                                                | `gateway-sessions.test.ts`                                            |
| Shared RabbitMQ administrator credentials (ADR-028, ADR-031)                             | **Open: Stage 1B entry condition** (per-service broker users, validated `user-id`, audit-service checks the publisher)                                                                                                                                                                                                                                                                                                                                                             | SECURITY_MODEL "Known limitations"                                    |

### M1: Stage 1A verified in GitHub Codespaces (2026-12-11)

M1 is a verification milestone, not a stage, and adds no functionality. **It does not close, narrow or
accept any of the four Stage 1B entry conditions or any open finding, and it does not start or
authorise Stage 1B.** No ADR status changed. M1 is evidence from one successful local Codespace run;
it does not replace CI evidence or independent security review.

**Objective.** Show that the existing Stage 0 and Stage 1A platform builds, starts and passes its
full-stack tests in a Codespace, using the existing local PostgreSQL and Keycloak data without a reset.

**Scope.** Startup with `pnpm stack:up`, readiness of every service, Keycloak realm discovery, portal
and gateway routing, `pnpm test:system` and `pnpm test:e2e:stack`. Out of scope: Stage 1B
functionality, the entry conditions and production hardening.

**Environment.** Codespace machine `standardLinux32gb` (4 cores, 16 GB RAM, 32 GB disk); Docker
29.9.2 with containerd 2.4.2; Node.js 24.22.2; pnpm 12.16.1. Built from the working tree at `main`
`b8f1a2d`, with uncommitted changes only to documentation, `package.json` (one added script, no
dependency change) and `.devcontainer/devcontainer.json` (not used by the image build).
`ATLAS_ENV=development`; local `.env` with `RATE_LIMIT_SIGN_IN_MAX=200` (CI uses 500). The migrate job
reported nothing to do for `audit`, `identity` and `issuer` (all 12 migrations already applied). The
seed was not run: the synthetic issuers and users were already present and matched the seed files.
`pnpm identity:reset` was not run: the stored realm matched `atlas-realm.json` (clients, redirect
URIs, `amr` and `auth_time` mappers, users and client secrets).

**Preparation.** Free disk space was below 0.4 GB. It was recovered without touching named volumes
or data: Docker build cache, stopped containers, 15 out-of-date ATLAS images, unused anonymous
volumes and the unused `atlas-acs_redis-data` volume were removed; an unused containerd store left by
an earlier Docker configuration was moved off the volume; and 81 stale containerd leases left by
earlier image builds (2026-11-09 to 2026-11-13) were released after checking that none protected a
running container or a remaining image. Free space before the build: 10.73 GB.

**Results.**

| Check                    | Result                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First `pnpm stack:up`    | Interrupted: the Codespace restarted at 17:47 UTC, about 5 minutes into the build. No cause was established; no out-of-memory record was found                                  |
| Retry of `pnpm stack:up` | Exit 0 (17:49:38 to 17:55:51 UTC). Minimum free disk space during the build: 5.51 GB                                                                                            |
| Containers               | 22 running: 21 healthy; Jaeger has no health check. No restarts                                                                                                                 |
| Service readiness        | `/health/ready` returned 200 on all 13 services (ports 4000 to 4012)                                                                                                            |
| Keycloak                 | Realm discovery answered on 8180 with issuer `http://localhost:8180/realms/atlas`                                                                                               |
| Portal and gateway       | Portal served on 8080; `/api/v1/session` without a session returned 401; `/api/v1/auth/login` redirected to Keycloak with callback `http://localhost:8080/api/v1/auth/callback` |
| `pnpm test:system`       | **43 of 43 tests passed in 10 files** (113 s)                                                                                                                                   |
| `pnpm test:e2e:stack`    | **5 of 5 browser journeys passed** (34 s), signing in through Keycloak's real login pages, including the one-time code for platform users                                       |

**Verified in M1** (by the passing tests, in this environment): OIDC sign-in with PKCE and the
gateway session; one-time codes for platform users; permission-driven access and denials; issuer
registration, lifecycle and versioned configuration; issuer and platform user management; tenant
isolation at the API (cross-tenant requests return 404); audit recording and hash-chain verification;
service-to-service tokens; rate limiting; tracing.

**Not verified, and not implemented** (planned for later stages): EMV 3DS messages (AReq/ARes),
the simulator and Directory Server connectivity, BIN ranges, transaction processing, and the portal
pages marked as planned (Stages 1B to 5). acs-core, protocol, visa-adapter, mastercard-adapter,
fraud-engine, compliance-engine, challenge-engine, cardholder-service and reporting-service provide
health, information and metrics endpoints only.

**Data changes.** No data was reset, truncated or deleted, and no audit record was altered.

- **Delayed synthetic audit events (local test-environment residue).** When audit-service started,
  it recorded 219 events that had occurred on 2026-11-18 (20:27 to 21:54 UTC) and had waited in the
  broker since then. Most are synthetic events from local integration-test runs on that day (actions
  `test.ordering` and `test.resilience`); the rest are `role.permissions.synchronised`,
  `issuer.created`, `user.invited` and `user.platform-roles.changed`. This is at-least-once delivery
  after downtime, not a defect. The records remain in the current append-only local audit store;
  they are local test residue, not platform activity.
- **Test-generated data.** The test suites added 5 issuers, 7 issuer configuration versions, 4 ATLAS
  users and 111 audit records, plus 4 Keycloak users and 2 Keycloak credentials. They updated
  `last_sign_in_at` and `updated_at` for the 11 synthetic demo accounts they signed in as; those
  accounts' other fields still match the seed file.
- **Unchanged.** All pre-existing issuers (67), issuer configurations (87), audit records (2,542) and
  Keycloak users (45) are identical to their state before M1. The local database already held
  synthetic data from earlier test runs.

**Disk after M1.** 5.2 GB free; Docker build cache 4.38 GB, of which 3.74 GB is reclaimable.

**Limitations.** One successful local, non-production Codespace run, not independently reviewed.
Container ports bind to `127.0.0.1`. Signing in from a local browser through VS Code port forwarding
was not part of M1: it requires ports 8080 and 8180 to be forwarded to the same local port numbers.
37 containerd leases were kept because their ownership was ambiguous.

**Evidence locations.** Run logs (`stack:up`, disk monitoring, both test suites and the data
fingerprints) are in the Codespace at `/home/codespace/.cache/atlas-m1/`; browser screenshots are in
`tests/e2e/screenshots/` (git-ignored). Both are local to the Codespace, outside the repository, and
are lost if the Codespace is deleted.

## Stage 1B — ACS protocol foundation and simulated Visa/Mastercard DS connectivity

Prerequisite: Stage 1A complete, because 1B introduces authentication transaction data. Stage 1A is
complete (merged, PR #7); the four entry conditions below are additional prerequisites and are
**not** met. **Stage 1B has not started.**

**Stage 1B entry conditions** (four, all mandatory and all **open**). Each needs its own design and
implementation task and owner approval. Stage 1B work may not start until all four have been
implemented, tested and independently reviewed. Completing or merging Stage 1A does not authorise
Stage 1B, and does not resolve or accept these findings.

1. **F-02: PostgreSQL tenant isolation.**
   - **Required outcome:** no issuer can reach another issuer's tenant-attributable data through
     application queries, outbox records, user-directory access or other database access paths, with
     the protection enforced in the database. All tenant-attributable data is protected, including the
     exposure in `issuer.outbox`, `identity.outbox` and `identity.user_account`.
   - **Threat scope: in scope.** Cross-tenant access through the platform's normal database paths:
     - request-handling queries, including incorrect or missing tenant filters;
     - database functions;
     - background jobs;
     - outbox writing, relaying, retry and retention;
     - user-directory access;
     - any other path that could expose one issuer's tenant-attributable data to another issuer.

     Work that legitimately needs cross-tenant access (for example the outbox relay, the audit
     consumer and platform administration) must declare that scope explicitly. Tests must show that
     tenant-scoped paths cannot obtain it.

   - **Threat scope: separately tracked, not part of F-02.** A fully compromised service process or
     service identity: code that runs its own transactions with the service's credentials, declares
     or manipulates its own database tenant context, or misuses those credentials. The current
     database-held tenant context cannot prevent this. It validates only the form of a declaration,
     not the end user's entitlement (ADR-034, "Limits, stated plainly"; SECURITY_MODEL "The remaining
     boundary, precisely"). It is tracked as a production-hardening item ("A tenant context that a
     compromised service cannot widen"). This exclusion is **not** an acceptance of cross-tenant access
     through normal application paths, and it does not narrow the required outcome above.
   - **Status (15 December 2026).** Database tenant isolation: _Implemented, Tested_ (ADR-042, ADR-043,
     [completion report](../security/F02_COMPLETION_REPORT.md)). D-9: _Approved with conditions_; the
     condition is met for issuer-service, open for identity- and audit-service. D-15: the timing
     approach was rejected; its asynchronous replacement is _Implemented, Tested_, approval
     outstanding. Independent verification: _Outstanding_. Dead letters: **no tenant isolation**; this
     blocks closure ([finding and milestone](../security/F02_DEAD_LETTER_CUSTODY.md)). This entry
     condition stays **open**.
   - **Implementation decision (implemented; D-9 approved with conditions):** the F-02 design and implementation work selects the
     mechanism, and the choice needs owner approval. The options are:
     - tenant-isolation RLS;
     - tenant-scoped database functions for the user directory;
     - data minimisation;
     - prompt purging of published outbox payloads;
     - a combination of these.

     Whatever is chosen must meet the outcome for every row. **Unpublished outbox rows are covered**:
     rows pending publication, rows awaiting retry, and rows set aside after repeated failure must be
     protected for their whole lifetime. Purging published payloads reduces retention only; **on its own
     it is not sufficient protection**.

   - **Tenant-isolation control catalogue.** SECURITY_MODEL "Row-level security coverage by table" is
     extended into a catalogue. It lists every table in the tenant-context schemas, whether the table
     holds tenant-attributable data and, for each such table:
     - the database-enforced control applied, for example:
       - an RLS policy keyed on the tenant;
       - no direct privilege for the service role, with access only through tenant-scoped functions;
       - minimisation, so that the table holds no tenant-attributable content;
     - the tests that prove the control.
   - **Automated catalogue test**, run against the migrated database. It fails if:
     - any table in those schemas is missing from the catalogue, including tables added later;
     - a table catalogued as holding tenant-attributable data has no control recorded;
     - the recorded control is not present in the database (for example RLS not enabled or no
       policy, or the service role still holding direct privileges on a function-only table).
   - **Automated cross-tenant tests** for every catalogued table and every in-scope path. Using the
     service's own database role in a tenant-A context:
     - reading tenant-B rows returns nothing, and writing, changing or deleting them fails;
     - for the outboxes, this covers rows in every state (pending, retrying, set aside, and published
       but retained);
     - for minimised tables, a test asserts that no tenant-attributable content is stored.
   - No claim of universal RLS coverage, or of complete tenant isolation, until this is independently
     reviewed.
2. **F-04: Valkey service isolation.**
   - An individual Valkey identity (ACL user) for each service that needs Valkey.
   - Least-privilege ACLs: each service reaches only the key prefixes and commands it requires.
   - No Valkey credential for services that do not use it.
3. **F-08: Issuer-role privilege ceiling.**
   - No privilege escalation through issuer roles, system or custom: an issuer user manager may
     assign or remove only issuer roles whose permissions they hold in that issuer.
   - No removal, disabling or demotion of an issuer's last active `issuer-administrator`.
   - Regression tests for both.
   - Revises ADR-036's issuer-role exception. The revised ADR-036 (_Proposed (revised for F-08)_)
     and its implementation are on the F-08 branch for owner review; this condition stays **open**
     until the owner accepts the revised ADR and the evidence is independently reviewed.
4. **RabbitMQ: service identity and permissions** (ADR-028, ADR-031).
   - An individual broker user for each service.
   - Least-privilege configure, write and read permissions on the exchanges, queues and routing
     patterns that service needs.
   - Shared administrator credentials removed from service runtime configuration.
   - Producer identity and message provenance validated, not taken from self-declared metadata:
     validated `user-id`, and audit-service accepts an event only from its authenticated producer.
   - Automated tests for all of the above.

**F-02 design status and proposed implementation sequence.**

**Approved design, not implemented.** On 2026-12-09 the owner approved the F-02 design for
dead-letter custody, replay, discard, the offboarding decision and break-glass retirement (ADR-039,
_Accepted (design)_; decisions D-1 to D-11). Approval rules: replay is two-person in production and
single-person only in non-production; discard, the offboarding decision and retirement are two-person
in every environment. Nothing is implemented, all 22 acceptance gates (SECURITY_MODEL "F-02
implementation acceptance matrix") are open, and entry condition 1 stays **open**.

**Not covered by ADR-039 (still open within entry condition 1).** The tenant isolation of
`issuer.outbox`, `identity.outbox` and `identity.user_account` has its own decisions (ADR-042 and
ADR-043). It is _Implemented_ and _Tested_. ADR-042 is _Approved with conditions_; independent
verification, and approval of the revised ADR-043, are _Outstanding_.

**Current offboarding behaviour.** Issuer offboarding is a single-person operation today: one user
holding `issuer.status.manage` requests it, the issuer becomes `offboarding` (pending, treated as
suspended, cancellable back to its previous status) and issuer-platform-service sets `offboarded` when the
grace period ends (ADR-041, _Proposed_). The approved design requires a two-person offboarding
decision in every environment; it is not enforced until F02-S6 and its gates (AM-13, AM-18) pass.

**Proposed implementation sequence (summary).** Design decisions D-1 to D-11 are owner-approved;
this implementation sequence is a **proposal awaiting separate owner approval**. The detail is in the
proposed F-02 implementation plan, outside the repository. The activities are named F02-S0 to
F02-S7 to distinguish them from the ATLAS stages (Stage 2 to Stage 7 below are unrelated). Each
activity requires explicit owner authorisation before work on it begins, and must present passing
evidence for its gates before the next one starts; approval of the sequence would not by itself
authorise any activity. **F02-S0** was authorised on 13 December 2026. The owner approved the
RabbitMQ 4.4.1 pin on 13 December 2026 (D-12), and `compose.yaml` pins
`rabbitmq:4.4.1-management-alpine@sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a`.
The digest, the multi-platform index and the linux/amd64 and linux/arm64/v8 manifests were
verified (raw evidence: `tests/evidence/rabbitmq/`); the preliminary baseline passed on 4.4.1; and an
upgrade of a disposable 4.4.0 volume to 4.4.1 passed. F02-S0 is **not complete**: the upgrade test on
a consistent copy of the existing development broker volume is outstanding (it needs the shared
broker stopped briefly, with the owner's agreement). The shared development broker has not been
upgraded and still runs 4.4.0 ([F02_S0_RABBITMQ_DIGEST.md](../security/F02_S0_RABBITMQ_DIGEST.md)).
ADR-039 **slice A** (per-service broker users, dead-letter custody and audited single-person replay)
was implemented on the F-02 branch under the owner's separate authorisation of 16 December 2026. It
covers parts of F02-S2, F02-S4 and F02-S5 but does not pass any of their gates; F02-S1, F02-S3,
F02-S6 and F02-S7 have not started (ADR-039, "Slice A").
_Update (22 December 2026)._ The custody functions now have their definer owner, and the replay limit is
counted in the database (part of F02-S2). Single-person replay is refused outside explicitly
non-production environments. Gates are unchanged. Whether slice A satisfies the dead-letter part of
entry condition 1 is the owner's decision D-21 ([F02_OWNER_APPROVAL.md](../security/F02_OWNER_APPROVAL.md)).
F-02 is not closed, and Stage 1B has not started.

| Activity                                 | Purpose                                                                                                                                                     | Depends on                                                       | Gate groups                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------- |
| F02-S0 Preconditions                     | Resolve and verify the RabbitMQ 4.4.1 digest, present it for owner approval, then pin it; run the existing broker tests on it as a **preliminary baseline** | owner approval of the digest; authorisation of the config change | preliminary baseline only; **AM-17 stays open** |
| F02-S1 Digest and catalogue foundations  | RFC 8785 digest module, custody roles and schema, catalogue test coverage                                                                                   | F02-S0                                                           | AM-04, AM-05, AM-15, AM-21                      |
| F02-S2 Custody core                      | Custody tables, state machine, replay limit, definer functions                                                                                              | F02-S1                                                           | AM-01, AM-02, AM-08, AM-09, AM-21               |
| F02-S3 Requests and approvals            | Digest-bound requests, approval rules, `auth_time` freshness, `hwk` mapping                                                                                 | F02-S2                                                           | AM-03, AM-06, AM-13 (replay), AM-14             |
| F02-S4 Broker identity and topology      | Per-service broker users (contributes to entry condition 4; does not by itself close it), validated `user-id`, topology deploy job                          | F02-S0                                                           | AM-16, AM-19, AM-20                             |
| F02-S5 Ingest and executor               | DLQ-to-custody ingest, replay executor, end-to-end crash and idempotency tests                                                                              | F02-S3, F02-S4                                                   | AM-07, AM-10, AM-22; AM-17 earliest             |
| F02-S6 Retention, discard and retirement | Retention, two-person discard, two-person offboarding decision, break-glass retirement                                                                      | F02-S5                                                           | AM-11, AM-12, AM-13, AM-18                      |
| F02-S7 Closing review                    | Full gate re-run on one commit, evidence pack, independent review                                                                                           | F02-S0 to F02-S6                                                 | all 22 gates                                    |

AM-17 (broker evidence on the owner-approved RabbitMQ 4.4.1 digest) passes only when every broker
gate, including the F02-S4 and F02-S5 isolation and adversarial tests, has passed on that digest. The
RabbitMQ 4.4.0 evidence recorded before the pin (ADR-038, MESSAGING.md) does not satisfy AM-17, and
neither does the F02-S0 preliminary baseline on 4.4.1. Completing F02-S0 to F02-S7 would meet only the custody, replay and retirement part of entry
condition 1; the three tables above and entry conditions 2 to 4 have their own requirements.
F02-S4 contributes to entry condition 4 but does not by itself close it: entry condition 4 closes
only when every requirement listed under it has been implemented, tested and independently
reviewed. F02-S3 also needs the owner's decision on the approval freshness limit, which is still
open (SECURITY_MODEL "F-02 implementation acceptance matrix").

**Deferred to production hardening** (documented, not Stage 1B entry conditions):

- F-03 gateway outbox recovery after a crash and container recreate (VK-2 in the
  [lifecycle blocker register](../security/LIFECYCLE_BLOCKER_REGISTER.md), which also tracks the
  related open gateway audit-loss finding VK-1 and the lifecycle recovery issues; none of them is a
  Stage 1B entry condition unless the owner decides otherwise).
- F-05 trusted-proxy ranges.
- F-06 runtime container hardening.
- F-09 Keycloak `manage-users` reduction.
- A tenant context that a compromised service cannot widen (ADR-034 options).
- A three-node broker.
- mTLS and company PKI (Stage 7).

Directory-server-facing protocol authentication is designed within Stage 1B ("Protocol security
controls" below).

> **Independent-development rule.** No real employer BIN ranges, customer information, issuer data or
> other confidential information may be introduced into the independent project, in any stage. All
> issuers, BIN ranges, cardholders and transactions are synthetic.

- Confirm the EMV 3DS version baseline (compliance matrix EMV-02).
- protocol service: versioned message schemas, validation, conditional-presence rules, Error handling
  (EMV `Erro` messages) and version negotiation.
- Simulator: 3DS Server role, plus **simulated Visa and Mastercard Directory Servers**, generating
  synthetic AReqs and receiving ARes.
- visa-adapter and mastercard-adapter connected to the simulated Directory Servers; simulated
  authentication values with software keys (simulation only).
- acs-core: transaction lifecycle and state (`acs` schema, Valkey) and **AReq → ARes processing**, kept
  scheme-agnostic. Outcomes in 1B come from an explicit, deterministic simulation policy (for example,
  driven by the simulator scenario), clearly marked as non-decisioning. **Fraud scoring, rules and decision
  logic are Stage 2**; challenge flows are Stage 3.
- Issuer BIN ranges and scheme participation; portal views for issuer authentication activity and
  platform integrations. **Synthetic/test BIN ranges only** (for example, ranges reserved for testing or
  clearly fictitious ranges), flagged `is_synthetic`.
- Protocol security controls: message signing and validation, replay protection, input hardening and
  protocol-level logging rules, implemented with simulation-only software keys.
- Protocol conformance suite in `tests/protocol`.

## Stage 2 — Fraud and decision engine

- fraud-engine: versioned, issuer-scoped, testable rules and a risk assessment API.
- acs-core decision orchestration: frictionless, challenge and decline outcomes from risk inputs,
  replacing the 1B simulation policy; every decision references the exact configuration versions used.
- Rule builder in the portal, with simulation against synthetic transactions and an approval workflow.

## Stage 3 — Challenge engine

- challenge-engine: challenge sessions; browser and app challenge (CReq/CRes); RReq/RRes.
- Pluggable authentication-method providers: OTP (email via Mailpit, simulated SMS), out-of-band
  (simulated app), biometric framework.
- cardholder-service: enrolment and registered methods, under an approved data-protection design.

## Stage 4 — Compliance engine

- compliance-engine: PSD2/UK SCA exemption evaluation and scheme rule checks, sourced from the compliance
  matrix; evidence recorded with each decision.
- 3RI support. Compliance test suite in `tests/compliance`.

## Stage 5 — Reporting and analytics

- reporting-service projections; tenant-scoped and platform reports; analytics dashboards.
- Audit trail UI, chain verification and retention policies.

## Stage 6 — Demonstration and performance testing

- End-to-end demonstration scenarios driven by the simulator across both schemes, all outcomes and
  challenge methods.
- Performance and load testing against authentication-path latency budgets; resilience and failure
  testing; capacity baseline.
- Operational dashboards and alerting for the demonstration environment.

## Stage 7 — Migration, authorised scheme integration and certification

- Migration into a company-controlled environment, following
  [MIGRATION_STRATEGY.md](../MIGRATION_STRATEGY.md) and its approvals.
- Production security: HSM integration and key management, certificate lifecycle, mutual TLS (between
  services and to Directory Servers), secrets management, penetration testing, and PCI DSS / PCI 3DS
  assessment.
- Authorised scheme test connectivity, then EMVCo and scheme certification (subject to programme access).
- High availability, disaster recovery and production readiness.
