import { randomBytes, randomUUID } from 'node:crypto';
import { systemRoles, type Permission, type Principal } from '@atlas/contracts';
import { processDueInvitations } from '@atlas/identity-service/invitations';
import { createIdentityService } from '@atlas/identity-service/service';
import { createLogger } from '@atlas/observability';
import { createPostgresConnector, createService } from '@atlas/service-kit';
import {
  createTestIssuer,
  principal,
  staticPrincipals,
  TEST_ISSUER,
} from '@atlas/service-kit/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';
import { infrastructure } from './env.js';

/**
 * F-02 (gap G-2): identity-service's tenant routes running under the user-directory policies, with
 * its own database roles (ordinary and platform login, D-9). An issuer administrator of tenant A
 * works in a tenant-A context: users of other issuers are invisible, and a new user can be created
 * only together with a membership in A.
 *
 * D-15 (ADR-043): an issuer cannot tell from an invitation — its answer, the statements the request
 * runs, the user list or the audit trail, before or after the invitation is processed — whether the
 * email was new, already had an account with another issuer or the platform, or belongs to a
 * disabled account; nor confirm the id of another issuer's user. The service's own worker is
 * effectively switched off here (INVITATION_INTERVAL_MS), so each test decides when it runs.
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
/** Emails the (fake) identity provider was asked to create an account for. */
const idpCalls: string[] = [];
const idp = {
  ensureUser: async (user: { email: string }) => {
    idpCalls.push(user.email);
    return randomUUID();
  },
  sendInvitation: async () => true,
  setEnabled: async () => undefined,
  requireSecondFactor: async () => true,
  endSessions: async () => undefined,
  loginErrors: async () => [],
};
let worker: ReturnType<typeof createPostgresConnector>;
const logger = createLogger({
  service: 'integration',
  version: '0',
  environment: 'test',
  level: 'silent',
});
/** One worker cycle, as the service runs it in the background. */
const processInvitations = () =>
  processDueInvitations({ pool: worker.pool, idp, tenantAcceptsUsers: async () => true, logger });

// Enough to hand out the roles used here: the issuer-role ceiling (F-08) is tested elsewhere.
const administratorPermissions = [
  ...new Set([
    ...systemRoles['issuer-administrator'].permissions,
    ...systemRoles['reporting-user'].permissions,
  ]),
] as Permission[];

