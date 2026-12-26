import { tenantIdSchema } from '@atlas/schemas';
import pg from 'pg';
import type { TenantScope } from '../auth/access.js';

/**
 * Tenant-scoped and platform-scoped database access (Stage 1A; F-02, D-9 / ADR-042).
 *
 * All access to tenant-owned tables goes through `inScope` (one or more tenants) or
 * `inPlatformScope` (every tenant). Each opens a transaction and declares the row-level-security
 * context before running the callback:
 *
 *   SELECT <schema>.begin_tenant_context('tenant', '{uuid,...}')                  -- inScope
 *   SELECT <schema>.begin_platform_context(reason, correlation id, actor, tenant)  -- inPlatformScope
 *
 * The context is held by the database, not in a session setting: it lives in a table no service
 * role can read or write, is keyed on the backend and the transaction id, and can be declared only
 * once per transaction (database/migrations/<schema>/*_tenant-context-hardening.sql and
 * *_platform-scope-capability.sql). Consequently:
 *
 *   - set_config()/SET cannot change what a transaction sees (the policies read no settings);
 *   - an injected expression inside a scoped transaction cannot widen or replace its scope;
 *   - nothing can leak to the next transaction on a pooled connection (different transaction id),
 *     and COMMIT, ROLLBACK or a lost connection all end the context.
 *
 * Platform-wide scope is a separate capability (D-9). `begin_tenant_context` refuses it, and only
 * the service's platform login (PLATFORM_DATABASE_URL, a separate pool bound with
 * `bindPlatformPool`) may execute `begin_platform_context`. The database refuses a reason that is
 * not in the schema's platform_access_reason catalogue, and records every committed declaration in
 * platform_access_log. Tenant requests therefore cannot obtain platform-wide scope by any input:
 * the ordinary pool cannot declare it at all, whatever the code or an injected statement asks for.
 *
 * The guarantee is bounded: code holding the service's platform credentials (a compromised service
 * process) can still declare platform-wide scope for a catalogued reason, though not without
 * leaving a record. RLS protects against query mistakes, injection and misrouted requests, not a
 * compromised process — and only for tables that have policies. Every table in the service schemas
 * is classified, and the classification is tested ("isolation catalogue" in
 * tests/integration/database-tenant-isolation.test.ts). Each `inPlatformScope` call site is listed
 * with its reason in data/platform-scope.test.ts. See SECURITY_MODEL.md, "Tenant isolation".
 *
 * The context is declared at the top level, before `work` runs, so a savepoint rolled back inside
 * `work` cannot remove it.
 *
 * There is deliberately no unscoped query helper.
 */
export type Queryable = Pick<pg.PoolClient, 'query'>;

const contextSchemas = new WeakMap<pg.Pool, string>();
const platformPools = new WeakMap<pg.Pool, pg.Pool>();
const schemaName = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Associates a pool with the schema whose `begin_tenant_context` function declares the RLS
 * context. The runtime does this for every service from its catalogue entry.
 */
export function bindTenantContext(pool: pg.Pool, schema: string): pg.Pool {
  if (!schemaName.test(schema))
    throw new Error(`Invalid schema name for tenant context: ${schema}`);
  contextSchemas.set(pool, schema);
  return pool;
}

/**
 * Associates a service's ordinary pool with its platform pool (the platform login, D-9). Both use
 * the same context schema. The runtime does this when the service has PLATFORM_DATABASE_URL.
 */
export function bindPlatformPool(pool: pg.Pool, platformPool: pg.Pool): pg.Pool {
  const schema = contextSchemas.get(pool);
  if (!schema) throw new Error('bindPlatformPool: bind the tenant context first');
  if (platformPool === pool)
    throw new Error('bindPlatformPool: the platform pool must be separate');
  bindTenantContext(platformPool, schema);
  platformPools.set(pool, platformPool);
  return pool;
}

/**
 * Reasons for which a service may declare platform-wide scope. Each must also be a row of its
 * schema's platform_access_reason table (the database refuses any other) and an entry in the
 * privileged-access register in docs/security/SECURITY_MODEL.md; platform-scope.test.ts checks both.
 */
export const platformReasons = [
  'outbox.relay',
  'denial.platform-chain',
  'offboarding.due-scan',
  'issuer.platform-read',
  'principal.resolve',
  'idp.event-sync',
  'invitation.due-scan',
  'identity.platform-administration',
  'identity.account-status',
  'audit.append',
  'audit.platform-read',
  'dead-letter.ingest',
  'dead-letter.platform-read',
  'dead-letter.platform-replay',
  'dead-letter.request-sweep',
  'dead-letter.retention',
  'dead-letter.platform-request',
] as const;
export type PlatformReason = (typeof platformReasons)[number];

/**
 * Reasons catalogued as routine (`routine = true` in each schema's platform_access_reason): background
 * work that declares scope continuously. Every other reason is an operator- or user-initiated
 * platform-wide access and is worth an alert (ADR-042 monitoring; infrastructure/monitoring).
 */
export const routinePlatformReasons: ReadonlySet<PlatformReason> = new Set<PlatformReason>([
  'outbox.relay',
  'denial.platform-chain',
  'offboarding.due-scan',
  'principal.resolve',
  'idp.event-sync',
  'invitation.due-scan',
  'audit.append',
  'dead-letter.ingest',
  'dead-letter.request-sweep',
  'dead-letter.retention',
]);

type PlatformScopeObserver = (event: { reason: PlatformReason; schema: string }) => void;
let platformScopeObserver: PlatformScopeObserver | undefined;

