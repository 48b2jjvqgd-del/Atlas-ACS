# Architecture decisions

Decision log in lightweight ADR form.

- **Confirmed** — agreed before Stage 0.
- **Accepted** — proposed during Stage 0 and approved by the project owner at the Stage 0 review
  (2026-11-08).
- **Accepted (general approval)** — approved by the owner as general architectural decisions at the
  Stage 0 final review (2026-11-08); documentation and rationale retained.
- **Proposed** — awaiting owner approval. ADR-024 to ADR-038 are proposed with Stage 1A
  (024–032 with the Stage 1A delivery, 033–037 from the Stage 1A security remediation, 038 from the
  final independent review, F-01) and are implemented on `main` following the Stage 1A merge (PR #7,
  commit `04f57b2`). None has been accepted yet. Several record residual risks that are accepted
  only once the owner accepts the ADR. ADR-030 and ADR-038 carry amendments recording the owner-approved F-02 design decisions D-6
  and D-10 (ADR-039, 2026-12-09). Approving those decisions does not accept either ADR as a whole;
  both remain _Proposed_.
- **Accepted (design)** — design approved by the owner; implementation and acceptance evidence
  outstanding. Nothing described in such an ADR is implemented until its acceptance gates pass and
  are reviewed. ADR-039 (F-02, 2026-12-09).
- **Accepted — implemented** — implementation and acceptance evidence completed and reviewed.

