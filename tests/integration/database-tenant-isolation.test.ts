import { randomUUID } from 'node:crypto';
import { serviceRoles } from '@atlas/database';
import { createLogger } from '@atlas/observability';
import {
  createPostgresConnector,
  enqueueEvent,
  inPlatformScope,
  inScope,
  OutboxRelay,
  type EventPublisher,
  type PostgresConnector,
} from '@atlas/service-kit';
import type { EventEnvelope } from '@atlas/contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestDatabase,
  platformFor,
  scoped,
  withClient,
  type TestDatabase,
} from './database.js';

/**
 * F-02 PostgreSQL tenant isolation (docs/security/F02_TI_ASSESSMENT.md, tests T-ISO-01 to
 * T-ISO-08), exercised against a real database with each service's own credentials — the way SQL
 * injection or a code path that skips the application's checks would reach the data.
 *
 * Every assertion here is about what the *database* allows. Each "sees nothing" or "is refused"
 * would fail if row-level security were disabled on the table or its policy removed; the mutation
 * hook below (ATLAS_F02_MUTATION) applies such a change after migration to prove it.
 */
let db: TestDatabase;
const TENANT_A = randomUUID();
const TENANT_B = randomUUID();
const users = {
  a: randomUUID(), // member of A
  b: randomUUID(), // member of B
  ab: randomUUID(), // member of A and B
  platform: randomUUID(), // platform role only
  disabled: randomUUID(), // member of B, disabled
};
const email = (key: keyof typeof users) => `${key}.${users[key].slice(0, 8)}@isolation.test`;

/** Outbox rows seeded as the table owner: one per tenant and state, plus platform rows. */
const outboxRows = {
  issuer: { a: randomUUID(), b: randomUUID(), bOld: randomUUID(), platform: randomUUID() },
  identity: { a: randomUUID(), b: randomUUID(), bOld: randomUUID(), platform: randomUUID() },
};
const schemas = ['issuer', 'identity'] as const;
type Schema = (typeof schemas)[number];
const roleOf: Record<Schema | 'audit', string> = {
  issuer: 'issuer-service',
  identity: 'identity-service',
  audit: 'audit-service',
};

const envelope = (tenant: string | null, id: string = randomUUID()) => ({
  specversion: '1.0',
  id,
  type: 'atlas.test.isolation.v1',
  source: 'integration',
  time: new Date().toISOString(),
  ...(tenant ? { tenantid: tenant } : {}),
  data: {},
});

const as = <T>(schema: Schema | 'audit', work: (client: pg.Client) => Promise<T>) =>
  withClient(db.roleUrl(roleOf[schema]), work);
/** The service's platform login (D-9): the only service login that can declare platform scope. */
const asPlatform = <T>(schema: Schema | 'audit', work: (client: pg.Client) => Promise<T>) =>
  withClient(db.platformRoleUrl(roleOf[schema]), work);
const asIdentity = <T>(work: (client: pg.Client) => Promise<T>) => as('identity', work);
const asIdentityPlatform = <T>(work: (client: pg.Client) => Promise<T>) =>
  asPlatform('identity', work);
/** Every service schema: all of them have the tenant-context foundation (F-02 G-6). */
const allSchemas = () => serviceRoles().map((r) => r.schema);
/** Every service login, ordinary and platform (D-9). */
const allLogins = () =>
  serviceRoles().flatMap(({ service, schema, role, platformRole }) => [
    { service, schema, role, platform: false, url: db.roleUrl(service) },
    ...(platformRole
      ? [{ service, schema, role: platformRole, platform: true, url: db.platformRoleUrl(service) }]
      : []),
  ]);
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

