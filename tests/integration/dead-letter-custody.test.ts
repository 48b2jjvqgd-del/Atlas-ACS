import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { definition as auditPlatformService } from '@atlas/audit-platform-service/service';
import {
  activityRecordedV1,
  type DeadLetter,
  type DeadLetterSummary,
  type EventEnvelope,
  type Permission,
  type ReplayDeadLettersResult,
  type ServiceName,
} from '@atlas/contracts';
import { definition as custodyService } from '@atlas/custody-service/service';
import { migrate, recordApprovalMode } from '@atlas/database';
import { createLogger } from '@atlas/observability';
import {
  buildEnvelope,
  createRabbitMqConnector,
  createService,
  EventPublisher,
  PRODUCER_HEADER,
  productionSubscriptions,
  REPLAY_COUNT_HEADER,
  subscribe,
  subscriptionTopology,
  type RabbitMqConnector,
} from '@atlas/service-kit';
import {
  createTestIssuer,
  principal,
  staticPrincipals,
  TEST_ISSUER,
} from '@atlas/service-kit/testing';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';
import { brokerUrlOf, infrastructure } from './env.js';

/**
 * Dead-letter custody (ADR-039, slice A) against a real broker and database, each process with the
 * broker user and database logins it has in a deployment:
 *   A1  what each service's broker user can and cannot do, and that a sender cannot pose as another;
 *   A2  what the database lets custody-service's two logins do;
 *   A3  taking dead letters in without losing or duplicating one;
 *   A4  replay for one owner, by a named operator, always audited.
 * It has a virtual host of its own, with the topology of definitions.json and the permissions of
 * service-users.txt.
 */
const exec = promisify(execFile);
const root = join(import.meta.dirname, '..', '..');
const broker = join(root, 'infrastructure', 'docker', 'rabbitmq');
const tag = randomBytes(4).toString('hex');
const vhost = `custody-${tag}`;
const rabbitmqctl = (...args: string[]) =>
  exec('docker', ['compose', 'exec', '-T', 'rabbitmq', 'rabbitmqctl', '-q', ...args], {
    cwd: root,
    timeout: 60_000,
  });
const logger = createLogger({
  service: 'integration',
  version: '0',
  environment: 'test',
  level: 'silent',
});
const users = readFileSync(join(broker, 'service-users.txt'), 'utf8')
  .split('\n')
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => line.split(';') as [ServiceName, string, string, string]);

const audit = productionSubscriptions[0]!;
const topology = subscriptionTopology(audit.service, audit.name, audit.retries);
const A = randomUUID();
const B = randomUUID();

const brokerUrl = (service?: ServiceName) =>
  `${(service ? brokerUrlOf(service) : infrastructure.rabbitmqUrl).replace(/\/$/, '')}/${vhost}`;
const connectors = new Map<string, RabbitMqConnector>();
function as(service?: ServiceName): RabbitMqConnector {
  const key = service ?? 'administrator';
  let connector = connectors.get(key);
  if (!connector) {
    connector = createRabbitMqConnector({
      url: brokerUrl(service),
      connectionName: `custody-test-${key}`,
      logger,
    });
    connectors.set(key, connector);
  }
  return connector;
}

