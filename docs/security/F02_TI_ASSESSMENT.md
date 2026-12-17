# F02-TI-ASSESSMENT: PostgreSQL tenant-isolation baseline

**Identifier:** `F02-TI-ASSESSMENT`. This document was first issued on 13 December 2026 under the
name "F-02-S0 assessment", which collided with ROADMAP activity **F02-S0** (RabbitMQ 4.4.1 digest).
It was renamed the same day and has no connection to F02-S0. The proposed workstream that addresses
its gaps is **F02-TI** in the
[blocker register](LIFECYCLE_BLOCKER_REGISTER.md#proposed-workstream-f02-ti--tenant-isolation-gaps-not-covered-by-f02-s1-to-f02-s7).

**Date:** 13 December 2026. **Basis:** the working tree on top of HEAD `b8f1a2d`, including the
uncommitted migration `issuer/20261211090000_offboarding-grace-period.sql`. **Method:** code and
documentation read, plus one unit test file run (section 7). Nothing in the database, migrations,
application code, Git history, ADR status or ROADMAP status was changed. Nothing here is
owner-approved, and this assessment passes no gate in the
[F-02 acceptance matrix](SECURITY_MODEL.md#f-02-implementation-acceptance-matrix).

**Update, 14 December 2026.** Gaps G-1, G-2, G-4, G-5 and G-7 have been **implemented and tested**
in the uncommitted working tree, against disposable PostgreSQL 18.6 — see
[section 9](#9-implementation-and-verification-14-december-2026). Sections 1 to 8 are the
13 December baseline and are left as written. Nothing is committed or independently verified. The
mechanism choices still need owner ratification (D-9, D-15), G-6 and G-8 are outstanding, and
**F-02 is not closed**.

**Update, 15 December 2026.** Section 9 is the position of 14 December and is kept as history. Since
then D-9 (ADR-042), D-15 (ADR-043), G-6 and the narrowing of P6 (ADR-041) have been implemented and
tested, and the suites that were skipped have been run. The current position is in
[F02_COMPLETION_REPORT.md](F02_COMPLETION_REPORT.md). G-3: the owner approved D-9 with
conditions and rejected the timing approach of D-15 on 15 December; both were reworked (ADR-042,
ADR-043). G-8 (ADR-039 custody) is not implemented, and dead letters have no tenant isolation
([F02_DEAD_LETTER_CUSTODY.md](F02_DEAD_LETTER_CUSTODY.md)). **F-02 is not closed.**

## 0. Relation to the ROADMAP F02-Sx activities

ROADMAP defines **F02-S0 Preconditions** as: resolve and verify the RabbitMQ 4.4.1 digest, present it
for owner approval, pin it, and run the broker tests as a preliminary baseline. F02-S1 to F02-S7 then
implement the **ADR-039 dead-letter custody** design.

This document is separate from those activities: a read-only baseline of the **tenant-isolation**
state. It carries out no part of F02-S0. F02-S0's own progress is recorded in
`F02_S0_RABBITMQ_DIGEST.md` (F02-S0 evidence; not on this branch).

**Gap in the activity plan.** None of F02-S1 to F02-S7 covers the three tables with no
tenant-isolation control (`issuer.outbox`, `identity.outbox`, `identity.user_account`). ROADMAP
already says so ("Not covered by ADR-039"). Finishing F02-S0 to F02-S7 would therefore **not** close
entry condition 1.

## 1. Current implementation

| Element             | State                                                                                                                                                                                                                                                                                                                                                                       | Where                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant context      | One `<schema>.tenant_context` table per schema. `begin_tenant_context(scope, ids)` is SECURITY DEFINER and can be called once per transaction, keyed on the backend pid and `xid8`. The policies read it through `tenant_context_all()` and `tenant_context_ids()`, called as scalar sub-selects. No policy reads a session setting.                                        | `database/migrations/{issuer,identity,audit}/20261113090000_tenant-context-hardening.sql`                                             |
| Application binding | `inScope(pool, scope, fn)` declares the context at the top of each transaction. `systemScope` means `{ kind: 'all' }`.                                                                                                                                                                                                                                                      | `packages/service-kit/src/data/scope.ts:52`, `:82`                                                                                    |
| Database roles      | One `atlas_<service>` role per service: `NOBYPASSRLS`, not the owner of its tables (`atlas_migrator` owns them), so RLS applies to it. `FORCE ROW LEVEL SECURITY` is not used, so only the owner, `atlas_migrator`, bypasses RLS.                                                                                                                                           | `database/src/roles.ts`                                                                                                               |
| RLS policies        | Tenant-keyed on 4 tables: `issuer.tenant` (`tenant_isolation`), `issuer.tenant_configuration` (`tenant_configuration_isolation`), `identity.tenant_role_assignment` (`tenant_role_assignment_isolation`), `audit.audit_record` (`audit_record_isolation`, `audit_record_append`). `identity.role` has RLS only to keep system roles read-only; it is not a tenant boundary. | hardening migrations above; `identity/20261113092000_permission-scope-enforcement.sql`                                                |
| Existing tests      | Properties of the tenant context, and cross-tenant tests on the 4 RLS tables, run with each service's own role. HTTP-level isolation tests.                                                                                                                                                                                                                                 | `tests/integration/database-security.test.ts:160-505`; `tests/system/tenant-isolation.test.ts`; `database/src/migrations.test.ts:131` |

## 2. Affected schemas, tables and services

| Schema / table                                                                                | Tenant data                     | Control today                                                                                                                                                                                                                                                                          | Service          |
| --------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `issuer.tenant`, `issuer.tenant_configuration`                                                | Yes                             | RLS                                                                                                                                                                                                                                                                                    | issuer-service   |
| **`issuer.outbox`**                                                                           | Yes (envelopes)                 | **None.** There is no tenant column (the tenant id is in `envelope`). Rows can be pending, retrying (`attempts`, `last_error`, `next_attempt_at`), set aside, or published and kept for 7 days                                                                                         | issuer-service   |
| `identity.tenant_role_assignment`                                                             | Yes                             | RLS                                                                                                                                                                                                                                                                                    | identity-service |
| **`identity.user_account`**                                                                   | Yes (users of every issuer)     | **None.** In a tenant context, `findUser` (`identity-service/src/repository.ts:211`) and `findUserByEmail` (`:219`) return users of any issuer. The tenant routes (`identity-service/src/service.ts:662`, `:728`, `:768`) rely only on an application membership check made afterwards | identity-service |
| **`identity.outbox`**                                                                         | Yes (envelopes, invited emails) | **None** (as `issuer.outbox`)                                                                                                                                                                                                                                                          | identity-service |
| `identity.role`, `platform_role_assignment`, `permission`, `idp_event_cursor`                 | No                              | Grants and application checks                                                                                                                                                                                                                                                          | identity-service |
| `audit.audit_record`                                                                          | Yes, plus platform rows         | RLS (select and append)                                                                                                                                                                                                                                                                | audit-service    |
| `<schema>.tenant_context`                                                                     | Context store                   | No privileges for the service roles                                                                                                                                                                                                                                                    | all three        |
| Schemas `acs`, `fraud`, `compliance`, `challenge`, `cardholder` (`contracts/src/services.ts`) | None yet (no migrations)        | **No tenant context and no catalogue.** Stage 1B transaction data will land here                                                                                                                                                                                                       | future           |

The uncommitted grace-period migration adds only columns and constraints to `issuer.tenant`. It
creates no table, so the RLS coverage above is unchanged.

**Cross-tenant paths that exist today.** Each of these uses `systemScope` or reads a table that has
no RLS. None is listed in any catalogue:

- the PostgreSQL outbox relay (`service-kit/src/data/outbox.ts:162`);
- `recordDetached` (`service-kit/src/audit.ts:104`);
- the audit-service consumer and platform reads (`audit-service/src/service.ts:63`, `:85`, `:121`,
  `:170`);
- identity principal resolution and platform routes (`identity-service/src/service.ts:75`, `:257` and
  others);
- the IdP event sync (`identity-service/src/idp-events.ts:26`);
- the offboarding grace-period job (`issuer-service/src/service.ts:109`; working tree, ADR-041);
- platform issuer administration (`issuer-service/src/service.ts:161`, `:423`).

## 3. Gaps

| #   | Gap                                                                                                                                                                                      | Effect                                                                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| G-1 | `issuer.outbox` and `identity.outbox` have no tenant-isolation control in any row state                                                                                                  | Any statement by the service role sees every issuer's events                                                   |
| G-2 | `identity.user_account` has no tenant-isolation control. Directory lookups in a tenant context are not tenant-limited                                                                    | A missing or incorrect application check would expose other issuers' users, and the database would not stop it |
| G-3 | No owner-approved mechanism for G-1 and G-2 (RLS, tenant-scoped functions, minimisation or a combination). The outboxes have no tenant column, and platform events have no tenant at all | Blocks any implementation for G-1 and G-2                                                                      |
| G-4 | No control catalogue and no automated catalogue test (ROADMAP entry condition 1; AM-15)                                                                                                  | A new table added without RLS would not be detected                                                            |
| G-5 | Cross-tenant (`systemScope`) call sites are not declared or checked anywhere                                                                                                             | A tenant route that wrongly uses `systemScope` would not be detected                                           |
| G-6 | The five future service schemas have no tenant-context functions                                                                                                                         | Stage 1B tables have no isolation pattern to adopt                                                             |
| G-7 | The cross-tenant tests cover reads and writes on the 4 RLS tables only. There are none for the outboxes in each row state, for the directory functions, or for DELETE on every table     | Isolation cannot be demonstrated for the whole tenant data set                                                 |
| G-8 | ADR-039 custody (F02-S1 to F02-S7) is not implemented. All 22 gates are open                                                                                                             | As recorded in ROADMAP                                                                                         |

## 4. Dependencies

- **ROADMAP F02-S0** (RabbitMQ 4.4.1 digest) needs owner approval of the digest and authorisation of
  the configuration change. F02-S1 and F02-S4 depend on it.
- **G-1 to G-3** need an owner-approved mechanism decision. They are not assigned to any F02-Sx
  activity.
- **F02-S3** needs the owner's decision on the approval freshness limit (AM-14).
- **Entry condition 4** (per-service broker users) overlaps F02-S4.
- The catalogue test (G-4) should come before any new table, F02-S1 custody tables included,
  because AM-15 applies "then every activity".

## 5. Acceptance criteria for F02-S1 to F02-S7

These restate the ROADMAP sequence and the SECURITY_MODEL gates; they add no new gate. For every
activity, a gate passes only when its test has run in CI against the named real service at a recorded
commit and an independent reviewer has checked the evidence. Each activity also needs owner
authorisation before it starts.

| Activity | Entry                                               | Acceptance (all must hold)                                                                                                                                                                                                                                                                                                                                                                    |
| -------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F02-S1   | F02-S0 complete; authorised                         | AM-04 (RFC 8785 vectors, oracle, rejection cases); AM-05 (digest `CHECK` bound to the columns); AM-15 (catalogue test over `pg_rewrite` and `pg_depend`, negative fixtures fail, custody tables catalogued); AM-21 (tenant A cannot read, change or delete tenant B custody rows). **The catalogue must cover every existing table in section 2**, so that G-4 closes for the existing tables |
| F02-S2   | F02-S1 gates passed                                 | AM-01 (replay limit by both `CHECK` and foreign key, concurrent); AM-02 (`replay_send` limits); AM-08 (generations, occurrence key); AM-09 (transitions T1–T12, `discarded` final); AM-21 for the custody-core tables; AM-15 still passing                                                                                                                                                    |
| F02-S3   | F02-S2 passed; freshness limit decided by the owner | AM-03 (database-clock expiry); AM-06 (at least 1,000 claim, revoke and execute races); AM-13 (replay approval rules); AM-14 (`auth_time`, `hwk`, freshness)                                                                                                                                                                                                                                   |
| F02-S4   | F02-S0 complete; authorised                         | AM-16 (B1–B24, per-service users, forged `user-id` refused); AM-19 (no purge path, purge alarm); AM-20 (no configure permission at runtime, consumers fail closed)                                                                                                                                                                                                                            |
| F02-S5   | F02-S3 and F02-S4 passed                            | AM-07 (crash matrix K1–K13); AM-10 (idempotent consumers); AM-22 (revocation stops re-sends); AM-17 at the earliest                                                                                                                                                                                                                                                                           |
| F02-S6   | F02-S5 passed                                       | AM-11 (retention 30 and 400 days); AM-12 (two-person discard); AM-13 (discard, offboarding and retirement are two-person); AM-18 (retirement rules)                                                                                                                                                                                                                                           |
| F02-S7   | F02-S0 to F02-S6 passed                             | All 22 gates re-run on one commit; evidence pack; independent review. **Not sufficient for entry condition 1** while G-1 to G-3 are open                                                                                                                                                                                                                                                      |

**Gaps not covered by F02-S1 to F02-S7.** G-1, G-2, G-3, G-5 and G-6 are covered by the
proposed workstream **F02-TI** (activities TI-1 to TI-7) in the
[blocker register](LIFECYCLE_BLOCKER_REGISTER.md#proposed-workstream-f02-ti--tenant-isolation-gaps-not-covered-by-f02-s1-to-f02-s7).
It is a proposal and is neither approved nor started.

## 6. Tests required to demonstrate tenant isolation

These were proposed on 13 December. _Update 14 December: T-ISO-01 to T-ISO-07 are now written and
run; see section 9.6. T-ISO-08 does not apply, because minimisation was not used._ "Service role" means the service's own
`atlas_<service>` login role working in a tenant-A context.

| ID       | Test                                                                                                                                                                                                                               | Covers   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| T-ISO-01 | Catalogue completeness: every table in every service schema, including tables added later and the five empty schemas once they get tables, has a catalogue entry                                                                   | G-4, G-6 |
| T-ISO-02 | Control present: RLS is enabled and a policy keyed on the tenant uses the context accessors; or, for a function-only table, the service role holds no privilege on it; or, for a minimised table, the minimisation assertion holds | G-4      |
| T-ISO-03 | Each catalogued tenant table: reading tenant-B rows returns 0 rows, and INSERT, UPDATE and DELETE of tenant-B rows fail (extends `database-security.test.ts:170`, `:385`, `:417`, `:445`, which do not cover DELETE everywhere)    | G-7      |
| T-ISO-04 | `issuer.outbox` and `identity.outbox`: T-ISO-03 for rows that are pending, retrying, set aside, and published but retained                                                                                                         | G-1      |
| T-ISO-05 | User directory: in a tenant-A context, lookup by id or email of a user who belongs only to tenant B returns nothing. This would **fail today**, because of G-2                                                                     | G-2      |
| T-ISO-06 | Declared cross-tenant paths: a static test that every `systemScope` call site is on a reviewed allow-list (relay, audit consumer, offboarding job, platform routes, IdP sync); tenant routes use `tenantScope` only                | G-5      |
| T-ISO-07 | SECURITY DEFINER functions in the tenant schemas: each is listed, and none returns tenant rows without a tenant check                                                                                                              | G-4      |
| T-ISO-08 | Minimisation, if chosen: no tenant-attributable content is stored in a minimised column                                                                                                                                            | G-3      |
| AM-21    | Custody, request and approval rows in every state (existing gate)                                                                                                                                                                  | G-8      |

The existing tenant-context property tests (`database-security.test.ts:160-505`) stay as
regression tests.

## 7. Tests actually executed for this assessment

- `vitest run --project unit database/src/migrations.test.ts` passed 20 of 20 tests (13 December
  2026). These are static migration conventions, including "leaves no row-level-security policy
  reading a session setting".
- **Not run:** `tests/integration/database-security.test.ts` and `tests/system/tenant-isolation.test.ts`.
  They need the running PostgreSQL stack, and they write to it. The only stack available was the
  shared local compose stack, which this task was not allowed to modify.

_Update 14 December: the integration tests were run against disposable infrastructure; see section
9.6._

## 8. Recommended next activity

1. _(Done 13 December 2026.)_ ROADMAP F02-S0 was authorised. Digest resolution and verification
   are recorded in `F02_S0_RABBITMQ_DIGEST.md` (F02-S0 evidence; not on this branch); owner approval of the pin
   is pending.
2. **Owner:** approve, change or reject the F02-TI workstream, and decide the mechanism for each
   table (D-9). Without this, entry condition 1 cannot close, whatever happens in F02-S1 to F02-S7.
3. **Engineering, once authorised:** TI-1 (catalogue and allow-list tests) before any new table,
   including the F02-S1 custody tables.

## 9. Implementation and verification (14 December 2026)

**Status vocabulary.** _Implemented_: the change is in the working tree. _Tested_: an automated test
ran against a real, disposable PostgreSQL 18.6 with the services' own roles and passed, and for the
negative cases a deliberate weakening of the database made it fail. _Independently verified_:
checked by a reviewer other than the implementer. **Nothing below is independently verified, and
nothing is committed.** Basis: HEAD `b8f1a2d` plus the pre-existing uncommitted working tree.

### 9.1 What changed

| Change                                                                | Purpose                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migration `issuer/20261214090000_outbox-tenant-isolation.sql`         | G-1. `tenant_id` generated from `envelope->>'tenantid'`; RLS; tenant contexts append rows of their own tenants only; SELECT, UPDATE and DELETE need declared platform-wide scope                                                                            |
| Migration `identity/20261214090000_outbox-tenant-isolation.sql`       | G-1, the same for `identity.outbox`                                                                                                                                                                                                                         |
| Migration `identity/20261214091000_user-directory-isolation.sql`      | G-2. RLS on `user_account` (membership-based visibility, tenant inserts must gain a membership by commit, changes platform-wide only); declared lookup `user_directory_lookup`; RLS (platform scope only) on `platform_role_assignment`, `idp_event_cursor` |
| `packages/service-kit/src/data/outbox.ts`                             | P1. The relay's claim, mark, set-aside, clean-up and counts each declare platform-wide scope (`begin_tenant_context('all')`); before, they ran with no context                                                                                              |
| `services/identity-service/src/repository.ts`, `service.ts`           | G-2. Invitations use the declared lookup; a new user is inserted without `RETURNING` and read back only once its membership exists                                                                                                                          |
| `tests/integration/database-tenant-isolation.test.ts` (new, 34 tests) | T-ISO-01 to T-ISO-05, T-ISO-07, T-ISO-08 bypass attempts; relay as background worker                                                                                                                                                                        |
| `tests/integration/identity-tenant-isolation.test.ts` (new, 4 tests)  | identity-service tenant routes end to end under the new policies                                                                                                                                                                                            |
| `packages/service-kit/src/data/platform-scope.test.ts` (new, unit)    | T-ISO-06, G-5. Every platform-wide scope site, with its reason; a new one fails the test                                                                                                                                                                    |
| Existing integration tests (see 9.6)                                  | Read the outboxes or write platform-only tables through a declared platform-wide scope instead of no context                                                                                                                                                |

The policies keep the existing context mechanism (section 1). No session setting is read, and no
existing policy, grant or role attribute was relaxed.

### 9.2 Roles and privileges

Unchanged by this work, and now asserted by tests: each `atlas_<service>` role is `NOSUPERUSER`,
`NOBYPASSRLS`, `NOCREATEROLE`, `NOCREATEDB`, `NOREPLICATION`; owns no relation; is a member of no
role; has no `TRUNCATE`, `REFERENCES` or `TRIGGER` privilege; and cannot `SET ROLE` to the migrator,
`postgres` or another service, `SET SESSION AUTHORIZATION`, or set `session_replication_role`.
`row_security = off` makes its queries fail rather than bypass RLS. `atlas_migrator` owns every
schema and table. `FORCE ROW LEVEL SECURITY` is not used, so the migrator alone is exempt. It runs
only migrations, grants, the authorisation catalogue synchronisation (which writes platform rows to
`identity.outbox`) and development seeds.

### 9.3 Isolation catalogue

The catalogue lives in `database-tenant-isolation.test.ts` ("isolation catalogue"). The test fails
when a table exists in a service schema without an entry, or when an entry has no table.

| Table                                                   | Class     | Control                                                                                                                         |
| ------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `issuer.tenant`, `issuer.tenant_configuration`          | tenant    | RLS `ALL` keyed on the declared tenant list or platform scope (unchanged)                                                       |
| `identity.tenant_role_assignment`                       | tenant    | As above (unchanged)                                                                                                            |
| `audit.audit_record`                                    | tenant    | RLS select by tenant, append platform-wide only; no UPDATE/DELETE privilege; trigger rejects changes (unchanged)                |
| `issuer.outbox`, `identity.outbox`                      | outbox    | **New.** INSERT: own declared tenants, or platform scope. SELECT, UPDATE, DELETE: platform scope only. Tenant column generated  |
| `identity.user_account`                                 | directory | **New.** SELECT via membership in a declared tenant; INSERT needs a context plus a membership at commit; UPDATE/DELETE platform |
| `identity.platform_role_assignment`, `idp_event_cursor` | platform  | **New.** Every command needs platform-wide scope                                                                                |
| `identity.role`, `identity.permission`                  | reference | Shared catalogue: system roles read-only by RLS; permissions `SELECT` only (unchanged)                                          |
| `<schema>.tenant_context`                               | context   | No privilege for the service role (unchanged)                                                                                   |
| `<schema>.pgmigrations`                                 | history   | No privilege for the service role (unchanged)                                                                                   |

The catalogue test also asserts: RLS is enabled and the migrator owns every tenant, outbox, directory
and platform table; every policy on them calls `tenant_context_all()` or `tenant_context_ids()` and
none reads `current_setting`; each has a policy for every command it needs; the context functions in
each schema with data are SECURITY DEFINER and not executable by `PUBLIC`; and the SECURITY DEFINER
functions in the service schemas are exactly the nine context functions plus
`identity.user_directory_lookup` (T-ISO-07).

### 9.4 Declared cross-tenant operations

| Operation                                                                              | How it is declared and limited                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| P1 outbox relay, clean-up, counts                                                      | `begin_tenant_context('all')` in each relay transaction; listed in `platform-scope.test.ts`; tested in `database-tenant-isolation.test.ts` |
| P2–P7 (`recordDetached`, audit, identity, IdP, offboarding job, platform issuer admin) | `systemScope` through `inScope()`; each file and count listed with its reason in `platform-scope.test.ts` (unchanged code)                 |
| Invitation existence check (D-15)                                                      | `identity.user_directory_lookup(email)`: SECURITY DEFINER, needs a declared context, exact email only, returns `id` and `status` only      |
| Platform administrator requests                                                        | `scopeFor()` grants `{ kind: 'all' }` only for a permission held platform-wide (unchanged; listed)                                         |

"Auditable" here means declared in code and checked by tests. The database does not record which
transactions declared platform-wide scope. That is a limitation (9.8).

P6 (offboarding job) was not narrowed to per-tenant transactions. It belongs to the uncommitted
ADR-041 work, which this task did not modify.

### 9.5 Required properties and their evidence

| #   | Property                                                           | Status              | Evidence                                                                                                                                                        |
| --- | ------------------------------------------------------------------ | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Tenant A cannot read, update or delete tenant B's records          | Implemented, tested | `database-tenant-isolation.test.ts` (outboxes, directory, platform tables); `database-security.test.ts` (other RLS tables); `identity-tenant-isolation.test.ts` |
| 2   | Missing tenant context fails closed                                | Implemented, tested | "fails closed without a context" (outboxes, directory, platform tables); existing tests for the other tables                                                    |
| 3   | Invalid or malformed context fails closed                          | Implemented, tested | `begin_tenant_context` validation and `inScope` UUID parsing (existing tests); malformed `tenantid` in an envelope refused; empty tenant list gets no lookup    |
| 4   | Application filters are not the only control                       | Implemented, tested | All "no WHERE clause" and injected-predicate tests run with the service role, and fail when RLS is disabled (9.6, mutations)                                    |
| 5   | RLS correctly enabled and enforced                                 | Implemented, tested | Catalogue test; 19 mutations all detected                                                                                                                       |
| 6   | No bypass through ownership, privileges or role switching          | Tested              | "cannot be bypassed by the application roles" (4 tests); BYPASSRLS and migrator-membership mutations detected                                                   |
| 7   | Outbox insert, read, update, delete preserve isolation             | Implemented, tested | Per outbox: 7 tests, rows pending, published-and-retained and platform; retrying and set-aside rows share the same predicate (no state-specific policy)         |
| 8   | `identity.user_account` not accessible across tenants              | Implemented, tested | 7 directory tests plus the identity-service route tests                                                                                                         |
| 9   | Background workers keep the correct context                        | Implemented, tested | Relay test (publishes, marks, counts and cleans up across tenants; no context left on its pooled connection); allow-list of every platform-wide site            |
| 10  | Pooling, reuse and rollback cannot leak context                    | Tested              | Reuse after COMMIT and ROLLBACK, failed unit of work on a one-connection pool, relay on a one-connection pool (outboxes); existing tests for the other tables   |
| 11  | Migration and service roles have least privilege                   | Tested (unchanged)  | 9.2; no new grant was added                                                                                                                                     |
| 12  | Privileged cross-tenant operations explicit, restricted, auditable | Implemented, partly | 9.4. Explicit and restricted in code and tests; no database-side audit of platform-wide declarations                                                            |

### 9.6 Tests and results

All runs used disposable containers only: `postgres:18.6-alpine`, the pinned RabbitMQ 4.4.1 digest
with the repository's broker configuration, and `valkey/valkey:9.1.3-alpine`, on alternate local ports
with random credentials. The shared compose stack was not used.

| Run                                                                                                                                                                                    | Result                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| New suite against the schema **without** the three new migrations                                                                                                                      | 28 of 33 failed (the gaps are real and detected)                                                                                                  |
| New suites with the migrations                                                                                                                                                         | 34 of 34 and 4 of 4 passed                                                                                                                        |
| `identity-tenant-isolation` with the **old** identity-service code                                                                                                                     | 3 of 4 failed (HTTP 500): the code change is required                                                                                             |
| Mutations applied after migration (RLS disabled, policies widened, trigger dropped, TRUNCATE granted, unclassified table, BYPASSRLS, migrator membership, unreviewed definer function) | 19 of 19 detected                                                                                                                                 |
| Full integration project                                                                                                                                                               | 145 passed, 0 failed, 30 skipped (see below)                                                                                                      |
| Unit project (includes `platform-scope.test.ts`, `migrations.test.ts`)                                                                                                                 | 290 of 290 passed; the allow-list test fails when an undeclared `systemScope` site is added                                                       |
| Clean-database migration check                                                                                                                                                         | Up in order, no-op re-run, seeds, CI rollback, rollback of both identity migrations, full rollback of every owner, re-apply: consistent end state |
| `pnpm typecheck`, `pnpm lint`, `pnpm format:check`                                                                                                                                     | Passed                                                                                                                                            |

**Skipped and not run:** `broker-restart.test.ts`, which restarts the compose broker (the shared
one; its edits are type-checked only); the two VK-4 gateway suites, which need a dedicated Valkey and
do not involve PostgreSQL; and the system tests (`tests/system`), which need the full shared stack.
Existing tests changed to declare platform-wide scope where they inspect outboxes or write
platform-only tables: `database-security`, `outbox-ordering`, `outbox-resilience`, `broker-restart`.
Two existing tests were already failing because of the uncommitted ADR-041 work, and were fixed
because they also cover this change: `postgres.test.ts` (migration list) and
`identity-escalation.test.ts` (fake issuer response lacked `pendingOffboarding`).

### 9.7 Gap status

| Gap | Status                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| G-1 | Implemented, tested (O-A). Mechanism awaits owner ratification (D-9)                                                                                                                 |
| G-2 | Implemented, tested (U-A plus declared lookup). Mechanism awaits D-9; disclosure of an email's existence awaits D-15                                                                 |
| G-3 | **Open**: the owner decisions above                                                                                                                                                  |
| G-4 | Implemented, tested (catalogue test, PostgreSQL catalogue queries rather than `pg_rewrite`/`pg_depend`)                                                                              |
| G-5 | Implemented, tested (`platform-scope.test.ts`)                                                                                                                                       |
| G-6 | **Outstanding.** The five future schemas still have no context functions; creating them is schema work for the owner to authorise. The catalogue test will fail on their first table |
| G-7 | Implemented, tested                                                                                                                                                                  |
| G-8 | **Outstanding** (ADR-039 custody, F02-S1 to F02-S7)                                                                                                                                  |

### 9.8 Limitations, risks and owner decisions

- **Owner decisions needed.** D-9: ratify O-A for both outboxes and U-A plus the declared lookup for
  the directory (the register lists them as options; this work implements them without approval).
  D-15: whether an issuer administrator may learn that an email exists on the platform, and whether
  it is disabled. The implementation keeps the existing behaviour.
- **Compromised service process.** Unchanged and out of F-02 scope: code holding a service's
  credentials can declare platform-wide scope.
- **No database record of platform-wide declarations** (property 12). Option: log them in
  `begin_tenant_context`.
- **Deployment order.** Old relay code against the new schema would see no rows: the relay stalls
  silently and `pending()` reports 0. Old identity-service code fails tenant invitations with HTTP 500. New code against the old schema fails tenant invitations (`user_directory_lookup` is missing).
  Migrations and code must be released together, migrate first, and restart immediately. The shared
  local stack has **not** been migrated.
- **Generated `tenant_id`.** An envelope whose `tenantid` is not a UUID cannot be written at all.
  Adding the column rewrites each outbox table once during migration.
- **Membership trigger.** It runs for roles subject to RLS only (`row_security_active`), so the
  migrator and seeds are exempt.
- **No independent verification yet**, and nothing is committed. Neither F-02 nor Stage 1B entry
  condition 1 is closed.
