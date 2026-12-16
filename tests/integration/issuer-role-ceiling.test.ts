import { randomBytes, randomUUID } from 'node:crypto';
import {
  permissionAllowsScope,
  permissionKeys,
  systemRoles,
  type Permission,
  type Principal,
  type TenantStatus,
} from '@atlas/contracts';
import { createIdentityService } from '@atlas/identity-service/service';
import { createService } from '@atlas/service-kit';
import {
  createTestIssuer,
  principal,
  staticPrincipals,
  TEST_ISSUER,
} from '@atlas/service-kit/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';
import { infrastructure } from './env.js';

/**
 * F-08 (ADR-036, revised): issuer-role privilege ceiling and last-issuer-administrator protection,
 * against a real database and a real identity-service.
 *
 *  - Nobody assigns or removes an issuer role, system or custom, whose permissions they do not
 *    hold for that issuer: invitations, role changes, removal, disabling; platform users who have
 *    taken control of the issuer included.
 *  - Nobody, Platform Super Admins included, removes, demotes or disables an issuer's last active
 *    issuer-administrator, in onboarding, active, suspended and pending-offboard issuers; the
 *    database enforces it at commit, including under concurrent demotions. It never requires an
 *    issuer to have an administrator (owner decision, 12 December 2026).
 *  - Offboarded issuers' memberships are frozen.
 *  - Every refusal is audited in the issuer's trail.
 */
let db: TestDatabase;
let tokens: Awaited<ReturnType<typeof createTestIssuer>>;
let service: Awaited<ReturnType<typeof createService>>;

const suffix = randomBytes(3).toString('hex');
const tenant: Record<'onboarding' | 'active' | 'suspended' | 'offboarding' | 'offboarded', string> =
  {
    onboarding: randomUUID(),
    active: randomUUID(),
    suspended: randomUUID(),
    offboarding: randomUUID(),
    offboarded: randomUUID(),
  };
const statusOf = new Map<string, TenantStatus>(
  Object.entries(tenant).map(([status, id]) => [id, status as TenantStatus]),
);
const A = tenant.active;
const allTenants = Object.values(tenant);

const roleKey = {
  userManager: `user-manager-${suffix}`,
  viewer: `viewer-${suffix}`,
  wide: `wide-${suffix}`,
};

// Actors: resolved from static principals (what they may do); they exist as accounts only.
const actor = {
  superAdmin: randomUUID(),
  platformAdmin: randomUUID(),
  userManager: randomUUID(),
  issuerAdmin: randomUUID(),
  // Manages platform users and, platform-wide, issuer users, but holds no fraud permissions.
  platformUserManager: randomUUID(),
};
const allPlatform = permissionKeys.filter((p) => permissionAllowsScope(p, 'platform'));
const userManagerPermissions: Permission[] = [
  'issuer.read',
  'issuer.users.read',
  'issuer.users.manage',
];
const issuerAdminPermissions = [...systemRoles['issuer-administrator'].permissions] as Permission[];
const actors: Record<string, Principal> = {
  [actor.superAdmin]: principal({
    userId: actor.superAdmin,
    email: `sa.${suffix}@ceiling.test`,
    platformRoles: ['platform-super-admin'],
    platformPermissions: allPlatform,
  }),
  // A platform administrator who has taken control of an issuer acts with exactly these.
  [actor.platformAdmin]: principal({
    userId: actor.platformAdmin,
    email: `pa.${suffix}@ceiling.test`,
    platformRoles: ['platform-administrator'],
    platformPermissions: [...systemRoles['platform-administrator'].permissions] as Permission[],
  }),
  [actor.userManager]: principal({
    userId: actor.userManager,
    email: `um.${suffix}@ceiling.test`,
    tenants: allTenants.map((tenantId) => ({
      tenantId,
      roles: [roleKey.userManager],
      permissions: userManagerPermissions,
    })),
  }),
  [actor.platformUserManager]: principal({
    userId: actor.platformUserManager,
    email: `pum.${suffix}@ceiling.test`,
    platformRoles: [`platform-user-manager-${suffix}`],
    platformPermissions: [
      ...systemRoles['technical-administrator'].permissions,
      'platform.users.read',
      'platform.users.manage',
      'issuer.users.read',
      'issuer.users.manage',
    ] as Permission[],
  }),
  [actor.issuerAdmin]: principal({
    userId: actor.issuerAdmin,
    email: `ia.${suffix}@ceiling.test`,
    tenants: allTenants.map((tenantId) => ({
      tenantId,
      roles: ['issuer-administrator'],
      permissions: issuerAdminPermissions,
    })),
  }),
};

// Accounts acted upon. adminOf[t] is the only active issuer-administrator of t.
const adminOf = Object.fromEntries(allTenants.map((t) => [t, randomUUID()])) as Record<
  string,
  string
>;
const member = {
  viewer: randomUUID(), // viewer role (within the user manager's ceiling)
  analyst: randomUUID(), // fraud-analyst (outside the user manager's ceiling)
};
const platformTarget = randomUUID(); // the only Platform Super Admin in this database

const email = (label: string) => `${label.toLowerCase()}.${suffix}@ceiling.test`;
const migrator = <T>(work: (client: pg.Client) => Promise<T>) => withClient(db.migratorUrl, work);

async function insertUser(id: string, label: string, status: 'active' | 'invited' = 'active') {
  await migrator((c) =>
    c.query(
      // An active account has signed in since it was created, as recordSignIn leaves it.
      `INSERT INTO identity.user_account (id, idp_subject, email, display_name, status, last_sign_in_at)
       VALUES ($1, $2, $3, $4, $5::text, CASE WHEN $5::text = 'active' THEN now() END)`,
      [id, `idp-${id}`, email(label), label, status],
    ),
  );
}

async function grant(userId: string, tenantId: string, role: string) {
  await migrator((c) =>
    c.query(
      // A member who has signed in since joining: the issuer sees them as active.
      `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by, member_since)
       SELECT id, $2, $3, 'test', created_at FROM identity.user_account WHERE id = $1`,
      [userId, tenantId, role],
    ),
  );
}

