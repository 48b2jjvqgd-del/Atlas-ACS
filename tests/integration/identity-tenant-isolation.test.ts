import { randomBytes, randomUUID } from 'node:crypto';
import type { Permission, Principal } from '@atlas/contracts';
import { createIdentityService } from '@atlas/identity-service/service';
import { createService } from '@atlas/service-kit';
import {
  createTestIssuer,
  principal,
  staticPrincipals,
  TEST_ISSUER,
} from '@atlas/service-kit/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';
import { infrastructure } from './env.js';

/**
 * F-02 (gap G-2): identity-service's tenant routes running under the user-directory policies, with
 * its own database roles (ordinary and platform login, D-9). An issuer administrator of tenant A
 * works in a tenant-A context: users of other issuers are invisible, and a new user can be created
 * only together with a membership in A.
 *
 * D-15 (ADR-043): an issuer cannot tell from an invitation — its status, body, audit record or
 * timing — whether the email was new, already had an account with another issuer or the
 * platform, or belongs to a disabled account; nor confirm the id of another issuer's user.
 */
let db: TestDatabase;
let tokens: Awaited<ReturnType<typeof createTestIssuer>>;
let service: Awaited<ReturnType<typeof createService>>;
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const suffix = randomBytes(3).toString('hex');
const TENANT_C = randomUUID();
const ids = {
  adminA: randomUUID(),
  adminC: randomUUID(),
  userB: randomUUID(),
  disabledB: randomUUID(),
  multiBC: randomUUID(),
  platformOnly: randomUUID(),
};
const emails = {
  userB: `b.${suffix}@isolation.test`,
  disabledB: `d.${suffix}@isolation.test`,
  multiBC: `bc.${suffix}@isolation.test`,
  platformOnly: `p.${suffix}@isolation.test`,
};
/** Minimum invitation response time for this test (production default: 1500 ms). */
const FLOOR_MS = 400;
/** Simulated identity-provider latency, paid only when a new account is created. */
const IDP_DELAY_MS = 150;

const actors: Record<string, Principal> = {
  [ids.adminA]: principal({
    userId: ids.adminA,
    email: `admin-a.${suffix}@isolation.test`,
    tenants: [
      {
        tenantId: TENANT_A,
        roles: ['issuer-administrator'],
        permissions: ['issuer.read', 'issuer.users.read', 'issuer.users.manage'] as Permission[],
      },
    ],
  }),
  [ids.adminC]: principal({
    userId: ids.adminC,
    email: `admin-c.${suffix}@isolation.test`,
    tenants: [
      {
        tenantId: TENANT_C,
        roles: ['issuer-administrator'],
        permissions: ['issuer.read', 'issuer.users.read', 'issuer.users.manage'] as Permission[],
      },
    ],
  }),
};

