# Tenant-isolation guide for developers

How to add tables and queries without opening a path between issuers. The decisions are in
[ADR-034 and ADR-042](../decisions/DECISIONS.md); the boundary and the privileged-access register are in
[SECURITY_MODEL.md](SECURITY_MODEL.md#tenant-isolation--implemented-stage-1a).

## The rules

1. Every table that holds an issuer's data has a `tenant_id uuid NOT NULL` column and row-level
   security, both in the migration that creates it.
2. Policies read the context only through `<schema>.tenant_context_all()` and
   `<schema>.tenant_context_ids()`. Never use `current_setting()`: any role can change a setting.
3. Application code reaches the database through `inScope()` with a tenant list that came from the
   verified principal. Take it from `tenantScope()` or `scopeFor()`, never from a header or body.
4. Platform-wide scope is an exception that needs a registered reason (see below).
5. Every new table is added to the isolation catalogue. CI fails until it is.

Every service schema already has the context functions. You do not create them.

## Adding a table

This example adds a table to the `fraud` schema. Create
`database/migrations/fraud/<UTC yyyymmddhhmmss>_create-case-note.sql`:

```sql
-- Owner: fraud-engine
-- Analyst notes on a case.

-- Up Migration
CREATE TABLE fraud.case_note (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid        NOT NULL,
  note        text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX case_note_tenant ON fraud.case_note (tenant_id, created_at);

ALTER TABLE fraud.case_note ENABLE ROW LEVEL SECURITY;
CREATE POLICY case_note_tenant_isolation ON fraud.case_note
  USING (
    (SELECT fraud.tenant_context_all())
    OR tenant_id = ANY ((SELECT fraud.tenant_context_ids())::uuid[])
  )
  WITH CHECK (
    (SELECT fraud.tenant_context_all())
    OR tenant_id = ANY ((SELECT fraud.tenant_context_ids())::uuid[])
  );

-- Down Migration
DROP TABLE fraud.case_note;
```

The `(SELECT ...)` around each accessor lets PostgreSQL evaluate it once per statement instead of once per
row. Grants are applied by `pnpm db:migrate`; the migration must not name a role.

Then:

1. Add `fraud.case_note` to the catalogue in `tests/integration/database-tenant-isolation.test.ts` with the
   class `tenant`. The suite checks that RLS is on, that the migrator owns the table, and that its
   policies use the context.
2. Add cross-tenant tests for it: from tenant A, reading tenant B returns nothing, and inserting,
   changing and deleting B's rows fails or affects none.
3. Add it to "Row-level security coverage by table" in SECURITY_MODEL.

## Querying it

```ts
// The route's access policy has already checked the permission and the path tenant.
const notes = await inScope(pool, tenantScope(tenantId), (client) =>
  client.query('SELECT id, note FROM fraud.case_note WHERE tenant_id = $1', [tenantId]),
);
```

Keep the `WHERE tenant_id` predicate. RLS is the second line of defence, not a replacement for the first.

`inScope()` opens a transaction, declares the context and ends both. A query outside it sees no rows. An
empty result where you expected data usually means a missing scope.

## Background jobs

Work on one issuer at a time, each in its own `inScope()` transaction. If the job must first find out which
issuers have work, make that scan the only platform-wide step and have it return ids only.
`completeDueOffboardings` in issuer-platform-service is the model: a scan, then one transaction per issuer that checks
the state again under a lock.

## Platform-wide scope

Use it only when the operation cannot be tied to an issuer. All of these must change together, or CI fails:

1. `platformReasons` in `packages/service-kit/src/data/scope.ts`.
2. A migration that inserts the reason and a description into `<schema>.platform_access_reason`.
3. The privileged-access register in SECURITY_MODEL, with the justification.
4. The call-site list in `packages/service-kit/src/data/platform-scope.test.ts` and the expected reasons in
   `database-tenant-isolation.test.ts`.
5. For a service that has none yet: `postgresPlatformScope: true` in the service catalogue, its
   `DB_PASSWORD_<SERVICE>_PLATFORM` and `<SERVICE>_PLATFORM_DATABASE_URL` in `.env.example`, and
   `PLATFORM_DATABASE_URL` in `compose.yaml`. Give the login to a process that serves no issuer request:
   add it to `platformProcesses` in the catalogue, as `issuer-platform-service` does for issuer-service
   (ADR-042). `scripts/compose-secrets.test.mjs` lists the holders.

```ts
await inPlatformScope(
  pool,
  { reason: 'offboarding.due-scan', correlationId, actor: 'issuer-service' },
  (client) => repo.dueOffboardings(client, 50),
);
```

`reason`, `correlationId` and `actor` are stored. Never put an email address, token or payload in them.

## SECURITY DEFINER functions

Avoid them. They run as the table owner, which RLS does not restrict. If one is unavoidable:

- set `SET search_path = pg_catalog, pg_temp` and qualify every name;
- `REVOKE ALL ... FROM PUBLIC` in the same migration;
- refuse to run without a declared context, and return the least that works (an id, not a row);
- add it to the reviewed list in `database-tenant-isolation.test.ts` (T-ISO-07).

## Checking your work

`pnpm test` runs the static checks. The database checks need PostgreSQL:

```bash
pnpm test:integration tests/integration/database-tenant-isolation.test.ts \
  tests/integration/migration-verification.test.ts
```

To see that a test really guards a control, weaken the database and expect a failure:

```bash
ATLAS_F02_MUTATION='ALTER TABLE issuer.outbox DISABLE ROW LEVEL SECURITY' \
  pnpm test:integration tests/integration/database-tenant-isolation.test.ts
```