/** Like scoped(), but commits, so deferred constraints run. */
async function committed<T>(
  client: pg.Client,
  schema: string,
  scope: 'all' | 'tenant' | null,
  tenants: string[],
  work: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    if (scope === 'all') {
      const { reason, correlationId } = platformFor(schema);
      await client.query(`SELECT ${pg.escapeIdentifier(schema)}.begin_platform_context($1, $2)`, [
        reason,
        correlationId,
      ]);
    } else if (scope)
      await client.query(
        `SELECT ${pg.escapeIdentifier(schema)}.begin_tenant_context($1, $2::uuid[])`,
        [scope, tenants],
      );
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

const logger = createLogger({
  service: 'integration',
  version: '0',
  environment: 'test',
  level: 'silent',
});

beforeAll(async () => {
  db = await createTestDatabase('f02');
  await withClient(db.migratorUrl, async (client) => {
    for (const [key, status] of [
      ['a', 'active'],
      ['b', 'active'],
      ['ab', 'active'],
      ['platform', 'active'],
      ['disabled', 'disabled'],
    ] as const) {
      await client.query(
        `INSERT INTO identity.user_account (id, idp_subject, email, display_name, status)
         VALUES ($1, $2, $3, $4, $5)`,
        [users[key], `idp-${users[key]}`, email(key), `User ${key}`, status],
      );
    }
    await client.query(
      `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by) VALUES
         ($1, $4, 'reporting-user', 'test'), ($2, $5, 'reporting-user', 'test'),
         ($3, $4, 'reporting-user', 'test'), ($3, $5, 'fraud-analyst', 'test'),
         ($6, $5, 'reporting-user', 'test')`,
      [users.a, users.b, users.ab, TENANT_A, TENANT_B, users.disabled],
    );
    await client.query(
      `INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by)
       VALUES ($1, 'technical-administrator', 'test')`,
      [users.platform],
    );
    for (const schema of schemas) {
      const rows = outboxRows[schema];
      const table = `${schema}.outbox`;
      const insert = (id: string, tenant: string | null, extra = '') =>
        client.query(
          `INSERT INTO ${table} (id, event_type, envelope${extra ? ', published_at' : ''})
           VALUES ($1, 'atlas.test.isolation.v1', $2${extra ? `, ${extra}` : ''})`,
          [id, JSON.stringify(envelope(tenant, id))],
        );
      await insert(rows.a, TENANT_A);
      await insert(rows.b, TENANT_B);
      await insert(rows.bOld, TENANT_B, "now() - interval '30 days'");
      await insert(rows.platform, null);
    }
  });
  // Mutation testing only: weaken the database after migration to prove the suite notices.
  const mutation = process.env.ATLAS_F02_MUTATION;
  if (mutation) await withClient(db.adminUrl, (client) => client.query(mutation));
}, 120_000);

afterAll(async () => {
  await db?.drop();
});

// ===================================================================== outboxes (T-ISO-04, G-1)

describe.each(schemas)('%s.outbox isolation', (schema) => {
  const table = `${schema}.outbox`;
  const rows = () => outboxRows[schema];

  it('shows a tenant context no outbox row at all — not another tenant’s, not the platform’s, not its own', async () => {
    await as(schema, async (client) => {
      const seen = await scoped(client, schema, 'tenant', [TENANT_A], () =>
        client.query<{ id: string }>(`SELECT id FROM ${table}`),
      );
      expect(seen.rowCount).toBe(0);
      const byId = await scoped(client, schema, 'tenant', [TENANT_A], () =>
        client.query(`SELECT id FROM ${table} WHERE id = ANY($1)`, [Object.values(rows())]),
      );
      expect(byId.rowCount).toBe(0);
    });
  });

  it('refuses a tenant context UPDATE and DELETE of any row, including another tenant’s', async () => {
    await as(schema, async (client) => {
      for (const statement of [
        `UPDATE ${table} SET published_at = now() WHERE id = $1`,
        `UPDATE ${table} SET envelope = '{}'::jsonb WHERE id = $1`,
        `DELETE FROM ${table} WHERE id = $1`,
      ]) {
        for (const id of [rows().b, rows().platform, rows().a]) {
          const result = await committed(client, schema, 'tenant', [TENANT_A], () =>
            client.query(statement, [id]),
          );
          expect(result.rowCount, `${statement} (${id})`).toBe(0);
        }
      }
      const everything = await committed(client, schema, 'tenant', [TENANT_A], () =>
        client.query(`DELETE FROM ${table}`),
      );
      expect(everything.rowCount).toBe(0);
    });
    const remaining = await withClient(db.migratorUrl, (client) =>
      client.query<{ id: string; published_at: Date | null }>(
        `SELECT id, published_at FROM ${table} WHERE id = ANY($1)`,
        [[rows().a, rows().b, rows().platform]],
      ),
    );
    expect(remaining.rowCount).toBe(3);
    expect(remaining.rows.every((r) => r.published_at === null)).toBe(true);
  });

  it('lets a tenant context append only its own tenants’ rows', async () => {
    await as(schema, async (client) => {
      const own = await scoped(client, schema, 'tenant', [TENANT_A], () =>
        client.query(`INSERT INTO ${table} (id, event_type, envelope) VALUES ($1, 't', $2)`, [
          randomUUID(),
          JSON.stringify(envelope(TENANT_A)),
        ]),
      );
      expect(own.rowCount).toBe(1);
      for (const [label, body] of [
        ['another tenant', envelope(TENANT_B)],
        ['the platform (no tenant)', envelope(null)],
        ['an empty envelope', {}],
      ] as const) {
        await expect(
          scoped(client, schema, 'tenant', [TENANT_A], () =>
            client.query(`INSERT INTO ${table} (id, event_type, envelope) VALUES ($1, 't', $2)`, [
              randomUUID(),
              JSON.stringify(body),
            ]),
          ),
          label,
        ).rejects.toThrow(/row-level security/);
      }
      // A context declared for both tenants may append for both.
      const both = await scoped(client, schema, 'tenant', [TENANT_A, TENANT_B], () =>
        client.query(
          `INSERT INTO ${table} (id, event_type, envelope) VALUES ($1, 't', $2), ($3, 't', $4)`,
          [
            randomUUID(),
            JSON.stringify(envelope(TENANT_A)),
            randomUUID(),
            JSON.stringify(envelope(TENANT_B)),
          ],
        ),
      );
      expect(both.rowCount).toBe(2);
    });
  });

  it('derives the owning tenant from the envelope, so it cannot be written or diverge', async () => {
    await asPlatform(schema, async (client) => {
      await expect(
        scoped(client, schema, 'tenant', [TENANT_A], () =>
          client.query(
            `INSERT INTO ${table} (id, event_type, envelope, tenant_id) VALUES ($1, 't', $2, $3)`,
            [randomUUID(), JSON.stringify(envelope(TENANT_B)), TENANT_A],
          ),
        ),
      ).rejects.toThrow(/generated column|non-DEFAULT value/);
      await expect(
        scoped(client, schema, 'all', [], () =>
          client.query(`UPDATE ${table} SET tenant_id = $2 WHERE id = $1`, [rows().b, TENANT_A]),
        ),
      ).rejects.toThrow(/can only be updated to DEFAULT|generated column/);
      // A malformed tenant id in the envelope is refused outright, in any scope.
      await expect(
        scoped(client, schema, 'all', [], () =>
          client.query(`INSERT INTO ${table} (id, event_type, envelope) VALUES ($1, 't', $2)`, [
            randomUUID(),
            JSON.stringify({ tenantid: "x' OR true --" }),
          ]),
        ),
      ).rejects.toThrow(/invalid input syntax for type uuid/);
    });
  });

  it('fails closed without a context: nothing visible, nothing can be appended (T-ISO-02)', async () => {
    await as(schema, async (client) => {
      expect((await client.query(`SELECT id FROM ${table}`)).rowCount).toBe(0);
      expect((await client.query(`UPDATE ${table} SET attempts = attempts + 1`)).rowCount).toBe(0);
      expect((await client.query(`DELETE FROM ${table}`)).rowCount).toBe(0);
      for (const tenant of [TENANT_A, null]) {
        await expect(
          client.query(`INSERT INTO ${table} (id, event_type, envelope) VALUES ($1, 't', $2)`, [
            randomUUID(),
            JSON.stringify(envelope(tenant)),
          ]),
        ).rejects.toThrow(/row-level security/);
      }
      // Former session settings grant nothing.
      const viaSettings = await scoped(client, schema, null, [], async () => {
        await client.query("SELECT set_config('atlas.scope', 'all', true)");
        return client.query(`SELECT id FROM ${table}`);
      });
      expect(viaSettings.rowCount).toBe(0);
    });
  });

  it('gives a declared platform-wide scope every tenant’s and the platform’s rows', async () => {
    await asPlatform(schema, async (client) => {
      const seen = await scoped(client, schema, 'all', [], () =>
        client.query<{ id: string; tenant_id: string | null }>(
          `SELECT id, tenant_id FROM ${table} WHERE id = ANY($1)`,
          [[rows().a, rows().b, rows().platform]],
        ),
      );
      expect(Object.fromEntries(seen.rows.map((r) => [r.id, r.tenant_id]))).toEqual({
        [rows().a]: TENANT_A,
        [rows().b]: TENANT_B,
        [rows().platform]: null,
      });
    });
  });

  it('cannot be widened inside a tenant transaction, and leaves nothing on a reused connection (T-ISO-03)', async () => {
    await as(schema, async (client) => {
      await expect(
        scoped(client, schema, 'tenant', [TENANT_A], async () => {
          await client.query(`SELECT ${schema}.begin_tenant_context('all', '{}')`);
        }),
      ).rejects.toThrow(/only through begin_platform_context/);
      await expect(
        scoped(client, schema, 'tenant', [TENANT_A], async () => {
          await client.query(`SELECT ${schema}.begin_platform_context('outbox.relay', 'inject')`);
        }),
      ).rejects.toThrow(/permission denied/);
      const injected = await scoped(client, schema, 'tenant', [TENANT_A], () =>
        client.query(
          `SELECT id FROM ${table} WHERE event_type = 'x' OR set_config('atlas.scope', 'all', true) IS NOT NULL`,
        ),
      );
      expect(injected.rowCount).toBe(0);
    });
    await asPlatform(schema, async (client) => {
      for (const end of ['COMMIT', 'ROLLBACK']) {
        await client.query('BEGIN');
        await client.query(`SELECT ${schema}.begin_platform_context('outbox.relay', $1)`, [
          `reuse-${end}`,
        ]);
        expect((await client.query(`SELECT id FROM ${table}`)).rowCount).toBeGreaterThan(0);
        await client.query(end);
        expect((await client.query(`SELECT id FROM ${table}`)).rowCount, end).toBe(0);
        const next = await scoped(client, schema, 'tenant', [TENANT_B], () =>
          client.query(`SELECT id FROM ${table}`),
        );
        expect(next.rowCount, `tenant B after ${end}`).toBe(0);
      }
    });
  });
});

describe('outbox writes through inScope() on one pooled connection (T-ISO-03)', () => {
  it('appends tenant rows in a tenant scope, refuses another tenant’s, and leaks nothing after rollback', async () => {
    const connector: PostgresConnector = createPostgresConnector({
      url: db.roleUrl('issuer-service'),
      platformUrl: db.platformRoleUrl('issuer-service'),
      applicationName: 'it-f02-inscope',
      logger,
      maxConnections: 1,
      tenantContextSchema: 'issuer',
    });
    try {
      const own = envelope(TENANT_A) as unknown as EventEnvelope;
      await inScope(connector.pool, { kind: 'tenant', tenantIds: [TENANT_A] }, (client) =>
        enqueueEvent(client, 'issuer', own),
      );
      const other = envelope(TENANT_B) as unknown as EventEnvelope;
      await expect(
        inScope(connector.pool, { kind: 'tenant', tenantIds: [TENANT_A] }, (client) =>
          enqueueEvent(client, 'issuer', other),
        ),
      ).rejects.toThrow(/row-level security/);
      // The same single connection, after a platform-wide unit of work that failed.
      await expect(
        inPlatformScope(connector.pool, platformFor('issuer'), async (client) => {
          await client.query('SELECT id FROM issuer.outbox');
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect((await connector.pool.query('SELECT id FROM issuer.outbox')).rowCount).toBe(0);
      const visible = await inPlatformScope(connector.pool, platformFor('issuer'), (client) =>
        client.query('SELECT id FROM issuer.outbox WHERE id = ANY($1)', [[own.id, other.id]]),
      );
      expect(ids(visible.rows)).toEqual([own.id]);
    } finally {
      await connector.close();
    }
  });
});

describe('audit store privileges after the split (ADR-042)', () => {
  const append = (client: pg.Client, tenant: string | null) =>
    client.query(`INSERT INTO audit.outbox (id, event_type, envelope) VALUES ($1, 't', $2)`, [
      randomUUID(),
      JSON.stringify(envelope(tenant)),
    ]);

  it('lets the request login append its own tenants’ refusals, and do nothing else to the outbox', async () => {
    await as('audit', async (client) => {
      expect(
        (await scoped(client, 'audit', 'tenant', [TENANT_A], () => append(client, TENANT_A)))
          .rowCount,
      ).toBe(1);
      for (const tenant of [TENANT_B, null])
        await expect(
          scoped(client, 'audit', 'tenant', [TENANT_A], () => append(client, tenant)),
        ).rejects.toThrow(/row-level security/);
      for (const statement of [
        'SELECT id FROM audit.outbox',
        "UPDATE audit.outbox SET envelope = '{}'",
        'DELETE FROM audit.outbox',
        'TRUNCATE audit.outbox',
      ])
        await expect(
          scoped(client, 'audit', 'tenant', [TENANT_A], () => client.query(statement)),
          statement,
        ).rejects.toThrow(/permission denied/);
    });
  });

  it('gives the request login no write to the trail, and neither login a change to it', async () => {
    const granted = await withClient(db.adminUrl, (client) =>
      client.query<{ grantee: string; name: string; privileges: string }>(
        `SELECT grantee, table_name AS name,
                string_agg(privilege_type, ' ' ORDER BY privilege_type) AS privileges
           FROM information_schema.role_table_grants
          WHERE table_schema = 'audit' AND grantee LIKE 'atlas\\_audit\\_service%'
          GROUP BY 1, 2 ORDER BY 1, 2`,
      ),
    );
    expect(granted.rows).toEqual([
      { grantee: 'atlas_audit_service', name: 'audit_record', privileges: 'SELECT' },
      { grantee: 'atlas_audit_service', name: 'outbox', privileges: 'INSERT' },
      {
        grantee: 'atlas_audit_service_platform',
        name: 'audit_record',
        privileges: 'INSERT SELECT',
      },
      {
        grantee: 'atlas_audit_service_platform',
        name: 'outbox',
        privileges: 'DELETE INSERT SELECT UPDATE',
      },
    ]);
  });
});

// ============================================================ background worker (T-ISO-06, P1)

describe('outbox relay as a background worker (P1)', () => {
  it('relays, counts and cleans up every tenant’s and the platform’s rows by declaring platform-wide scope', async () => {
    const connector = createPostgresConnector({
      url: db.roleUrl('identity-service'),
      platformUrl: db.platformRoleUrl('identity-service'),
      applicationName: 'it-f02-relay',
      logger,
      maxConnections: 1,
      tenantContextSchema: 'identity',
    });
    const published: string[] = [];
    const publisher = {
      publishEnvelope: async (event: EventEnvelope) => void published.push(event.id),
    } as unknown as EventPublisher;
    const relay = new OutboxRelay({
      pool: connector.pool,
      schema: 'identity',
      publisher,
      logger,
      batchSize: 500,
    });
    const rows = outboxRows.identity;
    try {
      expect(await relay.pending()).toBeGreaterThanOrEqual(3);
      await relay.drain();
      expect(published).toEqual(expect.arrayContaining([rows.a, rows.b, rows.platform]));
      expect(await relay.pending()).toBe(0);
      expect(await relay.setAside()).toBe(0);
      // The relay's platform-wide scope did not outlive its transactions on the pooled connection.
      expect((await connector.pool.query('SELECT id FROM identity.outbox')).rowCount).toBe(0);
    } finally {
      await connector.close();
    }
    const state = await withClient(db.migratorUrl, (client) =>
      client.query<{ id: string; published: boolean }>(
        'SELECT id, published_at IS NOT NULL AS published FROM identity.outbox WHERE id = ANY($1)',
        [[rows.a, rows.b, rows.platform, rows.bOld]],
      ),
    );
    // Published and marked across tenants; tenant B's 30-day-old published row removed by clean-up.
    expect(Object.fromEntries(state.rows.map((r) => [r.id, r.published]))).toEqual({
      [rows.a]: true,
      [rows.b]: true,
      [rows.platform]: true,
    });
  });

  it('sees nothing when the platform-wide declaration is missing (why it must be declared)', async () => {
    await as('issuer', async (client) => {
      const claim = await scoped(client, 'issuer', null, [], () =>
        client.query(
          `SELECT id FROM issuer.outbox WHERE published_at IS NULL ORDER BY relay_sequence FOR UPDATE SKIP LOCKED`,
        ),
      );
      expect(claim.rowCount).toBe(0);
      const tenantRelay = await scoped(client, 'issuer', 'tenant', [TENANT_A], () =>
        client.query(`SELECT count(*)::int AS n FROM issuer.outbox WHERE published_at IS NULL`),
      );
      expect(tenantRelay.rows[0]).toEqual({ n: 0 });
    });
  });
});

// ================================================================ user directory (T-ISO-05, G-2)

describe('identity.user_account isolation', () => {
  const visibleIn = (tenants: string[]) =>
    asIdentity((client) =>
      scoped(client, 'identity', 'tenant', tenants, () =>
        client.query<{ id: string }>('SELECT id FROM identity.user_account WHERE id = ANY($1)', [
          Object.values(users),
        ]),
      ),
    );

  it('shows a tenant context only users with a membership in a declared tenant', async () => {
    expect(ids((await visibleIn([TENANT_A])).rows)).toEqual([users.a, users.ab].sort());
    expect(ids((await visibleIn([TENANT_B])).rows)).toEqual(
      [users.b, users.ab, users.disabled].sort(),
    );
    expect(ids((await visibleIn([randomUUID()])).rows)).toEqual([]);
  });

  it('does not find another tenant’s or a platform user by id or email (findUser, findUserByEmail)', async () => {
    await asIdentity(async (client) => {
      for (const key of ['b', 'platform', 'disabled'] as const) {
        const byId = await scoped(client, 'identity', 'tenant', [TENANT_A], () =>
          client.query('SELECT id FROM identity.user_account u WHERE u.id = $1', [users[key]]),
        );
        expect(byId.rowCount, `by id: ${key}`).toBe(0);
        const byEmail = await scoped(client, 'identity', 'tenant', [TENANT_A], () =>
          client.query('SELECT id FROM identity.user_account u WHERE u.email = $1', [email(key)]),
        );
        expect(byEmail.rowCount, `by email: ${key}`).toBe(0);
      }
      // Joining through another tenant's memberships finds nothing either.
      const joined = await scoped(client, 'identity', 'tenant', [TENANT_A], () =>
        client.query(
          `SELECT u.id FROM identity.tenant_role_assignment a
             JOIN identity.user_account u ON u.id = a.user_id WHERE a.tenant_id = $1`,
          [TENANT_B],
        ),
      );
      expect(joined.rowCount).toBe(0);
    });
  });

  it('refuses UPDATE and DELETE of users from a tenant context, own members included', async () => {
    await asIdentity(async (client) => {
      for (const key of ['a', 'b', 'platform'] as const) {
        const updated = await committed(client, 'identity', 'tenant', [TENANT_A], () =>
          client.query("UPDATE identity.user_account SET status = 'disabled' WHERE id = $1", [
            users[key],
          ]),
        );
        expect(updated.rowCount, `update ${key}`).toBe(0);
        const deleted = await committed(client, 'identity', 'tenant', [TENANT_A], () =>
          client.query('DELETE FROM identity.user_account WHERE id = $1', [users[key]]),
        );
        expect(deleted.rowCount, `delete ${key}`).toBe(0);
      }
    });
    const after = await withClient(db.migratorUrl, (client) =>
      client.query<{ status: string }>(
        "SELECT status FROM identity.user_account WHERE id = ANY($1) AND status = 'active'",
        [[users.a, users.b, users.platform]],
      ),
    );
    expect(after.rowCount).toBe(3);
  });

  it('lets a tenant context create a user only together with a membership in its own tenant', async () => {
    await asIdentity(async (client) => {
      const insertUser = (id: string) =>
        client.query(
          `INSERT INTO identity.user_account (id, email, display_name) VALUES ($1, $2, 'New')`,
          [id, `new.${id.slice(0, 8)}@isolation.test`],
        );
      const member = (id: string, tenant: string) =>
        client.query(
          `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by)
           VALUES ($1, $2, 'reporting-user', 'test')`,
          [id, tenant],
        );
      // Without a membership the transaction cannot commit (deferred check).
      await expect(
        committed(client, 'identity', 'tenant', [TENANT_A], () => insertUser(randomUUID())),
      ).rejects.toThrow(/must belong to one of its tenants/);
      // A membership in another tenant cannot be written from this context at all.
      const orphan = randomUUID();
      await expect(
        committed(client, 'identity', 'tenant', [TENANT_A], async () => {
          await insertUser(orphan);
          await member(orphan, TENANT_B);
        }),
      ).rejects.toThrow(/row-level security/);
      // Added then removed again before commit is refused too.
      await expect(
        committed(client, 'identity', 'tenant', [TENANT_A], async () => {
          const id = randomUUID();
          await insertUser(id);
          await member(id, TENANT_A);
          await client.query('DELETE FROM identity.tenant_role_assignment WHERE user_id = $1', [
            id,
          ]);
        }),
      ).rejects.toThrow(/must belong to one of its tenants/);
      // The legitimate invitation shape commits, and the user is visible to A only.
      const invited = randomUUID();
      await committed(client, 'identity', 'tenant', [TENANT_A], async () => {
        await insertUser(invited);
        await member(invited, TENANT_A);
      });
      const inA = await scoped(client, 'identity', 'tenant', [TENANT_A], () =>
        client.query('SELECT id FROM identity.user_account WHERE id = $1', [invited]),
      );
      const inB = await scoped(client, 'identity', 'tenant', [TENANT_B], () =>
        client.query('SELECT id FROM identity.user_account WHERE id = $1', [invited]),
      );
      expect([inA.rowCount, inB.rowCount]).toEqual([1, 0]);
    });
    const orphans = await withClient(db.migratorUrl, (client) =>
      client.query(
        `SELECT u.id FROM identity.user_account u
          WHERE NOT EXISTS (SELECT 1 FROM identity.tenant_role_assignment a WHERE a.user_id = u.id)
            AND NOT EXISTS (SELECT 1 FROM identity.platform_role_assignment p WHERE p.user_id = u.id)`,
      ),
    );
    expect(orphans.rowCount).toBe(0);
  });

  it('fails closed without a context: no user visible, none creatable, no lookup', async () => {
    await asIdentity(async (client) => {
      expect((await client.query('SELECT id FROM identity.user_account')).rowCount).toBe(0);
      await expect(
        client.query(
          `INSERT INTO identity.user_account (email, display_name) VALUES ('nobody@isolation.test', 'N')`,
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        client.query('SELECT * FROM identity.user_directory_lookup($1)', [email('b')]),
      ).rejects.toThrow(/needs a declared tenant context/);
      // An empty tenant list is no context either.
      await expect(
        scoped(client, 'identity', 'tenant', [], () =>
          client.query('SELECT * FROM identity.user_directory_lookup($1)', [email('b')]),
        ),
      ).rejects.toThrow(/needs a declared tenant context/);
    });
  });

  it('answers the declared cross-tenant lookup with the id only, never the status (D-9, D-15)', async () => {
    await asIdentity(async (client) => {
      const found = await scoped(client, 'identity', 'tenant', [TENANT_A], () =>
        client.query('SELECT * FROM identity.user_directory_lookup($1)', [email('disabled')]),
      );
      expect(found.fields.map((f) => f.name)).toEqual(['user_directory_lookup']);
      expect(found.rows).toEqual([{ user_directory_lookup: users.disabled }]);
      const partial = await scoped(client, 'identity', 'tenant', [TENANT_A], () =>
        client.query('SELECT identity.user_directory_lookup($1) AS id', ['%@isolation.test']),
      );
      expect(partial.rows).toEqual([{ id: null }]);
    });
  });

  it('gives a declared platform-wide scope the whole directory', async () => {
    await asIdentityPlatform(async (client) => {
      const all = await scoped(client, 'identity', 'all', [], () =>
        client.query<{ id: string }>('SELECT id FROM identity.user_account WHERE id = ANY($1)', [
          Object.values(users),
        ]),
      );
      expect(ids(all.rows)).toEqual(Object.values(users).sort());
    });
  });
});

describe('platform-only identity tables', () => {
  it('hides platform role assignments and the IdP cursor from tenant contexts and from no context', async () => {
    await asIdentity(async (client) => {
      for (const scope of ['tenant', null] as const) {
        const tenants = scope ? [TENANT_A] : [];
        for (const table of ['identity.platform_role_assignment', 'identity.idp_event_cursor']) {
          const seen = await scoped(client, 'identity', scope, tenants, () =>
            client.query(`SELECT * FROM ${table}`),
          );
          expect(seen.rowCount, `${table} (${scope ?? 'none'})`).toBe(0);
        }
        await expect(
          scoped(client, 'identity', scope, tenants, () =>
            client.query(
              `INSERT INTO identity.platform_role_assignment (user_id, role_key, granted_by)
               VALUES ($1, 'platform-super-admin', 'attacker')`,
              [users.a],
            ),
          ),
        ).rejects.toThrow(/row-level security/);
        await expect(
          scoped(client, 'identity', scope, tenants, () =>
            client.query(
              'INSERT INTO identity.idp_event_cursor (id, last_event_time) VALUES (1, 0)',
            ),
          ),
        ).rejects.toThrow(/row-level security/);
        const removed = await scoped(client, 'identity', scope, tenants, () =>
          client.query('DELETE FROM identity.platform_role_assignment'),
        );
        expect(removed.rowCount).toBe(0);
      }
    });
    await asIdentityPlatform(async (client) => {
      const platform = await scoped(client, 'identity', 'all', [], () =>
        client.query('SELECT user_id FROM identity.platform_role_assignment WHERE user_id = $1', [
          users.platform,
        ]),
      );
      expect(platform.rowCount).toBe(1);
    });
  });
});

// ============================================== bypass attempts with the real roles (T-ISO-08)

describe('row-level security cannot be bypassed by the application roles', () => {
  const rlsTables = [
    'issuer.tenant',
    'issuer.tenant_configuration',
    'issuer.outbox',
    'identity.user_account',
    'identity.tenant_role_assignment',
    'identity.user_invitation',
    'identity.platform_role_assignment',
    'identity.outbox',
    'audit.audit_record',
  ];

  it('refuses role switching, session authorisation and turning row security off', async () => {
    const logins = allLogins();
    expect(logins.length).toBe(14);
    for (const { role, url } of logins) {
      await withClient(url, async (client) => {
        // Includes every platform login: an ordinary login cannot become its own platform login.
        // The cluster's own superuser (the admin connection's user), the migrator and every login.
        const superuser = new URL(db.adminUrl).username;
        for (const target of ['atlas_migrator', superuser, ...logins.map((l) => l.role)]) {
          if (target === role) continue;
          await expect(
            client.query(`SET ROLE ${pg.escapeIdentifier(target)}`),
            `${role} → SET ROLE ${target}`,
          ).rejects.toThrow(/permission denied/);
        }
        await expect(client.query('SET SESSION AUTHORIZATION atlas_migrator')).rejects.toThrow(
          /permission denied/,
        );
        await expect(client.query('SET session_replication_role = replica')).rejects.toThrow(
          /permission denied/,
        );
      });
    }
    // row_security = off does not switch policies off for a role subject to them: it errors.
    for (const [service, table] of [
      ['issuer-service', 'issuer.outbox'],
      ['identity-service', 'identity.user_account'],
      ['identity-service', 'identity.outbox'],
    ] as const) {
      await withClient(db.roleUrl(service), async (client) => {
        await client.query('SET row_security = off');
        await expect(client.query(`SELECT id FROM ${table}`), table).rejects.toThrow(
          /row-level security/,
        );
      });
    }
  });

  it('refuses ownership-level changes to tables and policies', async () => {
    for (const table of rlsTables) {
      const [schema] = table.split('.') as [string];
      const service = serviceRoles().find((r) => r.schema === schema)!.service;
      await withClient(db.roleUrl(service), async (client) => {
        for (const statement of [
          `ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`,
          `ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`,
          `ALTER TABLE ${table} OWNER TO CURRENT_USER`,
          `CREATE POLICY sneaky ON ${table} USING (true)`,
          `DROP TABLE ${table}`,
        ]) {
          await expect(client.query(statement), statement).rejects.toThrow(
            /must be owner|permission denied/,
          );
        }
        const policies = await client.query<{ policyname: string }>(
          'SELECT policyname FROM pg_policies WHERE schemaname = $1 AND tablename = $2',
          [schema, table.split('.')[1]],
        );
        for (const { policyname } of policies.rows) {
          await expect(
            client.query(`DROP POLICY ${pg.escapeIdentifier(policyname)} ON ${table}`),
            `drop ${policyname}`,
          ).rejects.toThrow(/must be owner/);
          await expect(
            client.query(
              `ALTER POLICY ${pg.escapeIdentifier(policyname)} ON ${table} USING (true)`,
            ),
            `alter ${policyname}`,
          ).rejects.toThrow(/must be owner/);
        }
        await expect(client.query(`TRUNCATE ${table}`), `TRUNCATE ${table}`).rejects.toThrow(
          /permission denied/,
        );
      });
    }
  });

  it('gives the service roles no ownership, no role memberships and no bypass attributes', async () => {
    const roleNames = allLogins().map((l) => l.role);
    const facts = await withClient(db.adminUrl, (client) =>
      Promise.all([
        client.query<{ owner: string; relation: string }>(
          `SELECT c.relowner::regrole::text AS owner, n.nspname || '.' || c.relname AS relation
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relowner::regrole::text = ANY($1)`,
          [roleNames],
        ),
        client.query<{ member: string; granted: string }>(
          `SELECT m.member::regrole::text AS member, m.roleid::regrole::text AS granted
             FROM pg_auth_members m WHERE m.member::regrole::text = ANY($1)`,
          [roleNames],
        ),
        client.query<{ rolname: string }>(
          `SELECT rolname FROM pg_roles
            WHERE rolname = ANY($1) AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)`,
          [roleNames],
        ),
        client.query<{ nspname: string; owner: string }>(
          `SELECT nspname, nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname = ANY($1)`,
          [serviceRoles().map((r) => r.schema)],
        ),
      ]),
    );
    const [owned, memberships, elevated, schemaOwners] = facts;
    expect(owned.rows).toEqual([]);
    expect(memberships.rows).toEqual([]);
    expect(elevated.rows).toEqual([]);
    for (const row of schemaOwners.rows) expect(row.owner, row.nspname).toBe('atlas_migrator');
  });

  it('grants service roles no TRUNCATE, REFERENCES or TRIGGER on any table', async () => {
    const grants = await withClient(db.adminUrl, (client) =>
      client.query<{
        grantee: string;
        table_schema: string;
        table_name: string;
        privilege_type: string;
      }>(
        `SELECT grantee, table_schema, table_name, privilege_type
           FROM information_schema.role_table_grants
          WHERE grantee = ANY($1) AND privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')`,
        [allLogins().map((l) => l.role)],
      ),
    );
    expect(grants.rows).toEqual([]);
  });
});

// =========================================== table catalogue (T-ISO-01, T-ISO-07; G-4, AM-15)

/**
 * Every table in every service schema, and how it is isolated. A table that is not listed fails
 * the test, so a new table cannot arrive without a decision about its isolation.
 *
 *   tenant      rows belong to one tenant; RLS keyed on the declared tenant list or platform scope
 *   outbox      tenant contexts append their own rows only; everything else platform scope only
 *   directory   identity.user_account: visible through a membership in a declared tenant
 *   platform    platform data only: every command needs platform-wide scope
 *   reference   shared catalogue readable in every scope; writes limited by RLS or privileges
 *   context     the RLS context table: no privilege for any service login
 *   privileged  the platform-scope reason catalogue and access log (D-9): no privilege for any
 *               service login; written only by begin_platform_context
 *   history     migration history: no privilege for any service login
 *
 * Every service schema — including acs, fraud, compliance, challenge, cardholder and reporting,
 * which have no data tables yet (G-6) — carries the same foundation: context, privileged, history.
 */
type Isolation =
  | 'tenant'
  | 'outbox'
  | 'directory'
  | 'platform'
  | 'reference'
  | 'context'
  | 'privileged'
  | 'history';
const dataTables: Record<string, Isolation> = {
  'issuer.tenant': 'tenant',
  'issuer.tenant_configuration': 'tenant',
  'issuer.outbox': 'outbox',
  'identity.user_account': 'directory',
  'identity.tenant_role_assignment': 'tenant',
  'identity.user_invitation': 'tenant',
  'identity.platform_role_assignment': 'platform',
  'identity.idp_event_cursor': 'platform',
  'identity.outbox': 'outbox',
  'identity.role': 'reference',
  'identity.permission': 'reference',
  'audit.audit_record': 'tenant',
  'audit.outbox': 'outbox',
  'ops.dead_letter': 'tenant',
  'ops.dead_letter_replay': 'tenant',
  'ops.outbox': 'outbox',
  // Whether one person may replay (ADR-039): no service login has any privilege; migrator only.
  'ops.allowed_approval_mode': 'privileged',
  'ops.privileged_request': 'tenant',
  'ops.privileged_decision': 'tenant',
  'ops.approval_policy': 'privileged',
};
const foundationTables: Record<string, Isolation> = {
  tenant_context: 'context',
  platform_access_reason: 'privileged',
  platform_access_log: 'privileged',
  pgmigrations: 'history',
};
const foundationSchemas = [
  'acs',
  'audit',
  'cardholder',
  'challenge',
  'compliance',
  'fraud',
  'identity',
  'issuer',
  'ops',
  'reporting',
];
const catalogue: Record<string, Isolation> = {
  ...dataTables,
  ...Object.fromEntries(
    foundationSchemas.flatMap((schema) =>
      Object.entries(foundationTables).map(([table, isolation]) => [
        `${schema}.${table}`,
        isolation,
      ]),
    ),
  ),
};
const isolated = ['tenant', 'outbox', 'directory', 'platform'];

describe('isolation catalogue', () => {
  it('covers exactly the service schemas of the service catalogue (G-6)', () => {
    expect(allSchemas().sort()).toEqual(foundationSchemas);
  });

  it('lists every table in every service schema, and nothing that does not exist', async () => {
    const tables = await withClient(db.adminUrl, (client) =>
      client.query<{ name: string }>(
        `SELECT n.nspname || '.' || c.relname AS name
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname = ANY($1)
          ORDER BY 1`,
        [allSchemas()],
      ),
    );
    expect(tables.rows.map((r) => r.name)).toEqual(Object.keys(catalogue).sort());
  });

  it('has row-level security enabled, owned by the migrator, on every tenant, outbox, directory and platform table', async () => {
    const rows = await withClient(db.adminUrl, (client) =>
      client.query<{ name: string; rls: boolean; owner: string }>(
        `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS rls,
                c.relowner::regrole::text AS owner
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname || '.' || c.relname = ANY($1)`,
        [Object.keys(catalogue)],
      ),
    );
    expect(rows.rowCount).toBe(Object.keys(catalogue).length);
    for (const row of rows.rows) {
      const isolation = catalogue[row.name]!;
      if (isolated.includes(isolation))
        expect(row.rls, `${row.name} (${isolation}) has RLS`).toBe(true);
      expect(row.owner, `${row.name} owner`).toBe('atlas_migrator');
    }
  });

  it('gives no service login any privilege on context, privileged or history tables', async () => {
    const grants = await withClient(db.adminUrl, (client) =>
      client.query<{ grantee: string; name: string; privilege_type: string }>(
        `SELECT grantee, table_schema || '.' || table_name AS name, privilege_type
           FROM information_schema.role_table_grants
          WHERE grantee = ANY($1) AND table_schema || '.' || table_name = ANY($2)`,
        [
          allLogins().map((l) => l.role),
          Object.entries(catalogue)
            .filter(([, isolation]) => ['context', 'privileged', 'history'].includes(isolation))
            .map(([name]) => name),
        ],
      ),
    );
    expect(grants.rows).toEqual([]);
  });

  it('keys every policy on the database-held context, never on session settings, for every command', async () => {
    const policies = await withClient(db.adminUrl, (client) =>
      client.query<{
        name: string;
        policyname: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT schemaname || '.' || tablename AS name, policyname, cmd, qual, with_check
           FROM pg_policies WHERE schemaname = ANY($1)`,
        [allSchemas()],
      ),
    );
    const commands = new Map<string, Set<string>>();
    for (const policy of policies.rows) {
      const text = `${policy.qual ?? ''} ${policy.with_check ?? ''}`;
      expect(text, `${policy.name}.${policy.policyname}`).not.toMatch(/current_setting/);
      const isolation = catalogue[policy.name];
      if (isolation && isolation !== 'reference')
        expect(text, `${policy.name}.${policy.policyname}`).toMatch(/tenant_context_(all|ids)\(\)/);
      const set = commands.get(policy.name) ?? new Set<string>();
      set.add(policy.cmd);
      commands.set(policy.name, set);
    }
    for (const [name, isolation] of Object.entries(catalogue)) {
      if (!isolated.includes(isolation)) continue;
      const covered = commands.get(name) ?? new Set();
      const all = covered.has('ALL');
      const required =
        name === 'audit.audit_record'
          ? ['SELECT', 'INSERT']
          : ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
      for (const cmd of required)
        expect(all || covered.has(cmd), `${name} has a ${cmd} policy`).toBe(true);
    }
  });

  it('has no SECURITY DEFINER function beyond the reviewed list, each pinned and private (T-ISO-07)', async () => {
    // Each runs with the owner's rights, bypassing RLS: begin_tenant_context, begin_platform_context
    // and the two accessors touch only the caller's own context row (and the access log);
    // user_directory_lookup returns one id for one exact email and needs a declared context;
    // the two issuer_administrator_* trigger functions count an issuer's administrators at commit and
    // cannot be called directly (F-08);
    // the ops dead-letter functions are bound by forced RLS although they run as the owner (ADR-039);
    // append_platform_denial appends one tenantless access-denied event of its own service.
    const reviewed = [
      'begin_platform_context',
      'begin_tenant_context',
      'tenant_context_all',
      'tenant_context_ids',
    ];
    const definers = await withClient(db.adminUrl, (client) =>
      client.query<{
        name: string;
        owner: string;
        config: string[] | null;
        public_execute: boolean;
      }>(
        `SELECT n.nspname || '.' || p.proname AS name, p.proowner::regrole::text AS owner,
                p.proconfig AS config,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND n.nspname = ANY($1) ORDER BY 1`,
        [allSchemas()],
      ),
    );
    expect(definers.rows.map((r) => r.name)).toEqual(
      [
        ...foundationSchemas.flatMap((schema) => reviewed.map((name) => `${schema}.${name}`)),
        'identity.issuer_administrator_assignment_removed',
        'identity.issuer_administrator_deactivated',
        'identity.user_directory_lookup',
        'issuer.append_platform_denial',
        'identity.append_platform_denial',
        'audit.append_platform_denial',
        'ops.dead_letter_summary',
        'ops.finish_dead_letter_replay',
        'ops.ingest_dead_letter',
        'ops.list_dead_letters',
        'ops.request_dead_letter_replay',
        'ops.apply_custody_retention',
        'ops.cancel_privileged_request',
        'ops.create_privileged_request',
        'ops.decide_privileged_request',
        'ops.due_privileged_requests',
        'ops.execute_discard_request',
        'ops.execute_replay_request',
        'ops.expire_privileged_request',
        'ops.list_privileged_requests',
      ].sort(),
    );
    for (const fn of definers.rows) {
      // A pinned search_path: a caller cannot redirect an unqualified name to its own object.
      expect(fn.config, `${fn.name} search_path`).toEqual(['search_path=pg_catalog, pg_temp']);
      // The custody functions belong to a NOLOGIN role with privileges in ops only (ADR-039), so a
      // flaw in one cannot reach another schema; everything else to the migrator.
      const custody = [
        'ops.dead_letter_summary',
        'ops.finish_dead_letter_replay',
        'ops.ingest_dead_letter',
        'ops.list_dead_letters',
        'ops.request_dead_letter_replay',
        'ops.apply_custody_retention',
        'ops.cancel_privileged_request',
        'ops.create_privileged_request',
        'ops.decide_privileged_request',
        'ops.due_privileged_requests',
        'ops.execute_discard_request',
        'ops.execute_replay_request',
        'ops.expire_privileged_request',
        'ops.list_privileged_requests',
      ];
      expect(fn.owner, `${fn.name} owner`).toBe(
        custody.includes(fn.name) ? 'atlas_ops_definer' : 'atlas_migrator',
      );
      expect(fn.public_execute, `${fn.name} not executable by PUBLIC`).toBe(false);
    }
  });

  it('gives every service schema the same context functions, out of reach of other services (G-6)', async () => {
    const functions = await withClient(db.adminUrl, (client) =>
      client.query<{ schema: string; name: string; definition: string }>(
        `SELECT n.nspname AS schema, p.proname AS name, pg_get_functiondef(p.oid) AS definition
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = ANY($1)
            AND p.proname IN ('begin_tenant_context', 'begin_platform_context', 'tenant_context_all',
                              'tenant_context_ids', 'platform_access_log_guard')`,
        [allSchemas()],
      ),
    );
    // One implementation, copied per schema: identical once the schema name is normalised.
    const normalised = new Map<string, Set<string>>();
    for (const fn of functions.rows) {
      const text = fn.definition
        .replaceAll(new RegExp(`\\b${fn.schema}\\.`, 'g'), 'S.')
        .replaceAll(`schema=${fn.schema} `, 'schema=S ');
      normalised.set(fn.name, (normalised.get(fn.name) ?? new Set()).add(text));
    }
    expect([...normalised.keys()].sort()).toEqual([
      'begin_platform_context',
      'begin_tenant_context',
      'platform_access_log_guard',
      'tenant_context_all',
      'tenant_context_ids',
    ]);
    for (const [name, variants] of normalised) expect(variants.size, name).toBe(1);
    expect(functions.rowCount).toBe(foundationSchemas.length * 5);
    // Only the owning service's logins may use a schema's context functions, and only its
    // platform login (if it has one) may declare platform-wide scope.
    const executable = await withClient(db.adminUrl, (client) =>
      client.query<{ role: string; schema: string; name: string }>(
        `SELECT r.rolname AS role, n.nspname AS schema, p.proname AS name
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           CROSS JOIN pg_roles r
          WHERE n.nspname = ANY($1) AND r.rolname = ANY($2)
            AND p.proname IN ('begin_tenant_context', 'begin_platform_context')
            AND has_function_privilege(r.oid, p.oid, 'EXECUTE')`,
        [allSchemas(), allLogins().map((l) => l.role)],
      ),
    );
    const expected = allLogins().flatMap(({ role, schema, platform }) => [
      { role, schema, name: 'begin_tenant_context' },
      ...(platform ? [{ role, schema, name: 'begin_platform_context' }] : []),
    ]);
    const key = (r: { role: string; schema: string; name: string }) =>
      `${r.role} ${r.schema}.${r.name}`;
    expect(executable.rows.map(key).sort()).toEqual(expected.map(key).sort());
  });
});

// ======================================= platform-wide scope as a separate capability (D-9)

describe('platform-wide scope is a separate, catalogued, audited capability (D-9)', () => {
  const logRows = (schema: string, correlationId: string) =>
    withClient(db.migratorUrl, (client) =>
      client.query<{
        database_role: string;
        reason: string;
        correlation_id: string;
        actor: string | null;
        tenant_id: string | null;
        declarations: string;
        bucket: Date | null;
        application_name: string;
      }>(
        `SELECT database_role, reason, correlation_id, actor, tenant_id, declarations::text,
                bucket, application_name
           FROM ${schema}.platform_access_log WHERE correlation_id = $1`,
        [correlationId],
      ),
    );

  it('cannot be declared by any ordinary service login, in any schema, by any means', async () => {
    for (const { role, schema, url } of allLogins().filter((l) => !l.platform)) {
      await withClient(url, async (client) => {
        await client.query('BEGIN');
        await expect(
          client.query(`SELECT ${schema}.begin_tenant_context('all', '{}')`),
          `${role}: begin_tenant_context('all')`,
        ).rejects.toThrow(/only through begin_platform_context/);
        await client.query('ROLLBACK');
        await expect(
          client.query(`SELECT ${schema}.begin_platform_context('outbox.relay', 'forged')`),
          `${role}: begin_platform_context`,
        ).rejects.toThrow(/permission denied/);
        // A custom setting that "looks like" platform scope grants nothing.
        await client.query('BEGIN');
        await client.query("SELECT set_config('atlas.scope', 'all', true)");
        await client.query("SET LOCAL application_name = 'outbox-relay#platform'");
        const all = await client.query<{ all: boolean }>(
          `SELECT ${schema}.tenant_context_all() AS all`,
        );
        expect(all.rows[0]!.all, role).toBe(false);
        await client.query('ROLLBACK');
      });
    }
  });

  it('cannot be declared by a platform login in another service’s schema', async () => {
    for (const { role, schema, url } of allLogins().filter((l) => l.platform)) {
      for (const other of allSchemas().filter((s) => s !== schema)) {
        await withClient(url, async (client) => {
          await expect(
            client.query(`SELECT ${other}.begin_platform_context('outbox.relay', 'x-schema')`),
            `${role} → ${other}`,
          ).rejects.toThrow(/permission denied/);
        });
      }
    }
  });

  it('needs a catalogued reason and well-formed identifiers', async () => {
    await asPlatform('issuer', async (client) => {
      for (const [args, message] of [
        [['issuer.everything', 'corr-1', null], /catalogued reason/],
        [['principal.resolve', 'corr-1', null], /catalogued reason/], // identity's, not issuer's
        [['outbox.relay', '', null], /correlation id/],
        [['outbox.relay', "x' OR true --", null], /correlation id/],
        [['outbox.relay', 'corr-1', 'a b@c'], /actor must be an identifier/],
      ] as const) {
        await client.query('BEGIN');
        await expect(
          client.query('SELECT issuer.begin_platform_context($1, $2, $3)', [...args]),
          JSON.stringify(args),
        ).rejects.toThrow(message);
        await client.query('ROLLBACK');
      }
    });
    // A schema with no catalogued reason (G-6 foundation) refuses platform scope altogether.
    await withClient(db.migratorUrl, async (client) => {
      for (const schema of ['acs', 'fraud', 'compliance', 'challenge', 'cardholder', 'reporting']) {
        const reasons = await client.query(`SELECT 1 FROM ${schema}.platform_access_reason`);
        expect(reasons.rowCount, schema).toBe(0);
        await client.query('BEGIN');
        await expect(
          client.query(`SELECT ${schema}.begin_platform_context('outbox.relay', 'corr')`),
        ).rejects.toThrow(/catalogued reason/);
        await client.query('ROLLBACK');
      }
    });
  });

  it('records each committed operation with login, reason, correlation, actor and tenant — and nothing for a rollback', async () => {
    const committed = `audit-commit-${randomUUID()}`;
    const rolledBack = `audit-rollback-${randomUUID()}`;
    await asPlatform('issuer', async (client) => {
      for (const [correlation, end] of [
        [committed, 'COMMIT'],
        [rolledBack, 'ROLLBACK'],
      ] as const) {
        await client.query('BEGIN');
        await client.query(`SELECT issuer.begin_platform_context($1, $2, $3, $4)`, [
          'issuer.platform-read',
          correlation,
          users.platform,
          TENANT_B,
        ]);
        await client.query(end);
      }
    });
    const rows = await logRows('issuer', committed);
    expect(rows.rows).toEqual([
      {
        database_role: 'atlas_issuer_service_platform',
        reason: 'issuer.platform-read',
        correlation_id: committed,
        actor: users.platform,
        tenant_id: TENANT_B,
        declarations: '1',
        bucket: null,
        application_name: '',
      },
    ]);
    expect((await logRows('issuer', rolledBack)).rowCount).toBe(0);
  });

  it('aggregates routine reasons per hour, login, backend and reason', async () => {
    const tag = `routine-${randomUUID()}`;
    const before = await withClient(db.migratorUrl, (client) =>
      client.query<{ n: string }>(
        `SELECT coalesce(sum(declarations), 0)::text AS n FROM identity.platform_access_log
          WHERE reason = 'outbox.relay' AND database_role = 'atlas_identity_service_platform'`,
      ),
    );
    await asIdentityPlatform(async (client) => {
      for (let i = 0; i < 3; i += 1) {
        await client.query('BEGIN');
        await client.query(`SELECT identity.begin_platform_context('outbox.relay', $1)`, [
          `${tag}-${i}`,
        ]);
        await client.query('COMMIT');
      }
    });
    const after = await withClient(db.migratorUrl, (client) =>
      client.query<{ n: string; last: string }>(
        `SELECT coalesce(sum(declarations), 0)::text AS n,
                max(correlation_id) FILTER (WHERE correlation_id LIKE $1) AS last
           FROM identity.platform_access_log
          WHERE reason = 'outbox.relay' AND database_role = 'atlas_identity_service_platform'`,
        [`${tag}-%`],
      ),
    );
    expect(Number(after.rows[0]!.n) - Number(before.rows[0]!.n)).toBe(3);
    expect(after.rows[0]!.last).toBe(`${tag}-2`);
    const bucketed = await logRows('identity', `${tag}-2`);
    expect(bucketed.rows[0]!.bucket).not.toBeNull();
  });

  it('keeps the access log out of reach of the services and append-only for its owner', async () => {
    for (const { role, schema, url } of allLogins()) {
      await withClient(url, async (client) => {
        for (const statement of [
          `SELECT * FROM ${schema}.platform_access_log`,
          `DELETE FROM ${schema}.platform_access_log`,
          `UPDATE ${schema}.platform_access_log SET reason = reason`,
          `INSERT INTO ${schema}.platform_access_reason VALUES ('x.y', false, 'a reason long enough here')`,
          `UPDATE ${schema}.platform_access_reason SET routine = true`,
        ]) {
          await expect(client.query(statement), `${role}: ${statement}`).rejects.toThrow(
            /permission denied/,
          );
        }
      });
    }
    // Even the owner cannot rewrite, delete (within 400 days) or truncate it, in any schema. Each
    // schema gets one row of its own first (row triggers do not fire on an empty table), inside
    // a transaction that is rolled back.
    await withClient(db.migratorUrl, async (client) => {
      for (const schema of allSchemas()) {
        const log = `${schema}.platform_access_log`;
        await client.query('BEGIN');
        try {
          await client.query(
            `INSERT INTO ${schema}.platform_access_reason VALUES ('test.guard', false, 'Guard test row, rolled back')
             ON CONFLICT DO NOTHING`,
          );
          await client.query(
            `INSERT INTO ${log} (first_at, last_at, database_role, application_name, backend_pid,
                                 transaction_id, reason, correlation_id)
             VALUES (now(), now(), 'x', 'x', 1, pg_current_xact_id(), 'test.guard', 'c')`,
          );
          for (const [statement, refusal] of [
            [`UPDATE ${log} SET actor = 'someone-else'`, /cannot be changed/],
            [`DELETE FROM ${log}`, /kept for 400 days/],
            [`TRUNCATE ${log}`, /cannot be truncated/],
          ] as const) {
            await client.query('SAVEPOINT attempt');
            await expect(client.query(statement), `${schema}: ${statement}`).rejects.toThrow(
              refusal,
            );
            await client.query('ROLLBACK TO SAVEPOINT attempt');
          }
        } finally {
          await client.query('ROLLBACK');
        }
      }
    });
  });

  it('holds exactly the reviewed reasons in every schema, and none in a schema without platform scope', async () => {
    // The same catalogue as platform-scope.test.ts and the privileged-access register; a reason
    // added to a database outside a reviewed migration fails here.
    const expected: Record<string, [string, boolean][]> = {
      issuer: [
        ['denial.platform-chain', true],
        ['issuer.platform-read', false],
        ['offboarding.due-scan', true],
        ['outbox.relay', true],
      ],
      identity: [
        ['denial.platform-chain', true],
        ['identity.account-status', false],
        ['identity.platform-administration', false],
        ['idp.event-sync', true],
        ['invitation.due-scan', true],
        ['outbox.relay', true],
        ['principal.resolve', true],
      ],
      audit: [
        ['audit.append', true],
        ['audit.platform-read', false],
        ['denial.platform-chain', true],
        ['outbox.relay', true],
      ],
      ops: [
        ['dead-letter.ingest', true],
        ['dead-letter.platform-read', false],
        ['dead-letter.platform-replay', false],
        ['dead-letter.platform-request', false],
        ['dead-letter.request-sweep', true],
        ['dead-letter.retention', true],
        ['denial.platform-chain', true],
        ['outbox.relay', true],
      ],
    };
    await withClient(db.adminUrl, async (client) => {
      for (const schema of allSchemas()) {
        const rows = await client.query<{ reason: string; routine: boolean }>(
          `SELECT reason, routine FROM ${schema}.platform_access_reason ORDER BY reason`,
        );
        expect(
          rows.rows.map((row) => [row.reason, row.routine]),
          schema,
        ).toEqual(expected[schema] ?? []);
      }
    });
  });

  describe.each([
    { schema: 'issuer', table: 'issuer.tenant', column: 'slug' },
    { schema: 'identity', table: 'identity.user_account', column: 'email' },
    { schema: 'audit', table: 'audit.audit_record', column: 'action' },
  ] as const)(
    'a compromised $schema-service request process (ADR-042)',
    ({ schema, table, column }) => {
      const service = `${schema}-service`;
      const login = `atlas_${schema}_service`;
      // The process holds one database login, atlas_<schema>_service. These tests act as an attacker
      // with that login and full control of the SQL it sends.
      const platformPassword = () => new URL(db.platformRoleUrl(service)).password;
      const denial = (
        overrides: Record<string, unknown> = {},
        data: Record<string, unknown> = {},
      ) => {
        const id = randomUUID();
        return {
          id,
          specversion: '1.0',
          type: 'atlas.platform.activity-recorded.v1',
          source: `urn:atlas:service:${service}`,
          time: new Date().toISOString(),
          correlationid: `denial-${id}`,
          data: { action: 'access.denied', outcome: 'denied', ...data },
          ...overrides,
        };
      };
      const append = (client: pg.Client, event: { id: string }) =>
        client.query(`SELECT ${schema}.append_platform_denial($1, $2::jsonb, NULL)`, [
          event.id,
          JSON.stringify(event),
        ]);

      it('cannot read or derive the platform login’s password from the database', async () => {
        await as(schema, async (client) => {
          await expect(client.query('SELECT rolpassword FROM pg_authid')).rejects.toThrow(
            /permission denied/,
          );
          await expect(client.query('SELECT passwd FROM pg_shadow')).rejects.toThrow(
            /permission denied/,
          );
          // Nothing readable holds it: settings, other sessions' queries, role configuration.
          for (const statement of [
            'SELECT setting::text AS v FROM pg_settings',
            'SELECT query AS v FROM pg_stat_activity',
            'SELECT rolconfig::text AS v FROM pg_roles',
            'SELECT passwd AS v FROM pg_user',
          ]) {
            const rows = await client.query<{ v: string | null }>(statement);
            expect(
              rows.rows.some((row) => row.v?.includes(platformPassword())),
              statement,
            ).toBe(false);
          }
        });
      });

      it('cannot change the platform login, or make the server act or read files for it', async () => {
        await as(schema, async (client) => {
          for (const statement of [
            `ALTER ROLE ${login}_platform PASSWORD 'known-to-attacker'`,
            `GRANT ${login}_platform TO ${login}`,
            "CREATE ROLE helper LOGIN PASSWORD 'x'",
            'CREATE EXTENSION dblink',
            'CREATE EXTENSION postgres_fdw',
            `ALTER FUNCTION ${schema}.begin_platform_context(text, text, text, uuid) OWNER TO ${login}`,
            `GRANT EXECUTE ON FUNCTION ${schema}.begin_platform_context(text, text, text, uuid) TO ${login}`,
            "SELECT pg_read_file('/proc/self/environ')",
            "COPY (SELECT 1) TO PROGRAM 'id'",
            `COPY ${table} (${column}) FROM '/etc/passwd'`,
          ]) {
            await expect(client.query(statement), statement).rejects.toThrow(
              /permission denied|must be owner/,
            );
          }
        });
        // The platform login still works with its own password, and the ordinary login's fails for it.
        await asPlatform(schema, (client) => client.query('SELECT 1'));
        const guess = new URL(db.platformRoleUrl(service));
        guess.password = new URL(db.roleUrl(service)).password;
        await expect(
          withClient(guess.toString(), (client) => client.query('SELECT 1')),
        ).rejects.toThrow(/password authentication failed/);
      });

      it('can append an access-denied event without an issuer, which is logged, and reads nothing back', async () => {
        const event = denial();
        await as(schema, async (client) => {
          const result = await append(client, event);
          expect(result.rows).toEqual([{ append_platform_denial: '' }]);
          // The audit login may not even ask; the others see no row.
          if (schema === 'audit')
            await expect(client.query('SELECT 1 FROM audit.outbox')).rejects.toThrow(
              /permission denied/,
            );
          else expect((await client.query(`SELECT 1 FROM ${schema}.outbox`)).rowCount).toBe(0);
          const all = await client.query<{ all: boolean }>(
            `SELECT ${schema}.tenant_context_all() AS all`,
          );
          expect(all.rows[0]!.all).toBe(false);
        });
        const stored = await withClient(db.migratorUrl, (client) =>
          client.query(`SELECT tenant_id FROM ${schema}.outbox WHERE id = $1`, [event.id]),
        );
        expect(stored.rows).toEqual([{ tenant_id: null }]);
        expect((await logRows(schema, event.correlationid)).rows[0]).toMatchObject({
          database_role: login,
          reason: 'denial.platform-chain',
        });
      });

      it('cannot use that function for any other event, issuer or service', async () => {
        const refused: [string, { id: string }][] = [
          ['a success', denial({}, { action: 'issuer.created', outcome: 'success' })],
          ['a denial reported as success', denial({}, { outcome: 'success' })],
          ['an event of an issuer', denial({ tenantid: TENANT_B })],
          ['an issuer inside the data', denial({}, { tenantId: TENANT_B })],
          ['another event type', denial({ type: 'atlas.issuer.created.v1' })],
          ['another service as source', denial({ source: 'urn:atlas:service:reporting-service' })],
          ['no correlation id', denial({ correlationid: undefined })],
          ['a huge event', denial({}, { note: 'x'.repeat(20_000) })],
        ];
        await as(schema, async (client) => {
          for (const [what, event] of refused)
            await expect(append(client, event), what).rejects.toThrow(
              /only an access-denied event/,
            );
          // The envelope must carry the id it is stored under.
          await expect(append(client, { ...denial(), id: randomUUID() })).resolves.toBeDefined();
          await expect(
            client.query(`SELECT ${schema}.append_platform_denial($1, $2::jsonb, NULL)`, [
              randomUUID(),
              JSON.stringify(denial()),
            ]),
          ).rejects.toThrow(/only an access-denied event/);
        });
        // No other service's login can reach it.
        for (const { role, schema: other, url } of allLogins().filter((l) => l.schema !== schema))
          await withClient(url, async (client) => {
            await expect(append(client, denial()), `${role} (${other})`).rejects.toThrow(
              /permission denied/,
            );
          });
      });
    },
  );

  it('never leaks a platform context to the next transaction on a pooled connection', async () => {
    const connector = createPostgresConnector({
      url: db.roleUrl('issuer-service'),
      platformUrl: db.platformRoleUrl('issuer-service'),
      applicationName: 'it-d9-pool',
      logger,
      maxConnections: 1,
      tenantContextSchema: 'issuer',
    });
    await withClient(db.migratorUrl, (client) =>
      client.query(
        `INSERT INTO issuer.tenant (id, slug, display_name, internal_reference) VALUES
           ($1, $3, 'Pool A', upper($3)), ($2, $4, 'Pool B', upper($4)) ON CONFLICT DO NOTHING`,
        [TENANT_A, TENANT_B, `pool-a-${TENANT_A.slice(0, 8)}`, `pool-b-${TENANT_B.slice(0, 8)}`],
      ),
    );
    try {
      // inScope refuses platform scope outright, whatever the caller passes.
      await expect(inScope(connector.pool, { kind: 'all' }, async () => 1)).rejects.toThrow(
        /tenant scope only/,
      );
      for (const outcome of ['commit', 'error'] as const) {
        let seen = 0;
        const run = inPlatformScope(connector.pool, platformFor('issuer'), async (client) => {
          seen = (await client.query('SELECT id FROM issuer.tenant')).rowCount ?? 0;
          if (outcome === 'error') throw new Error('boom');
        });
        if (outcome === 'error') await expect(run).rejects.toThrow('boom');
        else await run;
        expect(seen, outcome).toBeGreaterThan(0);
        // The platform pool's single connection, reused with no declaration, sees nothing; a
        // tenant transaction on it sees only its tenant.
        const platformPool = (await import('@atlas/service-kit')).platformPoolFor(connector.pool);
        expect((await platformPool.query('SELECT id FROM issuer.tenant')).rowCount, outcome).toBe(
          0,
        );
        const tenantOnly = await inScope(
          platformPool,
          { kind: 'tenant', tenantIds: [TENANT_A] },
          (client) => client.query<{ id: string }>('SELECT id FROM issuer.tenant'),
        );
        expect(ids(tenantOnly.rows), outcome).toEqual([TENANT_A]);
      }
    } finally {
      await connector.close();
    }
  });
});