| ADR | Decision                                                                     | Status                             |
| --- | ---------------------------------------------------------------------------- | ---------------------------------- |
| 001 | Greenfield Visa and Mastercard integration                                   | Confirmed                          |
| 002 | Independent microservices from the beginning                                 | Confirmed                          |
| 003 | One combined portal for platform and issuer users                            | Confirmed                          |
| 004 | Backend-enforced tenant isolation and granular permissions                   | Confirmed                          |
| 005 | Open-source-first technology                                                 | Confirmed                          |
| 006 | Docker-based local development                                               | Confirmed                          |
| 007 | Portability between independent and company environments                     | Confirmed                          |
| 008 | Versioned database migrations and API contracts                              | Confirmed                          |
| 009 | Comprehensive automated testing                                              | Confirmed                          |
| 010 | A working simulation environment, not a static demo                          | Confirmed                          |
| 011 | Retain TypeScript 6                                                          | Accepted                           |
| 012 | Schema per service in one PostgreSQL instance, with a credentials gate       | Accepted (with condition)          |
| 013 | Plain-SQL migrations with per-owner history                                  | Accepted (general approval)        |
| 014 | RFC 9457 problem details and a `data`/`meta` envelope                        | Accepted (general approval)        |
| 015 | CloudEvents envelope over a RabbitMQ topic exchange                          | Accepted (general approval)        |
| 016 | Additional `packages/service-kit` and `tests/smoke`                          | Accepted                           |
| 017 | One parameterised Dockerfile; Compose file at repository root                | Accepted                           |
| 018 | `@prometheus-io/client` instead of `prom-client`                             | Accepted (verified)                |
| 019 | Valkey instead of Redis                                                      | Accepted — implemented             |
| 020 | Dependency maturity and supply-chain policy, with security-release exception | Accepted                           |
| 021 | Documentation file locations                                                 | Accepted                           |
| 022 | Final stage structure (1A, 1B, 2–7)                                          | Accepted (owner's final structure) |
| 023 | GitHub Codespaces development configuration                                  | Accepted                           |
| 024 | Backend-for-frontend sessions at the gateway                                 | Proposed (Stage 1A)                |
| 025 | Database roles provisioned outside migrations; grants from the catalogue     | Proposed (Stage 1A)                |
| 026 | identity-service is the system of record for authorisation                   | Proposed (Stage 1A)                |
| 027 | Service tokens per callee audience; user token forwarded and re-verified     | Proposed (Stage 1A)                |
| 028 | One audit event, outbox delivery, hash-chained append-only store             | Proposed (Stage 1A)                |
| 029 | Jaeger as the local trace backend                                            | Proposed (Stage 1A)                |
| 030 | A second factor is required for platform-wide permissions                    | Proposed (Stage 1A)                |
| 031 | Event contracts may have several producers                                   | Proposed (Stage 1A)                |
| 032 | Cross-tenant access returns 404 and is audited on the platform chain         | Proposed (Stage 1A)                |
| 033 | Stage 1A stores synthetic records only, enforced by the database             | Proposed (Stage 1A)                |
| 034 | Row-level-security context held by the database, set once per transaction    | Proposed (Stage 1A)                |
| 035 | The database enforces permission scopes and protects system roles            | Proposed (Stage 1A)                |
| 036 | Privilege ceiling, no self-change, last-administrator protection             | Proposed (revised for F-08)        |
| 037 | Event ordering is best effort; consumers idempotent and order-independent    | Proposed (Stage 1A)                |
| 038 | Quorum delay queues and at-least-once dead-lettering; versioned topology     | Proposed (Stage 1A)                |
| 039 | F-02 dead-letter custody, replay, discard and retirement controls            | Accepted (design); slice A built   |
| 040 | View as issuer (read-only, narrowed) and take control for platform users     | Proposed (Stage 1A)                |
| 041 | Offboarding takes effect after a cancellable grace period                    | Proposed (Stage 1A)                |
| 042 | F-02 tenant isolation; platform-wide scope on its own recorded login (D-9)   | Approved with conditions (F-02)    |
| 043 | Issuer invitations do not disclose whether an account exists (D-15)          | Proposed, revised (F-02)           |

---

## Confirmed decisions

### ADR-001 Greenfield Visa and Mastercard integration

Scheme behaviour is implemented from scratch in separate adapters, without proprietary scheme code or
existing implementations. _Rationale:_ independence, licensing clarity, and a scheme-agnostic core
(requirement A).

### ADR-002 Independent microservices from the beginning

Thirteen services, each independently buildable, configurable, deployable and testable. _Rationale:_
the authentication path and administrative functions have different latency, scaling, hardening and
change profiles; retrofitting boundaries later is expensive. _Consequence:_ a shared service kit is
required to keep per-service overhead low (ADR-016).

### ADR-003 One combined portal

A single React application serves platform administrators and issuer users, with permission-driven
navigation. _Rationale:_ one design system and codebase; access is enforced by the backend.

### ADR-004 Backend-enforced tenant isolation and granular permissions

See [SECURITY_MODEL.md](../security/SECURITY_MODEL.md#tenant-isolation--implemented-stage-1a). Delivered in Stage 1A.

### ADR-005 Open-source-first

Prefer maintained, permissively licensed components; record every licence
([register](../MIGRATION_STRATEGY.md#dependency-and-licence-review)).

### ADR-006 Docker-based local development

All infrastructure runs via Docker Compose; services run either on the host or in containers.

### ADR-007 Portability

No cloud-provider or employer dependency; configuration via environment and secret files; standard
protocols at every integration point. See [MIGRATION_STRATEGY.md](../MIGRATION_STRATEGY.md).

### ADR-008 Versioned migrations and contracts

See [DATA_MODEL.md](../architecture/DATA_MODEL.md) and [CONVENTIONS.md](../architecture/CONVENTIONS.md).

### ADR-009 Comprehensive automated testing

Unit, smoke, integration and E2E suites gate every change in CI.

### ADR-010 Working simulation environment

A simulator (Stage 1B) acting as 3DS Server and simulated Visa and Mastercard Directory Servers will
drive real flows end to end.

---

## Stage 0 decisions

### ADR-011 Retain TypeScript 6 — _Accepted_

**Context.** TypeScript 7.0 (native compiler) is the latest release, but `typescript-eslint` 8.x supports
only `>=4.8.4 <6.1.0`. **Decision.** Pin `typescript ~6.0.3`. Do not upgrade to a TypeScript major that
the linting toolchain does not support. **Consequence.** Type-aware linting works. Dependabot will
propose a 7.x upgrade; it is to be declined until `typescript-eslint` declares support, and then
evaluated as its own change.

### ADR-012 Schema per service in one PostgreSQL instance — _Accepted, with condition_

**Context.** The brief requires avoiding a shared database that every service can modify. **Decision.**
For now, one PostgreSQL instance, one schema per owning service, each with its own migration history.
**Alternatives.** Database per service (stronger isolation, more local overhead); shared schema
(rejected). **Consequence.** Any owner can move to a dedicated database by changing its connection URL
— no code change, because cross-schema references are forbidden and tested.

**Condition (owner's requirement).** Individual database credentials for each service, with permissions
restricted to that service's own schema, must be implemented and tested **before any sensitive domain
functionality is built**. This is a Stage 1A deliverable and a prerequisite for Stage 1B. Specification:
[DATA_MODEL.md](../architecture/DATA_MODEL.md#mandatory-gate-per-service-credentials-and-restricted-permissions--implemented-in-stage-1a).

### ADR-013 Plain-SQL migrations with per-owner history — _Accepted (general approval)_

**Decision.** `node-pg-migrate` (MIT) running `.sql` files with Up/Down sections, one directory and one
history table per owner, executed by a separate migrator job. **Rationale.** SQL is reviewable by DBAs
and portable to other tools (Flyway, Liquibase) if a company environment mandates them; per-owner
history keeps services independent.

### ADR-014 RFC 9457 problem details and a `data`/`meta` envelope — _Accepted (general approval)_

**Decision.** Errors use the IETF standard problem format with `code` and `correlationId` extensions;
successes use `{ data, meta }`. EMV 3DS protocol endpoints are exempt. **Rationale.** A standard error
format is understood by common tooling and portable across environments.

### ADR-015 CloudEvents envelope over a RabbitMQ topic exchange — _Accepted (general approval)_

**Decision.** Events use CloudEvents 1.0 structured mode; one durable topic exchange, routing key = event
type, quorum queues owned by one consumer, dead-letter queues, confirm-mode publishing. **Rationale.**
A CNCF standard envelope keeps events portable to other brokers (Kafka, cloud buses) via CloudEvents
bindings. Reconnection and resilience are a Stage 1A deliverable.

### ADR-016 Additional `packages/service-kit` and `tests/smoke` — _Accepted_

Add `packages/service-kit` (the Fastify service foundation) so `packages/shared` stays dependency-free and
usable in the browser; add `tests/smoke` for process-level start/health/shutdown tests of built output.

### ADR-017 One parameterised Dockerfile; Compose file at repository root — _Accepted_

`infrastructure/docker/service.Dockerfile` builds any service via `--build-arg SERVICE`; the build stage is
shared and cached, and `pnpm deploy` produces a per-service production image. `compose.yaml` lives at the
repository root; its supporting configuration lives under `infrastructure/`.

### ADR-018 `@prometheus-io/client` instead of `prom-client` — _Accepted (verified)_

**Decision.** Use `@prometheus-io/client` `^0.16.1`.

**Verification (2026-11-08):**

| Check           | Finding                                                                                                                                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provenance      | Published from `github.com/prometheus/client_js`. The original `siimon/prom-client` repository now redirects there, so this is the same project under the Prometheus organisation, not a fork. npm marks `prom-client` deprecated with "replaced by @prometheus-io/client". |
| Maintenance     | Repository active (last push 2026-11-01; merges in Sep–Oct 2026); not archived; maintainers include Prometheus team members. Four releases since Aug 2026.                                                                                                                  |
| Build integrity | npm SLSA v1 provenance attestation present for 0.16.1.                                                                                                                                                                                                                      |
| Licence         | Apache-2.0 (package and repository).                                                                                                                                                                                                                                        |
| Dependencies    | Two runtime dependencies: `@opentelemetry/api` (Apache-2.0) and `tdigest` (MIT).                                                                                                                                                                                            |
| Compatibility   | Supports Node 22/24/26. API used by ATLAS (`Registry`, `Histogram`, `collectDefaultMetrics`, `contentType`) is covered by unit tests; a real Prometheus 3.16 server scrapes all 13 services successfully.                                                                   |
| Adoption        | About 0.93 million weekly downloads, against about 13.6 million for the deprecated name, which is still migrating.                                                                                                                                                          |

**Risk.** It is versioned 0.x, so minor releases may break compatibility. The `^0.16.1` range only admits
0.16.x patches; minor upgrades arrive as reviewed Dependabot pull requests.

### ADR-019 Valkey instead of Redis — _Accepted — implemented_

**Context.** Redis 8 is licensed under a choice of AGPLv3, RSALv2 or SSPLv1, none of them permissive.
**Decision.** Use **Valkey** (Linux Foundation, BSD-3-Clause), which is compatible with the Redis
protocol. **Implementation:**

- Compose service `valkey` using `valkey/valkey:9.1.3-alpine`, with authentication (`--requirepass`),
  append-only persistence and a `valkey-cli` health check.
- Configuration renamed `VALKEY_URL` (and `VALKEY_URL_FILE`) and `VALKEY_PASSWORD`. The URL scheme stays
  `redis://` / `rediss://`, the protocol scheme Valkey implements.
- Service-kit dependency, readiness check and connector renamed to `valkey`; the catalogue field is now
  `valkeyPrefix`.
- Client library unchanged: `ioredis` (MIT). Compatibility was verified by the integration suite
  against Valkey 9.1.3: connection, authentication failure, key-prefix namespacing, and service
  readiness.

**Key prefixes are namespacing, not isolation.** Each service's client prefixes its keys
(`valkeyPrefix`), which keeps keys apart but is not access control: every service still uses the
same Valkey credential and can read or change any key. Per-service Valkey credentials and ACLs are
**not implemented**; they remain open as final-review finding F-04 and Stage 1B entry condition 2
(ROADMAP "Stage 1B entry conditions").

Grafana (AGPLv3, used unmodified as a separate tool) and RabbitMQ (MPL-2.0) remain on the licence
register for review.

**Evidence.** Accepted at the Stage 0 final review (8 November 2026). CI run `44416149675` passed all
six jobs on `b8f1a2d202432945af18aad09611ededb6fc421a`, the current `main` HEAD when this evidence was
recorded (9 December 2026). Its integration job ran `tests/integration/valkey.test.ts`,
`valkey-outbox.test.ts` and `service-readiness.test.ts` against the Compose `valkey` service. Supporting
review context: ADR-020's security-release record for Valkey 9.1.3 (approved by the project owner at
the Stage 0 final review) and PR #6 ("Stage 0 final review"). No separate GitHub review record exists
for this ADR.

### ADR-020 Dependency maturity and supply-chain policy — _Accepted_

Pin exact container image versions and GitHub Action commit SHAs. Adopt releases at least about 2 weeks
old; pnpm's minimum-release-age policy enforces this for npm. Deny dependency install scripts except an
explicit allow-list. Fail CI on high or critical advisories. Run Dependabot for npm, Actions, Docker and
Compose. Accepted moderate advisories are recorded in SECURITY_MODEL.md.

**Security-release exception — _Accepted at the Stage 0 final review_.** A release that fixes a
security vulnerability may be adopted before it reaches the two-week age threshold, provided all of the
following are met and recorded:

1. **Verified upstream security advisory**: the advisory is confirmed at the upstream project's
   official source, not only in release notes or third-party reports.
2. **Exact version pinning**: the patched version is pinned exactly, never as a range or a floating tag.
3. **Recorded justification**: an entry in the register below names the advisory, its severity, the
   affected and fixed versions, and why waiting would be worse.
4. **Full relevant automated testing**: every automated suite that exercises the component passes on the
   patched version.
5. **Documented approval**: the project owner's approval is recorded in the register.

Register of exceptions:

| Component                             | Version          | Age when adopted               | Advisory (verified upstream)                                                                                                                                                          | Severity | Affected → fixed     | Justification                                                                                                                                                                                                                                       | Testing                                                                                                                            | Approval                                        |
| ------------------------------------- | ---------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Valkey (`valkey/valkey:9.1.3-alpine`) | 9.1.3, exact tag | 13 days (published 2026-10-26) | GHSA-f4q9-j22m-xqq9, confirmed in the `valkey-io/valkey` repository security advisory (published 2026-10-26). Not yet listed in the GitHub global advisory database at time of check. | High     | `<= 9.1.2` → `9.1.3` | Heap buffer overflow in cluster Pub/Sub message construction that could allow an authenticated client to execute code. ATLAS runs Valkey standalone (not cluster), so exposure is low, but adopting 9.1.2 would knowingly pin a vulnerable release. | Unit, smoke, integration (Valkey connectivity, authentication failure, key-prefix namespacing, readiness), E2E, full Compose stack | Project owner, Stage 0 final review, 2026-11-08 |

### ADR-021 Documentation file locations — _Accepted_

The brief's named documents live in the matching `docs/` subfolders. `PROJECT_OVERVIEW.md`,
`DEVELOPMENT.md` and `MIGRATION_STRATEGY.md` are at the `docs/` root, and `CONVENTIONS.md` has been added.

### ADR-022 Final stage structure — _Accepted_

**Decision (owner, Stage 0 final review).** The roadmap is:

| Stage | Name                                                                               |
| ----- | ---------------------------------------------------------------------------------- |
| 1A    | Platform security and issuer foundations (includes issuer administration and RBAC) |
| 1B    | ACS protocol foundation and simulated Visa/Mastercard DS connectivity              |
| 2     | Fraud and decision engine                                                          |
| 3     | Challenge engine                                                                   |
| 4     | Compliance engine                                                                  |
| 5     | Reporting and analytics                                                            |
| 6     | Demonstration and performance testing                                              |
| 7     | Migration, authorised scheme integration and certification                         |

Fraud/decisioning and challenge implementation are **not** absorbed into Stage 1B; each stage keeps its
own acceptance criteria. Neither 1A nor 1B has started.

**Consequences.**

- Stage 1B processes AReq → ARes with an explicit, deterministic simulation outcome policy. Real risk
  decisioning arrives in Stage 2.
- The production security hardening previously scheduled as its own stage (HSM, key management,
  certificate lifecycle, mutual TLS, PCI assessment) is placed in **Stage 7**, alongside migration and
  certification, where production keys, scheme connectivity and a target environment exist.
  Service-to-service authentication (tokens) and the mTLS design remain in Stage 1A.
- **Approval condition (owner, 2026-11-08).** Stage 7 holds only production-specific security
  hardening. All foundational security controls are implemented in **Stage 1A**, and protocol security
  controls in **Stage 1B**; neither may be deferred to Stage 7.
- Performance testing, previously part of the protocol and production stages, is placed in **Stage 6**.
- Portal placeholders, the compliance matrix, and the protocol, security and migration documents are
  updated to match. See [ROADMAP.md](../roadmap/ROADMAP.md).

### ADR-023 GitHub Codespaces development configuration — _Accepted_

**Decision (owner request).** Add `.devcontainer/devcontainer.json`:

- Node 24 dev container image, pinned by digest; Docker-in-Docker feature pinned at 4.1.3.
- `postCreateCommand` installs pnpm 12.16.1, installs dependencies (frozen lockfile) and creates a local
  `.env`. Infrastructure is not started automatically.
- Labelled port forwarding for the portal, gateway and tools. Data-store and broker ports
  (PostgreSQL, Valkey, AMQP, SMTP) are not auto-forwarded. Forwarded ports remain private (the
  Codespaces default).

The Vite dev and preview servers additionally allow the Codespaces forwarding domain, and only when
running inside a Codespace (`CODESPACES=true`), so the portal is reachable through port forwarding while
host-header protection stays in place everywhere else.

**Restart policies (owner request, after the final review).** Every long-running Compose container now
uses `restart: unless-stopped`: infrastructure (PostgreSQL, Valkey, RabbitMQ, Keycloak, Mailpit,
Prometheus, Grafana), the portal and all services. So the stack comes back on its own after a
Codespace or Docker restart. Containers you stop deliberately (`docker compose stop`, `pnpm stack:down`)
stay stopped. The one-off `migrate` job keeps `restart: 'no'`. No other infrastructure was changed.

---

## Stage 1A decisions (proposed, implemented for review)

### ADR-024 Backend-for-frontend sessions at the gateway — _Proposed_

**Decision.** api-gateway is a confidential OIDC client (authorisation code + PKCE) and keeps the
tokens server-side in Valkey, encrypted with AES-256-GCM. The browser holds one opaque HttpOnly
`__Host-` cookie. CSRF: session-bound header token plus Origin check.

**Why.** No token in browser storage (roadmap acceptance criterion), refresh tokens never exposed to
scripts, and one place to enforce idle/absolute expiry. **Alternatives:** a public SPA client with
tokens in memory (exposes tokens to XSS, refresh handling in the browser); a separate BFF service
(another hop with no benefit at this scale). **Consequence:** the gateway depends on Valkey; it fails
closed (503) when Valkey is unavailable.

### ADR-025 Database roles provisioned outside migrations; grants from the catalogue — _Proposed_

**Decision.** Implements the ADR-012 gate. Roles and passwords are created by a separate provisioning
step with an administrative connection (`pnpm db:provision`); migrations run as `atlas_migrator`, which
then applies grants computed from the service catalogue. Migration SQL never names roles.

**Why.** Passwords never appear in migration files or history; the same migrations work under a
company DBA's role scheme; grants cannot drift from ownership. **Alternative:** roles in migrations
(couples schema history to credentials and cluster-wide objects).

### ADR-026 identity-service is the system of record for authorisation — _Proposed_

**Decision.** The IdP authenticates; identity-service stores users, roles, permissions and issuer
memberships and resolves a principal per request (cached ≤ 10 s in each service). Role or group claims
in tokens are not used. Users are provisioned at the IdP by identity-service through the Keycloak Admin
API, with an emailed invitation; ATLAS never handles passwords. System roles and the permission catalogue are
synchronised into the database by the migration tool, not by the running service (ADR-035).

**Why.** Tenant memberships and fine-grained permissions belong to ATLAS, change often and must be
audited; keeping them out of tokens means changes apply within seconds rather than at token renewal, and
the IdP stays replaceable (company IdP in Stage 7). **Cost:** one cached lookup per request.

### ADR-027 Service tokens per callee audience; user token forwarded and re-verified — _Proposed_

**Decision.** Each calling service obtains a client-credentials token per callee (scope `aud-<callee>`);
Keycloak only grants audiences configured for the caller. Callees verify audience, issuer, expiry and
caller per route. For user requests the gateway also forwards the user's access token
(`x-atlas-user-token`), which each service verifies itself.

**Why.** A stolen token is only good for one callee; the call graph is enforced twice; a compromised
gateway cannot invent users. **Alternative:** gateway-asserted identity headers (trusted subsystem) —
rejected as weaker. mTLS is the Stage 7 transport layer (SECURITY_MODEL.md).

### ADR-028 One audit event, outbox delivery, hash-chained append-only store — _Proposed_

**Decision.** All producers emit `atlas.platform.activity-recorded.v1`. PostgreSQL producers write it in
the same transaction as the change (transactional outbox); the gateway uses a durable Valkey list.
audit-service stores it idempotently (event id as key) in a per-tenant SHA-256 hash chain, append-only
at the privilege, trigger and API levels. Before/after values are recorded for allow-listed
non-sensitive fields only.

**Why.** "A change cannot commit without its audit event" (roadmap 1A-8) and no loss during broker
outages. **Change from Stage 0:** the earlier example contract `configuration-changed.v1` carried field
names only; the owner asked for before/after information, so values are now recorded for allow-listed
fields, and the contract rejects credential-like field names. `configuration-changed.v1` remains as an
unused example contract.

**Review note (final review; not a decision change).** The roadmap's 1A-8 wording names
`configuration-changed` events; this ADR substitutes `activity-recorded.v1` (final review F-10). This
substitution needs the owner's explicit acceptance. The hash chain proves the integrity of what is
stored, not who produced it. audit-service accepts an event when its envelope `source` is a
registered producer, but `source` is not authenticated while every service shares one RabbitMQ
account (ADR-031) and one Valkey credential (the gateway's outbox). Producer authenticity is
therefore a Stage 1B entry condition, not a property of Stage 1A.

### ADR-029 Jaeger as the local trace backend — _Proposed_

**Decision.** `jaegertracing/jaeger:2.22.0` (Apache-2.0) receives OTLP directly; Grafana gets a Jaeger
datasource. **Why:** permissive licence, single container, query API used by an automated trace test.
**Alternative:** Grafana Tempo (AGPL-3.0, more moving parts). Services only speak OTLP, so the backend
is replaceable.

### ADR-030 A second factor is required for platform-wide permissions — _Proposed_

**Decision.** Platform users must enrol TOTP (required at invitation; pre-enrolled for local demo
accounts). The IdP reports the methods used in `amr` (configured AMR references `pwd`/`otp`); the
gateway and every service ignore platform-wide permissions when `amr` lacks a second factor.
Issuer users may enrol optionally.

**Amended (security remediation).** Granting platform roles to an existing account (an issuer user
promoted, or an invitation that matches an existing account) now also requires TOTP enrolment at the
identity provider when the account has no second factor, and ends the account's provider sessions, so
the next sign-in goes through enrolment. Until then the account holds no platform permission (the
`amr` rule above), so the promotion fails closed.

**Amended (final review L-5; owner decision).** The second-factor rule is mandatory in every
environment and has no kill switch. The former `PLATFORM_MFA_REQUIRED` setting, and the interim
guard that allowed it to be `false` when `ATLAS_ENV` was `development` or `test`, are removed:
`compose.yaml` defaults `ATLAS_ENV` to `development`, so a deployment that forgot to set it could
otherwise have run with MFA disabled. No environment variable, configuration value or service option
disables the rule; `applyMfaPolicy` (service-kit) takes no switch, and a stale
`PLATFORM_MFA_REQUIRED` in the environment is ignored. Development and test use TOTP-enrolled
accounts or test tokens whose `amr` includes `otp`. The `amr` rule itself is unchanged in the
gateway and every service.

**Amended (F-02; owner decision D-6, 2026-12-09; approved design, not implemented).** This amendment
records decision D-6 of ADR-039. The owner approved that decision only; ADR-030 as a whole remains
_Proposed_ and is not accepted by it. Approved future design: in production, a person approving a
replay, discard, offboarding decision or break-glass retirement (ADR-039) must have authenticated with
phishing-resistant WebAuthn: `amr` contains `hwk`, and `auth_time` from the verified token is within
the approval freshness limit (its value is an open owner decision; ADR-039). TOTP alone (`otp`)
will not be enough for these approvals. The approval functions will check this in the database, and
the identity provider will map its WebAuthn authenticator to the `hwk` AMR reference. **Current
behaviour:** none of these approval functions exists; only `pwd` and `otp` are mapped; ATLAS does not read `auth_time`. Other environments will keep
the second-factor rule above for these approvals. The general rule for platform-wide permissions is
unchanged. Acceptance gate: AM-14 (SECURITY_MODEL "F-02 implementation acceptance matrix"), open.

### ADR-031 Event contracts may have several producers — _Proposed_

**Decision.** `defineEvent` accepts `producers` (still accepts a single `producer`); publishers must be
listed. Needed because several services emit audit activity. Additive change to `@atlas/contracts`.

**Review note (final review; not a decision change).** The producer list is checked against the
envelope's self-declared `source`. While all services share one RabbitMQ account, any service, or
anyone holding the broker credentials, can publish an event that names any listed producer. Per-service
broker users with validated `user-id`, and audit-service checking the authenticated publisher, are
a Stage 1B entry condition (SECURITY_MODEL.md, "Known limitations").

### ADR-032 Cross-tenant access returns 404 and is audited on the platform chain — _Proposed_

**Decision.** A user with no access to an issuer gets 404 for any of its resources (403 only inside an
issuer they belong to). The denial is recorded on the platform audit chain with the target issuer in
metadata, not in the target issuer's own trail.

**Why.** Existence is not disclosed, and one issuer's auditors never see another issuer's users.

## Stage 1A security remediation decisions (proposed, for review)

### ADR-033 Stage 1A stores synthetic records only, enforced by the database — _Proposed_

**Decision.** Every issuer and every user is synthetic in Stage 1A, whatever `ATLAS_ENV` says. Services
always write `is_synthetic = true`; `CHECK` constraints (`tenant_stage_1a_synthetic_only`,
`user_account_stage_1a_synthetic_only`) refuse anything else for every role, including the migrator;
user email addresses and issuer support contacts must use reserved domains (RFC 2606 / 6761:
`*.test`, `*.example`, `*.invalid`, `*.localhost`, `example.com/.net/.org`), checked by the contracts and
by constraints that use the same pattern text (`syntheticEmailDomainPattern`).

**Why.** Previously `is_synthetic` followed `ATLAS_ENV`, so a deployment labelled staging or
production would silently have created "real" records with no production controls in place.
**Alternative rejected:** an environment variable or flag that permits real records — one
misconfiguration away from real personal data in a system that is not ready for it.

**How real records will be introduced (future, not Stage 1A).** Only through a reviewed change that
(1) is recorded as a new ADR naming the stage and the environments concerned; (2) ships a migration
that replaces these constraints with a rule tied to a controlled data-classification attribute, rather
than dropping them, together with the controls real data needs — retention and deletion, DPIA and
records of processing, access review, encryption at rest, backup handling and breach procedures
(SECURITY_MODEL.md, "Future requirements"); (3) introduces an explicit, audited operator action for
creating a non-synthetic issuer or user (never a default); and (4) keeps synthetic and real data
separable for reporting and deletion. The synthetic constraints stay in every database used for
development, test and simulation.

### ADR-034 Row-level-security context held by the database, set once per transaction — _Proposed_

**Decision.** `inScope()` declares the tenant context with `<schema>.begin_tenant_context(scope,
tenant_ids)`, a `SECURITY DEFINER` function that records it in `<schema>.tenant_context`, keyed on the
backend and the transaction id, and refuses a second declaration in the same transaction. Policies read
the context through `SECURITY DEFINER` accessors. The service role has no privilege on the table, and the
session settings `atlas.scope` / `atlas.tenant_ids` are no longer read by anything.

**Why.** Any role can change a custom setting with `set_config()`, so the previous design could be
widened by one injected expression inside a tenant-scoped query: it guarded only against forgetting a
tenant predicate. The new context cannot be changed by the statements running inside it and cannot
outlive its transaction on a pooled connection.

**Limits, stated plainly.** Code holding the service's database credentials and able to run its own
transactions (a compromised service process) can still declare platform-wide scope, because the service
legitimately does so for platform administrators, principal resolution and the audit consumer, and it
can declare any tenant list, because the function validates only the form of a declaration (scope value,
no nulls, no list with `all`) — the database does not know the end user, so it cannot know which
tenants they may act for. RLS is therefore a defence against query mistakes and injection within a
request — on the four tables that have policies (`issuer.tenant`, `issuer.tenant_configuration`,
`identity.tenant_role_assignment`, `audit.audit_record`), not on the outboxes or
`identity.user_account`, which hold tenant-attributable data without RLS (final review F-02;
remediation before Stage 1B) — and **not** against a compromised service process. Closing that needs the database to verify a
credential the service cannot mint, which is not achievable in Stage 1A without changing the
architecture. The precise boundary (what the database prevents, what the application prevents, what a
compromised process can still do) is in SECURITY_MODEL.md, "Tenant isolation", and each property is
asserted by `database-security.test.ts`, including the residual risk itself. **Options for production
(not chosen yet):** separate deployables (and database roles) for platform-wide and tenant-scoped work,
so a tenant-facing process has no role that can declare `all` (tenant lists stay unchecked); or a
context signed by a component the service does not control (e.g. the gateway) and verified in the
database, which also checks tenant lists; ideally both. **Costs accepted:** every scoped transaction is assigned a transaction id (more xid
consumption, a write to an unlogged table); the context table is not replicated to standbys, so read
replicas would need a different mechanism.

### ADR-035 The database enforces permission scopes and protects system roles — _Proposed_

**Decision.** `@atlas/contracts` remains the only definition of permissions, scopes and system roles.
The migration tool copies it into `identity.permission` and the system roles after every run
(`database/src/catalogue.ts`, audited through the identity outbox). Triggers refuse any role permission
that is unknown, duplicated or not allowed at the role's scope, and any catalogue change that would
leave a role in that state; row-level security on `identity.role` makes system roles read-only for the
service role. identity-service no longer writes system roles at start-up; it verifies that the database
matches the catalogue it was built with and is not ready otherwise.

**Why.** The documentation claimed a database constraint that did not exist; a direct write with the
identity-service credentials could have placed platform-only permissions in an issuer role.
**Alternative rejected:** a hand-maintained SQL list of permissions — a second catalogue that would
drift from the contracts.

### ADR-036 Privilege ceiling, no self-change and last-administrator protection for platform and issuer administration — _Proposed (revised for F-08)_

**Revision history.** First proposed with Stage 1A for platform administration only. Revised on
2026-12-11 for final-review finding F-08. The revision applies the owner's F-08 decisions of that
date and makes the four revisions this ADR previously listed as required before acceptance (see
"Revisions made" below). The ADR stays _Proposed_: the owner has approved the decisions it applies,
but has not accepted the revised ADR, and F-08 is not closed by it. Amended on 2026-12-12 with
the owner's decisions of that date: corrections F1 and F2 to the database check (rule 4) and the
onboarding scope (rule 3).

**Decision: platform administration (unchanged).** A caller may grant or remove platform roles,
change the status of a platform user, or create or change a role only within the permissions they
hold platform-wide themselves. Nobody may change a role they hold. "Inviting" one's own email address
counts as changing one's own roles and is refused. The last active Platform Super Admin cannot be
demoted or disabled. Refusals are audited (`access.denied`, reason `privilege-ceiling` or
`self-change`).

**Decision: issuer administration (revised, F-08).**

1. **Issuer-role privilege ceiling.** Within an issuer, a caller may assign or remove an issuer
   role, system or custom, only if the role's complete permission set is contained in the permissions
   the caller currently holds for that issuer. Those are the permissions of the caller's own
   membership of the issuer, plus their platform-wide permissions after the MFA rule (ADR-030), as
   `authorizer(principal).can(permission, tenantId)` computes them. The ceiling applies to:
   - invitations: every requested role;
   - role changes: every role added and every role removed;
   - removal from the issuer: every role the user holds there;
   - enabling or disabling an account: every role the user holds, in each of the user's issuers,
     together with `issuer.users.manage` in each of them. This applies whether or not the account
     also holds platform roles; platform roles additionally need `platform.users.manage` within the
     platform ceiling.
2. **Applies to every caller.** Issuer users and platform users are treated alike, including
   platform users who have taken control of an issuer (ADR-040). Take control grants nothing, so
   their ceiling is their own platform permissions. View as issuer stays read-only (ADR-040) and
   cannot reach these endpoints. Custom roles are created and changed only by holders of
   `platform.roles.manage`, under the platform ceiling above.
3. **The last active issuer administrator is protected.** No actor, including a Platform Super
   Admin, may remove, demote or disable an issuer's last active `issuer-administrator`. "Active"
   means the account status is `active` and the person has signed in since joining that issuer
   (amended when F-08 was integrated with F-02, 16 December 2026; see ADR-043 "Together with the
   last-administrator rule"). A change is refused when it would leave an issuer that had
   at least one active `issuer-administrator` with none. The rule holds in every issuer status:
   `onboarding`, `active`, `suspended`, `offboarding` (pending, ADR-041) and `offboarded`.
   Including `onboarding` is an owner decision (2026-12-12). The rule does not require any issuer,
   onboarding or otherwise, to have an administrator: an issuer with none is administered as
   usual, and the rule starts to protect its administrator once one is active. Whether activation
   should require an active administrator is a separate question, not decided here.
4. **Enforced transactionally in the database.** identity-service checks the rule before writing.
   The identity database enforces it independently, with deferred constraint triggers on
   `identity.tenant_role_assignment` (delete, update) and `identity.user_account` (status update).
   The triggers are checked at commit, so a transaction may replace a user's roles in one step. Each
   check takes a transaction-scoped advisory lock per issuer, held until commit, so the checks of
   concurrent transactions run one after another. Under `READ COMMITTED`, which the services use,
   the second of two concurrent demotions sees the first one's commit and is refused.
   `SERIALIZABLE` detects the conflict itself. `REPEATABLE READ` would read a stale snapshot, so the
   check refuses to run under it with SQLSTATE `25000` (`invalid_transaction_state`) and no
   constraint name; the transaction rolls back, and the service treats it as an internal error, not
   as a last-administrator refusal, and records no such audit event (correction F2). A
   last-administrator refusal raises SQLSTATE `23514` with constraint name
   `issuer_last_administrator`; the service maps it to `409` and audits it.

   The two trigger functions are `SECURITY DEFINER`, owned by the migrator, which row-level
   security does not restrict, so they see every membership of the issuer whatever tenant context
   the transaction declared. The shared check function they call,
   `identity.assert_issuer_keeps_administrator`, is `SECURITY INVOKER` (correction F1): called from
   a trigger it runs with the migrator's rights; called directly by a service role, which is
   granted `EXECUTE` on every function, it runs under that role's row-level security and so cannot
   reveal whether another issuer has an active administrator. All four functions have a fixed
   `search_path`.

5. **Offboarded issuers are frozen.** Normal membership administration of an `offboarded` issuer
   is refused: invitations, role changes and removals. Any exceptional recovery must use a
   separately authorised and audited mechanism. No such mechanism exists, and this ADR does not
   create one. While offboarding is pending (`offboarding`, cancellable), membership administration
   continues under rules 1 to 4.
6. **Refusals are audited.** Each refusal is recorded as `access.denied` in the issuer's trail,
   with actor, route and method, and one of these reasons:
   - `privilege-ceiling`, with `missingPermissions`;
   - `last-issuer-administrator`, with `source` `service` or `database`;
   - `issuer-offboarded`;
   - `last-platform-super-admin` (the account-status refusal of the platform rule above, now
     audited);
   - `self-change`, unchanged.

**Why.** Without the ceiling, any holder of `issuer.users.manage`, however narrow their role, could
make a second account an `issuer-administrator` or hand out permissions they lack. Without the
last-administrator rule, an issuer could be left with nobody able to administer it, and that could
only be repaired from the platform. The database rule keeps the invariant if a code path skips the
service check, and when two administrators are demoted at once.

**Consequences.**

- **Platform Administrator can assign no built-in issuer role.** The built-in
  `platform-administrator` role lacks `authentication.read`, `fraud.rules.read`, `compliance.read`
  and `reports.read`. Every built-in issuer role contains at least one of them, so today only a
  Platform Super Admin, or a role holding those permissions, can assign them. Changing the
  Platform Administrator role would be a separate owner decision; this ADR does not change it.
- **Built-in Issuer Administrator can assign only part of the catalogue.** It can assign or remove
  `issuer-administrator`, `fraud-analyst` and `customer-support`. It cannot assign `fraud-manager`
  (`fraud.rules.manage`), `compliance-officer` (`compliance.manage`), `operations-manager` or
  `reporting-user` (`reports.export`).
- **Invited administrators do not count.** An `issuer-administrator` whose account is still
  `invited` (never signed in) is not active, so an issuer whose only administrator is invited is not
  yet protected.
- **Some accounts cannot be disabled.** Disabling an account that is the last active
  `issuer-administrator` of any issuer, including an offboarded one, is refused. Another active
  administrator must be added first, or, for an offboarded issuer, the exceptional mechanism of rule
  5 must be used.

**Limits.** The database enforces the last-administrator rule but not the ceiling, which depends on
the caller's principal; the ceiling is enforced in identity-service. Whether an issuer is offboarded
is checked through issuer-service's API before the transaction, because identity-service cannot
read the issuer schema. If offboarding completes between that check and the commit, the change
still succeeds. Table owners (the migrator) can disable triggers; service roles cannot.

**Revisions made (the four previously required).**

1. Issuer-role exception removed: rules 1 and 2.
2. Last active `issuer-administrator` protected against removal, disabling and demotion: rules 3
   and 4.
3. Refusals audited with recorded reasons: rule 6.
4. Regression tests:
   - `tests/integration/issuer-role-ceiling.test.ts` covers custom and system role escalation,
     invitations, role changes, take control, last-administrator removal, demotion and disabling,
     onboarding, suspended, pending-offboard and offboarded issuers, an onboarding issuer with no
     administrator, concurrent demotions at the service and database levels, the function security
     modes and direct calls (F1), the `REPEATABLE READ` refusal (F2), and audit records.
   - `tests/integration/identity-escalation.test.ts` covers the existing platform protections.
   - `tests/system/issuer-management.test.ts` runs against the full stack.

**Status.** _Proposed (revised for F-08)._ Implemented on the F-08 branch for review. Accepting the
revised ADR, closing F-08 and closing Stage 1B entry condition 3 each need the owner's decision and
an independent review of the evidence. None has happened.

### ADR-037 Event ordering is best effort; consumers are idempotent and order-independent — _Proposed_

**Decision.** ATLAS does not guarantee event order, within one producer or across producers. The
transactional outbox guarantees no loss, at-least-once delivery, no double publish by concurrent relays
(`FOR UPDATE SKIP LOCKED`) and that a poison row can neither block the outbox nor be dropped. As best
effort, one relay publishes the rows it can see in insertion order (`relay_sequence`, replacing
`created_at`) and keeps that order through a broker outage of any length. Every consumer must be
idempotent (keyed on the event id) and must not depend on arrival order; a future consumer that applies
state changes must compare a per-aggregate version carried in the event.

**Why.** Investigation of the Stage 1A outbox showed that the documented "commit order" was not
provided: `created_at` is the transaction's start time, so one transaction's events were unordered and
overlapping transactions could be relayed out of commit order; several relay instances publish
concurrently; consumers handle up to `prefetch` messages at once and retry failures after later ones;
and the poison rule set rows aside during a long broker outage, reordering and delaying them. The only
consumer in Stage 1A, audit-service, needs no order: records are deduplicated by event id and each chain
is hashed in storage order under a per-chain lock, so any arrival order yields a valid chain
(`outbox-ordering.test.ts`). **Changes made:** insertion-order relay; a row is set aside only once a row
behind it has published (an outage is no longer mistaken for poison), in both the PostgreSQL relay and
the gateway's Valkey outbox; unreadable gateway entries are kept, not deleted; a relay that loses its
database connection no longer crashes the process. **Alternative rejected:** strict ordering through a
single active relay per outbox (advisory lock) plus commit-ordered sequencing — it would serialise
publishing and allow one poison row to stall everything behind it, and would still be undone by
concurrent consumers and retry queues; no consumer needs it. If a later stage needs per-aggregate order
(for example card status), the preferred design is an aggregate version checked by the consumer, not a
global order.

### ADR-038 Quorum delay queues and at-least-once dead-lettering; versioned queue topology — _Proposed_

**Decision.** Every queue of a subscription is a durable quorum queue, and every queue that
dead-letters does so at least once: main queue `<service>.<name>.v2` and delay queues
`<service>.<name>.v2.retry.<n>` declare `x-dead-letter-strategy: at-least-once` with `x-overflow:
reject-publish`; the main queue also declares `x-delivery-limit: 20`. The dead-letter queue
`<service>.<name>.v2.dlq` declares `x-delivery-limit: -1`. Because RabbitMQ cannot change these
arguments on an existing queue, the queues get new (`.v2`) names; version-2 consumers unbind and drain
the version-1 queues automatically, and an operator tool retires them (refusing while they hold
messages or have consumers) or rolls back. Delivery stays at least once; consumers stay idempotent.
Details, migration and rollback: [MESSAGING.md](../architecture/MESSAGING.md).

**Why.** Final review F-01: a real broker restart (`broker-restart.test.ts`) lost events waiting in
the classic delay queues. On recovery the broker dead-lettered them to the main quorum queue at most
once, before that queue had a leader ("leader not known. Command is dropped"). Verified against
RabbitMQ 4.4.0: with at-least-once dead-lettering an expired message whose target is unavailable stays
in its source queue and is delivered later; with the default strategy, **or with at-least-once but
without `reject-publish`**, it is dropped. The main queue's path to the dead-letter queue had the same
weakness. The investigation found a second loss path: the version-1 dead-letter queue inherited RabbitMQ
4's default quorum delivery limit (20) with no dead-letter target, so a dead letter inspected and
returned 20 times was deleted; poison messages were therefore not reliably recoverable. Redeclaring
existing queues with the new arguments is refused (`406 inequivalent arg`), and `queue.delete` with
`if-empty` is not supported for quorum queues (it closes the connection), which shaped the retirement
design (consumer-count precondition instead).

**Alternatives rejected.** _Broker policies_ (`dead-letter-strategy`, `overflow` applied by policy to
existing queues): avoids renaming, but the guarantee would live in broker configuration outside the
code and outside the tests of each environment, and a missing policy silently restores at-most-once.
_Consumer-side moves only_ (the consumer publishes every dead letter and every retry return itself):
cannot cover TTL expiry or the delivery limit, which only the broker performs. _A delayed-message
plugin_: not a quorum queue, keeps delayed messages in a non-replicated store. _Deleting and
re-creating the queues_: loses whatever they hold.

**Consequences.** Recovery of messages that expire during broker recovery may take up to the broker's
dead-letter confirm timeout (3 min). Duplicates remain possible and are absorbed by idempotent
consumers. A rollback reintroduces at-most-once dead-lettering until version 2 is redeployed. The local
broker is a single node; replication (three nodes) is a production requirement (Stage 7).

**Final verification (review of this ADR's implementation).** Three further loss paths were closed:
internal publishes straight to a queue (retries, dead-letter copies, moves, replays) are `mandatory`,
because the default exchange confirms and drops a message for a deleted queue; version-2 consumers
re-unbind the version-1 queue on every poll and retirement unbinds it before checking, so a binding
re-created by a version-1 instance cannot outlive it; rollback refuses while version-2 consumers run,
declares the version-1 dead-letter queue, and finishes only after a final empty pass. Replay keeps the
failure history in `x-atlas-death-history`, because RabbitMQ 4 restarts `x-death` when a replayed
message dies again.

**Amended (F-02 ninth pass; owner decision D-10, 2026-12-09; approved design, not implemented).**
This amendment records decision D-10 of ADR-039. The owner approved that decision only; ADR-038 as a
whole remains _Proposed_ and is not accepted by it.

- **Current behaviour (F-02 branch, ADR-039 slice A, 17 December 2026):** each service connects as its
  own broker user with no configure permission, and the topology is provisioned from
  `infrastructure/docker/rabbitmq/definitions.json` when the broker starts. Production consumers check
  their main queue passively and fail closed if it is missing. `messaging-topology replay` is removed:
  only custody-service replays. `status`, `retire` and `rollback` stay, run with the broker
  administrator. On RabbitMQ 4.4.1 a passive declare needs _some_ permission on the object, not
  configure (tested), so N9-12 does not apply to a queue the user may read; it does apply to the delay
  and dead-letter queues, which are therefore not checked (a send to a missing one is returned,
  `mandatory`). Deviations from the approved design are listed under ADR-039, "Slice A".
- **Approved future design:** runtime services will no longer declare queue topology. A separate
  deploy job, using a `topology_deploy` broker user that exists only in that job, will declare and
  bind the version-2 queues, exchanges and dead-letter arguments, and runtime service users will hold
  no configure permission. On start, a consumer will check that its queues exist without redeclaring
  them and fail closed if they are missing. RabbitMQ's passive declare needs configure permission
  (ninth-pass finding N9-12), so that check will use read-only management API endpoints or a consume
  attempt. The version-1 drain, `retire` and `rollback` will move into the deploy job and the operator
  tool; deleting a queue (configure) will be limited to that job; read still implies purge (residual
  risk R-04). Direct DLQ replay will be replaced by custody replay (ADR-039). None of this is
  implemented; acceptance gates AM-16, AM-17, AM-19 and AM-20 are open.

**RabbitMQ version.** The broker facts in this ADR were obtained with RabbitMQ 4.4.0. The owner
approved the RabbitMQ 4.4.1 pin on 13 December 2026 (**D-12**, lifecycle blocker register), and
`compose.yaml` references
`rabbitmq:4.4.1-management-alpine@sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a`
(multi-platform index; the index and the linux/amd64 and linux/arm64/v8 manifests verified; see
[F02_S0_RABBITMQ_DIGEST.md](../security/F02_S0_RABBITMQ_DIGEST.md)). Every broker test on the F-02 branch
has run against that digest. D-12 covers the version, the digest verification, the controlled pin and
upgrade, and the associated testing; it is **not** a production deployment approval. The upgrade test on
a copy of the existing development volume is outstanding, and the shared development broker still runs
4.4.0 until it is recreated. **Neither the 4.4.0 facts nor the preliminary 4.4.1 baseline satisfy F-02
gate AM-17 by themselves**; AM-17 passes only when every required broker verification passes on the
pinned digest.

_Correction (21 December 2026)._ The F-02 branch text of 16 to 21 December said that whether this digest
was the one approved for AM-17 was "for the owner to confirm". That was wrong: D-12 had been recorded only
in uncommitted work in the main working tree, which the branch did not contain. The owner confirmed on
21 December 2026 that D-12 approved exactly this digest on 13 December. The 16 December authorisation of
4.4.1 for isolated testing of ADR-039 stands as a separate, later record.

---

## F-02 design decisions (owner-approved design; implementation pending)

### ADR-039 F-02 dead-letter custody, replay, discard and retirement controls — _Accepted (design)_

**Decision (approved design, not implemented).** Dead letters of replayable subscriptions will be
held in PostgreSQL custody, reachable only through `SECURITY DEFINER` functions owned by
`atlas_ops_definer` (NOLOGIN). Every replay, discard, offboarding decision and break-glass retirement
request will be bound to an RFC 8785 (JCS) SHA-256 digest of the request, and the database will
enforce these approval rules:

- **Replay:** two-person approval in production (the approver differs from the requester).
  Single-person approval is permitted only in non-production deployments whose
  `ops.allowed_approval_mode` lists it; the database refuses single-person mode in production.
- **Discard:** two-person approval in every environment (D-7).
- **Offboarding decision:** two-person approval in every environment. Retirement binds the digest of
  this record; a tenant status of `offboarded` alone is not proof of authorised offboarding.
- **Break-glass retirement:** two-person approval in every environment, bound to the digest of the
  offboarding decision record. The retirement approver differs from the requester and from both
  people who approved the offboarding (D-8). Retirement is refused until 7 calendar days after the
  successful execution of the offboarding decision (D-9).
- **Every approver** authenticates with a second factor within the approval freshness limit, taken
  from `auth_time` in verified tokens (not the gateway session time); in production with
  phishing-resistant WebAuthn, `hwk` (D-6; ADR-030 amendment).

Owner decisions (2026-12-09):

| ID   | Decision                                                                                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D-1  | `max_replays` = 3 per lineage                                                                                                                                                           |
| D-2  | Custody payload retention = 30 days                                                                                                                                                     |
| D-3  | Custody metadata retention = 400 days                                                                                                                                                   |
| D-4  | `send_window` = 10 minutes                                                                                                                                                              |
| D-5  | `auto_resend_limit` = 3                                                                                                                                                                 |
| D-6  | Phishing-resistant WebAuthn (`hwk`) is mandatory for production approvers                                                                                                               |
| D-7  | Discard requires two-person approval; metadata and audit evidence are retained; the payload is purged only after a successful authorised discard; a discarded record cannot be replayed |
| D-8  | The retirement approver differs from both people who approved the offboarding                                                                                                           |
| D-9  | Cooling-off = 7 calendar days from the successful execution of the offboarding decision                                                                                                 |
| D-10 | Revise ADR-038 so runtime services no longer declare topology                                                                                                                           |
| D-11 | Request lifetime = 24 hours; execution window = 4 hours                                                                                                                                 |

**Open owner decision.** The value of the approval freshness limit is not set by D-1 to D-11. It
remains an open owner decision and must be decided and recorded before F02-S3 begins (gate AM-14).

**Why.** The F-02 ninth-pass design validation ("ATLAS F-02 – ninth-pass design validation",
2026-12-09, held outside the repository) answered the design questions on replay custody, approval,
the catalogue test and retirement; the owner approved the design with the decisions above. The
definitions a gate relies on must be recorded in the repository before that gate can pass
(SECURITY_MODEL "F-02 implementation acceptance matrix", "Design reference").
No F-02 finding is resolved by this approval. Delivery stays at least
once; ATLAS does not claim exactly-once delivery.

**Consequences.** Bounded duplicates remain possible on crash paths, so consumers of replayable
subscriptions stay idempotent (ADR-037). A send already handed to the broker cannot be recalled (at
most `send_window`). The residual risks of the ninth pass are accepted only when the gates in
SECURITY_MODEL "F-02 implementation acceptance matrix" pass and are independently reviewed.

**Relationship to ADR-030 and ADR-038.** D-6 and D-10 are recorded as amendments to ADR-030 and
ADR-038. Approving those two decisions does not accept either ADR as a whole; both remain _Proposed_
until the owner accepts them separately.

**Scope.** This ADR covers dead-letter custody, replay, discard, the offboarding decision and
break-glass retirement only. It does **not** decide the tenant-isolation controls for
`issuer.outbox`, `identity.outbox` or `identity.user_account`. Their design, catalogue entries,
database-enforced controls and cross-tenant tests remain outstanding parts of Stage 1B entry
condition 1 and need their own owner-approved decision.

**Current behaviour.** None of the above exists yet. Dead letters stay in the broker DLQs and are
replayed directly (ADR-038, MESSAGING.md). Issuer offboarding is a single-person operation today: one
user holding `issuer.status.manage` requests it, with no second approver and no decision record; the
issuer becomes `offboarding` (pending, cancellable) and issuer-platform-service sets `offboarded` when the
grace period ends (ADR-041). The two-person offboarding decision is an approved design, unimplemented until
F02-S6 and its acceptance gates (AM-13, AM-18) pass.

**Finding on tenant isolation (15 December 2026).** Dead letters have no tenant isolation today, so under
the owner's direction this blocks the closure of F-02. The finding, and the milestone for this ADR, are in
[F02_DEAD_LETTER_CUSTODY.md](../security/F02_DEAD_LETTER_CUSTODY.md).

**Status.** Design approved. Slice A (below) is implemented on the F-02 branch under the owner's
authorisation of 16 December 2026; slice B is not. No acceptance gate is claimed as passed until it is
independently verified. This ADR does not resolve or narrow Stage 1B entry condition 1 (ROADMAP
"Stage 1B entry conditions"), which stays open with the other three.

#### Slice A: tenant isolation and custody (implemented 17 December 2026, commit `5961b37`)

_Implemented, Tested; not Independently verified._ Authorised by the owner on 16 December 2026 ("slice A
for dead-letter tenant isolation and custody controls").

- **A1 broker users.** One broker user per service (`infrastructure/docker/rabbitmq/service-users.txt`).
  None may configure, write to the default or dead-letter exchange, or read a dead-letter queue, except
  custody-service, which alone reads them. Publishers set `user-id`, which the broker checks; production
  consumers accept an event only if that sender may speak for its source, and record the real sender
  when they set a message aside.
- **A2 custody.** `custody-service` (port 4016, schema `ops`): `ops.dead_letter` and
  `ops.dead_letter_replay`, forced RLS, no table privilege for either login. Functions serve one owner
  at a time: one issuer, from that issuer's own context, or the platform, from platform-wide scope,
  which cannot reach an issuer's rows.
- **A3 ingest.** A dead letter is acknowledged only after its commit; duplicates are recognised;
  failures back off. The owner is derived in the database; unverified, conflicting or unreadable
  messages belong to nobody and cannot be replayed.
- **A4 replay.** `POST /v1/dead-letters/replays` (`platform.dead-letters.replay`, platform-only): one
  owner, 1 to 50 messages, a reason. The database releases them only with one matching audit event
  each, in the same transaction and in that owner's trail. At most 3 replays (D-1); a lost outcome
  may be retried after 10 minutes (D-4). Direct DLQ replay is removed.

Tests: `tests/integration/dead-letter-custody.test.ts`, `database-tenant-isolation.test.ts`,
`scripts/compose-secrets.test.mjs`, `packages/service-kit/src/topology.test.ts`; weakening tests in
`tests/evidence/f02/`.

**Deviations from the approved design. Each needs the owner's approval, or is closed by slice B.**

1. **Function owner.** The custody functions are owned by `atlas_migrator`, like every other schema
   object, not by a NOLOGIN `atlas_ops_definer`. Forced RLS binds them to the caller's declared context
   instead. A compromised migration job can read custody payloads.
2. **One person replays.** Slice A has no approval step: one holder of `platform.dead-letters.replay`
   replays, with a reason, audited. The approved design requires two people in production, so slice A
   is not fit for production until slice B.
3. **Topology from broker definitions.** The broker loads the topology at start (`definitions.json`),
   not a deploy job with a `topology_deploy` user (D-10). The broker administrator remains, for
   operators and tests; no service is given it.
4. **Version-1 drain.** Production consumers no longer drain version-1 queues, which their users may
   not touch. Those must be drained (by a running main-branch release) before this one is deployed.
   Messages in flight at the change carry no `user-id` and end in custody as unverified.
5. **No retention yet.** Payloads and metadata are kept indefinitely; D-2 and D-3 belong to slice B.
6. **Replay count from a header.** The count is read from `x-atlas-replays`. A sender can only lower
   it for its own messages; the database refuses a fourth replay of a row it holds.
7. **custody-service holds both of its logins.** It serves platform staff only and is itself the
   dedicated process, so it has no separate platform process (unlike issuer, identity and audit).

**Resolution of the deviations (22 December 2026).** The list above records slice A as first committed.
It is kept unchanged. Present state, on branch `security/f02-tenant-isolation` (commits `03bdc37`,
`3573568`):

| #   | Present state                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Disposition                                    |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| 1   | **Restored to the design.** Migration `20261221090000_custody-replay-hardening` and `database/src/roles.ts`: the five custody `SECURITY DEFINER` functions are owned by NOLOGIN `atlas_ops_definer`, with no attributes and privileges only on `ops`. Tested (`dead-letter-custody`, `database-tenant-isolation`); mutation-checked. Residual: `atlas_migrator` is a member of the definer, so a compromised migration job can still read custody payloads, as for every schema. | Resolved                                       |
| 2   | **Enforced in the database.** `request_dead_letter_replay` refuses with `DL403` unless `ops.allowed_approval_mode` lists `single-person`. `db:migrate` lists it only when `ATLAS_ENV` is explicitly development, test or simulation, and removes it for staging and production. Single-person replay is therefore impossible in production until slice B. Tested; mutation-checked.                                                                                              | Resolved for slice A; production needs slice B |
| 3   | Unchanged. No service holds the broker administrator credential (`scripts/compose-secrets.test.mjs`).                                                                                                                                                                                                                                                                                                                                                                            | **Approved by the owner** (D-19, 22 December)  |
| 4   | **Procedure and preflight.** `docs/security/F02_LEGACY_DLQ_CUTOVER.md` and `messaging-topology preflight [--require-retired]`, read-only, exit 1 while version-1 queues hold messages. No production deployment has existed, so no production queue holds version-1 messages.                                                                                                                                                                                                    | Resolved                                       |
| 5   | Unchanged. Retention (D-2, D-3) is slice B.                                                                                                                                                                                                                                                                                                                                                                                                                                      | Deferred to slice B; production blocker        |
| 6   | **Counted in the database.** A release counts toward D-1's limit of 3 per lineage (subscription and payload digest), including releases whose outcome is unknown. The header is no longer trusted for the limit. Tested; mutation-checked.                                                                                                                                                                                                                                       | Resolved                                       |
| 7   | Unchanged. Its permissions are platform-only, the gateway is its only caller, and issuer users receive `403` (`dead-letter-custody` tests).                                                                                                                                                                                                                                                                                                                                      | **Approved by the owner** (D-20, 22 December)  |

Reason text with control characters is now refused by both the contract and the database.

**Owner decisions on slice A (22 December 2026).** Each approval is subject to the documented technical
justification, compensating controls and residual-risk assessment, as the owner required:

- **D-19, deviation 3 (topology from broker definitions).** _Justification:_ a broker that loads its topology
  at start needs no runtime configure permission, which is what D-10 protects. No service holds the
  administrator credential (`scripts/compose-secrets.test.mjs`). _Compensating controls, required before
  production:_ the administrator credential is kept outside service hosts and service environments, rotated,
  and its use logged (PR-12). _Residual risk (Medium):_ whoever holds it can read any queue and change
  permissions. This is accepted as an operator credential, under those controls.
- **D-20, deviation 7 (custody-service holds both of its logins).** _Justification:_ it serves platform staff
  only, api-gateway is its only caller (`security.calls`), and issuer users receive 403. A split would separate
  two processes that serve the same data to the same people. _Compensating controls:_ every platform-wide
  declaration is recorded and alerted on (`atlas_platform_scope_declared_total`), and slice B puts every
  change behind a second person. _Residual risk (Low):_ a compromise of the process reaches custody data of
  every owner, which is the service's purpose.
- **D-21 (slice A as the F-02 baseline).** Approved: slice A satisfies the dead-letter part of Stage 1B entry
  condition 1. Slice B is completed as part of the same programme and is mandatory for production. F-02 is
  not closed until the independent review confirms its requirements.

Not in slice A (slice B): two-person approval, request digests (RFC 8785), WebAuthn `hwk` for approvers,
discard, retention, the offboarding decision record and break-glass retirement.

#### Slice B, increment B1 (22 December 2026; authorised by the owner on 22 December)

_Implemented, Tested by the author; not Independently verified._ Design:
[F02_SLICE_B_DESIGN.md](../security/F02_SLICE_B_DESIGN.md). Migration
`ops/20261222090000_custody-two-person-approval`.

- **Two-person approval** of replay and discard. A request is bound to the SHA-256 of the RFC 8785 text of
  what it does, and a `CHECK` ties the text to the columns (AM-05). A decision row can exist only for the
  request's digest, and only for a person other than the requester (foreign key and `CHECK`). Execution
  recomputes everything and is possible once.
- **Windows (D-11).** 24 hours to decide, then 4 hours to execute. An expired request is closed by a sweep,
  with an audit event.
- **Approver authentication (D-6).** `auth_time` from the verified token must be within the freshness limit.
  Production requires `hwk`. The limit itself is open owner decision B-1, so production refuses approvals
  until it is recorded.
- **Discard (D-7).** The payload is purged, the metadata and digest are kept, and a discarded record has no exit.
- **Retention (D-2, D-3).** Triggers refuse any earlier deletion, even by a superuser who does not first
  disable them.
- **Monitoring.** Custody metrics, ten alert rules, and routing with receivers that have no destination
  (owner decision B-2). Alerting is not operational.

Not yet (increment B2): the offboarding decision record and break-glass retirement (AM-18), the crash matrix
(AM-07), the 1,000-iteration race (AM-06) and the `pg_rewrite` catalogue test (AM-15). No gate is claimed as
passed: each needs independent review, and several need the ninth-pass definitions in the repository (B-4).

### ADR-040 View as issuer (read-only, narrowed) and take control for platform users — _Proposed_

**Decision.** A platform user who holds `issuer.read` platform-wide (after the MFA rule, ADR-030) may
view the portal as one issuer with one built-in issuer role, to see and test what that role gets.
The gateway keeps the choice in the server-side session (`PUT` / `DELETE /v1/session/view-as`) and,
while it is on:

- **Narrows, never widens.** The principal becomes one membership of that issuer with that role's
  permissions, keeping only those the user already holds in the issuer; platform-wide permissions
  are dropped (`narrowPrincipal` in `@atlas/contracts`). Other issuers return 404, as for a real
  member.
- **Is enforced by every service, not only the portal.** The gateway forwards `x-atlas-view-as:
<tenantId>;<role>`. Services honour it only with a verified api-gateway service token and only for
  a principal allowed to view as; anything else is refused (`access.denied`, reason
  `view-as-refused`). Row-level-security scope follows from the narrowed principal.
- **Is read-only.** The gateway and the services both refuse every non-GET request (`access.denied`,
  reason `view-as-read-only`), so no change can be made under an issuer role's name.
- **Is audited.** `auth.view-as.started` (role, issuer, previous role on a switch) and
  `auth.view-as.ended` (`exited`, or `no-longer-permitted` when the user loses the right mid-session)
  are recorded in the issuer's trail. The actor is always the real user.

**Why.** Platform staff need to check what each issuer role sees and is refused, without shared test
accounts or real issuer credentials. Narrowing a real session keeps one identity, one audit actor and
the existing permission checks, instead of a second sign-in path.

**Limits.** Built-in issuer roles only (custom roles are not offered). A service that later calls
another service on a user's behalf must forward `x-atlas-view-as` too, or the callee would see the
user's full access; no service does so today. The portal still shows write controls the role would
have; the request is refused and the banner explains why.

**Take control (companion mode).** A user allowed to view as may instead take control of an issuer
(`PUT` / `DELETE /v1/session/control`). The issuer workspace then opens on that issuer with the
user's own, unchanged permissions, and changes are allowed. It grants nothing: platform permissions
already apply to every issuer, and the services authorise every request exactly as before, so each
change is audited under the user's own identity. The gateway records `auth.control.started` (issuer,
platform roles) and `auth.control.ended` (`exited`, `switched` or `no-longer-permitted`). View-as and
take control are mutually exclusive; starting one ends the other.

**Status.** Proposed: implemented and covered by unit tests (contracts, service-kit access control,
gateway), not yet reviewed or accepted by the owner.

### ADR-041 Offboarding takes effect after a cancellable grace period — _Proposed_

**Decision.** Requesting offboarding no longer offboards an issuer at once. The issuer becomes
`offboarding` (pending) for a grace period, `OFFBOARDING_GRACE_PERIOD_MS` (default 7 days). During it
the issuer is treated as suspended, and a holder of `issuer.status.manage` can cancel, which restores
exactly the status it had before (`onboarding`, `active` or `suspended`). When the grace period ends,
issuer-platform-service completes the offboarding: the issuer becomes `offboarded`, which stays terminal and
irreversible. `offboarded` can no longer be requested directly.

- **Database.** `issuer.tenant` gains `offboard_at` and `status_before_offboarding`; a constraint
  keeps them set exactly while the status is `offboarding`.
- **Completion.** issuer-platform-service (ADR-042) checks every `OFFBOARDING_CHECK_INTERVAL_MS` (default 1 minute) and
  completes due offboardings with row locks (`SKIP LOCKED`), so several instances never complete one
  twice. _Narrowed for F-02 (ADR-042):_ only the scan for due issuer ids is cross-tenant. Each
  completion and its audit event run in one transaction in that issuer's own tenant scope; the state
  is checked again under the lock, so a retry or a cancellation that wins the race does nothing; and
  one issuer's failure does not affect the others. Offboarding changes the issuer only. It removes no
  user or membership, so a person who also belongs to another issuer keeps that access
  (`offboarding-isolation.test.ts`).
- **Audit.** `issuer.offboarding-requested` (with `effectiveAt`), `issuer.offboarding-cancelled` (by
  the user, with their reason) and `issuer.offboarded` (actor `system` / `issuer-service`, reason
  "Offboarding grace period ended").
- **Portal.** Offboard still needs a reason and the typed issuer reference, and explains the grace
  period. While pending, the issuer page shows when offboarding takes effect and a Cancel offboarding
  action. Suspending and offboarding also offer a one-click Undo right after the change.

**Why.** A mistaken offboard was unrecoverable. A grace period keeps offboarding final while
leaving time to correct an error, and the pending state stops authentication like a suspension.

**Relation to ADR-039.** ADR-039's two-person offboarding decision is unchanged and still design
only. When it is implemented, the approval should be required to request offboarding, and the
retirement waiting period (D-9) counts from completion, not from the request.

**Status.** Proposed: implemented and covered by a system test (request, refusal of a direct
`offboarded`, refusal of the wrong cancel target, cancel) and a manual check of completion; not yet
reviewed or accepted by the owner.

## F-02 tenant-isolation decisions

"D-9" and "D-15" below are the identifiers in the
[lifecycle blocker register](../security/LIFECYCLE_BLOCKER_REGISTER.md). ADR-039 has its own, unrelated
D-9 (the cooling-off period).

### ADR-042 F-02 tenant isolation; platform-wide scope on its own recorded login — _Approved with conditions_

**Status (15 December 2026; updated 17 December).** The owner approved the approach (D-9) on condition
that a compromised ordinary issuer-service process cannot obtain or use the platform login, and on
16 December extended this to identity- and audit-service. _Implemented, Tested:_ the condition for all
three, by process splits (commit `5f1b37e`): `issuer-platform-service`, `identity-platform-service` and
`audit-platform-service` are the only holders of the platform logins. _Outstanding:_ independent
verification.

**Decision.**

- **Tables.** Both outboxes, the user directory and the platform-only identity tables get row-level
  security on the ADR-034 context. A tenant context can append outbox rows for its own tenants and
  cannot read any. Users are visible through a membership in a declared tenant. One SECURITY DEFINER
  lookup, `identity.user_directory_lookup`, returns the id for one exact email.
- **Platform-wide scope is a separate capability.** `begin_tenant_context` accepts only a tenant list.
  Platform-wide scope is declared with `begin_platform_context(reason, correlation id, actor,
tenant)`, which only a service's _platform login_ (`atlas_<service>_platform`) may execute. Only
  issuer-, identity- and audit-service have one, with its own password (`PLATFORM_DATABASE_URL`).
- **Separate process for issuer-service.** The platform login belongs to `issuer-platform-service`,
  which relays the issuer outbox, completes due offboardings and answers the platform-wide issuer list.
  `issuer-service` handles every issuer request with its ordinary login and refuses to start if it is
  given the platform one.
- **Reasons.** The reason must be in the schema's `platform_access_reason` table, which only a
  migration changes, and in the privileged-access register (SECURITY_MODEL).
- **Record.** Each committed declaration is recorded in `platform_access_log`: login, transaction,
  reason, correlation id, actor, tenant and time. Routine reasons are counted per hour, login,
  connection and reason, because the relay alone declares scope several times a second. Every
  declaration, committed or not, is also written to the server log.
- **Binding.** As ADR-034: the context belongs to one backend and one transaction, can be set once, and
  is not visible to a later transaction on a pooled connection.
- **Foundation.** Every service schema, including those with no tables yet, has the same context
  functions, so that a new table can have RLS in its first migration
  ([guide](../security/TENANT_ISOLATION_GUIDE.md)).

**Why.** Every service login could declare `all` before this, so one injected statement that started
its own transaction, or one route using the wrong helper, reached every issuer. A login is the one
property of a connection that the database can check and application code cannot forge.

**Alternatives considered.**

| Alternative                                                   | Why not                                                                                                        |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Keep `all` on the ordinary login and only log it              | Records misuse but prevents none                                                                               |
| One login with `SET ROLE` to a privileged role                | Anyone able to run SQL on the connection can run `SET ROLE`                                                    |
| A secret or token passed to the context function              | The service holds it in the same process; the database must also store or verify it, and it can leak into logs |
| `BYPASSRLS` role for background work                          | Removes the policies altogether; nothing is declared or recorded                                               |
| Keep both logins in issuer-service                            | Fails the owner's condition: whoever controls the process reads both passwords from its memory                 |
| Outbox without RLS, with prompt purging or minimised payloads | Unpublished rows would still be exposed; the ROADMAP rules out purging alone                                   |

**Verification of the owner's condition.** At commit `8a1a997` issuer-service held both passwords in one
process, so the condition was not met. It is now met for issuer-service:

| Route to the platform login from issuer-service | What stops it                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read it from the process, its configuration     | The container is not given it; the process exits at start if it is (`config.ts`, `compose-secrets.test.mjs`)                                        |
| Read or reset it in the database                | No access to password hashes, role changes, `SET ROLE`, server files or extensions (`database-tenant-isolation.test.ts`)                            |
| Declare platform-wide scope on its own login    | Not executable by that login, in any schema                                                                                                         |
| Ask the privileged process                      | The identity provider refuses issuer-service a token for it, and its one route accepts only the gateway with a user token that holds the permission |
| Use the denial function                         | `issuer.append_platform_denial` adds one access-denied event without an issuer, returns nothing, is logged, and refuses every other event           |

issuer-service also no longer receives a broker or cache credential.

**Residual risk.**

- **A fully compromised `issuer-platform-service`** can declare platform-wide scope for any reason
  catalogued in the `issuer` schema, and so read and change every issuer, its configuration and its
  outbox. It cannot reach another service's schema, rewrite the access log or change the audit trail. Its
  broker user may publish events, which consumers accept only in issuer-service's name (ADR-039,
  slice A). Its exposure is small: one read-only route, one caller, no request body. Each use is
  recorded, but nothing alerts on the record.
- **identity-platform-service resolves every principal.** Every service that checks a user calls it,
  so it is on the path of every request: a single point of failure. A compromise of it gives
  platform-wide access to the identity schema and the identity provider's administration role.
  identity-service no longer caches principals, so a change of roles applies at once, at the cost of
  one call per request. audit-service can no longer write the trail; its refusals go through
  `audit.outbox`.
- **The broker.** Each process has its own broker user (ADR-039, slice A). A compromised producer can
  still publish events in its own name, and a compromised audit-platform-service can vouch for any
  sender of the messages it sets aside.
- **A compromised ordinary process can still declare any issuer's id** and reach that issuer's rows in
  its own schema. It must know the id. Closing this needs a context the service cannot mint (ADR-034).
- **A user token captured by issuer-service** can be replayed against the routes that accept it only from
  a caller the route allows; issuer-service is not such a caller for any platform-wide route.
- **Where secrets meet.** The one-off migration job holds every database password, and a developer's
  `.env` holds every secret. Neither is a runtime request handler; production needs separate secret
  access per workload.
- The access log is protected from the services, not from the migrator or a superuser.

**Costs.** Three more logins, one more process to run, and migrations that must be deployed and rolled
back with the application (MIGRATION_STRATEGY).

### ADR-043 Issuer invitations do not disclose whether an account exists — _Approved (22 December 2026)_

**Owner approval (22 December 2026, decision C2).** The owner approved this ADR as revised, on condition that
the correction of 22 December below is supported by the facts and does not change the agreed architecture.
It is supported by `infrastructure/docker/rabbitmq/service-users.txt`, which gives each service a broker
user that can read only its own queues, and it changes nothing in the decision. The residual risk of shared-member
inference is accepted for development only. Before production, account status becomes a platform-only
operation (`PRODUCTION_READINESS.md`). The status text below is kept as the record of 15 December.

**Status (15 December 2026).** The owner rejected the first version, which relied on a minimum response
time of 1.5 s. This revision replaces it with an asynchronous workflow. _Implemented, Tested. Outstanding:
independent verification and owner approval of the revision._

**Decision.** An invitation is accepted at once and carried out later. The request does not look the
account up, so there is no difference to hide.

- **API.** `POST /v1/tenants/:id/users` answers `202` with `{ status: "accepted", email, roles }`, exactly
  what the issuer sent. It returns no id. Errors depend only on the request and on the issuer itself:
  unknown role, offboarded issuer, no permission, inviting oneself.
- **What the issuer sees.** Until the person signs in, the user list shows the invitation: the email, the
  status `invited`, the roles, the time of the invitation and the invitation's own id. Roles can be
  changed and the invitation withdrawn by that id. Once they sign in, the list shows the member.
- **Processing.** The request stores the desired state in `identity.user_invitation` (row-level security,
  one row per issuer and email). A worker in identity-service finds or creates the account, adds the
  membership and sends the set-up email to new accounts. A disabled account gets the membership and
  stays disabled.
- **Retries.** A failed attempt is retried after 2, 4, 8 seconds and so on, up to 15 minutes, without
  end. Nothing is dropped except when the issuer itself has been offboarded.
- **Idempotency.** A row is leased for 60 seconds while it is processed, and no lock is held during calls
  to the identity provider. Every request raises the row's revision; a worker with an older revision
  writes nothing. Accounts are found or created by email, and memberships are sets of roles. A crash at
  any point leads to a repeat with the same result. The set-up email can be sent twice.
- **Audit.** The issuer's audit trail records the invitation when it is made. Completion is not recorded
  there, because its time would tell a new account from an existing one.
- **Diagnostics.** Failures stay internal: attempts and an error code on the row, and log entries with ids
  but no email, at error level from the fifth attempt. The issuer is told nothing, because only a new
  account can fail at the identity provider.

**Together with the last-administrator rule (ADR-036, F-08; 16 December 2026, _proposed_).** As first
written, F-08 counted every `active` account and exempted only `invited` ones. That would have revealed
account existence in two ways: withdrawing an administrator invitation succeeded for a new account and was
refused for an existing one, and demoting the only real administrator succeeded if the invited person
already had an account. An administrator now counts, for the exemption and for the count, only once the
issuer sees them as active: `last_sign_in_at >= member_since`. Service and database use the same condition.
It does not rely on the invitation row, which is already deleted when the database checks at commit. Two
alternatives were rejected: testing for an open invitation (the row is gone by then), and leaving
invitations out of the rule (the count would still tell). `last_sign_in_at` can no longer move backwards.
The F-08 ceiling also covers inviting, changing and withdrawing an invitation; it depends only on the roles
asked for or shown to the issuer. Consequence: an invited administrator does not protect an issuer until
they sign in, which is stricter than before.

**Why this fits the architecture.** It repeats the pattern of the transactional outbox (ADR-028) and the
offboarding job (ADR-041): state in PostgreSQL, a scan for due ids, then one transaction per issuer in that
issuer's scope. The broker is not used: events are visible to every service that holds the shared broker
credential, and would carry email addresses.

_Correction (22 December 2026)._ The sentence above described the broker before F-02 slice A. Since
slice A (ADR-039, `infrastructure/docker/rabbitmq/service-users.txt`) every service has its own broker
user, and each user can read only the queues listed for it. No service holds a shared credential. The
decision not to use the broker still holds, for three reasons that remain true. First, an invitation
message that failed would be dead-lettered, so email addresses would reach the custody queue and the
operators who handle it. Second, the broker administrator credential, kept for operators and tests
(ADR-039 slice A deviation 3), can read every queue. Third, the state row in PostgreSQL is needed in
any case. The "A message on RabbitMQ" row in the table below should be read the same way. This correction
does not approve the ADR. Approval remains with the owner (`docs/security/F02_OWNER_APPROVAL.md`).

**Alternatives considered.**

| Alternative                                  | Why not                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Minimum response time (the first version)    | Rejected by the owner. It fails when the identity provider is slower than the minimum             |
| A message on RabbitMQ                        | Puts email addresses on a broker that every service can read, and needs the same state row anyway |
| The invitee accepts before membership exists | Strongest, but a new flow and user interface; a candidate for a later stage                       |
| Separate accounts per issuer                 | Changes the identity model and ends single sign-on for shared users                               |

**Residual risk.**

- An issuer administrator can infer that a _signed-in member of their own issuer_ also belongs elsewhere,
  because disabling a shared account is refused (`403`). Closing this makes account status a platform-only
  operation, an owner decision.
- When somebody signs in, the issuer sees it. A person who already had an account may be quicker to do so.
- The same statements run for every email. Differences of the order of normal database jitter are not
  excluded, for example when a worker holds the same row for an instant.
- An issuer whose invitation keeps failing sees only `invited`. Support has to look in the service log.
- If an invitation is withdrawn while the provider is creating the account, the account can remain there
  without any membership or access in ATLAS.
- The inviter's permission is checked when the invitation is made, not again when it is processed.