beforeAll(async () => {
  db = await createTestDatabase('idiso');
  tokens = await createTestIssuer();
  await withClient(db.migratorUrl, async (client) => {
    await client.query(
      `INSERT INTO identity.user_account (id, idp_subject, email, display_name, status) VALUES
         ($1, $2, $3, 'Admin A', 'active'),
         ($4, $5, $6, 'User B', 'active'),
         ($7, $8, $9, 'Disabled B', 'disabled')`,
      [
        ids.adminA,
        actors[ids.adminA]!.subject,
        actors[ids.adminA]!.email,
        ids.userB,
        `idp-${ids.userB}`,
        emails.userB,
        ids.disabledB,
        `idp-${ids.disabledB}`,
        emails.disabledB,
      ],
    );
    await client.query(
      `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by) VALUES
         ($1, $2, 'issuer-administrator', 'test'), ($3, $4, 'fraud-analyst', 'test'),
         ($5, $4, 'reporting-user', 'test')`,
      [ids.adminA, TENANT_A, ids.userB, TENANT_B, ids.disabledB],
    );
    // Accounts with a history elsewhere: signed in a year ago, named by someone else.
    await client.query(
      `INSERT INTO identity.user_account
         (id, idp_subject, email, display_name, status, last_sign_in_at, created_at) VALUES
         ($1, $2, $3, 'Name Given By B And C', 'active', now() - interval '1 year', now() - interval '2 years'),
         ($4, $5, $6, 'Platform Person', 'active', now() - interval '1 day', now() - interval '2 years'),
         ($7, $8, $9, 'Admin C', 'active', now(), now())`,
      [
        ids.multiBC,
        `idp-${ids.multiBC}`,
        emails.multiBC,
        ids.platformOnly,
        `idp-${ids.platformOnly}`,
        emails.platformOnly,
        ids.adminC,
        actors[ids.adminC]!.subject,
        actors[ids.adminC]!.email,
      ],
    );
    await client.query(
      `UPDATE identity.user_account SET last_sign_in_at = now() - interval '1 year' WHERE id = $1`,
      [ids.userB],
    );
    await client.query(
      `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by) VALUES
         ($1, $2, 'reporting-user', 'test'), ($1, $3, 'fraud-analyst', 'test'),
         ($4, $3, 'issuer-administrator', 'test')`,
      [ids.multiBC, TENANT_B, TENANT_C, ids.adminC],
    );
    await client.query(
      `INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by)
       VALUES ($1, 'technical-administrator', 'test')`,
      [ids.platformOnly],
    );
  });
  const idp = {
    ensureUser: async () => {
      await new Promise((resolve) => setTimeout(resolve, IDP_DELAY_MS));
      return randomUUID();
    },
    sendInvitation: async () => true,
    setEnabled: async () => undefined,
    requireSecondFactor: async () => true,
    endSessions: async () => undefined,
    loginErrors: async () => [],
  };
  const fakeIssuerFetch: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const tenantId = new URL(url).pathname.split('/').pop()!;
    return new Response(
      JSON.stringify({
        data: {
          id: tenantId,
          slug: `iso-${tenantId.slice(0, 8)}`,
          displayName: 'Isolation Test',
          internalReference: null,
          status: 'active',
          isSynthetic: true,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          pendingOffboarding: null,
        },
        meta: { correlationId: 'isolation-test-0001', apiVersion: 'v1' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  service = await createService(
    createIdentityService({ identityProvider: idp }),
    {
      ATLAS_ENV: 'test',
      LOG_LEVEL: 'silent',
      PORT: '0',
      DATABASE_URL: db.roleUrl('identity-service'),
      PLATFORM_DATABASE_URL: db.platformRoleUrl('identity-service'),
      RABBITMQ_URL: infrastructure.rabbitmqUrl,
      OIDC_ISSUER_URL: TEST_ISSUER,
      SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
      IDP_EVENT_POLL_INTERVAL_MS: '0',
      // Mutation testing only (ATLAS_D15_MUTATION_FLOOR=0): removing the floor must fail D-15.
      INVITATION_MIN_RESPONSE_MS: process.env.ATLAS_D15_MUTATION_FLOOR ?? String(FLOOR_MS),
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
}, 120_000);

afterAll(async () => {
  await service?.stop();
  await db?.drop();
});

async function call(
  method: string,
  url: string,
  payload?: unknown,
  actor: string = ids.adminA,
  correlationId?: string,
) {
  const headers = {
    authorization: `Bearer ${await tokens.serviceToken('api-gateway', 'identity-service')}`,
    'x-atlas-user-token': await tokens.userToken(actor, { amr: ['pwd', 'otp'] }),
    ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
    ...(payload ? { 'content-type': 'application/json' } : {}),
  };
  const started = performance.now();
  const response = await service.app.inject({
    method: method as 'GET',
    url,
    headers,
    ...(payload ? { payload: payload as object } : {}),
  });
  return {
    status: response.statusCode,
    ms: performance.now() - started,
    raw: response.body,
    body: (response.body ? response.json() : {}) as {
      data?: Record<string, unknown>;
      detail?: string;
      meta?: Record<string, unknown>;
    },
  };
}

const membershipsOf = (userId: string) =>
  withClient(db.migratorUrl, async (client) =>
    (
      await client.query<{ tenant_id: string; role_key: string }>(
        'SELECT tenant_id, role_key FROM identity.tenant_role_assignment WHERE user_id = $1 ORDER BY tenant_id, role_key',
        [userId],
      )
    ).rows
      .map(
        (r) =>
          `${r.tenant_id === TENANT_A ? 'A' : r.tenant_id === TENANT_B ? 'B' : '?'}:${r.role_key}`,
      )
      .sort(),
  );

describe('identity-service tenant routes under the user-directory policies', () => {
  it('invites a new user into tenant A: created with its membership in one transaction', async () => {
    const created = await call('POST', `/v1/tenants/${TENANT_A}/users`, {
      email: `new.${suffix}@isolation.test`,
      displayName: 'New User',
      roles: ['reporting-user'],
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      email: `new.${suffix}@isolation.test`,
      status: 'invited',
      tenantId: TENANT_A,
      roles: ['reporting-user'],
    });
    expect(await membershipsOf(created.body.data!.id as string)).toEqual(['A:reporting-user']);
    const listed = await call('GET', `/v1/tenants/${TENANT_A}/users`);
    expect((listed.body.data as unknown as { id: string }[]).map((u) => u.id)).toContain(
      created.body.data!.id,
    );
  });

  it('does not list, change or remove a user of tenant B from tenant A', async () => {
    const listed = await call('GET', `/v1/tenants/${TENANT_A}/users`);
    expect((listed.body.data as unknown as { id: string }[]).map((u) => u.id)).not.toContain(
      ids.userB,
    );
    const changed = await call('PUT', `/v1/tenants/${TENANT_A}/users/${ids.userB}/roles`, {
      roles: ['issuer-administrator'],
    });
    expect(changed.status).toBe(404);
    const removed = await call('DELETE', `/v1/tenants/${TENANT_A}/users/${ids.userB}`);
    expect(removed.status).toBe(404);
    expect(await membershipsOf(ids.userB)).toEqual(['B:fraud-analyst']);
  });

  it('adds an account that exists with tenant B to tenant A without touching B (multi-tenant model)', async () => {
    const joined = await call('POST', `/v1/tenants/${TENANT_A}/users`, {
      email: emails.userB,
      displayName: 'Ignored',
      roles: ['customer-support'],
    });
    expect(joined.status).toBe(201);
    expect(joined.body.data).toMatchObject({ id: ids.userB, roles: ['customer-support'] });
    // Tenant B's membership is neither visible in the response nor changed.
    expect(await membershipsOf(ids.userB)).toEqual(['A:customer-support', 'B:fraud-analyst']);
  });

  it('writes the invitation audit events to the outbox as tenant-A rows', async () => {
    const rows = await withClient(db.migratorUrl, (client) =>
      client.query<{ tenant_id: string | null; action: string }>(
        `SELECT tenant_id, envelope->'data'->>'action' AS action FROM identity.outbox
          WHERE envelope->'data'->'resource'->>'id' = $1`,
        [ids.userB],
      ),
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows.every((r) => r.tenant_id === TENANT_A)).toBe(true);
  });
});

// ======================================================= D-15: no account-existence disclosure

/** Seeds an account with a history before tenant A ever sees it. */
async function seedAccount(
  label: string,
  options: { status: 'active' | 'disabled'; tenants: string[]; platform?: boolean },
) {
  const id = randomUUID();
  const email = `${label}.${randomBytes(3).toString('hex')}@isolation.test`;
  await withClient(db.migratorUrl, async (client) => {
    await client.query(
      `INSERT INTO identity.user_account
         (id, idp_subject, email, display_name, status, last_sign_in_at, created_at)
       VALUES ($1, $2, $3, $4, $5, now() - interval '1 year', now() - interval '2 years')`,
      [id, `idp-${id}`, email, `Name given elsewhere ${label}`, options.status],
    );
    for (const tenant of options.tenants) {
      await client.query(
        `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by)
         VALUES ($1, $2, 'fraud-analyst', 'test')`,
        [id, tenant],
      );
    }
    if (options.platform) {
      await client.query(
        `INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by)
         VALUES ($1, 'technical-administrator', 'test')`,
        [id],
      );
    }
  });
  return { id, email };
}

const outboxFor = (correlationId: string) =>
  withClient(db.migratorUrl, (client) =>
    client.query<{ action: string; tenant_id: string | null; data: Record<string, unknown> }>(
      `SELECT envelope->'data'->>'action' AS action, tenant_id, envelope->'data' AS data
         FROM identity.outbox WHERE envelope->>'correlationid' = $1 ORDER BY relay_sequence`,
      [correlationId],
    ),
  );

/** Everything an issuer can observe, with what it chose itself (the email) and ids normalised. */
function observable(response: Awaited<ReturnType<typeof call>>, email: string) {
  const data = response.body.data ?? {};
  return JSON.stringify({
    status: response.status,
    keys: Object.keys(data).sort(),
    data: {
      ...data,
      id: typeof data.id === 'string' ? '<id>' : data.id,
      email: data.email === email ? '<email>' : data.email,
      displayName: data.displayName === email ? '<email>' : data.displayName,
      createdAt: typeof data.createdAt === 'string' ? '<time>' : data.createdAt,
    },
    meta: Object.keys(response.body.meta ?? {}).sort(),
  });
}

describe('D-15: issuer invitations do not disclose whether an account exists', () => {
  type Case = 'new' | 'activeElsewhere' | 'disabled' | 'multiTenant' | 'platformUser';
  const subjects = {} as Record<Case, { id?: string; email: string }>;
  const results = {} as Record<Case, { observable: string; ms: number; correlationId: string }>;

  beforeAll(async () => {
    subjects.new = { email: `fresh.${randomBytes(3).toString('hex')}@isolation.test` };
    subjects.activeElsewhere = await seedAccount('active-b', {
      status: 'active',
      tenants: [TENANT_B],
    });
    subjects.disabled = await seedAccount('disabled-b', {
      status: 'disabled',
      tenants: [TENANT_B],
    });
    subjects.multiTenant = await seedAccount('multi-bc', {
      status: 'active',
      tenants: [TENANT_B, TENANT_C],
    });
    subjects.platformUser = await seedAccount('platform', {
      status: 'active',
      tenants: [],
      platform: true,
    });
    for (const key of Object.keys(subjects) as Case[]) {
      const correlationId = `d15-${key}-${randomBytes(4).toString('hex')}`;
      const response = await call(
        'POST',
        `/v1/tenants/${TENANT_A}/users`,
        { email: subjects[key].email, displayName: 'Typed By Tenant A', roles: ['reporting-user'] },
        ids.adminA,
        correlationId,
      );
      expect(response.status, `${key}: ${response.raw}`).toBe(201);
      results[key] = {
        observable: observable(response, subjects[key].email),
        ms: response.ms,
        correlationId,
      };
    }
  });

  it('answers with the same status and body for a new email, an active, a disabled, a multi-tenant and a platform account', () => {
    const variants = new Set(Object.values(results).map((r) => r.observable));
    expect(variants.size, [...variants].join('\n')).toBe(1);
    expect(JSON.parse([...variants][0]!).data).toMatchObject({
      email: '<email>',
      displayName: '<email>',
      status: 'invited',
      lastSignInAt: null,
      tenantId: TENANT_A,
      roles: ['reporting-user'],
    });
  });

  it('takes at least the configured minimum in every case, hiding the provider round trip', () => {
    for (const [key, { ms }] of Object.entries(results))
      expect(ms, key).toBeGreaterThanOrEqual(FLOOR_MS - 5);
    const times = Object.values(results).map((r) => r.ms);
    // Only the new account paid IDP_DELAY_MS; the spread stays well below it plus the floor.
    expect(Math.max(...times) - Math.min(...times)).toBeLessThan(FLOOR_MS - IDP_DELAY_MS);
  });

  it('records the same audit events, in tenant A’s trail only, in every case', async () => {
    const shapes = new Set<string>();
    for (const [key, { correlationId }] of Object.entries(results)) {
      const events = await outboxFor(correlationId);
      expect(
        events.rows.map((e) => e.tenant_id),
        key,
      ).toEqual([TENANT_A, TENANT_A]);
      shapes.add(
        JSON.stringify(
          events.rows.map((e) => ({
            action: e.action,
            changes: (e.data.changes as { field: string }[]).map((c) => c.field),
            metadata: e.data.metadata ?? null,
            name: (e.data.resource as { name: string }).name === subjects[key as Case].email,
          })),
        ),
      );
    }
    expect([...shapes]).toEqual([
      JSON.stringify([
        {
          action: 'user.invited',
          changes: ['email'],
          metadata: { userType: 'issuer' },
          name: true,
        },
        { action: 'user.tenant-roles.changed', changes: ['roles'], metadata: null, name: true },
      ]),
    ]);
  });

  it('keeps existing accounts as they were: other memberships untouched, a disabled account disabled', async () => {
    expect(await membershipsOf(subjects.multiTenant.id!)).toEqual(
      [
        'A:reporting-user',
        'B:fraud-analyst',
        '?:fraud-analyst', // tenant C
      ].sort(),
    );
    const state = await withClient(db.migratorUrl, (client) =>
      client.query<{ status: string }>('SELECT status FROM identity.user_account WHERE id = $1', [
        subjects.disabled.id,
      ]),
    );
    expect(state.rows[0]!.status).toBe('disabled');
  });

  it('lists members relative to their membership, and shows them as they are once they sign in', async () => {
    const listed = await call('GET', `/v1/tenants/${TENANT_A}/users`);
    const byId = new Map(
      (listed.body.data as unknown as Record<string, unknown>[]).map((u) => [u.id, u]),
    );
    for (const key of ['activeElsewhere', 'disabled', 'multiTenant', 'platformUser'] as const) {
      const member = byId.get(subjects[key].id!) as Record<string, unknown>;
      expect(member, key).toMatchObject({
        status: 'invited',
        lastSignInAt: null,
        displayName: subjects[key].email,
      });
      expect(Date.now() - Date.parse(member.createdAt as string), key).toBeLessThan(120_000);
    }
    await withClient(db.migratorUrl, (client) =>
      client.query('UPDATE identity.user_account SET last_sign_in_at = now() WHERE id = $1', [
        subjects.multiTenant.id,
      ]),
    );
    const after = await call('GET', `/v1/tenants/${TENANT_A}/users`);
    expect(
      (after.body.data as unknown as Record<string, unknown>[]).find(
        (u) => u.id === subjects.multiTenant.id,
      ),
    ).toMatchObject({ status: 'active', displayName: 'Name given elsewhere multi-bc' });
  });

  it('keeps a member’s start, name and status when every role they hold is replaced', async () => {
    const userId = subjects.multiTenant.id!;
    const find = async () =>
      (
        (await call('GET', `/v1/tenants/${TENANT_A}/users`)).body.data as unknown as {
          id: string;
          createdAt: string;
          roles: string[];
        }[]
      ).find((u) => u.id === userId)!;
    const before = await find();
    const replacement = before.roles.includes('customer-support')
      ? 'reporting-user'
      : 'customer-support';
    const changed = await call('PUT', `/v1/tenants/${TENANT_A}/users/${userId}/roles`, {
      roles: [replacement],
    });
    expect(changed.status).toBe(200);
    expect(await find()).toEqual({ ...before, roles: [replacement] });
    expect(before).toMatchObject({ status: 'active' });
  });

  it('treats a repeated invitation as a role merge, recorded as an invitation once', async () => {
    const email = `repeat.${randomBytes(3).toString('hex')}@isolation.test`;
    const first = await call('POST', `/v1/tenants/${TENANT_A}/users`, {
      email,
      displayName: 'Repeat',
      roles: ['reporting-user'],
    });
    const second = await call('POST', `/v1/tenants/${TENANT_A}/users`, {
      email,
      displayName: 'Repeat Again',
      roles: ['customer-support'],
    });
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body.data).toMatchObject({
      id: first.body.data!.id,
      roles: ['customer-support', 'reporting-user'],
    });
    // The membership start did not move with the second grant.
    expect(second.body.data!.createdAt).toBe(first.body.data!.createdAt);
    const invited = await withClient(db.migratorUrl, (client) =>
      client.query(
        `SELECT 1 FROM identity.outbox WHERE envelope->'data'->>'action' = 'user.invited'
            AND envelope->'data'->'resource'->>'id' = $1`,
        [first.body.data!.id],
      ),
    );
    expect(invited.rowCount).toBe(1);
  });

  it('refuses an unauthorised invitation identically whatever the email, and changes nothing', async () => {
    const victim = await seedAccount('victim', { status: 'active', tenants: [TENANT_B] });
    const outcomes = new Set<string>();
    for (const email of [`nobody.${suffix}@isolation.test`, victim.email]) {
      const refused = await call(
        'POST',
        `/v1/tenants/${TENANT_A}/users`,
        { email, displayName: 'X', roles: ['reporting-user'] },
        ids.adminC,
      );
      outcomes.add(`${refused.status} ${refused.raw.replace(/"correlationId":"[^"]*"/g, '')}`);
    }
    expect(outcomes.size, [...outcomes].join('\n')).toBe(1);
    // A tenant outside the caller's reach is reported as absent, whatever the email.
    expect([...outcomes][0]).toMatch(/^404 /);
    expect(await membershipsOf(victim.id)).toEqual(['B:fraud-analyst']);
  });

  it('does not confirm another issuer’s user or a platform user through the account-status route', async () => {
    const userOfB = await seedAccount('status-b', { status: 'active', tenants: [TENANT_B] });
    const platformUser = await seedAccount('status-p', {
      status: 'active',
      tenants: [],
      platform: true,
    });
    const outcomes = new Map<string, string>();
    for (const [label, id] of [
      ['unknown id', randomUUID()],
      ['user of B only', userOfB.id],
      ['platform user', platformUser.id],
    ] as const) {
      const response = await call(
        'POST',
        `/v1/identity/users/${id}/status`,
        { status: 'disabled', reason: 'probe' },
        ids.adminC,
      );
      outcomes.set(
        label,
        // `instance` echoes the requested path, which the caller already knows.
        `${response.status} ${response.raw
          .replace(/"correlationId":"[^"]*"/g, '')
          .replace(/"instance":"[^"]*"/g, '')}`,
      );
    }
    expect(new Set(outcomes.values()).size, JSON.stringify([...outcomes])).toBe(1);
    expect([...outcomes.values()][0]).toMatch(/^404 /);
    const state = await withClient(db.migratorUrl, (client) =>
      client.query<{ status: string }>(
        'SELECT status FROM identity.user_account WHERE id = ANY($1) ORDER BY 1',
        [[userOfB.id, platformUser.id]],
      ),
    );
    expect(state.rows.map((r) => r.status)).toEqual(['active', 'active']);
  });
});