/**
 * Registers the process's observer of platform-wide declarations (one per process; the runtime sets
 * it to a metric). Called after the database accepted a declaration, whether or not the transaction
 * later commits; the database's platform_access_log records the committed ones. Never throws into
 * the caller.
 */
export function observePlatformScope(observer: PlatformScopeObserver | undefined): void {
  platformScopeObserver = observer;
}

/** What a platform-wide declaration records (never credentials, tokens or personal data). */
export interface PlatformDeclaration {
  reason: PlatformReason;
  /** Request correlation id, or a generated id for background work. */
  correlationId: string;
  /** User id or service name on whose behalf the scope is declared. */
  actor?: string;
  /** The tenant the operation concerns, when there is one. */
  tenantId?: string;
}

export async function inScope<T>(
  pool: pg.Pool,
  scope: TenantScope,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  // Platform-wide scope is a separate, audited capability with its own login (D-9).
  if (scope.kind !== 'tenant') {
    throw new Error('inScope declares tenant scope only; use inPlatformScope (D-9)');
  }
  const schema = contextSchemas.get(pool);
  // Fail closed: without a context function no tenant row would be visible anyway, but a clear
  // error is better than an empty result.
  if (!schema) throw new Error('inScope: pool has no tenant-context schema (bindTenantContext)');
  const tenantIds = scope.tenantIds.map((id) => tenantIdSchema.parse(id));
  return inTransaction(pool, work, (client) =>
    client.query(
      `SELECT ${pg.escapeIdentifier(schema)}.begin_tenant_context('tenant', $1::uuid[])`,
      [tenantIds],
    ),
  );
}

/** Whether this process holds the platform login (D-9). A request process may not. */
export function holdsPlatformLogin(pool: pg.Pool): boolean {
  return platformPools.has(pool);
}

/** Schema whose context functions a pool uses; throws (fails closed) if there is none. */
export function contextSchemaOf(pool: pg.Pool): string {
  const schema = contextSchemas.get(pool);
  if (!schema) throw new Error('pool has no tenant-context schema (bindTenantContext)');
  return schema;
}

/** The platform pool bound to a service's ordinary pool; throws (fails closed) if there is none. */
export function platformPoolFor(pool: pg.Pool): pg.Pool {
  const platform = platformPools.get(pool);
  if (!platform) {
    throw new Error('platform-wide scope needs the platform login (PLATFORM_DATABASE_URL, D-9)');
  }
  return platform;
}

/**
 * Runs `work` with platform-wide scope, on the platform login, for a catalogued reason. The
 * database records the declaration (D-9). Use only at a site listed in platform-scope.test.ts.
 */
export async function inPlatformScope<T>(
  pool: pg.Pool,
  declaration: PlatformDeclaration,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  assertCatalogued(declaration);
  const platform = platformPoolFor(pool);
  const schema = contextSchemas.get(platform)!;
  return inTransaction(platform, work, (client) =>
    declarePlatformContext(client, schema, declaration),
  );
}

/**
 * For routes whose database scope follows the caller's permission (`scopeFor`): tenant scope, or
 * — only for a permission held platform-wide — platform-wide scope for the given reason.
 */
export async function inAuthorisedScope<T>(
  pool: pg.Pool,
  scope: TenantScope,
  declaration: PlatformDeclaration,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return scope.kind === 'all'
    ? inPlatformScope(pool, declaration, work)
    : inScope(pool, scope, work);
}

/**
 * Declares platform-wide scope on a client of the platform pool, inside a transaction the caller
 * has begun. For the outbox relay, which manages its own transactions.
 */
export async function declarePlatformContext(
  client: Queryable,
  schema: string,
  declaration: PlatformDeclaration,
): Promise<void> {
  if (!schemaName.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
  assertCatalogued(declaration);
  await client.query(
    `SELECT ${pg.escapeIdentifier(schema)}.begin_platform_context($1, $2, $3, $4::uuid)`,
    [
      declaration.reason,
      declaration.correlationId,
      declaration.actor ?? null,
      declaration.tenantId === undefined ? null : tenantIdSchema.parse(declaration.tenantId),
    ],
  );
  try {
    platformScopeObserver?.({ reason: declaration.reason, schema });
  } catch {
    /* monitoring must never break the declaring transaction */
  }
}

/** The database refuses an uncatalogued reason too; this fails before a connection is used. */
function assertCatalogued(declaration: PlatformDeclaration): void {
  if (!(platformReasons as readonly string[]).includes(declaration.reason)) {
    throw new Error(`Uncatalogued platform-scope reason: ${String(declaration.reason)}`);
  }
}

async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
  declare: (client: pg.PoolClient) => Promise<unknown>,
): Promise<T> {
  const client = await pool.connect();
  // A connection whose ROLLBACK failed is discarded rather than returned to the pool.
  let discard = false;
  try {
    await client.query('BEGIN');
    await declare(client);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    discard = !(await client.query('ROLLBACK').then(
      () => true,
      () => false,
    ));
    throw error;
  } finally {
    client.release(discard);
  }
}

/**
 * A declared context that includes no tenant: shared reference data (for example roles) stays
 * readable, and no tenant's rows are visible. Use it instead of platform-wide scope for reads that
 * need no tenant at all.
 */
export const referenceDataScope: TenantScope = { kind: 'tenant', tenantIds: [] };

/** True for a PostgreSQL unique-violation error, optionally on a specific constraint. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const e = error as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && (constraint === undefined || e.constraint === constraint);
}
