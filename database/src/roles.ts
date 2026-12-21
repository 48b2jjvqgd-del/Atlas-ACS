import { serviceCatalog, type ServiceName } from '@atlas/contracts';
import pg from 'pg';
import { MIGRATIONS_TABLE } from './constants.js';

/**
 * Per-service database roles and least-privilege grants (ADR-012 credentials gate, Stage 1A).
 *
 *   atlas_migrator          owns every service schema; the only role that runs DDL. Used only by
 *                           the migration job; never given to a running service.
 *   atlas_<service>         one login role per schema-owning service: USAGE on its own schema and
 *                           DML on its own tables only. No DDL, no other schema, nothing in public.
 *   atlas_audit_service     as above but append-only: SELECT and INSERT, never UPDATE or DELETE.
 *   atlas_<service>_platform  (D-9, ADR-042) a second login for a service that needs platform-wide
 *                           row-level-security scope: the same table privileges as atlas_<service>,
 *                           plus EXECUTE on <schema>.begin_platform_context(), which the ordinary
 *                           login does not have. Only the services in `platformScopeServices` get
 *                           one. Neither login is a member of any role, so neither can SET ROLE.
 *
 * Role names and grants derive from the service catalogue, so migrations never mention roles or
 * passwords and a company DBA can map them onto their own role scheme.
 *
 * Provisioning (creating roles, setting passwords) needs an administrative connection and is a
 * separate step from migration; grants are re-applied by the migrator after every migration run.
 */
export const MIGRATOR_ROLE = 'atlas_migrator';

export type PrivilegeProfile = 'read-write' | 'append-only';

/** Services whose data is append-only at the database level. */
const appendOnlyServices: ReadonlySet<ServiceName> = new Set(['audit-service']);

/**
 * Services that declare platform-wide scope (D-9): each gets a separate platform login. Set by
 * `postgresPlatformScope` in the service catalogue (@atlas/contracts). Adding a service there needs a catalogued reason in its schema's platform_access_reason table and an entry
 * in the privileged-access register (docs/security/SECURITY_MODEL.md); the allow-list test checks
 * both (packages/service-kit/src/data/platform-scope.test.ts).
 */
export const platformScopeServices: ReadonlySet<ServiceName> = new Set(
  (Object.entries(serviceCatalog) as [ServiceName, (typeof serviceCatalog)[ServiceName]][])
    .filter(([, entry]) => entry.dataStores.postgresPlatformScope)
    .map(([service]) => service),
);

export interface ServiceRole {
  service: ServiceName;
  schema: string;
  role: string;
  profile: PrivilegeProfile;
  /** The service's platform login (D-9), or null when it never declares platform-wide scope. */
  platformRole: string | null;
}

export function serviceRoleName(service: ServiceName): string {
  return `atlas_${service.replaceAll('-', '_')}`;
}

/** The platform login of a service, e.g. atlas_issuer_service_platform (D-9). */
export function platformRoleName(service: ServiceName): string {
  return `${serviceRoleName(service)}_platform`;
}

/** Environment variable holding a service's database password, e.g. DB_PASSWORD_ISSUER_SERVICE. */
export function servicePasswordVariable(service: ServiceName): string {
  return `DB_PASSWORD_${service.replaceAll('-', '_').toUpperCase()}`;
}

/** Password variable of a service's platform login, e.g. DB_PASSWORD_ISSUER_SERVICE_PLATFORM. */
export function platformPasswordVariable(service: ServiceName): string {
  return `${servicePasswordVariable(service)}_PLATFORM`;
}

export function serviceRoles(): ServiceRole[] {
  return (Object.entries(serviceCatalog) as [ServiceName, (typeof serviceCatalog)[ServiceName]][])
    .filter(([, entry]) => entry.dataStores.postgresSchema !== null)
    .map(([service, entry]) => ({
      service,
      schema: entry.dataStores.postgresSchema as string,
      role: serviceRoleName(service),
      profile: appendOnlyServices.has(service) ? 'append-only' : 'read-write',
      platformRole: platformScopeServices.has(service) ? platformRoleName(service) : null,
    }));
}

/**
 * Tables a service role must not get the schema-wide grant on, and what it gets instead:
 *   tenant_context   row-level-security context; written only through begin_tenant_context()
 *                    (SECURITY DEFINER), so a service cannot widen its own tenant scope.
 *   permission       authorisation catalogue; synchronised by the migrator, read-only for services.
 */
export const restrictedTables: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {
  '*': { tenant_context: null, platform_access_reason: null, platform_access_log: null },
  identity: { permission: 'SELECT' },
  // The request process reads the trail and cannot write it; its refusals go into the outbox,
  // which it can only append to (ADR-042).
  audit: { audit_record: 'SELECT', outbox: 'INSERT' },
  // Dead letters are reached only through functions, by either login (ADR-039).
  ops: { dead_letter: null, dead_letter_replay: null, outbox: 'INSERT' },
};