async function rolesOf(userId: string, tenantId: string): Promise<string[]> {
  const result = await migrator((c) =>
    c.query<{ role_key: string }>(
      'SELECT role_key FROM identity.tenant_role_assignment WHERE user_id = $1 AND tenant_id = $2 ORDER BY role_key',
      [userId, tenantId],
    ),
  );
  return result.rows.map((r) => r.role_key);
}

async function statusOfUser(userId: string): Promise<string> {
  const result = await migrator((c) =>
    c.query<{ status: string }>('SELECT status FROM identity.user_account WHERE id = $1', [userId]),
  );
  return result.rows[0]!.status;
}

/** access.denied records written since `since`, for one issuer and reason. */
async function refusals(tenantId: string, reason: string, since: Date) {
  const result = await migrator((c) =>
    c.query<{ data: { actor: { id: string }; metadata: Record<string, string> } }>(
      `SELECT envelope->'data' AS data FROM identity.outbox
        WHERE envelope->'data'->>'action' = 'access.denied'
          AND envelope->'data'->>'tenantId' = $1
          AND envelope->'data'->'metadata'->>'reason' = $2
          AND created_at >= $3
        ORDER BY created_at`,
      [tenantId, reason, since],
    ),
  );
  return result.rows.map((r) => r.data);
}

beforeAll(async () => {
  db = await createTestDatabase('ceiling');
  tokens = await createTestIssuer();
  await migrator(async (c) => {
    for (const [key, permissions] of [
      [roleKey.userManager, userManagerPermissions],
      [roleKey.viewer, ['issuer.read']],
      [roleKey.wide, ['issuer.read', 'issuer.users.manage', 'fraud.rules.manage']],
    ] as const) {
      await c.query(
        `INSERT INTO identity.role (key, scope, name, permissions) VALUES ($1, 'tenant', $1, $2)`,
        [key, permissions],
      );
    }
  });
  for (const [label, id] of Object.entries(actor)) await insertUser(id, label);
  for (const t of allTenants) {
    await insertUser(adminOf[t]!, `admin-${statusOf.get(t)}`);
    await grant(adminOf[t]!, t, 'issuer-administrator');
  }
  await insertUser(member.viewer, 'viewer');
  await grant(member.viewer, A, roleKey.viewer);
  await insertUser(member.analyst, 'analyst');
  await grant(member.analyst, A, 'fraud-analyst');
  await insertUser(platformTarget, 'platform-target');
  await migrator((c) =>
    c.query(
      `INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by) VALUES ($1, 'platform-super-admin', 'test')`,
      [platformTarget],
    ),
  );

  service = await startService();
}, 120_000);

