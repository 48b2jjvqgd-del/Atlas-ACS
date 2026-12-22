import { randomUUID } from 'node:crypto';
import {
  isPermission,
  permissionAllowsScope,
  permissionCatalog,
  permissionKeys,
  systemRoles,
  type Permission,
  type PermissionScope,
  type PlatformUser,
  type Principal,
  type Role,
  type TenantUser,
  type UserSummary,
} from '@atlas/contracts';
import type { Queryable } from '@atlas/service-kit';

/**
 * identity schema access. Every function takes a client already inside a scoped transaction
 * (inScope), so row-level security applies: in a tenant context only users with a membership in a
 * declared tenant are visible (user_account), only those tenants' memberships are visible, and
 * platform role assignments, user changes and the IdP event cursor need platform-wide scope.
 */
interface UserRow {
  id: string;
  idp_subject: string | null;
  email: string;
  display_name: string;
  status: 'invited' | 'active' | 'disabled';
  is_synthetic: boolean;
  last_sign_in_at: Date | null;
  created_at: Date;
}

const userColumns =
  'u.id, u.idp_subject, u.email, u.display_name, u.status, u.is_synthetic, u.last_sign_in_at, u.created_at';

export function toUserSummary(row: UserRow): UserSummary {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    isSynthetic: row.is_synthetic,
    lastSignInAt: row.last_sign_in_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

const validPermissions = (values: readonly string[]): Permission[] =>
  values.filter((value): value is Permission => isPermission(value));

// ---------------------------------------------------------------- roles

interface RoleRow {
  key: string;
  scope: PermissionScope;
  name: string;
  description: string;
  is_system: boolean;
  permissions: string[];
}

const toRole = (row: RoleRow): Role => ({
  key: row.key,
  scope: row.scope,
  name: row.name,
  description: row.description,
  isSystem: row.is_system,
  // A permission dropped from the catalogue is ignored rather than granted.
  permissions: validPermissions(row.permissions).filter((p) => permissionAllowsScope(p, row.scope)),
});

export async function listRoles(client: Queryable): Promise<Role[]> {
  const result = await client.query<RoleRow>(
    'SELECT key, scope, name, description, is_system, permissions FROM identity.role ORDER BY scope, is_system DESC, name',
  );
  return result.rows.map(toRole);
}

export async function findRole(client: Queryable, key: string): Promise<Role | undefined> {
  const result = await client.query<RoleRow>(
    'SELECT key, scope, name, description, is_system, permissions FROM identity.role WHERE key = $1',
    [key],
  );
  return result.rows[0] ? toRole(result.rows[0]) : undefined;
}

export async function insertRole(client: Queryable, role: Omit<Role, 'isSystem'>): Promise<void> {
  await client.query(
    `INSERT INTO identity.role (key, scope, name, description, is_system, permissions)
     VALUES ($1, $2, $3, $4, false, $5)`,
    [role.key, role.scope, role.name, role.description, role.permissions],
  );
}

export async function updateRole(
  client: Queryable,
  key: string,
  changes: { name: string; description: string; permissions: readonly Permission[] },
): Promise<void> {
  await client.query(
    'UPDATE identity.role SET name = $2, description = $3, permissions = $4 WHERE key = $1 AND NOT is_system',
    [key, changes.name, changes.description, changes.permissions],
  );
}

/**
 * Differences between the authorisation catalogue in the database and the one this build was
 * compiled with (@atlas/contracts). The migration tool writes the database copy; an empty result
 * means they agree. Entries are short identifiers only, safe to log.
 */
export async function catalogueDrift(client: Queryable): Promise<string[]> {
  const drift: string[] = [];
  const stored = await client.query<{ key: string; scopes: string[] }>(
    'SELECT key, scopes FROM identity.permission',
  );
  const storedPermissions = new Map(stored.rows.map((row) => [row.key, [...row.scopes].sort()]));
  for (const key of permissionKeys) {
    const expected = [...permissionCatalog[key].scopes].sort().join(',');
    if (storedPermissions.get(key)?.join(',') !== expected) drift.push(`permission:${key}`);
    storedPermissions.delete(key);
  }
  for (const key of storedPermissions.keys()) drift.push(`permission:${key}`);

  const roles = await client.query<{ key: string; scope: string; permissions: string[] }>(
    'SELECT key, scope, permissions FROM identity.role WHERE is_system',
  );
  const storedRoles = new Map(roles.rows.map((row) => [row.key, row]));
  for (const [key, definition] of Object.entries(systemRoles)) {
    const row = storedRoles.get(key);
    if (
      !row ||
      row.scope !== definition.scope ||
      [...row.permissions].sort().join(',') !== [...definition.permissions].sort().join(',')
    )
      drift.push(`role:${key}`);
    storedRoles.delete(key);
  }
  for (const key of storedRoles.keys()) drift.push(`role:${key}`);
  return drift;
}

// ---------------------------------------------------------------- principals

export async function resolvePrincipal(
  client: Queryable,
  subject: string,
): Promise<Principal | null> {
  const user = await client.query<UserRow>(
    `SELECT ${userColumns} FROM identity.user_account u WHERE u.idp_subject = $1`,
    [subject],
  );
  const row = user.rows[0];
  if (!row) return null;
  return principalForUser(client, row);
}

async function principalForUser(client: Queryable, row: UserRow): Promise<Principal> {
  const platform = await client.query<{ role_key: string; permissions: string[] }>(
    `SELECT a.role_key, r.permissions FROM identity.platform_role_assignment a
       JOIN identity.role r ON r.key = a.role_key
      WHERE a.user_id = $1 ORDER BY a.role_key`,
    [row.id],
  );
  const tenant = await client.query<{ tenant_id: string; role_key: string; permissions: string[] }>(
    `SELECT a.tenant_id, a.role_key, r.permissions FROM identity.tenant_role_assignment a
       JOIN identity.role r ON r.key = a.role_key
      WHERE a.user_id = $1 ORDER BY a.tenant_id, a.role_key`,
    [row.id],
  );
  const platformPermissions = new Set<Permission>();
  for (const assignment of platform.rows) {
    for (const p of validPermissions(assignment.permissions)) {
      if (permissionAllowsScope(p, 'platform')) platformPermissions.add(p);
    }
  }
  const tenants = new Map<string, { roles: string[]; permissions: Set<Permission> }>();
  for (const assignment of tenant.rows) {
    const entry = tenants.get(assignment.tenant_id) ?? { roles: [], permissions: new Set() };
    entry.roles.push(assignment.role_key);
    for (const p of validPermissions(assignment.permissions)) {
      if (permissionAllowsScope(p, 'tenant')) entry.permissions.add(p);
    }
    tenants.set(assignment.tenant_id, entry);
  }
  return {
    userId: row.id,
    subject: row.idp_subject ?? '',
    email: row.email,
    displayName: row.display_name,
    status: row.status,
    platformRoles: platform.rows.map((r) => r.role_key),
    platformPermissions: [...platformPermissions].sort(),
    tenants: [...tenants].map(([tenantId, entry]) => ({
      tenantId,
      roles: entry.roles,
      permissions: [...entry.permissions].sort(),
    })),
  };
}

export async function recordSignIn(client: Queryable, subject: string): Promise<void> {
  await client.query(
    `UPDATE identity.user_account
        SET last_sign_in_at = greatest(last_sign_in_at, now()),
            status = CASE WHEN status = 'invited' THEN 'active' ELSE status END
      WHERE idp_subject = $1 AND status <> 'disabled'`,
    [subject],
  );
}

// ---------------------------------------------------------------- users

export async function findUser(client: Queryable, id: string): Promise<UserRow | undefined> {
  const result = await client.query<UserRow>(
    `SELECT ${userColumns} FROM identity.user_account u WHERE u.id = $1`,
    [id],
  );
  return result.rows[0];
}

export async function findUserByEmail(
  client: Queryable,
  email: string,
): Promise<UserRow | undefined> {
  const result = await client.query<UserRow>(
    `SELECT ${userColumns} FROM identity.user_account u WHERE u.email = $1`,
    [email],
  );
  return result.rows[0];
}

/**
 * Declared cross-tenant lookup (F-02, D-9, D-15): the id of the account with exactly this email,
 * wherever it belongs, through identity.user_directory_lookup(). Nothing else about the account is
 * returned, and callers must not let the fact that it exists reach an issuer (see
 * tenantUserView). Needs a declared tenant context, like every other query here.
 */
export async function lookupUserByEmail(
  client: Queryable,
  email: string,
): Promise<string | undefined> {
  const result = await client.query<{ id: string | null }>(
    'SELECT identity.user_directory_lookup($1) AS id',
    [email],
  );
  return result.rows[0]?.id ?? undefined;
}

/**
 * Creates a user and returns its id. The row is not read back: in a tenant context a new user is
 * visible only once it has a membership in one of the declared tenants (row-level security), and
 * the database refuses to commit a user created in a tenant context without one.
 */
export async function insertUser(
  client: Queryable,
  user: { email: string; displayName: string; subject: string | null },
): Promise<string> {
  // Stage 1A: every user is synthetic — not configurable, and enforced by a database constraint
  // (user_account_stage_1a_synthetic_only). See ADR-033.
  const id = randomUUID();
  await client.query(
    `INSERT INTO identity.user_account (id, email, display_name, idp_subject, status, is_synthetic)
     VALUES ($1, $2, $3, $4, 'invited', true)`,
    [id, user.email, user.displayName, user.subject],
  );
  return id;
}

export async function setUserStatus(
  client: Queryable,
  id: string,
  status: 'active' | 'disabled',
): Promise<void> {
  await client.query('UPDATE identity.user_account SET status = $2 WHERE id = $1', [id, status]);
}

export async function listPlatformUsers(client: Queryable): Promise<PlatformUser[]> {
  const result = await client.query<UserRow & { roles: string[] }>(
    `SELECT ${userColumns}, array_agg(a.role_key ORDER BY a.role_key) AS roles
       FROM identity.user_account u
       JOIN identity.platform_role_assignment a ON a.user_id = u.id
      GROUP BY u.id
      ORDER BY u.display_name`,
  );
  return result.rows.map((row) => ({ ...toUserSummary(row), roles: row.roles }));
}

export async function platformRolesOf(client: Queryable, userId: string): Promise<string[]> {
  const result = await client.query<{ role_key: string }>(
    'SELECT role_key FROM identity.platform_role_assignment WHERE user_id = $1 ORDER BY role_key',
    [userId],
  );
  return result.rows.map((row) => row.role_key);
}

export async function replacePlatformRoles(
  client: Queryable,
  userId: string,
  roles: readonly string[],
  grantedBy: string,
): Promise<void> {
  await client.query('DELETE FROM identity.platform_role_assignment WHERE user_id = $1', [userId]);
  for (const role of roles) {
    await client.query(
      'INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by) VALUES ($1, $2, $3)',
      [userId, role, grantedBy],
    );
  }
}

export async function countActiveSuperAdmins(
  client: Queryable,
  excluding?: string,
): Promise<number> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM identity.platform_role_assignment a
       JOIN identity.user_account u ON u.id = a.user_id
      WHERE a.role_key = 'platform-super-admin' AND u.status = 'active'
        AND ($1::uuid IS NULL OR u.id <> $1::uuid)`,
    [excluding ?? null],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** The built-in role an issuer must always keep one active holder of (F-08, ADR-036). */
export const ISSUER_ADMINISTRATOR = 'issuer-administrator';

/**
 * An issuer administrator counts only once the issuer sees them as active: signed in since joining
 * this issuer (the rule of `tenantUserView`). Counting somebody who was only invited would tell the
 * issuer whether their account already existed (D-15). The database uses the same condition
 * (identity.issuer_sees_active_administrator).
 */
const activeAdministrator = `a.role_key = '${ISSUER_ADMINISTRATOR}' AND u.status = 'active'
        AND u.last_sign_in_at >= a.member_since`;

/**
 * Active holders of `issuer-administrator` in one issuer, optionally excluding one user. The
 * database enforces the same rule at commit (constraint `issuer_last_administrator`); this is the
 * service's own check, which gives a clear refusal before anything is written.
 */
export async function countActiveIssuerAdministrators(
  client: Queryable,
  tenantId: string,
  excluding?: string,
): Promise<number> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM identity.tenant_role_assignment a
       JOIN identity.user_account u ON u.id = a.user_id
      WHERE a.tenant_id = $1 AND ${activeAdministrator}
        AND ($2::uuid IS NULL OR u.id <> $2::uuid)`,
    [tenantId, excluding ?? null],
  );
  return Number(result.rows[0]?.count ?? 0);
}