/** What a platform login gets instead, where it differs: the process that writes and relays. */
export const platformTablePrivileges: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  audit: { audit_record: 'SELECT, INSERT', outbox: 'SELECT, INSERT, UPDATE, DELETE' },
  ops: { outbox: 'SELECT, INSERT, UPDATE, DELETE' },
};

/**
 * Functions no ordinary service login may execute (D-9). The platform login of a service in
 * `platformScopeServices` gets EXECUTE on begin_platform_context; nobody else but the owner does.
 * platform_access_log_guard is a trigger function and needs no grant.
 */
export const platformFunction = 'begin_platform_context(text, text, text, uuid)';
const ownerOnlyFunctions = [platformFunction, 'platform_access_log_guard()'];

const ident = (value: string) => pg.escapeIdentifier(value);
const literal = (value: string) => pg.escapeLiteral(value);

async function ensureLoginRole(client: pg.Client, role: string, password: string): Promise<void> {
  if (password.length < 16) throw new Error(`Password for ${role} must be at least 16 characters`);
  const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  const options = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  // Passwords cannot be bound as parameters in DDL; escapeLiteral quotes them safely.
  if (exists.rowCount === 0) {
    await client.query(`CREATE ROLE ${ident(role)} ${options} PASSWORD ${literal(password)}`);
  } else {
    await client.query(`ALTER ROLE ${ident(role)} ${options} PASSWORD ${literal(password)}`);
  }
}

export interface ProvisionOptions {
  /** Administrative connection (superuser or CREATEROLE) to the ATLAS database. */
  adminUrl: string;
  migratorPassword: string;
  servicePasswords: Partial<Record<ServiceName, string>>;
  /** Passwords of the platform logins (D-9), for the services in platformScopeServices. */
  platformPasswords?: Partial<Record<ServiceName, string>>;
  log?: (message: string) => void;
}

/**
 * Creates or updates the migrator and service roles, locks down the public schema and the
 * database, and hands ownership of existing service schemas to the migrator. Idempotent.
 */