const actors: Record<string, Principal> = {
  [ids.adminA]: principal({
    userId: ids.adminA,
    email: `admin-a.${suffix}@isolation.test`,
    tenants: [
      {
        tenantId: TENANT_A,
        roles: ['issuer-administrator'],
        permissions: administratorPermissions,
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
        permissions: administratorPermissions,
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
  worker = createPostgresConnector({
    url: db.roleUrl('identity-service'),
    platformUrl: db.platformRoleUrl('identity-service'),
    applicationName: 'it-invitation-worker',
    logger,
    maxConnections: 4,
    tenantContextSchema: 'identity',
  });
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
      INVITATION_INTERVAL_MS: '3600000',
      // The relay polls in this process too; its statements would mix with those a test records.
      OUTBOX_RELAY_INTERVAL_MS: '3600000',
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
  await worker?.close();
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
  const response = await service.app.inject({
    method: method as 'GET',
    url,
    headers,
    ...(payload ? { payload: payload as object } : {}),
  });
  return {
    status: response.statusCode,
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

const accountId = (email: string) =>
  withClient(
    db.migratorUrl,
    async (client) =>
      (
        await client.query<{ id: string }>(
          'SELECT id FROM identity.user_account WHERE email = $1',
          [email],
        )
      ).rows[0]?.id,
  );

type Listed = {
  id: string;
  email: string;
  displayName: string;
  status: string;
  roles: string[];
  createdAt: string;
  lastSignInAt: string | null;
};
/** What tenant A's administrator sees for an email in the user list. */
async function listed(email: string): Promise<Listed | undefined> {
  const response = await call('GET', `/v1/tenants/${TENANT_A}/users`);
  const rows = (response.body.data as unknown as Listed[]).filter((user) => user.email === email);
  expect(rows.length, `${email} is listed at most once`).toBeLessThanOrEqual(1);
  return rows[0];
}

describe('identity-service tenant routes under the user-directory policies', () => {
  it('invites a new user into tenant A: accepted at once, created with its membership later', async () => {
    const email = `new.${suffix}@isolation.test`;
    const accepted = await call('POST', `/v1/tenants/${TENANT_A}/users`, {
      email,
      displayName: 'New User',
      roles: ['reporting-user'],
    });
    expect(accepted.status).toBe(202);
    expect(accepted.body.data).toEqual({ status: 'accepted', email, roles: ['reporting-user'] });
    expect(await accountId(email)).toBeUndefined();
    expect(await listed(email)).toMatchObject({
      status: 'invited',
      tenantId: TENANT_A,
      roles: ['reporting-user'],
    });

    expect((await processInvitations()).failed).toEqual([]);
    const userId = (await accountId(email))!;
    expect(await membershipsOf(userId)).toEqual(['A:reporting-user']);
    // The issuer still sees its invitation, under the invitation's id, not the account's.
    expect((await listed(email))!.id).not.toBe(userId);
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
    expect(joined.status).toBe(202);
    await processInvitations();
    // Tenant B's membership is neither visible in the response nor changed.
    expect(await membershipsOf(ids.userB)).toEqual(['A:customer-support', 'B:fraud-analyst']);
  });

  it('writes the invitation audit events to the outbox as tenant-A rows', async () => {
    const rows = await withClient(db.migratorUrl, (client) =>
      client.query<{ tenant_id: string | null; action: string }>(
        `SELECT tenant_id, envelope->'data'->>'action' AS action FROM identity.outbox
          WHERE envelope->'data'->'resource'->>'name' = $1`,
        [emails.userB],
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

/** Everything an issuer can observe, with what it chose itself (the email), ids and times normalised. */
const normalise = (text: string, email: string) =>
  text
    .replaceAll(email, '<email>')
    .replace(/"correlationId":"[^"]*"/g, '"correlationId":"<id>"')
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) =>
      id === TENANT_A ? '<tenant-a>' : id === ids.adminA ? '<admin-a>' : '<id>',
    )
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');

describe('D-15: issuer invitations do not disclose whether an account exists', () => {
  type Case = 'new' | 'activeElsewhere' | 'disabled' | 'multiTenant' | 'platformUser';
  const cases: Case[] = ['new', 'activeElsewhere', 'disabled', 'multiTenant', 'platformUser'];
  const subjects = {} as Record<Case, { id?: string; email: string }>;
  const answers = {} as Record<Case, string>;
  const statements = {} as Record<Case, string[]>;
  const before = {} as Record<Case, Listed>;
  const correlation = {} as Record<Case, string>;
  let idpCallsDuringRequests = -1;

  const distinct = (values: Record<Case, unknown>) => [
    ...new Set(Object.values(values).map((value) => JSON.stringify(value))),
  ];
  const perCase = async <T>(read: (key: Case) => Promise<T>) => {
    const result = {} as Record<Case, T>;
    for (const key of cases) result[key] = await read(key);
    return result;
  };

  beforeAll(async () => {
    const other = (label: string, options: Parameters<typeof seedAccount>[1]) =>
      seedAccount(label, options);
    subjects.new = { email: `fresh.${randomBytes(3).toString('hex')}@isolation.test` };
    subjects.activeElsewhere = await other('active-b', { status: 'active', tenants: [TENANT_B] });
    subjects.disabled = await other('disabled-b', { status: 'disabled', tenants: [TENANT_B] });
    subjects.multiTenant = await other('multi-bc', {
      status: 'active',
      tenants: [TENANT_B, TENANT_C],
    });
    subjects.platformUser = await other('platform', {
      status: 'active',
      tenants: [],
      platform: true,
    });
    const callsBefore = idpCalls.length;
    for (const key of cases) {
      correlation[key] = `d15-${key}-${randomBytes(4).toString('hex')}`;
      // Every statement the request sends to the database, in order.
      const seen: string[] = [];
      const original = pg.Client.prototype.query;
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const first = args[0] as string | { text?: string };
        seen.push(typeof first === 'string' ? first : (first?.text ?? ''));
        return (original as (...a: unknown[]) => unknown).apply(this, args) as never;
      } as never);
      const response = await call(
        'POST',
        `/v1/tenants/${TENANT_A}/users`,
        { email: subjects[key].email, displayName: 'Typed By Tenant A', roles: ['reporting-user'] },
        ids.adminA,
        correlation[key],
      ).finally(() => spy.mockRestore());
      statements[key] = seen;
      answers[key] = normalise(`${response.status} ${response.raw}`, subjects[key].email);
      before[key] = (await listed(subjects[key].email))!;
    }
    idpCallsDuringRequests = idpCalls.length - callsBefore;
    const cycle = await processInvitations();
    expect(cycle.failed).toEqual([]);
    expect(cycle.processed.length).toBeGreaterThanOrEqual(cases.length);
  });

  it('answers every email identically: accepted, with nothing but what the issuer sent', () => {
    expect(distinct(answers)).toHaveLength(1);
    const body = JSON.parse(answers.new.slice('202 '.length)) as { data: unknown };
    expect(answers.new).toMatch(/^202 /);
    expect(body.data).toEqual({
      status: 'accepted',
      email: '<email>',
      roles: ['reporting-user'],
    });
  });

  it('runs the same statements for every email and never looks the account up or calls the provider', () => {
    // Timing follows from work done: with the same statements and no provider call, a difference in
    // response time has no cause that depends on the account.
    for (const key of cases) expect(statements[key], key).toEqual(statements.new);
    expect(statements.new.length).toBeGreaterThan(3); // the spy did see the request
    expect(statements.new.join('\n')).not.toMatch(/user_directory_lookup/);
    expect(idpCallsDuringRequests).toBe(0);
    expect(idpCalls).toContain(subjects.new.email); // processed later, for the new account only
    for (const key of cases.filter((k) => k !== 'new'))
      expect(idpCalls, key).not.toContain(subjects[key].email);
  });

  it('lists every invited person identically, and no differently once processed', async () => {
    const after = await perCase(async (key) => (await listed(subjects[key].email))!);
    expect(after).toEqual(before); // ids, times, roles and status all unchanged
    const shapes = Object.fromEntries(
      cases.map((key) => [key, normalise(JSON.stringify(after[key]), subjects[key].email)]),
    ) as Record<Case, string>;
    expect(distinct(shapes)).toHaveLength(1);
    expect(after.disabled).toMatchObject({
      status: 'invited',
      lastSignInAt: null,
      displayName: subjects.disabled.email,
    });
    // The id is the invitation's: it does not equal, so cannot confirm, the account's.
    for (const key of cases)
      expect(after[key].id, key).not.toBe(await accountId(subjects[key].email));
  });

  it('records the same audit events, in tenant A’s trail only, and none when processed', async () => {
    const shapes = await perCase(async (key) => {
      const events = await outboxFor(correlation[key]);
      expect(
        events.rows.map((e) => e.tenant_id),
        key,
      ).toEqual([TENANT_A, TENANT_A]);
      return normalise(
        JSON.stringify(events.rows.map(({ action, data }) => ({ action, data }))),
        subjects[key].email,
      );
    });
    expect(distinct(shapes)).toHaveLength(1);
    expect(shapes.new).toMatch(/user\.invited.*user\.tenant-roles\.changed/);
    // Nothing else names these people: processing writes no audit event an issuer could time.
    const named = await withClient(db.migratorUrl, (client) =>
      client.query(
        `SELECT 1 FROM identity.outbox WHERE envelope->'data'->'resource'->>'name' = ANY($1)`,
        [cases.map((key) => subjects[key].email)],
      ),
    );
    expect(named.rowCount).toBe(cases.length * 2);
  });

  it('answers a role change identically, before anyone has signed in', async () => {
    const results = await perCase(async (key) => {
      const response = await call('PUT', `/v1/tenants/${TENANT_A}/users/${before[key].id}/roles`, {
        roles: ['reporting-user', 'customer-support'],
      });
      return normalise(`${response.status} ${response.raw}`, subjects[key].email);
    });
    expect(distinct(results)).toHaveLength(1);
    expect(results.new).toMatch(/^200 /);
    expect((await processInvitations()).failed).toEqual([]);
    expect(await membershipsOf(subjects.platformUser.id!)).toEqual([
      'A:customer-support',
      'A:reporting-user',
    ]);
  });

  it('answers a status change by invitation id identically: there is no such account', async () => {
    const results = await perCase(async (key) => {
      const response = await call('POST', `/v1/identity/users/${before[key].id}/status`, {
        status: 'disabled',
        reason: 'probe',
      });
      return normalise(`${response.status} ${response.raw}`, subjects[key].email);
    });
    expect(distinct(results)).toHaveLength(1);
    expect(results.new).toMatch(/^404 /);
  });

  it('keeps existing accounts as they were: other memberships untouched, a disabled account disabled', async () => {
    expect(await membershipsOf(subjects.multiTenant.id!)).toEqual(
      [
        'A:customer-support',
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

  it('shows a member as they are once they sign in, with the invitation as start of membership', async () => {
    await withClient(db.migratorUrl, (client) =>
      client.query('UPDATE identity.user_account SET last_sign_in_at = now() WHERE id = $1', [
        subjects.multiTenant.id,
      ]),
    );
    for (const when of ['before the clean-up', 'after the clean-up']) {
      expect(await listed(subjects.multiTenant.email), when).toMatchObject({
        id: subjects.multiTenant.id,
        status: 'active',
        displayName: 'Name given elsewhere multi-bc',
        createdAt: before.multiTenant.createdAt,
      });
      await processInvitations();
    }
    const left = await withClient(db.migratorUrl, (client) =>
      client.query('SELECT 1 FROM identity.user_invitation WHERE email = $1', [
        subjects.multiTenant.email,
      ]),
    );
    expect(left.rowCount).toBe(0);
  });

  it('keeps a member’s start, name and status when every role they hold is replaced', async () => {
    const userId = subjects.multiTenant.id!;
    const start = (await listed(subjects.multiTenant.email))!;
    const changed = await call('PUT', `/v1/tenants/${TENANT_A}/users/${userId}/roles`, {
      roles: ['fraud-analyst'],
    });
    expect(changed.status).toBe(200);
    expect(await listed(subjects.multiTenant.email)).toEqual({
      ...start,
      roles: ['fraud-analyst'],
    });
    expect(start).toMatchObject({ status: 'active' });
  });

  it('treats a repeated invitation as a role merge, recorded as an invitation once', async () => {
    const email = `repeat.${randomBytes(3).toString('hex')}@isolation.test`;
    const invite = (roles: string[]) =>
      call('POST', `/v1/tenants/${TENANT_A}/users`, { email, displayName: 'Repeat', roles });
    expect((await invite(['reporting-user'])).status).toBe(202);
    const first = (await listed(email))!;
    await processInvitations();
    const second = await invite(['customer-support']);
    // The answer repeats this request; it does not reveal the roles held before.
    expect(second.body.data).toEqual({ status: 'accepted', email, roles: ['customer-support'] });
    await processInvitations();
    expect(await listed(email)).toEqual({
      ...first,
      roles: ['customer-support', 'reporting-user'],
    });
    expect(await membershipsOf((await accountId(email))!)).toEqual([
      'A:customer-support',
      'A:reporting-user',
    ]);
    const invited = await withClient(db.migratorUrl, (client) =>
      client.query(
        `SELECT 1 FROM identity.outbox WHERE envelope->'data'->>'action' = 'user.invited'
            AND envelope->'data'->'resource'->>'name' = $1`,
        [email],
      ),
    );
    expect(invited.rowCount).toBe(1);
  });

  it('does not let an administrator act on their own invitation, or withdraw another issuer’s', async () => {
    const own = await call('POST', `/v1/tenants/${TENANT_A}/users`, {
      email: actors[ids.adminA]!.email,
      displayName: 'Me',
      roles: ['fraud-manager'],
    });
    expect(own.status).toBe(409);
    const inA = before.new.id;
    const fromC = await call(
      'DELETE',
      `/v1/tenants/${TENANT_C}/users/${inA}`,
      undefined,
      ids.adminC,
    );
    expect(fromC.status).toBe(404);
    expect((await listed(subjects.new.email))!.id).toBe(inA);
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