/** Whether this user is, as the issuer sees it, one of its active administrators. */
export async function isActiveIssuerAdministrator(
  client: Queryable,
  tenantId: string,
  userId: string | null,
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM identity.tenant_role_assignment a
       JOIN identity.user_account u ON u.id = a.user_id
      WHERE a.tenant_id = $1 AND a.user_id = $2 AND ${activeAdministrator}`,
    [tenantId, userId],
  );
  return (result.rowCount ?? 0) > 0;
}

/** True for the database's refusal of a change that leaves an issuer without an administrator. */
export function isLastIssuerAdministratorViolation(error: unknown): error is { detail?: string } {
  const e = error as { code?: string; constraint?: string } | null;
  return e?.code === '23514' && e.constraint === 'issuer_last_administrator';
}

interface TenantUserRow extends UserRow {
  tenant_id: string;
  roles: string[];
  member_since: Date;
}

/**
 * A member as one issuer sees them (D-15, ADR-043). Until the person signs in after joining this
 * issuer, the issuer sees the email as the name, `invited` as the status, no last sign-in, and the
 * start of the membership as `createdAt` — the same for a new account, an account that already
 * exists with other issuers or the platform, and a disabled account. Nothing the account did
 * before it joined, and no name another issuer gave it, is shown.
 */
export function tenantUserView(row: TenantUserRow): TenantUser {
  const seenSinceJoining =
    row.last_sign_in_at !== null && row.last_sign_in_at.getTime() >= row.member_since.getTime();
  return {
    id: row.id,
    email: row.email,
    displayName: seenSinceJoining ? row.display_name : row.email,
    status: seenSinceJoining ? row.status : 'invited',
    isSynthetic: row.is_synthetic,
    lastSignInAt: seenSinceJoining ? row.last_sign_in_at!.toISOString() : null,
    createdAt: row.member_since.toISOString(),
    tenantId: row.tenant_id,
    roles: row.roles,
  };
}

/**
 * Members who still have an open invitation are left out: the issuer sees the invitation instead
 * (D-15, invitations.ts), so the account, and when it was linked, stay hidden until they sign in.
 */
const tenantUserQuery = `
  SELECT ${userColumns}, a.tenant_id, array_agg(a.role_key ORDER BY a.role_key) AS roles,
         min(a.member_since) AS member_since
    FROM identity.tenant_role_assignment a
    JOIN identity.user_account u ON u.id = a.user_id
   WHERE a.tenant_id = $1
     AND NOT EXISTS (
       SELECT 1 FROM identity.user_invitation i
        WHERE i.tenant_id = a.tenant_id AND i.user_id = a.user_id
          AND (u.last_sign_in_at >= i.created_at) IS NOT TRUE)`;

export async function listTenantUsers(client: Queryable, tenantId: string): Promise<TenantUser[]> {
  const result = await client.query<TenantUserRow>(
    `${tenantUserQuery} GROUP BY u.id, a.tenant_id`,
    [tenantId],
  );
  return result.rows.map(tenantUserView);
}

/** A member the issuer already sees as a member, by email. Not someone it only invited. */
export async function findTenantUserByEmail(
  client: Queryable,
  tenantId: string,
  email: string,
): Promise<TenantUser | undefined> {
  const result = await client.query<TenantUserRow>(
    `${tenantUserQuery} AND u.email = $2 GROUP BY u.id, a.tenant_id`,
    [tenantId, email],
  );
  return result.rows[0] ? tenantUserView(result.rows[0]) : undefined;
}

/** One member of one issuer, as that issuer sees them; undefined if not a member. */
export async function findTenantUser(
  client: Queryable,
  tenantId: string,
  userId: string,
): Promise<TenantUser | undefined> {
  const result = await client.query<TenantUserRow>(
    `${tenantUserQuery} AND a.user_id = $2 GROUP BY u.id, a.tenant_id`,
    [tenantId, userId],
  );
  return result.rows[0] ? tenantUserView(result.rows[0]) : undefined;
}

export async function tenantRolesOf(
  client: Queryable,
  userId: string,
  tenantId: string,
): Promise<string[]> {
  const result = await client.query<{ role_key: string }>(
    'SELECT role_key FROM identity.tenant_role_assignment WHERE user_id = $1 AND tenant_id = $2 ORDER BY role_key',
    [userId, tenantId],
  );
  return result.rows.map((row) => row.role_key);
}

export async function replaceTenantRoles(
  client: Queryable,
  userId: string,
  tenantId: string,
  roles: readonly string[],
  grantedBy: string,
  /** Start of a membership that does not exist yet; now by default. */
  newMemberSince: string | null = null,
): Promise<void> {
  // Only the difference is written, so a role kept keeps when and by whom it was granted. New roles
  // carry the start of the existing membership, even if every role is replaced (D-15: the issuer's
  // view of a member is relative to it).
  const membership = await client.query<{ member_since: string | null }>(
    `SELECT min(member_since)::text AS member_since FROM identity.tenant_role_assignment
      WHERE user_id = $1 AND tenant_id = $2`,
    [userId, tenantId],
  );
  const memberSince = membership.rows[0]?.member_since ?? newMemberSince;
  await client.query(
    `DELETE FROM identity.tenant_role_assignment
      WHERE user_id = $1 AND tenant_id = $2 AND NOT (role_key = ANY ($3::text[]))`,
    [userId, tenantId, [...roles]],
  );
  for (const role of new Set(roles)) {
    await client.query(
      `INSERT INTO identity.tenant_role_assignment
         (user_id, tenant_id, role_key, granted_by, member_since)
       VALUES ($1, $2, $3, $4, coalesce($5::timestamptz, now()))
       ON CONFLICT (user_id, tenant_id, role_key) DO NOTHING`,
      [userId, tenantId, role, grantedBy, memberSince],
    );
  }
}

/** Tenants a user belongs to (any role), for authorisation of user-level actions. */
export async function tenantsOf(client: Queryable, userId: string): Promise<string[]> {
  const result = await client.query<{ tenant_id: string }>(
    'SELECT DISTINCT tenant_id FROM identity.tenant_role_assignment WHERE user_id = $1',
    [userId],
  );
  return result.rows.map((row) => row.tenant_id);
}

// ---------------------------------------------------------------- IdP event cursor

export async function readEventCursor(client: Queryable): Promise<number> {
  const result = await client.query<{ last_event_time: string }>(
    'SELECT last_event_time::text FROM identity.idp_event_cursor WHERE id = 1',
  );
  return Number(result.rows[0]?.last_event_time ?? 0);
}

/**
 * Takes the cursor for one ingestion cycle, in the caller's transaction: null when another instance
 * holds it, so that several identity-platform-service replicas never ingest the same events twice.
 */
export async function lockEventCursor(client: Queryable): Promise<number | null> {
  const take = () =>
    client.query<{ last_event_time: string }>(
      'SELECT last_event_time::text FROM identity.idp_event_cursor WHERE id = 1 FOR UPDATE SKIP LOCKED',
    );
  let taken = await take();
  if (taken.rowCount === 0) {
    const exists = await client.query('SELECT 1 FROM identity.idp_event_cursor WHERE id = 1');
    if (exists.rowCount !== 0) return null; // held by another replica
    // First cycle ever. A replica racing here waits for the other's insert, once.
    await client.query(
      'INSERT INTO identity.idp_event_cursor (id, last_event_time) VALUES (1, 0) ON CONFLICT (id) DO NOTHING',
    );
    taken = await take();
    if (taken.rowCount === 0) return null;
  }
  return Number(taken.rows[0]!.last_event_time);
}

/** Moves the cursor forward only: an older value never replaces a newer one. */
export async function writeEventCursor(client: Queryable, value: number): Promise<void> {
  await client.query(
    `INSERT INTO identity.idp_event_cursor (id, last_event_time) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE
       SET last_event_time = greatest(identity.idp_event_cursor.last_event_time, EXCLUDED.last_event_time)`,
    [value],
  );
}