export async function provisionDatabaseRoles(options: ProvisionOptions): Promise<void> {
  const log = options.log ?? (() => undefined);
  const client = new pg.Client({ connectionString: options.adminUrl });
  await client.connect();
  try {
    const database = (await client.query<{ db: string }>('SELECT current_database() AS db'))
      .rows[0]!.db;
    await client.query('BEGIN');

    await ensureLoginRole(client, MIGRATOR_ROLE, options.migratorPassword);
    await client.query(
      `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${ident(database)} TO ${MIGRATOR_ROLE}`,
    );

    for (const { service, role, platformRole } of serviceRoles()) {
      const password = options.servicePasswords[service];
      if (!password) throw new Error(`No database password supplied for ${service}`);
      const logins: [string, string][] = [[role, password]];
      if (platformRole) {
        const platformPassword = options.platformPasswords?.[service];
        if (!platformPassword) {
          throw new Error(`No platform database password supplied for ${service} (D-9)`);
        }
        if (platformPassword === password) {
          throw new Error(`The platform login of ${service} needs its own password (D-9)`);
        }
        logins.push([platformRole, platformPassword]);
      }
      for (const [login, secret] of logins) {
        await ensureLoginRole(client, login, secret);
        await client.query(`ALTER ROLE ${ident(login)} CONNECTION LIMIT 25`);
        // Bound runaway queries and idle transactions at the role level as well as in the pool.
        await client.query(`ALTER ROLE ${ident(login)} SET statement_timeout = '15s'`);
        await client.query(
          `ALTER ROLE ${ident(login)} SET idle_in_transaction_session_timeout = '30s'`,
        );
        await client.query(`GRANT CONNECT ON DATABASE ${ident(database)} TO ${ident(login)}`);
        // A service login belongs to no role, in either direction: a membership would let it
        // SET ROLE to, or inherit the rights of, another login (for example its platform login,
        // D-9). Memberships are cluster-wide, so stray ones are removed on every provisioning.
        const memberships = await client.query<{ role: string; member: string }>(
          `SELECT r.rolname AS role, m.rolname AS member
             FROM pg_auth_members a
             JOIN pg_roles r ON r.oid = a.roleid
             JOIN pg_roles m ON m.oid = a.member
            WHERE m.rolname = $1 OR r.rolname = $1`,
          [login],
        );
        for (const { role, member } of memberships.rows) {
          await client.query(`REVOKE ${ident(role)} FROM ${ident(member)}`);
          log(`removed role membership ${member} -> ${role}`);
        }
      }
    }

    // Nobody but the owner may create objects in public, or connect without an explicit grant.
    await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await client.query(`REVOKE ALL ON DATABASE ${ident(database)} FROM PUBLIC`);

    // Schemas created before roles existed (Stage 0) are handed to the migrator.
    for (const { schema } of serviceRoles()) {
      const present = await client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]);
      if (present.rowCount === 0) continue;
      await transferSchemaOwnership(client, schema);
      log(`schema ${schema}: owner ${MIGRATOR_ROLE}`);
    }

    await client.query('COMMIT');
    log(`provisioned ${MIGRATOR_ROLE} and ${serviceRoles().length} service roles in ${database}`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function transferSchemaOwnership(client: pg.Client, schema: string): Promise<void> {
  await client.query(`ALTER SCHEMA ${ident(schema)} OWNER TO ${MIGRATOR_ROLE}`);
  const objects = await client.query<{ kind: string; name: string; args: string | null }>(
    `SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END AS kind,
            c.relname AS name, NULL AS args
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'S', 'v')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i'))
     UNION ALL
     SELECT 'FUNCTION', p.proname, pg_get_function_identity_arguments(p.oid)
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1`,
    [schema],
  );
  for (const object of objects.rows) {
    const name = `${ident(schema)}.${ident(object.name)}`;
    const target = object.kind === 'FUNCTION' ? `${name}(${object.args ?? ''})` : name;
    await client.query(`ALTER ${object.kind} ${target} OWNER TO ${MIGRATOR_ROLE}`);
  }
}

/**
 * Grants each service role exactly its own schema. Run by the migrator after migrations, so new
 * tables are covered immediately; default privileges cover objects created later in the same way.
 * Roles that have not been provisioned are skipped (e.g. a database without per-service roles).
 */
export async function applyServiceGrants(
  client: pg.Client | pg.PoolClient,
  log: (message: string) => void = () => undefined,
): Promise<string[]> {
  const applied: string[] = [];
  const logins = serviceRoles().flatMap(({ schema, role, profile, platformRole }) => [
    { schema, role, profile, platform: false },
    ...(platformRole ? [{ schema, role: platformRole, profile, platform: true }] : []),
  ]);
  for (const { schema, role, profile, platform } of logins) {
    const [schemaExists, roleExists] = await Promise.all([
      client.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema]),
      client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]),
    ]);
    if (schemaExists.rowCount === 0 || roleExists.rowCount === 0) continue;

    const s = ident(schema);
    const r = ident(role);
    const tablePrivileges =
      profile === 'append-only' ? 'SELECT, INSERT' : 'SELECT, INSERT, UPDATE, DELETE';
    await client.query(`GRANT USAGE ON SCHEMA ${s} TO ${r}`);
    await client.query(`REVOKE CREATE ON SCHEMA ${s} FROM ${r}`);
    await client.query(`GRANT ${tablePrivileges} ON ALL TABLES IN SCHEMA ${s} TO ${r}`);
    await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${s} TO ${r}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${s} TO ${r}`);
    if (profile === 'append-only') {
      await client.query(`REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA ${s} FROM ${r}`);
    }
    const restricted = {
      ...restrictedTables['*'],
      ...restrictedTables[schema],
      ...(platform ? platformTablePrivileges[schema] : {}),
    };
    for (const [table, privileges] of Object.entries(restricted)) {
      const present = await client.query('SELECT to_regclass($1) AS present', [
        `${schema}.${table}`,
      ]);
      if (!present.rows[0]?.present) continue;
      await client.query(`REVOKE ALL ON ${s}.${ident(table)} FROM ${r}`);
      if (privileges) await client.query(`GRANT ${privileges} ON ${s}.${ident(table)} TO ${r}`);
    }
    // Platform-wide scope (D-9): only the platform login may declare it.
    for (const signature of ownerOnlyFunctions) {
      const name = `${schema}.${signature}`;
      const present = await client.query('SELECT to_regprocedure($1) AS present', [name]);
      if (!present.rows[0]?.present) continue;
      await client.query(`REVOKE ALL ON FUNCTION ${s}.${signature} FROM ${r}`);
      if (platform && signature === platformFunction) {
        await client.query(`GRANT EXECUTE ON FUNCTION ${s}.${signature} TO ${r}`);
      }
    }
    // Migration history belongs to the migrator alone.
    const history = await client.query('SELECT to_regclass($1) AS present', [
      `${schema}.${MIGRATIONS_TABLE}`,
    ]);
    if (history.rows[0]?.present) {
      await client.query(`REVOKE ALL ON ${s}.${ident(MIGRATIONS_TABLE)} FROM ${r}`);
    }
    // Objects created later by the migrator are granted the same way automatically.
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT ${tablePrivileges} ON TABLES TO ${r}`,
    );
    await client.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT USAGE, SELECT ON SEQUENCES TO ${r}`,
    );
    const label = `${profile}${platform ? ', platform scope' : ''}`;
    applied.push(`${schema} → ${role} (${label})`);
    log(`granted ${schema} to ${role} (${label})`);
  }
  return applied;
}