/** identity-service against the test database, with its own logins and these connection options. */
async function startService(options = '') {
  const withOptions = (value: string) => {
    const url = new URL(value);
    if (options) url.searchParams.set('options', options);
    return url.toString();
  };
  const idp = {
    ensureUser: async () => randomUUID(),
    sendInvitation: async () => true,
    setEnabled: async () => undefined,
    requireSecondFactor: async () => true,
    endSessions: async () => undefined,
    loginErrors: async () => [],
  };
  // identity-service asks issuer-service for the issuer's status.
  const fakeIssuerFetch: typeof fetch = async (input) => {
    const id = /\/v1\/internal\/tenants\/([0-9a-f-]{36})/.exec(String(input))?.[1] ?? '';
    return new Response(
      JSON.stringify({
        data: {
          id,
          slug: 'ceiling-test',
          displayName: 'Ceiling Test',
          internalReference: null,
          status: statusOf.get(id) ?? 'active',
          isSynthetic: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          pendingOffboarding:
            statusOf.get(id) === 'offboarding'
              ? {
                  effectiveAt: new Date(Date.now() + 86_400_000).toISOString(),
                  restoresTo: 'active',
                }
              : null,
        },
        meta: { correlationId: 'ceiling-test-0001', apiVersion: 'v1' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return createService(
    createIdentityService({ identityProvider: idp }),
    {
      ATLAS_ENV: 'test',
      LOG_LEVEL: 'silent',
      PORT: '0',
      DATABASE_URL: withOptions(db.roleUrl('identity-service')),
      PLATFORM_DATABASE_URL: withOptions(db.platformRoleUrl('identity-service')),
      INVITATION_INTERVAL_MS: '100',
      RABBITMQ_URL: infrastructure.rabbitmqUrl,
      OIDC_ISSUER_URL: TEST_ISSUER,
      SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
      IDP_EVENT_POLL_INTERVAL_MS: '0',
    },
    {
      overrides: {
        keySet: tokens.keySet,
        principals: staticPrincipals(actors),
        tokens: tokens.tokenProvider('identity-service'),
        fetch: fakeIssuerFetch,
      },
    },
  );
}

afterAll(async () => {
  await service?.stop();
  await db?.drop();
});

async function call(
  who: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: object,
) {
  const response = await service.app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${await tokens.serviceToken('api-gateway', 'identity-service')}`,
      'x-atlas-user-token': await tokens.userToken(who, { amr: ['pwd', 'otp'] }),
      ...(payload ? { 'content-type': 'application/json' } : {}),
    },
    ...(payload ? { payload } : {}),
  });
  return {
    status: response.statusCode,
    body: (response.body ? response.json() : {}) as { detail?: string; data?: { id?: string } },
  };
}

const invite = (
  who: string,
  tenantId: string,
  roles: string[],
  label = randomBytes(3).toString('hex'),
) =>
  call(who, 'POST', `/v1/tenants/${tenantId}/users`, {
    email: email(`invitee-${label}`),
    displayName: `Invitee ${label}`,
    roles,
  });
const setRoles = (who: string, tenantId: string, userId: string, roles: string[]) =>
  call(who, 'PUT', `/v1/tenants/${tenantId}/users/${userId}/roles`, { roles });
const remove = (who: string, tenantId: string, userId: string) =>
  call(who, 'DELETE', `/v1/tenants/${tenantId}/users/${userId}`);
const setStatus = (who: string, userId: string, status: 'active' | 'disabled') =>
  call(who, 'POST', `/v1/identity/users/${userId}/status`, { status, reason: 'F-08 test' });

// ---------------------------------------------------------------------------- ceiling

describe('issuer-role privilege ceiling (F-08)', () => {
  it('refuses an invitation with a system role beyond the caller’s permissions, and audits it', async () => {
    const since = new Date();
    const label = `escalate-${suffix}`;
    const result = await invite(actor.userManager, A, ['issuer-administrator'], label);
    expect(result.status).toBe(403);
    expect(result.body.detail).toMatch(/permissions you do not hold in this issuer/);
    // Nothing was created.
    const created = await migrator((c) =>
      c.query('SELECT 1 FROM identity.user_account WHERE email = $1', [email(`invitee-${label}`)]),
    );
    expect(created.rowCount).toBe(0);
    const [record] = await refusals(A, 'privilege-ceiling', since);
    expect(record?.actor.id).toBe(actor.userManager);
    expect(record?.metadata.missingPermissions).toContain('issuer.configuration.manage');
  });

  it('refuses an invitation with a custom role beyond the caller’s permissions', async () => {
    const result = await invite(actor.userManager, A, [roleKey.wide]);
    expect(result.status).toBe(403);
    expect(result.body.detail).toMatch(/fraud\.rules\.manage/);
  });

  it('allows an invitation within the caller’s permissions', async () => {
    expect((await invite(actor.userManager, A, [roleKey.viewer])).status).toBe(202);
    expect((await invite(actor.issuerAdmin, A, ['fraud-analyst'])).status).toBe(202);
  });

  it('refuses a role change that adds a system or custom role beyond the caller’s permissions', async () => {
    const since = new Date();
    for (const role of ['issuer-administrator', 'fraud-manager', roleKey.wide]) {
      const result = await setRoles(actor.userManager, A, member.viewer, [roleKey.viewer, role]);
      expect(result.status, role).toBe(403);
    }
    expect(await rolesOf(member.viewer, A)).toEqual([roleKey.viewer]);
    expect(await refusals(A, 'privilege-ceiling', since)).toHaveLength(3);
    // An issuer administrator lacks fraud.rules.manage, so cannot hand out Fraud Manager either.
    expect((await setRoles(actor.issuerAdmin, A, member.viewer, ['fraud-manager'])).status).toBe(
      403,
    );
  });

  it('refuses removing or demoting someone whose role is beyond the caller’s permissions', async () => {
    expect((await setRoles(actor.userManager, A, member.analyst, [roleKey.viewer])).status).toBe(
      403,
    );
    expect((await remove(actor.userManager, A, member.analyst)).status).toBe(403);
    expect((await setStatus(actor.userManager, member.analyst, 'disabled')).status).toBe(403);
    expect(await rolesOf(member.analyst, A)).toEqual(['fraud-analyst']);
    expect(await statusOfUser(member.analyst)).toBe('active');
  });

  it('allows a role change within the caller’s permissions', async () => {
    const result = await setRoles(actor.userManager, A, member.viewer, [
      roleKey.viewer,
      roleKey.userManager,
    ]);
    expect(result.status).toBe(200);
    expect((await setRoles(actor.userManager, A, member.viewer, [roleKey.viewer])).status).toBe(
      200,
    );
  });

  it('applies to platform users acting through take control', async () => {
    // platform-administrator lacks authentication.read, compliance.read, fraud.rules.read and
    // reports.read, so it cannot hand out Issuer Administrator (or any built-in issuer role).
    const since = new Date();
    const refused = await invite(actor.platformAdmin, A, ['issuer-administrator']);
    expect(refused.status).toBe(403);
    const [record] = await refusals(A, 'privilege-ceiling', since);
    expect(record?.actor.id).toBe(actor.platformAdmin);
    expect(record?.metadata.missingPermissions).toBe(
      'authentication.read compliance.read fraud.rules.read reports.read',
    );
    expect(
      (await setRoles(actor.platformAdmin, A, member.viewer, ['customer-support'])).status,
    ).toBe(403);
    // A Platform Super Admin holds every permission and can.
    expect((await invite(actor.superAdmin, A, ['issuer-administrator'])).status).toBe(202);
  });
});

// ---------------------------------------------------------------------------- last administrator

describe('last active issuer administrator (F-08)', () => {
  it.each(['onboarding', 'active', 'suspended', 'offboarding'] as const)(
    'cannot be removed, demoted or disabled by anyone in a %s issuer',
    async (status) => {
      const t = tenant[status];
      // The super admin invited in the active issuer above is still `invited`: it does not count.
      const target = adminOf[t]!;
      const since = new Date();
      for (const who of [actor.superAdmin, actor.issuerAdmin]) {
        expect((await setRoles(who, t, target, ['fraud-analyst'])).status).toBe(409);
        expect((await remove(who, t, target)).status).toBe(409);
      }
      expect((await setStatus(actor.superAdmin, target, 'disabled')).status).toBe(409);
      expect(await rolesOf(target, t)).toEqual(['issuer-administrator']);
      expect(await statusOfUser(target)).toBe('active');
      const audited = await refusals(t, 'last-issuer-administrator', since);
      expect(audited).toHaveLength(5);
      expect(audited.every((r) => r.metadata.source === 'service')).toBe(true);
    },
  );

  it('can be demoted once another active administrator exists, and not the other way round', async () => {
    const second = randomUUID();
    await insertUser(second, `second-${suffix}`);
    await grant(second, A, 'issuer-administrator');
    const first = adminOf[A]!;
    expect((await setRoles(actor.superAdmin, A, first, ['fraud-analyst'])).status).toBe(200);
    expect((await setRoles(actor.superAdmin, A, second, ['fraud-analyst'])).status).toBe(409);
    expect((await setRoles(actor.superAdmin, A, first, ['issuer-administrator'])).status).toBe(200);
  });

  it('does not require an onboarding issuer to have an administrator', async () => {
    // Owner decision (12 December 2026): the rule applies to onboarding issuers, but only stops
    // the last active administrator being removed; an issuer with none is administered as usual.
    const t = randomUUID();
    statusOf.set(t, 'onboarding');
    const someone = randomUUID();
    await insertUser(someone, `onboarding-member-${suffix}`);
    await grant(someone, t, 'fraud-analyst');
    expect((await setRoles(actor.superAdmin, t, someone, ['reporting-user'])).status).toBe(200);
    expect((await setStatus(actor.superAdmin, someone, 'disabled')).status).toBe(200);
    expect((await setStatus(actor.superAdmin, someone, 'active')).status).toBe(200);
    expect((await remove(actor.superAdmin, t, someone)).status).toBe(204);
    expect((await invite(actor.superAdmin, t, ['reporting-user'])).status).toBe(202);
    // Once it has an active administrator, that administrator is protected.
    const admin = randomUUID();
    await insertUser(admin, `onboarding-admin-${suffix}`);
    await grant(admin, t, 'issuer-administrator');
    expect((await remove(actor.superAdmin, t, admin)).status).toBe(409);
  });

  it('still lets an invited (never signed in) administrator be removed', async () => {
    const invited = randomUUID();
    await insertUser(invited, `invited-${suffix}`, 'invited');
    await grant(invited, A, 'issuer-administrator');
    expect((await remove(actor.superAdmin, A, invited)).status).toBe(204);
  });
});

// ---------------------------------------------------------------------------- invitations (D-15)

/**
 * F-08 together with F-02 / D-15 (ADR-043). An issuer must not learn from a refusal, or from its
 * absence, whether the person it invited already had an account. Every case runs for an email with
 * no account, an active account elsewhere and a disabled one, and must give the same answers.
 */
describe('invitations under the administrator rules disclose nothing (F-08, D-15)', () => {
  const kinds = ['new', 'active elsewhere', 'disabled elsewhere'] as const;

  async function issuerWith(administrator: boolean) {
    const t = randomUUID();
    statusOf.set(t, 'active');
    const admin = randomUUID();
    if (administrator) {
      await insertUser(admin, `inv-admin-${randomBytes(3).toString('hex')}`);
      await grant(admin, t, 'issuer-administrator');
    }
    return { t, admin };
  }

  /** Invites as administrator, waits for the worker, and returns the id the issuer sees. */
  async function inviteAdministrator(t: string, kind: (typeof kinds)[number]) {
    const label = `d15-${randomBytes(4).toString('hex')}`;
    const address = email(`invitee-${label}`);
    if (kind !== 'new') {
      const id = randomUUID();
      await insertUser(id, `invitee-${label}`);
      await grant(id, randomUUID(), 'reporting-user');
      if (kind === 'disabled elsewhere')
        await migrator((c) =>
          c.query(`UPDATE identity.user_account SET status = 'disabled' WHERE id = $1`, [id]),
        );
    }
    expect((await invite(actor.superAdmin, t, ['issuer-administrator'], label)).status).toBe(202);
    const invitation = async () =>
      (
        await migrator((c) =>
          c.query<{ id: string; user_id: string; state: string }>(
            'SELECT id, user_id, state FROM identity.user_invitation WHERE tenant_id = $1 AND email = $2',
            [t, address],
          ),
        )
      ).rows[0]!;
    await expect
      .poll(async () => (await invitation()).state, { timeout: 10_000 })
      .toBe('processed');
    const { id, user_id: userId } = await invitation();
    return { id, userId };
  }

  it('withdraws or changes an administrator invitation alike, without another administrator', async () => {
    const answers = [];
    for (const kind of kinds) {
      const first = await issuerWith(false);
      const withdrawn = await inviteAdministrator(first.t, kind);
      const second = await issuerWith(false);
      const changed = await inviteAdministrator(second.t, kind);
      answers.push({
        withdraw: (await remove(actor.superAdmin, first.t, withdrawn.id)).status,
        change: (await setRoles(actor.superAdmin, second.t, changed.id, ['reporting-user'])).status,
      });
      expect(await rolesOf(withdrawn.userId, first.t), kind).toEqual([]);
    }
    expect(answers).toEqual(kinds.map(() => ({ withdraw: 204, change: 200 })));
  });

  it('never counts an invited administrator as the one that remains', async () => {
    for (const kind of kinds) {
      const { t, admin } = await issuerWith(true);
      await inviteAdministrator(t, kind);
      const since = new Date();
      const answers = [
        await setRoles(actor.superAdmin, t, admin, ['reporting-user']),
        await remove(actor.superAdmin, t, admin),
        await setStatus(actor.superAdmin, admin, 'disabled'),
      ];
      expect(
        answers.map((a) => a.status),
        kind,
      ).toEqual([409, 409, 409]);
      const audited = await refusals(t, 'last-issuer-administrator', since);
      expect(
        audited.map((r) => r.metadata.source),
        kind,
      ).toEqual(['service', 'service', 'service']);
    }
  });

  it('enforces the same in the database, for every kind of account', async () => {
    for (const kind of kinds) {
      const { t, admin } = await issuerWith(true);
      const { userId } = await inviteAdministrator(t, kind);
      const removeDirectly = (user: string) =>
        withClient(db.roleUrl('identity-service'), async (client) => {
          await client.query('BEGIN');
          await client.query(`SELECT identity.begin_tenant_context('tenant', ARRAY[$1]::uuid[])`, [
            t,
          ]);
          await client.query('DELETE FROM identity.tenant_role_assignment WHERE user_id = $1', [
            user,
          ]);
          return client.query('COMMIT').then(
            () => 'committed',
            (error: { constraint?: string }) => error.constraint,
          );
        });
      expect(await removeDirectly(admin), kind).toBe('issuer_last_administrator');
      expect(await removeDirectly(userId), kind).toBe('committed');
    }
  });

  it('counts and protects the invited administrator from their next sign-in on', async () => {
    const { t, admin } = await issuerWith(true);
    const { id, userId } = await inviteAdministrator(t, 'active elsewhere');
    await migrator((c) =>
      c.query(`UPDATE identity.user_account SET last_sign_in_at = now() WHERE id = $1`, [userId]),
    );
    expect((await setRoles(actor.superAdmin, t, admin, ['reporting-user'])).status).toBe(200);
    // Now the only administrator, whichever id is used: the invitation's (while it lasts) or their own.
    expect([404, 409]).toContain((await remove(actor.superAdmin, t, id)).status);
    expect((await remove(actor.superAdmin, t, userId)).status).toBe(409);
    expect(await rolesOf(userId, t)).toEqual(['issuer-administrator']);
  });

  it('applies the ceiling when an invitation is made, changed or withdrawn', async () => {
    const { t } = await issuerWith(true);
    actors[actor.userManager]!.tenants.push({
      tenantId: t,
      roles: [roleKey.userManager],
      permissions: userManagerPermissions,
    });
    for (const kind of kinds) {
      const { id } = await inviteAdministrator(t, kind);
      const since = new Date();
      expect((await invite(actor.userManager, t, ['fraud-manager'])).status).toBe(403);
      expect((await setRoles(actor.userManager, t, id, [roleKey.viewer])).status, kind).toBe(403);
      expect((await remove(actor.userManager, t, id)).status, kind).toBe(403);
      expect(await refusals(t, 'privilege-ceiling', since)).toHaveLength(3);
    }
    expect((await invite(actor.userManager, t, [roleKey.viewer])).status).toBe(202);
  });
});

// ---------------------------------------------------------------------------- offboarded

describe('offboarded issuers (F-08)', () => {
  it('freezes membership administration, for every actor, and audits the refusal', async () => {
    const t = tenant.offboarded;
    const since = new Date();
    expect((await invite(actor.superAdmin, t, ['fraud-analyst'])).status).toBe(409);
    expect((await setRoles(actor.superAdmin, t, adminOf[t]!, ['fraud-analyst'])).status).toBe(409);
    expect((await remove(actor.superAdmin, t, adminOf[t]!)).status).toBe(409);
    expect((await refusals(t, 'issuer-offboarded', since)).length).toBe(3);
    expect(await rolesOf(adminOf[t]!, t)).toEqual(['issuer-administrator']);
  });

  it('keeps its last administrator protected from disabling too', async () => {
    const t = tenant.offboarded;
    expect((await setStatus(actor.superAdmin, adminOf[t]!, 'disabled')).status).toBe(409);
    expect(await statusOfUser(adminOf[t]!)).toBe('active');
  });
});

// ---------------------------------------------------------------------------- concurrency

describe('concurrent administrator demotions (F-08)', () => {
  it('lets exactly one of two concurrent demotions through the service, and audits the other', async () => {
    for (let round = 0; round < 5; round++) {
      const t = randomUUID();
      statusOf.set(t, 'active');
      const [x, y] = [randomUUID(), randomUUID()];
      await insertUser(x, `race-x-${round}-${suffix}`);
      await insertUser(y, `race-y-${round}-${suffix}`);
      await grant(x, t, 'issuer-administrator');
      await grant(y, t, 'issuer-administrator');
      const since = new Date();
      const results = await Promise.all([
        setRoles(actor.superAdmin, t, x, ['fraud-analyst']),
        setRoles(actor.superAdmin, t, y, ['fraud-analyst']),
      ]);
      expect(results.map((r) => r.status).sort(), `round ${round}`).toEqual([200, 409]);
      const admins = await migrator((c) =>
        c.query(
          `SELECT count(*)::int AS n FROM identity.tenant_role_assignment WHERE tenant_id = $1 AND role_key = 'issuer-administrator'`,
          [t],
        ),
      );
      expect(admins.rows[0].n).toBe(1);
      const audited = await refusals(t, 'last-issuer-administrator', since);
      expect(audited).toHaveLength(1);
      expect(['service', 'database']).toContain(audited[0]!.metadata.source);
    }
  });
});

// ---------------------------------------------------------------------------- database

describe('database enforcement of the last administrator (F-08)', () => {
  /** A transaction on identity-service's platform login, with platform-wide context (D-9). */
  const platformContext = `SELECT identity.begin_platform_context('identity.account-status', 'ceiling-test')`;
  async function asService(work: (client: pg.Client) => Promise<void>) {
    const client = new pg.Client({ connectionString: db.platformRoleUrl('identity-service') });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(platformContext);
      await work(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
  }

  async function soleAdmin() {
    const t = randomUUID();
    const id = randomUUID();
    await insertUser(id, `db-admin-${randomBytes(3).toString('hex')}`);
    await grant(id, t, 'issuer-administrator');
    return { t, id };
  }

  const violation = { code: '23514', constraint: 'issuer_last_administrator' };

  it('refuses at commit to delete, demote or disable the last active administrator', async () => {
    const { t, id } = await soleAdmin();
    await expect(
      asService((c) =>
        c
          .query('DELETE FROM identity.tenant_role_assignment WHERE user_id = $1', [id])
          .then(() => undefined),
      ),
    ).rejects.toMatchObject({ ...violation, detail: t });
    await expect(
      asService((c) =>
        c
          .query(
            `UPDATE identity.tenant_role_assignment SET role_key = 'fraud-analyst' WHERE user_id = $1`,
            [id],
          )
          .then(() => undefined),
      ),
    ).rejects.toMatchObject(violation);
    await expect(
      asService((c) =>
        c
          .query(`UPDATE identity.user_account SET status = 'disabled' WHERE id = $1`, [id])
          .then(() => undefined),
      ),
    ).rejects.toMatchObject(violation);
    // Disabling and removing in one transaction is caught too.
    await expect(
      asService(async (c) => {
        await c.query(`UPDATE identity.user_account SET status = 'disabled' WHERE id = $1`, [id]);
        await c.query('DELETE FROM identity.tenant_role_assignment WHERE user_id = $1', [id]);
      }),
    ).rejects.toMatchObject(violation);
    expect(await rolesOf(id, t)).toEqual(['issuer-administrator']);
    expect(await statusOfUser(id)).toBe('active');
  });

  it('allows replacing the roles in one transaction (checked at commit, not per statement)', async () => {
    const { t, id } = await soleAdmin();
    await asService(async (c) => {
      await c.query(
        'DELETE FROM identity.tenant_role_assignment WHERE user_id = $1 AND tenant_id = $2',
        [id, t],
      );
      await c.query(
        `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by, member_since)
         SELECT id, $2, role, 'test', created_at
           FROM identity.user_account, unnest(ARRAY['issuer-administrator', 'fraud-analyst']) role
          WHERE id = $1`,
        [id, t],
      );
    });
    expect(await rolesOf(id, t)).toEqual(['fraud-analyst', 'issuer-administrator']);
  });

  it('refuses returning an account to invited, which would bypass the check', async () => {
    const { id } = await soleAdmin();
    await expect(
      asService((c) =>
        c
          .query(`UPDATE identity.user_account SET status = 'invited' WHERE id = $1`, [id])
          .then(() => undefined),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'user_account_not_reinvited' });
  });

  it('cannot be avoided from another issuer’s tenant context', async () => {
    // Scoped to another issuer, row-level security (F-02) hides the account: nothing changes.
    const { id } = await soleAdmin();
    await withClient(db.roleUrl('identity-service'), async (client) => {
      await client.query('BEGIN');
      await client.query(`SELECT identity.begin_tenant_context('tenant', ARRAY[$1]::uuid[])`, [
        randomUUID(),
      ]);
      const changed = await client.query(
        `UPDATE identity.user_account SET status = 'disabled' WHERE id = $1`,
        [id],
      );
      expect(changed.rowCount).toBe(0);
      await client.query('COMMIT');
    });
    expect(await statusOfUser(id)).toBe('active');
  });

  it('refuses moving the last sign-in backwards, which would bypass the check', async () => {
    const { id } = await soleAdmin();
    for (const value of ['NULL', "last_sign_in_at - interval '1 hour'"]) {
      await expect(
        asService((c) =>
          c
            .query(`UPDATE identity.user_account SET last_sign_in_at = ${value} WHERE id = $1`, [
              id,
            ])
            .then(() => undefined),
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'user_account_last_sign_in_forward' });
    }
  });

  it('refuses restarting the last administrator’s membership, which would bypass the check', async () => {
    const { id } = await soleAdmin();
    await expect(
      asService((c) =>
        c
          .query(
            `UPDATE identity.tenant_role_assignment SET member_since = now() + interval '1 hour' WHERE user_id = $1`,
            [id],
          )
          .then(() => undefined),
      ),
    ).rejects.toMatchObject(violation);
  });

  it('refuses deleting the account of the last active administrator (cascade)', async () => {
    const { id } = await soleAdmin();
    await expect(
      asService((c) =>
        c.query('DELETE FROM identity.user_account WHERE id = $1', [id]).then(() => undefined),
      ),
    ).rejects.toMatchObject(violation);
    expect(await statusOfUser(id)).toBe('active');
  });

  it('refuses to check under REPEATABLE READ, whose snapshot could be stale', async () => {
    const { t, id } = await soleAdmin();
    const second = randomUUID();
    await insertUser(second, `rr-${randomBytes(3).toString('hex')}`);
    await grant(second, t, 'issuer-administrator');
    const client = new pg.Client(db.platformRoleUrl('identity-service'));
    await client.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await client.query(platformContext);
      await client.query('DELETE FROM identity.tenant_role_assignment WHERE user_id = $1', [id]);
      const refusal = await client.query('COMMIT').then(
        () => undefined,
        (error: unknown) => error as { code?: string; constraint?: string; message?: string },
      );
      // F2: invalid_transaction_state, not a last-administrator refusal (an administrator remains).
      expect(refusal?.message).toMatch(/READ COMMITTED or SERIALIZABLE/);
      expect(refusal?.code).toBe('25000');
      expect(refusal?.constraint).toBeUndefined();
    } finally {
      await client.end();
    }
    expect(await rolesOf(id, t)).toEqual(['issuer-administrator']);
  });

  it('fails a REPEATABLE READ request safely, without a misleading last-administrator audit', async () => {
    // identity-service never uses REPEATABLE READ; force it on a second instance's connections.
    const { t, id } = await soleAdmin();
    const second = randomUUID();
    await insertUser(second, `rr-svc-${randomBytes(3).toString('hex')}`);
    await grant(second, t, 'issuer-administrator');
    const rr = await startService('-c default_transaction_isolation=repeatable\\ read');
    const since = new Date();
    try {
      const response = await rr.app.inject({
        method: 'PUT',
        url: `/v1/tenants/${t}/users/${id}/roles`,
        headers: {
          authorization: `Bearer ${await tokens.serviceToken('api-gateway', 'identity-service')}`,
          'x-atlas-user-token': await tokens.userToken(actor.superAdmin, { amr: ['pwd', 'otp'] }),
          'content-type': 'application/json',
        },
        payload: { roles: ['fraud-analyst'] },
      });
      // The service's own check passes (another administrator exists); the database refuses the
      // isolation level at commit and the request fails as an internal error, not a 409.
      expect(response.statusCode).toBe(500);
    } finally {
      await rr.stop();
    }
    expect(await rolesOf(id, t)).toEqual(['issuer-administrator']);
    expect(await refusals(t, 'last-issuer-administrator', since)).toHaveLength(0);
  });

  it('keeps the check function SECURITY INVOKER and the trigger functions SECURITY DEFINER', async () => {
    const functions = await migrator((c) =>
      c.query<{ name: string; definer: boolean; owner: string; config: string[] | null }>(
        `SELECT p.proname AS name, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner,
                p.proconfig AS config
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'identity'
            AND p.proname IN ('assert_issuer_keeps_administrator',
                              'issuer_administrator_assignment_removed',
                              'issuer_administrator_deactivated',
                              'enforce_user_account_not_reinvited')
          ORDER BY p.proname`,
      ),
    );
    expect(functions.rows).toEqual([
      {
        name: 'assert_issuer_keeps_administrator',
        definer: false,
        owner: 'atlas_migrator',
        config: ['search_path=pg_catalog, pg_temp'],
      },
      {
        name: 'enforce_user_account_not_reinvited',
        definer: false,
        owner: 'atlas_migrator',
        config: ['search_path=pg_catalog, pg_temp'],
      },
      {
        name: 'issuer_administrator_assignment_removed',
        definer: true,
        owner: 'atlas_migrator',
        config: ['search_path=pg_catalog, pg_temp'],
      },
      {
        name: 'issuer_administrator_deactivated',
        definer: true,
        owner: 'atlas_migrator',
        config: ['search_path=pg_catalog, pg_temp'],
      },
    ]);
  });

  it('reveals nothing about another issuer when the service role calls the check directly', async () => {
    // F1: a direct call runs with identity-service's rights, under row-level security.
    const withAdmin = await soleAdmin();
    const withoutAdmin = randomUUID();
    const own = await soleAdmin();
    async function directCall(context: string, target: string) {
      const client = new pg.Client(db.roleUrl('identity-service'));
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT identity.begin_tenant_context('tenant', ARRAY[$1]::uuid[])`, [
          context,
        ]);
        return await client
          .query('SELECT identity.assert_issuer_keeps_administrator($1)', [target])
          .then(
            () => 'passed',
            (error: { code?: string; constraint?: string }) => `${error.code}:${error.constraint}`,
          );
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end();
      }
    }
    const refused = '23514:issuer_last_administrator';
    // From inside its own issuer, the caller sees only what it may already read there…
    expect(await directCall(own.t, own.t)).toBe('passed');
    // …and another issuer looks the same whether or not it has an administrator.
    expect(await directCall(own.t, withAdmin.t)).toBe(refused);
    expect(await directCall(own.t, withoutAdmin)).toBe(refused);
    // Row-level security still applies to the service role's direct reads.
    const client = new pg.Client(db.roleUrl('identity-service'));
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT identity.begin_tenant_context('tenant', ARRAY[$1]::uuid[])`, [
        own.t,
      ]);
      const visible = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM identity.tenant_role_assignment WHERE tenant_id = $1',
        [withAdmin.t],
      );
      expect(visible.rows[0]?.n).toBe(0);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
    // Calls through the trigger functions still see every issuer (see the tests above).
    expect(withAdmin.id).toBeDefined();
  });

  it('under SERIALIZABLE, exactly one of two concurrent demotions commits', async () => {
    for (let round = 0; round < 5; round++) {
      const t = randomUUID();
      const [x, y] = [randomUUID(), randomUUID()];
      await insertUser(x, `ser-x-${round}-${suffix}`);
      await insertUser(y, `ser-y-${round}-${suffix}`);
      await grant(x, t, 'issuer-administrator');
      await grant(y, t, 'issuer-administrator');
      const clients = [
        new pg.Client(db.platformRoleUrl('identity-service')),
        new pg.Client(db.platformRoleUrl('identity-service')),
      ];
      await Promise.all(clients.map((c) => c.connect()));
      try {
        for (const [c, id] of [
          [clients[0]!, x],
          [clients[1]!, y],
        ] as const) {
          await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          await c.query(platformContext);
          await c.query('DELETE FROM identity.tenant_role_assignment WHERE user_id = $1', [id]);
        }
        const outcomes = await Promise.allSettled(clients.map((c) => c.query('COMMIT')));
        expect(
          outcomes.filter((o) => o.status === 'fulfilled'),
          `round ${round}`,
        ).toHaveLength(1);
        const refused = outcomes.find((o) => o.status === 'rejected') as PromiseRejectedResult;
        // SSI (40001) or the constraint (23514), depending on timing; never both committed.
        expect(['40001', '23514']).toContain((refused.reason as { code: string }).code);
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }
    }
  });

  it('serialises concurrent demotions: exactly one of two commits, whatever the order', async () => {
    for (let round = 0; round < 10; round++) {
      const t = randomUUID();
      const [x, y] = [randomUUID(), randomUUID()];
      await insertUser(x, `dbrace-x-${round}-${suffix}`);
      await insertUser(y, `dbrace-y-${round}-${suffix}`);
      await grant(x, t, 'issuer-administrator');
      await grant(y, t, 'issuer-administrator');
      const clients = [
        new pg.Client(db.roleUrl('identity-service')),
        new pg.Client(db.roleUrl('identity-service')),
      ];
      await Promise.all(clients.map((c) => c.connect()));
      try {
        // Both demotions are written before either commits; each sees the other administrator.
        for (const [c, id] of [
          [clients[0]!, x],
          [clients[1]!, y],
        ] as const) {
          await c.query('BEGIN');
          await c.query(`SELECT identity.begin_tenant_context('tenant', ARRAY[$1]::uuid[])`, [t]);
          await c.query(
            'DELETE FROM identity.tenant_role_assignment WHERE user_id = $1 AND tenant_id = $2',
            [id, t],
          );
        }
        const outcomes = await Promise.allSettled(clients.map((c) => c.query('COMMIT')));
        const refused = outcomes.filter((o) => o.status === 'rejected');
        expect(refused, `round ${round}`).toHaveLength(1);
        expect((refused[0] as PromiseRejectedResult).reason).toMatchObject(violation);
      } finally {
        await Promise.all(clients.map((c) => c.end()));
      }
      const left = await migrator((c) =>
        c.query(
          `SELECT count(*)::int AS n FROM identity.tenant_role_assignment WHERE tenant_id = $1 AND role_key = 'issuer-administrator'`,
          [t],
        ),
      );
      expect(left.rows[0].n).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------- account status

describe('account enable and disable across every membership (F-08)', () => {
  async function platformRole(userId: string, role: string) {
    await migrator((c) =>
      c.query(
        `INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by) VALUES ($1, $2, 'test')`,
        [userId, role],
      ),
    );
  }
  async function freshTenant(status: TenantStatus = 'active') {
    const t = randomUUID();
    statusOf.set(t, status);
    return t;
  }
  async function account(label: string) {
    const id = randomUUID();
    await insertUser(id, `${label}-${randomBytes(3).toString('hex')}`);
    return id;
  }

  it('checks the issuer-role ceiling for a platform user’s issuer memberships, both ways', async () => {
    // A platform user (technical-administrator) who is also a Fraud Manager in issuer A.
    const hybrid = await account('hybrid');
    await platformRole(hybrid, 'technical-administrator');
    await grant(hybrid, A, 'fraud-manager');

    // The caller passes the platform ceiling but lacks fraud.rules.manage in A.
    const since = new Date();
    const disable = await setStatus(actor.platformUserManager, hybrid, 'disabled');
    expect(disable.status).toBe(403);
    expect(disable.body.detail).toMatch(/fraud\.rules\.manage/);
    expect(await statusOfUser(hybrid)).toBe('active');
    const [refused] = await refusals(A, 'privilege-ceiling', since);
    expect(refused?.actor.id).toBe(actor.platformUserManager);

    // A caller holding everything may disable; re-enabling is checked the same way.
    expect((await setStatus(actor.superAdmin, hybrid, 'disabled')).status).toBe(200);
    expect((await setStatus(actor.platformUserManager, hybrid, 'active')).status).toBe(403);
    expect(await statusOfUser(hybrid)).toBe('disabled');
    expect((await setStatus(actor.superAdmin, hybrid, 'active')).status).toBe(200);
  });

  it('still needs platform user management for the platform roles', async () => {
    // An issuer user manager who could manage the membership cannot touch a platform user.
    const hybrid = await account('hybrid-platform');
    await platformRole(hybrid, 'technical-administrator');
    await grant(hybrid, A, 'customer-support');
    // Not even told that the account exists (D-15).
    expect((await setStatus(actor.issuerAdmin, hybrid, 'disabled')).status).toBe(404);
    expect(await statusOfUser(hybrid)).toBe('active');
  });

  it('checks every issuer for a user with memberships in several issuers, and audits in that issuer', async () => {
    const [x, y] = [await freshTenant(), await freshTenant('suspended')];
    const multi = await account('multi');
    await grant(multi, x, 'customer-support'); // within an Issuer Administrator's ceiling
    await grant(multi, y, 'fraud-manager'); // not: fraud.rules.manage
    const caller = randomUUID();
    actors[caller] = principal({
      userId: caller,
      email: `multi-admin.${suffix}@ceiling.test`,
      tenants: [x, y].map((tenantId) => ({
        tenantId,
        roles: ['issuer-administrator'],
        permissions: issuerAdminPermissions,
      })),
    });
    const since = new Date();
    expect((await setStatus(caller, multi, 'disabled')).status).toBe(403);
    expect(await statusOfUser(multi)).toBe('active');
    expect(await refusals(y, 'privilege-ceiling', since)).toHaveLength(1);
    expect(await refusals(x, 'privilege-ceiling', since)).toHaveLength(0);
  });

  it('protects a last administrator in one issuer even when the user is only a member elsewhere', async () => {
    const [x, y] = [await freshTenant(), await freshTenant()];
    const split = await account('split');
    await grant(split, x, 'issuer-administrator'); // the only active administrator of x
    await grant(split, y, 'fraud-analyst');
    const since = new Date();
    expect((await setStatus(actor.superAdmin, split, 'disabled')).status).toBe(409);
    expect(await statusOfUser(split)).toBe('active');
    expect(await refusals(x, 'last-issuer-administrator', since)).toHaveLength(1);
    // Once x has another active administrator, the account can be disabled.
    const other = await account('other-admin');
    await grant(other, x, 'issuer-administrator');
    expect((await setStatus(actor.superAdmin, split, 'disabled')).status).toBe(200);
  });

  it('protects a last issuer administrator who also holds platform roles', async () => {
    const z = await freshTenant('offboarding');
    const hybridAdmin = await account('hybrid-admin');
    await platformRole(hybridAdmin, 'technical-administrator');
    await grant(hybridAdmin, z, 'issuer-administrator');
    const since = new Date();
    expect((await setStatus(actor.superAdmin, hybridAdmin, 'disabled')).status).toBe(409);
    expect(await refusals(z, 'last-issuer-administrator', since)).toHaveLength(1);
  });

  it('gives a platform user who has taken control nothing extra when disabling', async () => {
    // platform-administrator lacks authentication.read and fraud.rules.read (fraud-analyst).
    expect((await setStatus(actor.platformAdmin, member.analyst, 'disabled')).status).toBe(403);
    expect(await statusOfUser(member.analyst)).toBe('active');
  });
});

// ---------------------------------------------------------------------------- regression

describe('platform role protections are unchanged (ADR-036)', () => {
  it('keeps the last active Platform Super Admin', async () => {
    const result = await call(
      actor.superAdmin,
      'PUT',
      `/v1/identity/platform-users/${platformTarget}/roles`,
      {
        roles: ['technical-administrator'],
      },
    );
    expect(result.status).toBe(409);
    expect(result.body.detail).toMatch(/Platform Super Admin must remain/);
  });

  it('still refuses self-change inside an issuer', async () => {
    expect(
      (await setRoles(actor.issuerAdmin, A, actor.issuerAdmin, ['fraud-analyst'])).status,
    ).toBe(409);
  });
});
