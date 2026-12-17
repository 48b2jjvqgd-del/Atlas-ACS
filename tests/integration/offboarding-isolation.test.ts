import { randomUUID } from 'node:crypto';
import { createLogger } from '@atlas/observability';
import { completeDueOffboardings } from '@atlas/issuer-platform-service/service';
import {
  createAuditWriter,
  createPostgresConnector,
  inPlatformScope,
  inScope,
  tenantScope,
  type PostgresConnector,
} from '@atlas/service-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as repo from '../../services/issuer-service/src/repository.js';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';

/**
 * ADR-041 under F-02: completing an offboarding is per issuer. Only the scan for due issuer ids is
 * cross-tenant (platform login, reason `offboarding.due-scan`); each completion and its audit
 * event run in that issuer's own tenant scope. These tests attack that: concurrent cycles, retries,
 * a cancellation racing the job, a failure part-way through a cycle, an attempt to complete
 * another issuer from a tenant scope, and users shared between issuers.
 */
let db: TestDatabase;
let connector: PostgresConnector;
const logger = createLogger({
  service: 'integration',
  version: '0',
  environment: 'test',
  level: 'silent',
});
const audit = createAuditWriter({ service: 'issuer-service', schema: 'issuer' });

type Seed = 'due' | 'pending' | 'active';
async function seedTenant(state: Seed, before: 'active' | 'suspended' = 'active'): Promise<string> {
  const id = randomUUID();
  const ref = `OFF-${id.slice(0, 8).toUpperCase()}`;
  await withClient(db.migratorUrl, (client) =>
    client.query(
      `INSERT INTO issuer.tenant
         (id, slug, display_name, internal_reference, status, offboard_at, status_before_offboarding)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        ref.toLowerCase(),
        `Offboarding ${ref}`,
        ref,
        state === 'active' ? 'active' : 'offboarding',
        state === 'due'
          ? new Date(Date.now() - 60_000)
          : state === 'pending'
            ? new Date(Date.now() + 86_400_000)
            : null,
        state === 'active' ? null : before,
      ],
    ),
  );
  return id;
}

const statusOf = async (ids: string[]) =>
  withClient(db.adminUrl, async (client) => {
    const result = await client.query<{ id: string; status: string }>(
      'SELECT id, status FROM issuer.tenant WHERE id = ANY($1)',
      [ids],
    );
    return Object.fromEntries(result.rows.map((row) => [row.id, row.status]));
  });

/** issuer.offboarded audit events per tenant, as stored in the outbox (read as superuser). */
const offboardedEvents = async (ids: string[]) =>
  withClient(db.adminUrl, async (client) => {
    const result = await client.query<{
      tenant_id: string | null;
      envelope_tenant: string | null;
      correlation: string | null;
    }>(
      `SELECT tenant_id, envelope->>'tenantid' AS envelope_tenant,
              envelope->>'correlationid' AS correlation
         FROM issuer.outbox
        WHERE envelope->'data'->>'action' = 'issuer.offboarded'
          AND envelope->>'tenantid' = ANY($1)`,
      [ids],
    );
    return result.rows;
  });

const mine = (ids: string[], list: string[]) => list.filter((id) => ids.includes(id)).sort();

beforeAll(async () => {
  db = await createTestDatabase('offboard');
  connector = createPostgresConnector({
    url: db.roleUrl('issuer-service'),
    platformUrl: db.platformRoleUrl('issuer-service'),
    applicationName: 'it-offboarding',
    logger,
    maxConnections: 10,
    tenantContextSchema: 'issuer',
  });
}, 120_000);

afterAll(async () => {
  await connector?.close();
  await db?.drop();
});

describe('offboarding completion is per issuer (ADR-041, F-02)', () => {
  it('completes each due issuer in its own scope with its own audit event, and nothing else', async () => {
    const dueActive = await seedTenant('due', 'active');
    const dueSuspended = await seedTenant('due', 'suspended');
    const pending = await seedTenant('pending');
    const active = await seedTenant('active');
    const ids = [dueActive, dueSuspended, pending, active];

    const result = await completeDueOffboardings({ pool: connector.pool, logger });
    expect(mine(ids, result.completed)).toEqual([dueActive, dueSuspended].sort());
    expect(mine(ids, result.failed)).toEqual([]);
    expect(await statusOf(ids)).toEqual({
      [dueActive]: 'offboarded',
      [dueSuspended]: 'offboarded',
      [pending]: 'offboarding',
      [active]: 'active',
    });
    const events = await offboardedEvents(ids);
    expect(events.map((e) => e.tenant_id).sort()).toEqual([dueActive, dueSuspended].sort());
    // Each event keeps its issuer's identity: the outbox column and the envelope agree, and the
    // cycle's correlation id ties the events of one run together.
    for (const event of events) {
      expect(event.envelope_tenant).toBe(event.tenant_id);
      expect(event.correlation).toBe(result.cycle);
    }
  });

  it('is idempotent: a retried cycle completes and audits nothing twice', async () => {
    const due = await seedTenant('due');
    const first = await completeDueOffboardings({ pool: connector.pool, logger });
    const second = await completeDueOffboardings({ pool: connector.pool, logger });
    expect(mine([due], first.completed)).toEqual([due]);
    expect(mine([due], second.completed)).toEqual([]);
    expect(await offboardedEvents([due])).toHaveLength(1);
  });

  it('completes each issuer exactly once when several instances run at the same time', async () => {
    const ids = await Promise.all(Array.from({ length: 12 }, () => seedTenant('due')));
    const cycles = await Promise.all(
      Array.from({ length: 4 }, () => completeDueOffboardings({ pool: connector.pool, logger })),
    );
    const completed = cycles.flatMap((cycle) => mine(ids, cycle.completed));
    expect(completed.sort()).toEqual([...ids].sort());
    expect(cycles.flatMap((cycle) => mine(ids, cycle.failed))).toEqual([]);
    const events = await offboardedEvents(ids);
    expect(events).toHaveLength(ids.length);
    expect(new Set(events.map((e) => e.tenant_id)).size).toBe(ids.length);
  });

  it('loses a race with a cancellation: the issuer is restored, not completed, and nothing is audited', async () => {
    const due = await seedTenant('due');
    // The scan has seen the issuer as due …
    const scanned = await inPlatformScope(
      connector.pool,
      { reason: 'offboarding.due-scan', correlationId: `race-${due}` },
      (client) => repo.dueOffboardings(client, 1000),
    );
    expect(scanned).toContain(due);
    // … then the issuer's administrator cancels before the completion runs.
    await inScope(connector.pool, tenantScope(due), (client) =>
      repo.cancelOffboarding(client, due),
    );
    const late = await inScope(connector.pool, tenantScope(due), (client) =>
      repo.completeOffboarding(client, due),
    );
    expect(late).toBeUndefined();
    expect(await statusOf([due])).toEqual({ [due]: 'active' });
    expect(await offboardedEvents([due])).toEqual([]);
  });

  it('skips an issuer that is locked by another transaction and completes it on the next cycle', async () => {
    const due = await seedTenant('due');
    const holder = await import('pg').then(({ default: pg }) => new pg.Client(db.adminUrl));
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM issuer.tenant WHERE id = $1 FOR UPDATE', [due]);
      const blocked = await completeDueOffboardings({ pool: connector.pool, logger });
      expect(mine([due], blocked.completed)).toEqual([]);
      expect(mine([due], blocked.failed)).toEqual([]);
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }
    const next = await completeDueOffboardings({ pool: connector.pool, logger });
    expect(mine([due], next.completed)).toEqual([due]);
    expect(await offboardedEvents([due])).toHaveLength(1);
  });

  it('isolates a failure to its issuer: the others complete, the failed one rolls back whole and is retried', async () => {
    const failing = await seedTenant('due');
    const healthy = await seedTenant('due');
    const failingWriter = {
      record: async (...args: Parameters<typeof audit.record>) => {
        if (args[2].tenantId === failing) throw new Error('simulated audit failure');
        return audit.record(...args);
      },
    };
    const first = await completeDueOffboardings({
      pool: connector.pool,
      logger,
      auditWriter: failingWriter,
    });
    expect(mine([failing, healthy], first.completed)).toEqual([healthy]);
    expect(mine([failing, healthy], first.failed)).toEqual([failing]);
    // The status change and its audit event commit together or not at all.
    expect(await statusOf([failing, healthy])).toEqual({
      [failing]: 'offboarding',
      [healthy]: 'offboarded',
    });
    expect((await offboardedEvents([failing, healthy])).map((e) => e.tenant_id)).toEqual([healthy]);

    const retry = await completeDueOffboardings({ pool: connector.pool, logger });
    expect(mine([failing, healthy], retry.completed)).toEqual([failing]);
    expect(await offboardedEvents([failing])).toHaveLength(1);
  });

  it('cannot complete, or even see, another issuer from a tenant scope', async () => {
    const own = await seedTenant('due');
    const other = await seedTenant('due');
    const fromOwn = await inScope(connector.pool, tenantScope(own), async (client) => ({
      due: await repo.dueOffboardings(client, 1000),
      completedOther: await repo.completeOffboarding(client, other),
    }));
    expect(fromOwn.due).toEqual([own]);
    expect(fromOwn.completedOther).toBeUndefined();
    expect(await statusOf([own, other])).toEqual({ [own]: 'offboarding', [other]: 'offboarding' });
    // The ordinary login cannot widen its scope to find due issuers platform-wide.
    await expect(
      inScope(connector.pool, { kind: 'all' }, (client) => repo.dueOffboardings(client, 10)),
    ).rejects.toThrow(/tenant scope only/);
    await withClient(db.roleUrl('issuer-service'), async (client) => {
      await client.query('BEGIN');
      await expect(
        client.query("SELECT issuer.begin_platform_context('offboarding.due-scan', 'x')"),
      ).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK');
    });
    // Clean up so later cycles in this file do not complete these two.
    await completeDueOffboardings({ pool: connector.pool, logger });
  });

  it('leaves users and memberships alone, including users shared with other issuers', async () => {
    const leaving = await seedTenant('due');
    const staying = await seedTenant('active');
    const shared = randomUUID();
    const onlyLeaving = randomUUID();
    await withClient(db.migratorUrl, async (client) => {
      for (const [id, name] of [
        [shared, 'shared'],
        [onlyLeaving, 'only-leaving'],
      ] as const)
        await client.query(
          `INSERT INTO identity.user_account (id, idp_subject, email, display_name, status)
           VALUES ($1, $2, $3, $4, 'active')`,
          [id, `idp-${id}`, `${name}.${id.slice(0, 8)}@offboarding.test`, name],
        );
      await client.query(
        `INSERT INTO identity.tenant_role_assignment (user_id, tenant_id, role_key, granted_by) VALUES
           ($1, $3, 'reporting-user', 'test'), ($1, $4, 'fraud-analyst', 'test'),
           ($2, $3, 'reporting-user', 'test')`,
        [shared, onlyLeaving, leaving, staying],
      );
    });
    const snapshot = () =>
      withClient(db.adminUrl, async (client) => ({
        users: (
          await client.query(
            'SELECT id, status FROM identity.user_account WHERE id = ANY($1) ORDER BY id',
            [[shared, onlyLeaving]],
          )
        ).rows,
        memberships: (
          await client.query(
            `SELECT user_id, tenant_id, role_key FROM identity.tenant_role_assignment
              WHERE user_id = ANY($1) ORDER BY user_id, tenant_id`,
            [[shared, onlyLeaving]],
          )
        ).rows,
      }));
    const before = await snapshot();
    const result = await completeDueOffboardings({ pool: connector.pool, logger });
    expect(mine([leaving], result.completed)).toEqual([leaving]);
    // Offboarding changes the issuer's status only; the shared user keeps both memberships and
    // the other issuer is untouched (deprovisioning is a separate, per-issuer identity concern).
    expect(await snapshot()).toEqual(before);
    expect(await statusOf([staying])).toEqual({ [staying]: 'active' });
    // issuer-service cannot reach identity data at all, on either login.
    for (const url of [db.roleUrl('issuer-service'), db.platformRoleUrl('issuer-service')])
      await withClient(url, async (client) => {
        await expect(client.query('SELECT 1 FROM identity.user_account LIMIT 1')).rejects.toThrow(
          /permission denied/,
        );
      });
  });

  it('records the cross-tenant scan in the platform access log, without personal data', async () => {
    await seedTenant('due');
    await completeDueOffboardings({ pool: connector.pool, logger });
    const rows = await withClient(db.adminUrl, (client) =>
      client.query<{ database_role: string; reason: string; actor: string | null }>(
        `SELECT database_role, reason, actor FROM issuer.platform_access_log
          WHERE reason = 'offboarding.due-scan'`,
      ),
    );
    expect(rows.rowCount).toBeGreaterThan(0);
    for (const row of rows.rows) {
      expect(row.database_role).toBe('atlas_issuer_service_platform');
      expect(row.actor).toBe('issuer-service');
    }
  });
});