async function eventually<T>(
  check: () => Promise<T | false | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check().catch(() => undefined);
    if (result) return result;
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

let db: TestDatabase;
let tokens: Awaited<ReturnType<typeof createTestIssuer>>;
let custody: Awaited<ReturnType<typeof startCustody>>;
const cleanup: (() => Promise<unknown>)[] = [];

const person = (n: number, permissions: Permission[]) =>
  principal({
    userId: `7c000000-0000-4000-8000-00000000000${n}`,
    subject: `custody-${n}`,
    platformPermissions: permissions,
  });
const operator = person(1, ['platform.dead-letters.read', 'platform.dead-letters.replay']);
const reader = person(2, ['platform.dead-letters.read']);
const administrator = person(3, ['issuer.read', 'audit.read', 'issuer.users.manage']);

const serviceEnv = (service: ServiceName) => ({
  ATLAS_ENV: 'test',
  LOG_LEVEL: 'silent',
  PORT: '0',
  OIDC_ISSUER_URL: TEST_ISSUER,
  SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
  OUTBOX_RELAY_INTERVAL_MS: '50',
  RABBITMQ_URL: brokerUrl(service),
});
const overrides = (service: ServiceName) => ({
  overrides: {
    keySet: tokens.keySet,
    principals: staticPrincipals(
      Object.fromEntries([operator, reader, administrator].map((p) => [p.subject, p])),
    ),
    tokens: tokens.tokenProvider(service),
  },
});

async function startCustody() {
  const service = await createService(
    custodyService,
    {
      ...serviceEnv('custody-service'),
      DATABASE_URL: db.roleUrl('custody-service'),
      PLATFORM_DATABASE_URL: db.platformRoleUrl('custody-service'),
    },
    overrides('custody-service'),
  );
  return service;
}

async function call(
  who: { subject: string },
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
) {
  return custody.app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${await tokens.serviceToken('api-gateway', 'custody-service')}`,
      'x-atlas-user-token': await tokens.userToken(who.subject, { amr: ['pwd', 'otp'] }),
    },
    ...(payload ? { payload } : {}),
  });
}
const list = async (owner: string): Promise<DeadLetter[]> => {
  const response = await call(reader, 'GET', `/v1/dead-letters?owner=${owner}&limit=200`);
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { data: DeadLetter[] }).data;
};
const held = (owner: string, event: { id: string }) =>
  eventually(async () =>
    (await list(owner)).find((letter) => letter.messageId === event.id && letter.state === 'held'),
  );
const replay = (owner: string, ids: string[], reason = 'Consumer defect fixed in release 1.2') =>
  call(operator, 'POST', '/v1/dead-letters/replays', { owner, ids, reason });
const admin = <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  withClient(db.adminUrl, async (client) => (await client.query<T>(sql, values)).rows);

/** An audited action of api-gateway concerning an issuer, or none. */
const event = (tenantId: string | null, service: ServiceName = 'api-gateway') =>
  buildEnvelope(
    activityRecordedV1,
    {
      occurredAt: new Date().toISOString(),
      actor: { type: 'system', id: 'integration' },
      ...(tenantId ? { tenantId } : {}),
      action: 'test.custody',
      resource: { type: 'test', id: tag },
      outcome: 'success',
    },
    { service, correlationId: randomUUID(), ...(tenantId ? { tenantId } : {}) },
  );

/** Puts a message on the dead-letter queue as the audit consumer does. */
async function die(
  message: EventEnvelope | Buffer,
  headers: Record<string, unknown> = { [PRODUCER_HEADER]: 'atlas_api_gateway' },
  messageId = Buffer.isBuffer(message) ? randomUUID() : message.id,
) {
  const channel = await as('audit-platform-service').createConfirmChannel();
  channel.publish(
    topology.transferExchange,
    topology.deadLetterQueue,
    Buffer.isBuffer(message) ? message : Buffer.from(JSON.stringify(message)),
    {
      messageId,
      persistent: true,
      mandatory: true,
      userId: 'atlas_audit_platform_service',
      headers,
    },
  );
  await channel.waitForConfirms();
  await channel.close();
  return { id: messageId };
}

const depth = async (queue: string) => {
  const channel = await (await as().connection()).createChannel();
  try {
    return (await channel.checkQueue(queue)).messageCount;
  } finally {
    await channel.close();
  }
};

beforeAll(async () => {
  await rabbitmqctl('add_vhost', vhost);
  cleanup.push(() => rabbitmqctl('delete_vhost', vhost));
  const administratorName = new URL(infrastructure.rabbitmqUrl).username;
  await rabbitmqctl('set_permissions', '-p', vhost, administratorName, '.*', '.*', '.*');
  for (const [service, configure, write, read] of users)
    await rabbitmqctl(
      'set_permissions',
      '-p',
      vhost,
      `atlas_${service.replaceAll('-', '_')}`,
      configure,
      write,
      read,
    );
  const definitions = JSON.parse(readFileSync(join(broker, 'definitions.json'), 'utf8')) as {
    exchanges: { name: string; type: string }[];
    queues: { name: string; arguments: object }[];
    bindings: { source: string; destination: string; routing_key: string }[];
  };
  const channel = await as().createConfirmChannel();
  for (const { name, type } of definitions.exchanges)
    await channel.assertExchange(name, type, { durable: true });
  for (const queue of definitions.queues)
    await channel.assertQueue(queue.name, { durable: true, arguments: queue.arguments });
  for (const binding of definitions.bindings)
    await channel.bindQueue(binding.destination, binding.source, binding.routing_key);
  await channel.close();

  db = await createTestDatabase('custody');
  cleanup.push(() => db.drop());
  // As the migration runner does for ATLAS_ENV=test: single-person replay is listed (ADR-039).
  expect(
    await recordApprovalMode({ databaseUrl: db.migratorUrl, environment: 'test', explicit: true }),
  ).toBe('listed');
  tokens = await createTestIssuer();
  custody = await startCustody();
  cleanup.push(() => custody.stop());
}, 120_000);

afterAll(async () => {
  for (const connector of connectors.values()) await connector.close().catch(() => undefined);
  for (const step of cleanup.reverse()) await step().catch(() => undefined);
});

// ===================================================================== A1

describe('broker users (A1)', () => {
  /** Runs one operation on a channel of its own; resolves to the broker's refusal, or undefined. */
  async function refusal(
    service: ServiceName,
    operation: (
      channel: Awaited<ReturnType<RabbitMqConnector['createConfirmChannel']>>,
    ) => Promise<unknown>,
  ): Promise<string | undefined> {
    const channel = await as(service).createConfirmChannel();
    let closed: string | undefined;
    channel.on('error', (error: Error) => {
      closed = error.message;
    });
    try {
      await operation(channel);
      await channel.waitForConfirms();
      await channel.close();
      return closed;
    } catch (error) {
      return closed ?? (error as Error).message;
    }
  }
  const services = users.map(([service]) => service);

  it('lets only custody-service read the dead-letter queue, by any operation', async () => {
    for (const service of services) {
      const consume = await refusal(service, (c) =>
        c.consume(topology.deadLetterQueue, () => undefined),
      );
      const get = await refusal(service, (c) => c.get(topology.deadLetterQueue));
      if (service === 'custody-service') {
        expect([consume, get]).toEqual([undefined, undefined]);
        continue;
      }
      expect(consume, service).toMatch(/ACCESS_REFUSED/);
      expect(get, service).toMatch(/ACCESS_REFUSED/);
      expect(
        await refusal(service, (c) => c.purgeQueue(topology.deadLetterQueue)),
        service,
      ).toMatch(/ACCESS_REFUSED/);
    }
  });

  it('lets no service change topology', async () => {
    for (const service of services) {
      for (const [what, operation] of [
        ['declare', (c) => c.assertQueue(`rogue-${tag}`, { durable: true })],
        ['delete', (c) => c.deleteQueue(topology.deadLetterQueue)],
        ['bind', (c) => c.bindQueue(topology.queue, 'atlas.events', 'atlas.platform.something.v1')],
        ['exchange', (c) => c.assertExchange(`rogue-${tag}`, 'topic')],
      ] as [string, Parameters<typeof refusal>[1]][])
        expect(await refusal(service, operation), `${service} ${what}`).toMatch(/ACCESS_REFUSED/);
    }
  });

  it('lets no service put a message straight on a queue, and only custody-service replay', async () => {
    for (const service of services) {
      const publish = (exchange: string, key: string) =>
        refusal(service, async (c) => {
          // No queue is bound for this key, so an accepted message goes nowhere.
          c.publish(exchange, key, Buffer.from('{}'));
        });
      expect(await publish('', topology.queue), `${service} default exchange`).toMatch(
        /ACCESS_REFUSED/,
      );
      expect(await publish('atlas.events.dlx', 'nowhere'), `${service} dlx`).toMatch(
        /ACCESS_REFUSED/,
      );
      const replays = await publish(topology.replayExchange, 'nowhere');
      const transfers = await publish(topology.transferExchange, 'nowhere');
      if (service === 'custody-service') expect(replays).toBeUndefined();
      else expect(replays, service).toMatch(/ACCESS_REFUSED/);
      if (service === 'audit-platform-service') expect(transfers).toBeUndefined();
      else expect(transfers, service).toMatch(/ACCESS_REFUSED/);
    }
  });

  it('refuses a message that states another sender', async () => {
    expect(
      await refusal('api-gateway', async (c) => {
        c.publish('atlas.events', 'nowhere', Buffer.from('{}'), {
          userId: 'atlas_issuer_platform_service',
        });
      }),
    ).toMatch(/PRECONDITION_FAILED/);
  });

  it('keeps an event sent in another service’s name out of the audit trail', async () => {
    const auditProcess = await createService(
      auditPlatformService,
      {
        ...serviceEnv('audit-platform-service'),
        PLATFORM_DATABASE_URL: db.platformRoleUrl('audit-service'),
      },
      overrides('audit-platform-service'),
    );
    try {
      const gateway = new EventPublisher(as('api-gateway'), 'api-gateway', { logger });
      // A compromised gateway writes an event that claims to come from issuer-service.
      const forged = event(A, 'issuer-service');
      await gateway.publishEnvelope(forged);
      // … one without any sender, that claims to come from the consumer's own service …
      const anonymous = event(A, 'audit-service');
      const operatorChannel = await as().createConfirmChannel();
      operatorChannel.publish(
        'atlas.events',
        anonymous.type,
        Buffer.from(JSON.stringify(anonymous)),
        { messageId: anonymous.id },
      );
      await operatorChannel.waitForConfirms();
      await operatorChannel.close();
      // … and one that also claims a relay already vouched for it.
      const vouched = event(A, 'issuer-service');
      const channel = await as('api-gateway').createConfirmChannel();
      channel.publish('atlas.events', vouched.type, Buffer.from(JSON.stringify(vouched)), {
        messageId: vouched.id,
        userId: 'atlas_api_gateway',
        headers: { [PRODUCER_HEADER]: 'atlas_issuer_platform_service' },
      });
      await channel.waitForConfirms();
      await channel.close();
      const genuine = event(A);
      await gateway.publishEnvelope(genuine);

      await eventually(async () => {
        const rows = await admin('SELECT 1 FROM audit.audit_record WHERE id = $1', [genuine.id]);
        return rows.length === 1;
      });
      for (const [id, producer] of [
        [forged.id, 'atlas_api_gateway'],
        [vouched.id, 'atlas_api_gateway'],
        [anonymous.id, null],
      ] as const) {
        const letter = await held('platform', { id });
        expect(letter).toMatchObject({
          attribution: 'unverified',
          tenantId: null,
          producer,
          deathReason: 'unverified-sender',
        });
        expect(
          await admin('SELECT 1 FROM audit.audit_record WHERE id = $1', [id]),
          'not in the trail',
        ).toEqual([]);
        expect((await replay('platform', [letter.id])).statusCode).toBe(409);
      }
    } finally {
      await auditProcess.stop();
    }
  });

  it('sets a failing event aside with its real sender, under the consumer’s own user', async () => {
    const failing = event(B);
    const subscription = await subscribe({
      connector: as('audit-platform-service'),
      service: 'audit-service',
      name: audit.name,
      contract: activityRecordedV1,
      logger,
      retryDelaysMs: [],
      provisioned: true,
      handler: async () => {
        throw new Error('permanent failure');
      },
    });
    try {
      await new EventPublisher(as('api-gateway'), 'api-gateway', { logger }).publishEnvelope(
        failing,
      );
      expect(await held(B, failing)).toMatchObject({
        attribution: 'tenant',
        tenantId: B,
        producer: 'atlas_api_gateway',
        deathReason: 'handler-failed',
        correlationId: failing.correlationid,
      });
    } finally {
      await subscription.cancel();
    }
  });
});

// ===================================================================== A2

describe('custody in the database (A2)', () => {
  const ordinary = <T>(work: (client: pg.Client) => Promise<T>) =>
    withClient(db.roleUrl('custody-service'), work);
  const platform = <T>(work: (client: pg.Client) => Promise<T>) =>
    withClient(db.platformRoleUrl('custody-service'), work);
  /** Runs `sql` in a transaction with a context, then rolls back. */
  async function inContext(
    client: pg.Client,
    context: string,
    sql: string,
    values: unknown[] = [],
  ) {
    await client.query('BEGIN');
    try {
      if (context === 'platform')
        await client.query("SELECT ops.begin_platform_context('dead-letter.platform-read', 'it')");
      else await client.query("SELECT ops.begin_tenant_context('tenant', $1)", [[context]]);
      return (await client.query(sql, values)).rows as Record<string, unknown>[];
    } finally {
      await client.query('ROLLBACK');
    }
  }
  const refused = /permission denied|need the context|need platform-wide/;

  it('gives neither login any privilege on the custody tables', async () => {
    for (const login of [ordinary, platform])
      await login(async (client) => {
        for (const table of ['ops.dead_letter', 'ops.dead_letter_replay'])
          for (const sql of [
            `SELECT * FROM ${table}`,
            `DELETE FROM ${table}`,
            `UPDATE ${table} SET tenant_id = NULL`,
            `INSERT INTO ${table} DEFAULT VALUES`,
            `TRUNCATE ${table}`,
          ])
            await expect(client.query(sql), sql).rejects.toThrow(/permission denied/);
      });
  });

  it('forces row-level security on the functions’ owner too', async () => {
    const tables = await admin<{ relname: string; forced: boolean }>(
      `SELECT relname, relrowsecurity AND relforcerowsecurity AS forced FROM pg_class
        WHERE oid = ANY (ARRAY['ops.dead_letter', 'ops.dead_letter_replay', 'ops.outbox']::regclass[])`,
    );
    expect(tables.map((t) => t.forced)).toEqual([true, true, true]);
    await held(A, await die(event(A)));
    // The owner itself, without a context, sees nothing.
    await withClient(db.migratorUrl, async (client) => {
      expect((await client.query('SELECT 1 FROM ops.dead_letter')).rowCount).toBe(0);
    });
  });

  it('lets neither login read or change whether one person may replay', async () => {
    for (const login of [ordinary, platform])
      await login(async (client) => {
        for (const sql of [
          'SELECT * FROM ops.allowed_approval_mode',
          'DELETE FROM ops.allowed_approval_mode',
          "INSERT INTO ops.allowed_approval_mode (mode, recorded_by) VALUES ('single-person', 'x')",
          'TRUNCATE ops.allowed_approval_mode',
        ])
          await expect(client.query(sql), sql).rejects.toThrow(/permission denied/);
      });
  });

  it('runs the custody functions as a NOLOGIN owner that can reach nothing outside ops', async () => {
    const owners = await admin<{ name: string; owner: string }>(
      `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
        WHERE p.pronamespace = 'ops'::regnamespace AND p.prosecdef
          AND p.proname LIKE '%dead_letter%' ORDER BY 1`,
    );
    expect(owners).toHaveLength(5);
    for (const { name, owner } of owners) expect(owner, name).toBe('atlas_ops_definer');
    const [role] = await admin<{ login: boolean; bypass: boolean; superuser: boolean }>(
      `SELECT rolcanlogin AS login, rolbypassrls AS bypass, rolsuper AS superuser
         FROM pg_roles WHERE rolname = 'atlas_ops_definer'`,
    );
    expect(role).toEqual({ login: false, bypass: false, superuser: false });
    // Only the migrator is a member; neither custody login can become it.
    const members = await admin<{ member: string }>(
      `SELECT pg_get_userbyid(member) AS member FROM pg_auth_members
        WHERE roleid = 'atlas_ops_definer'::regrole`,
    );
    expect(members.map((m) => m.member)).toEqual(['atlas_migrator']);
    for (const login of [ordinary, platform])
      await login(async (client) => {
        await expect(client.query('SET ROLE atlas_ops_definer')).rejects.toThrow(
          /permission denied/,
        );
      });
    // What it may touch: the custody tables, and no other schema at all.
    const reach = await admin<{ schema: string; usage: boolean }>(
      `SELECT nspname AS schema, has_schema_privilege('atlas_ops_definer', oid, 'USAGE') AS usage
         FROM pg_namespace WHERE nspname = ANY ($1) ORDER BY 1`,
      [['ops', 'issuer', 'identity', 'audit']],
    );
    expect(Object.fromEntries(reach.map((r) => [r.schema, r.usage]))).toEqual({
      audit: false,
      identity: false,
      issuer: false,
      ops: true,
    });
    // No privilege on any table, view or sequence outside ops, in any schema (public included).
    const outside = await admin<{ name: string }>(
      `SELECT n.nspname || '.' || c.relname AS name
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND n.nspname <> 'ops'
          AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
          AND (has_table_privilege('atlas_ops_definer', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
               OR (c.relkind = 'S' AND has_sequence_privilege('atlas_ops_definer', c.oid, 'USAGE, SELECT, UPDATE')))`,
    );
    expect(outside).toEqual([]);
    const tables = await admin<{ table: string; privileges: string }>(
      `SELECT c.relname AS table,
              concat_ws(',',
                CASE WHEN has_table_privilege('atlas_ops_definer', c.oid, 'SELECT') THEN 'SELECT' END,
                CASE WHEN has_table_privilege('atlas_ops_definer', c.oid, 'INSERT') THEN 'INSERT' END,
                CASE WHEN has_table_privilege('atlas_ops_definer', c.oid, 'UPDATE') THEN 'UPDATE' END,
                CASE WHEN has_table_privilege('atlas_ops_definer', c.oid, 'DELETE') THEN 'DELETE' END,
                CASE WHEN has_table_privilege('atlas_ops_definer', c.oid, 'TRUNCATE') THEN 'TRUNCATE' END)
                AS privileges
         FROM pg_class c WHERE c.relnamespace = 'ops'::regnamespace AND c.relkind = 'r'`,
    );
    expect(
      Object.fromEntries(tables.filter((t) => t.privileges).map((t) => [t.table, t.privileges])),
    ).toEqual({
      allowed_approval_mode: 'SELECT',
      approval_policy: 'SELECT',
      // DELETE for retention only (slice B); triggers refuse it before 400 days.
      dead_letter: 'SELECT,INSERT,UPDATE,DELETE',
      dead_letter_replay: 'SELECT,INSERT,UPDATE,DELETE',
      outbox: 'INSERT',
      privileged_decision: 'SELECT,INSERT,DELETE',
      privileged_request: 'SELECT,INSERT,UPDATE,DELETE',
    });
  });

  it('answers for an issuer only in that issuer’s own context', async () => {
    const listing = 'SELECT * FROM ops.list_dead_letters($1, NULL, 200)';
    await held(A, await die(event(A)));
    await held(B, await die(event(B)));
    await ordinary(async (client) => {
      const own = await inContext(client, A, listing, [A]);
      expect(own.length).toBeGreaterThan(0);
      expect(new Set(own.map((row) => row.tenant_id))).toEqual(new Set([A]));
      await expect(inContext(client, A, listing, [B])).rejects.toThrow(refused);
      await expect(inContext(client, A, listing, [null])).rejects.toThrow(refused);
      await expect(client.query(listing, [A])).rejects.toThrow(refused);
      await expect(inContext(client, A, 'SELECT * FROM ops.dead_letter_summary()')).rejects.toThrow(
        refused,
      );
      // A context of both issuers is not the context of one.
      await client.query('BEGIN');
      await client.query("SELECT ops.begin_tenant_context('tenant', $1)", [[A, B]]);
      await expect(client.query(listing, [A])).rejects.toThrow(refused);
      await client.query('ROLLBACK');
    });
    // Platform-wide scope is not a way round: it lists the platform's own only.
    await platform(async (client) => {
      await expect(inContext(client, 'platform', listing, [A])).rejects.toThrow(refused);
      const rows = await inContext(client, 'platform', listing, [null]);
      expect(rows.every((row) => row.tenant_id === null)).toBe(true);
    });
  });

  it('never returns a payload except through a replay', async () => {
    const [row] = await ordinary((client) =>
      inContext(client, A, 'SELECT * FROM ops.list_dead_letters($1, NULL, 1)', [A]),
    );
    expect(Object.keys(row!)).not.toEqual(expect.arrayContaining(['payload']));
    for (const name of ['payload', 'headers', 'properties']) expect(row).not.toHaveProperty(name);
  });

  it('releases nothing without a truthful audit event for each dead letter', async () => {
    const letterA = await held(A, await die(event(A)));
    const letterB = await held(B, await die(event(B)));
    const reason = 'Consumer defect fixed';
    const auditEvent = (id: string, changes: Record<string, unknown> = {}, top: object = {}) => ({
      ...buildEnvelope(
        activityRecordedV1,
        {
          occurredAt: new Date().toISOString(),
          actor: { type: 'user', id: operator.userId },
          tenantId: A,
          action: 'messaging.dead-letter.replay-requested',
          resource: { type: 'dead-letter', id },
          outcome: 'success',
          reason,
          ...changes,
        },
        { service: 'custody-service', correlationId: randomUUID(), tenantId: A },
      ),
      ...top,
    });
    const request = (client: pg.Client, ids: string[], events: unknown[], context: string = A) =>
      inContext(
        client,
        context,
        'SELECT id FROM ops.request_dead_letter_replay($1, $2, $3, $4, $5, $6::jsonb[], NULL)',
        [
          randomUUID(),
          A,
          ids,
          operator.userId,
          reason,
          events.map((entry) => JSON.stringify(entry)),
        ],
      );
    await ordinary(async (client) => {
      // The control: exactly this request is accepted.
      expect(await request(client, [letterA.id], [auditEvent(letterA.id)])).toHaveLength(1);
      for (const [what, events] of [
        ['no event', []],
        ['another dead letter', [auditEvent(letterB.id)]],
        ['another actor', [auditEvent(letterA.id, { actor: { type: 'user', id: 'someone' } })]],
        ['a service as actor', [auditEvent(letterA.id, { actor: { type: 'service', id: 'x' } })]],
        ['another action', [auditEvent(letterA.id, { action: 'messaging.viewed' })]],
        ['another reason', [auditEvent(letterA.id, { reason: 'something else' })]],
        ['another issuer’s trail', [auditEvent(letterA.id, {}, { tenantid: B })]],
        ['another source', [auditEvent(letterA.id, {}, { source: 'urn:atlas:service:x' })]],
        ['the same one twice', [auditEvent(letterA.id), auditEvent(letterA.id)]],
      ] as [string, unknown[]][])
        await expect(request(client, [letterA.id], events), what).rejects.toThrow(/audit event/);
      // Another issuer's dead letter, correctly described, in this issuer's context.
      await expect(request(client, [letterB.id], [auditEvent(letterB.id)])).rejects.toThrow(
        /not found/,
      );
      await expect(request(client, [letterA.id], [auditEvent(letterA.id)], B)).rejects.toThrow(
        refused,
      );
    });
    await platform(async (client) => {
      await expect(
        request(client, [letterA.id], [auditEvent(letterA.id)], 'platform'),
      ).rejects.toThrow(refused);
    });
  });
});

// ===================================================================== A3

describe('taking dead letters in (A3)', () => {
  it('gives each to its owner, and to nobody when that is not certain', async () => {
    const platformEvent = event(null);
    await die(platformEvent);
    expect(await held('platform', platformEvent)).toMatchObject({ attribution: 'platform' });

    // Events from before the envelope carried the issuer still say it in their data.
    const { tenantid: _omitted, ...older } = event(A);
    await die(older as EventEnvelope);
    expect(await held(A, older)).toMatchObject({ attribution: 'tenant', tenantId: A });

    const conflicting = { ...event(A), tenantid: B };
    await die(conflicting);
    expect(await held('platform', conflicting)).toMatchObject({
      attribution: 'conflicting',
      tenantId: null,
    });
    for (const content of [
      'not json',
      '[]',
      '"text"',
      `{"tenantid":"${A}"}`,
      `{"source":"urn:atlas:service:api-gateway","tenantid":"x","data":{}}`,
      `{"source":"urn:atlas:service:api-gateway","data":{"x":"\\u0000"}}`,
    ])
      expect(await held('platform', await die(Buffer.from(content))), content).toMatchObject({
        attribution: 'unreadable',
        tenantId: null,
      });
    expect(await held('platform', await die(Buffer.from([0xff, 0xfe, 0x00, 0x80])))).toMatchObject({
      attribution: 'unreadable',
    });

    // No sender, or one that may not speak for the source: never an issuer's.
    for (const headers of [
      {},
      { [PRODUCER_HEADER]: '' },
      { [PRODUCER_HEADER]: 'atlas_issuer_platform_service' },
    ]) {
      const unverified = event(A);
      await die(unverified, headers);
      expect(await held('platform', unverified)).toMatchObject({
        attribution: 'unverified',
        tenantId: null,
      });
    }
  });

  it('stores a message once, however often it is delivered', async () => {
    const twice = event(A);
    await die(twice);
    await held(A, twice);
    await die(twice);
    await eventually(async () => (await depth(topology.deadLetterQueue)) === 0);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect((await list(A)).filter((letter) => letter.messageId === twice.id)).toHaveLength(1);
  });

  it('cannot be blocked by a message with characters the database refuses', async () => {
    const id = `nul-\0-${tag}`;
    await die(event(A), { [PRODUCER_HEADER]: 'atlas_api_gateway', 'x-\0': 'a\0b' }, id);
    expect(await held(A, { id: id.replace('\0', '') })).toBeDefined();
  });

  it('keeps a message on its queue until it is stored, through a failure and a restart', async () => {
    const ingest =
      'ops.ingest_dead_letter(text, text, bytea, jsonb, jsonb, text, boolean, integer, text)';
    await admin(`REVOKE EXECUTE ON FUNCTION ${ingest} FROM atlas_custody_service_platform`);
    const waiting = event(A);
    try {
      await die(waiting);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect((await list(A)).some((letter) => letter.messageId === waiting.id)).toBe(false);
      // The process stops with the message unacknowledged: the broker still has it.
      await custody.stop();
      await eventually(async () => (await depth(topology.deadLetterQueue)) === 1);
    } finally {
      await admin(`GRANT EXECUTE ON FUNCTION ${ingest} TO atlas_custody_service_platform`);
      await custody.stop().catch(() => undefined);
      custody = await startCustody();
    }
    await held(A, waiting);
    expect(await depth(topology.deadLetterQueue)).toBe(0);
  });
});

// ===================================================================== A4

describe('replay (A4)', () => {
  it('returns one issuer’s dead letter to its queue and records who, why and in whose trail', async () => {
    const repaired = event(A);
    await die(repaired, {
      [PRODUCER_HEADER]: 'atlas_api_gateway',
      'x-atlas-dead-letter-reason': 'handler-failed',
    });
    const other = event(B);
    await die(other);
    const letter = await held(A, repaired);
    const untouched = await held(B, other);

    const auditProcess = await createService(
      auditPlatformService,
      {
        ...serviceEnv('audit-platform-service'),
        PLATFORM_DATABASE_URL: db.platformRoleUrl('audit-service'),
      },
      overrides('audit-platform-service'),
    );
    try {
      const response = await replay(A, [letter.id]);
      expect(response.statusCode, response.body).toBe(200);
      const result = (response.json() as { data: ReplayDeadLettersResult }).data;
      expect(result).toMatchObject({ replayed: [letter.id], returned: [], unknown: [] });

      // The event is applied, so the consumer accepted custody's word on its original sender.
      await eventually(async () => {
        const rows = await admin<{ tenant_id: string }>(
          'SELECT tenant_id FROM audit.audit_record WHERE id = $1',
          [repaired.id],
        );
        return rows[0]?.tenant_id === A;
      });
      // The replay itself is in issuer A's trail.
      const [record] = await eventually(async () => {
        const rows = await admin<Record<string, unknown>>(
          `SELECT tenant_id, actor_id, reason, outcome, source_service FROM audit.audit_record
            WHERE action = 'messaging.dead-letter.replay-requested' AND resource_id = $1`,
          [letter.id],
        );
        return rows.length > 0 && rows;
      });
      expect(record).toEqual({
        tenant_id: A,
        actor_id: operator.userId,
        reason: 'Consumer defect fixed in release 1.2',
        outcome: 'success',
        source_service: 'custody-service',
      });
      const replays = await admin(
        'SELECT operator, published, tenant_id FROM ops.dead_letter_replay WHERE dead_letter_id = $1',
        [letter.id],
      );
      expect(replays).toEqual([{ operator: operator.userId, published: true, tenant_id: A }]);

      expect((await list(A)).find((l) => l.id === letter.id)).toMatchObject({ state: 'replayed' });
      expect((await replay(A, [letter.id])).statusCode).toBe(409);
      expect((await list(B)).find((l) => l.id === untouched.id)).toMatchObject({ state: 'held' });
    } finally {
      await auditProcess.stop();
    }
  });

  it('never crosses owners, and is all or nothing', async () => {
    const a = await held(A, await die(event(A)));
    const b = await held(B, await die(event(B)));
    const p = await held('platform', await die(event(null)));
    for (const [owner, ids] of [
      [A, [b.id]],
      [A, [a.id, b.id]],
      [A, [a.id, p.id]],
      [A, [a.id, randomUUID()]],
      ['platform', [a.id]],
      ['platform', [p.id, a.id]],
      [B, [a.id]],
    ] as [string, string[]][])
      expect((await replay(owner, ids)).statusCode, `${owner} ${ids.length}`).toBe(404);
    for (const [owner, letter] of [
      [A, a],
      [B, b],
      ['platform', p],
    ] as const)
      expect((await list(owner)).find((l) => l.id === letter.id)).toMatchObject({ state: 'held' });
    expect(
      await admin('SELECT 1 FROM ops.dead_letter_replay WHERE dead_letter_id = ANY ($1)', [
        [a.id, b.id, p.id],
      ]),
    ).toEqual([]);
    expect((await replay('platform', [p.id])).statusCode).toBe(200);
  });

  it('needs its own permission, a reason and one named owner', async () => {
    const letter = await held(A, await die(event(A)));
    const body = { owner: A, ids: [letter.id], reason: 'Consumer defect fixed' };
    for (const who of [reader, administrator])
      expect((await call(who, 'POST', '/v1/dead-letters/replays', body)).statusCode).toBe(403);
    for (const url of ['/v1/dead-letters/summary', `/v1/dead-letters?owner=${A}`])
      expect((await call(administrator, 'GET', url)).statusCode, url).toBe(403);
    for (const bad of [
      { ...body, reason: 'short' },
      { ...body, reason: '                    ' },
      { ...body, owner: undefined },
      { ...body, owner: '*' },
      { ...body, ids: [] },
      { ...body, ids: [letter.id, letter.id] },
    ])
      expect(
        (await call(operator, 'POST', '/v1/dead-letters/replays', bad)).statusCode,
        JSON.stringify(bad),
      ).toBe(400);
    expect((await call(reader, 'GET', '/v1/dead-letters')).statusCode).toBe(400);
    expect((await list(A)).find((l) => l.id === letter.id)).toMatchObject({ state: 'held' });
  });

  it('refuses a message after three replays', async () => {
    const worn = event(A);
    await die(worn, { [PRODUCER_HEADER]: 'atlas_api_gateway', [REPLAY_COUNT_HEADER]: 3 });
    const letter = await held(A, worn);
    expect(letter.replays).toBe(3);
    expect((await replay(A, [letter.id])).statusCode).toBe(409);
  });

  it('allows another attempt, but only later, when a crash left the outcome unknown', async () => {
    const letter = await held(A, await die(event(A)));
    // Released, and then the process died before publishing.
    await admin(
      `UPDATE ops.dead_letter SET state = 'replaying', replay_request = gen_random_uuid(),
              replaying_since = now() WHERE id = $1`,
      [letter.id],
    );
    expect((await replay(A, [letter.id])).statusCode).toBe(409);
    await admin(
      "UPDATE ops.dead_letter SET replaying_since = now() - interval '11 minutes' WHERE id = $1",
      [letter.id],
    );
    const response = await replay(A, [letter.id]);
    expect((response.json() as { data: ReplayDeadLettersResult }).data.replayed).toEqual([
      letter.id,
    ]);
  });

  it('counts every release that may have reached the broker toward the limit of three', async () => {
    const letter = await held(A, await die(event(A)));
    // Three earlier releases of the same message whose outcome was never recorded, then a crash.
    const stuck = async (attempts: number) => {
      for (let i = 0; i < attempts; i += 1)
        await admin(
          `INSERT INTO ops.dead_letter_replay (id, dead_letter_id, tenant_id, operator, reason, audit_event_id)
           VALUES (gen_random_uuid(), $1, $2, 'operator', 'earlier attempt', gen_random_uuid())`,
          [letter.id, A],
        );
      await admin(
        `UPDATE ops.dead_letter SET state = 'replaying', replay_request = gen_random_uuid(),
                replaying_since = now() - interval '11 minutes' WHERE id = $1`,
        [letter.id],
      );
    };
    await stuck(3);
    expect((await replay(A, [letter.id])).statusCode).toBe(409);
    // Releases the broker certainly did not take (returned to custody) do not count.
    await admin(
      'UPDATE ops.dead_letter_replay SET finished_at = now(), published = false WHERE dead_letter_id = $1',
      [letter.id],
    );
    await stuck(2);
    expect((await replay(A, [letter.id])).statusCode).toBe(200);
  });

  it('refuses a reason with control characters', async () => {
    const letter = await held(A, await die(event(A)));
    expect(
      (await replay(A, [letter.id], 'Consumer defect fixed\u001b[31m in release 1.2')).statusCode,
    ).toBe(400);
    // The database refuses it as well, whoever calls it.
    await expect(
      withClient(db.roleUrl('custody-service'), async (client) => {
        await client.query('BEGIN');
        await client.query("SELECT ops.begin_tenant_context('tenant', $1)", [[A]]);
        await client.query(
          'SELECT * FROM ops.request_dead_letter_replay(gen_random_uuid(), $1, $2::uuid[], $3, $4, ARRAY[]::jsonb[], NULL)',
          [A, [letter.id], 'operator', 'Line one\nforged log line'],
        );
      }),
    ).rejects.toThrow(/named operator and a reason/);
  });

  it('refuses single-person replay where the deployment does not list it (ADR-039)', async () => {
    const letter = await held(A, await die(event(A)));
    expect(
      await recordApprovalMode({
        databaseUrl: db.migratorUrl,
        environment: 'production',
        explicit: true,
      }),
    ).toBe('delisted');
    try {
      const response = await replay(A, [letter.id]);
      expect(response.statusCode).toBe(403);
      expect(response.body).toMatch(/second person to approve/);
      expect((await list(A)).find((l) => l.id === letter.id)).toMatchObject({ state: 'held' });
      // An unset ATLAS_ENV changes nothing: it does not re-enable replay.
      expect(
        await recordApprovalMode({
          databaseUrl: db.migratorUrl,
          environment: 'development',
          explicit: false,
        }),
      ).toBe('unchanged');
      expect((await replay(A, [letter.id])).statusCode).toBe(403);
    } finally {
      await recordApprovalMode({
        databaseUrl: db.migratorUrl,
        environment: 'test',
        explicit: true,
      });
    }
    expect((await replay(A, [letter.id])).statusCode).toBe(200);
  });

  it('holds a message again when the broker has nowhere to put it', async () => {
    const letter = await held(A, await die(event(A)));
    const channel = await (await as().connection()).createChannel();
    await channel.unbindQueue(topology.queue, topology.replayExchange, topology.queue);
    try {
      const response = await replay(A, [letter.id]);
      expect((response.json() as { data: ReplayDeadLettersResult }).data).toMatchObject({
        replayed: [],
        returned: [letter.id],
      });
    } finally {
      await channel.bindQueue(topology.queue, topology.replayExchange, topology.queue);
      await channel.close();
    }
    expect((await list(A)).find((l) => l.id === letter.id)).toMatchObject({ state: 'held' });
    expect((await replay(A, [letter.id])).statusCode).toBe(200);
  });

  it('releases a message once when two operators ask at the same time', async () => {
    const letter = await held(A, await die(event(A)));
    const codes = (await Promise.all([1, 2, 3, 4].map(() => replay(A, [letter.id])))).map(
      (r) => r.statusCode,
    );
    expect(codes.sort()).toEqual([200, 409, 409, 409]);
  });

  it('counts dead letters per owner and audits every look', async () => {
    const response = await call(reader, 'GET', '/v1/dead-letters/summary');
    const summary = (response.json() as { data: DeadLetterSummary[] }).data;
    for (const owner of [A, B])
      expect(summary.some((row) => row.tenantId === owner && row.deadLetters > 0)).toBe(true);
    const looks = await admin<{ tenant_id: string | null; action: string }>(
      `SELECT DISTINCT tenant_id, envelope #>> '{data,action}' AS action FROM ops.outbox
        WHERE envelope #>> '{data,action}' LIKE 'messaging.dead-letters.%'`,
    );
    expect(looks).toEqual(
      expect.arrayContaining([
        { tenant_id: A, action: 'messaging.dead-letters.viewed' },
        { tenant_id: B, action: 'messaging.dead-letters.viewed' },
        { tenant_id: null, action: 'messaging.dead-letters.viewed' },
        { tenant_id: null, action: 'messaging.dead-letters.summarised' },
      ]),
    );
  });
});

describe('going back', () => {
  it('refuses to remove the custody tables while they hold the only copy of a message', async () => {
    await held(A, await die(event(A)));
    await custody.stop();
    const down = () =>
      migrate({ databaseUrl: db.migratorUrl, direction: 'down', owner: 'ops', count: 1 });
    // Slice B goes back first, and freely while it holds no request or discard; then the replay
    // hardening, which holds no message.
    await down();
    expect(await admin("SELECT to_regclass('ops.privileged_request')::text AS name")).toEqual([
      { name: null },
    ]);
    await down();
    expect(await admin("SELECT to_regclass('ops.allowed_approval_mode')::text AS name")).toEqual([
      { name: null },
    ]);
    await expect(down()).rejects.toThrow(/still in custody/);
    expect((await admin('SELECT 1 FROM ops.dead_letter LIMIT 1')).length).toBe(1);
    await admin(
      `UPDATE ops.dead_letter SET state = 'replayed', replayed_at = now(), replaying_since = now(),
              replay_request = gen_random_uuid() WHERE state <> 'replayed'`,
    );
    await down();
    expect(await admin("SELECT to_regclass('ops.dead_letter')::text AS name")).toEqual([
      { name: null },
    ]);
  });
});
