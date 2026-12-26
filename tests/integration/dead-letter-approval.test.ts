import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  activityRecordedV1,
  type DeadLetter,
  type EventEnvelope,
  type Permission,
  type PrivilegedRequest,
  type ServiceName,
} from '@atlas/contracts';
import { definition as custodyService } from '@atlas/custody-service/service';
import { recordApprovalMode, recordApprovalPolicy } from '@atlas/database';
import { createLogger } from '@atlas/observability';
import {
  buildEnvelope,
  createRabbitMqConnector,
  createService,
  PRODUCER_HEADER,
  productionSubscriptions,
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
 * ADR-039 slice B, increment B1 (docs/security/F02_SLICE_B_DESIGN.md), against a real broker and
 * database with custody-service's real logins:
 *   - two-person approval of replay and discard, bound to a digest, revalidated at execution (AM-13);
 *   - the digest and canonical text bound to the row (AM-05) and to RFC 8785;
 *   - D-11 windows from the database clock, expiry recorded (AM-03);
 *   - approver authentication: auth_time freshness and second factor (D-6, AM-14, mechanism only);
 *   - discard (D-7, AM-12), retention (D-2, D-3, AM-11), cross-tenant isolation (AM-21);
 *   - no login reaches the new tables, and no path skips approval where single-person is not listed.
 */
const exec = promisify(execFile);
const root = join(import.meta.dirname, '..', '..');
const broker = join(root, 'infrastructure', 'docker', 'rabbitmq');
const tag = randomBytes(4).toString('hex');
const vhost = `approval-${tag}`;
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
const subscription = productionSubscriptions[0]!;
const topology = subscriptionTopology(
  subscription.service,
  subscription.name,
  subscription.retries,
);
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
      connectionName: `approval-test-${key}`,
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
let custody: Awaited<ReturnType<typeof createService>>;
const cleanup: (() => Promise<unknown>)[] = [];

const person = (n: number, permissions: Permission[]) =>
  principal({
    userId: `7d000000-0000-4000-8000-00000000000${n}`,
    subject: `approval-${n}`,
    platformPermissions: ['platform.dead-letters.read', ...permissions],
  });
const requester = person(1, ['platform.dead-letters.replay', 'platform.dead-letters.discard']);
const approver = person(2, ['platform.dead-letters.approve']);
const third = person(3, [
  'platform.dead-letters.replay',
  'platform.dead-letters.discard',
  'platform.dead-letters.approve',
]);
const reader = person(4, []);

async function call(
  who: { subject: string },
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
  token: { amr?: string[]; authTime?: number | null } = {},
) {
  return custody.app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${await tokens.serviceToken('api-gateway', 'custody-service')}`,
      'x-atlas-user-token': await tokens.userToken(who.subject, {
        amr: token.amr ?? ['pwd', 'otp'],
        ...(token.authTime === undefined ? {} : { authTime: token.authTime }),
      }),
    },
    ...(payload ? { payload } : {}),
  });
}

const admin = <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  withClient(db.adminUrl, async (client) => (await client.query<T>(sql, values)).rows);
const migrator = <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []) =>
  withClient(db.migratorUrl, async (client) => (await client.query<T>(sql, values)).rows);

const event = (tenantId: string | null) =>
  buildEnvelope(
    activityRecordedV1,
    {
      occurredAt: new Date().toISOString(),
      actor: { type: 'system', id: 'integration' },
      ...(tenantId ? { tenantId } : {}),
      action: 'test.approval',
      resource: { type: 'test', id: tag },
      outcome: 'success',
    },
    { service: 'api-gateway', correlationId: randomUUID(), ...(tenantId ? { tenantId } : {}) },
  );

async function die(
  message: EventEnvelope | Buffer,
  headers: Record<string, unknown> = { [PRODUCER_HEADER]: 'atlas_api_gateway' },
) {
  const messageId = Buffer.isBuffer(message) ? randomUUID() : message.id;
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
  return messageId;
}

const list = async (owner: string): Promise<DeadLetter[]> => {
  const response = await call(reader, 'GET', `/v1/dead-letters?owner=${owner}&limit=200`);
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { data: DeadLetter[] }).data;
};
/** A dead letter of that owner, taken into custody and held. */
async function held(
  owner: string,
  message?: EventEnvelope | Buffer,
  headers?: Record<string, unknown>,
) {
  const id = await die(message ?? event(owner === 'platform' ? null : owner), headers);
  return eventually(async () =>
    (await list(owner)).find((l) => l.messageId === id && l.state === 'held'),
  );
}
const letterOf = async (owner: string, id: string) => (await list(owner)).find((l) => l.id === id)!;

const REASON = 'Consumer defect fixed in release 1.4; replay approved in change 812';
async function request(
  owner: string,
  ids: string[],
  action: 'replay' | 'discard' = 'replay',
  reason = REASON,
  who: { subject: string } = requester,
) {
  const response = await call(who, 'POST', '/v1/dead-letters/requests', {
    action,
    owner,
    ids,
    reason,
  });
  expect(response.statusCode, response.body).toBe(201);
  return (response.json() as { data: PrivilegedRequest }).data;
}
const decide = (
  req: { id: string; digest: string },
  owner: string,
  who: { subject: string } = approver,
  body: object = {},
  token: { amr?: string[]; authTime?: number | null } = {},
) =>
  call(
    who,
    'POST',
    `/v1/dead-letters/requests/${req.id}/decision`,
    { owner, decision: 'approve', digest: req.digest, ...body },
    token,
  );
const execute = (req: { id: string }, owner: string, who: { subject: string } = requester) =>
  call(who, 'POST', `/v1/dead-letters/requests/${req.id}/execution`, { owner });
const stateOf = async (id: string) =>
  (
    await admin<{ state: string }>('SELECT state FROM ops.privileged_request WHERE id = $1', [id])
  )[0]?.state;
const outboxActions = async (resourceId: string) =>
  (
    await admin<{ action: string; outcome: string }>(
      `SELECT envelope #>> '{data,action}' AS action, envelope #>> '{data,outcome}' AS outcome
         FROM ops.outbox WHERE envelope #>> '{data,resource,id}' = $1 ORDER BY created_at, relay_sequence`,
      [resourceId],
    )
  ).map((r) => `${r.action}:${r.outcome}`);

/** RFC 8785 for objects of strings and arrays: sorted keys (all ASCII here), no whitespace. */
function jcs(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${jcs((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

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

  db = await createTestDatabase('approval');
  cleanup.push(() => db.drop());
  // Production-like: single-person replay NOT listed; the test policy for approvals recorded.
  await recordApprovalMode({
    databaseUrl: db.migratorUrl,
    environment: 'production',
    explicit: true,
  });
  expect(
    await recordApprovalPolicy({
      databaseUrl: db.migratorUrl,
      environment: 'test',
      explicit: true,
      ownerFreshness: undefined,
    }),
  ).toMatch(/300s \(test value\)/);
  tokens = await createTestIssuer();
  custody = await createService(
    custodyService,
    {
      ATLAS_ENV: 'test',
      LOG_LEVEL: 'silent',
      PORT: '0',
      OIDC_ISSUER_URL: TEST_ISSUER,
      SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
      OUTBOX_RELAY_INTERVAL_MS: '60000',
      CUSTODY_REQUEST_SWEEP_INTERVAL_MS: '200',
      CUSTODY_RETENTION_INTERVAL_MS: '300',
      RABBITMQ_URL: brokerUrl('custody-service'),
      DATABASE_URL: db.roleUrl('custody-service'),
      PLATFORM_DATABASE_URL: db.platformRoleUrl('custody-service'),
    },
    {
      overrides: {
        keySet: tokens.keySet,
        principals: staticPrincipals(
          Object.fromEntries([requester, approver, third, reader].map((p) => [p.subject, p])),
        ),
        tokens: tokens.tokenProvider('custody-service'),
      },
    },
  );
  cleanup.push(() => custody.stop());
}, 120_000);

afterAll(async () => {
  for (const connector of connectors.values()) await connector.close().catch(() => undefined);
  for (const step of cleanup.reverse()) await step().catch(() => undefined);
});

describe('two-person replay (AM-13)', () => {
  it('replays only after somebody else approved the exact request, and records both people', async () => {
    const letter = await held(A);
    const req = await request(A, [letter.id]);
    expect(req.state).toBe('pending');
    // The digest is the SHA-256 of the canonical text, and the text is RFC 8785 of what it does.
    const [stored] = await admin<{ payload_digest: Buffer }>(
      'SELECT payload_digest FROM ops.dead_letter WHERE id = $1',
      [letter.id],
    );
    expect(req.canonical).toBe(
      jcs({
        action: 'replay',
        items: [{ deadLetter: letter.id, payloadDigest: stored!.payload_digest.toString('hex') }],
        owner: A,
        reason: REASON,
        request: req.id,
        requestedBy: requester.userId,
      }),
    );
    expect(req.digest).toBe(createHash('sha256').update(req.canonical, 'utf8').digest('hex'));
    // Not executable before approval.
    expect((await execute(req, A)).statusCode).toBe(409);

    const approved = await decide(req, A);
    expect(approved.statusCode, approved.body).toBe(200);
    expect((approved.json() as { data: PrivilegedRequest }).data).toMatchObject({
      state: 'approved',
      approvedBy: approver.userId,
    });

    const executed = await execute(req, A);
    expect(executed.statusCode, executed.body).toBe(200);
    expect(executed.json().data).toMatchObject({
      action: 'replay',
      result: { replayed: [letter.id] },
    });
    expect(await stateOf(req.id)).toBe('executed');
    expect((await letterOf(A, letter.id)).state).toBe('replayed');
    expect(
      await admin(
        'SELECT operator, approved_by, published FROM ops.dead_letter_replay WHERE id = $1',
        [req.id],
      ),
    ).toEqual([{ operator: requester.userId, approved_by: approver.userId, published: true }]);
    expect(await outboxActions(req.id)).toEqual([
      'messaging.dead-letter.request-created:success',
      'messaging.dead-letter.request-approved:success',
    ]);
    expect(await outboxActions(letter.id)).toEqual([
      'messaging.dead-letter.replay-requested:success',
    ]);
    // An executed request is terminal. Even a superuser writing a row the CHECK constraints accept cannot
    // re-open it so that it executes a second time.
    await expect(
      admin(
        "UPDATE ops.privileged_request SET state = 'approved', closed_at = NULL, closed_by = NULL WHERE id = $1",
        [req.id],
      ),
    ).rejects.toThrow(/cannot go from executed to approved/);
  });

  it('serialises any accepted reason as RFC 8785 does, and refuses control characters (AM-04 narrowing)', async () => {
    // The database escapes only `"` and `\`. That is RFC 8785 only if nothing else that needs escaping
    // can reach it: these reasons exercise everything else a reason may contain.
    const reasons = [
      'Quote " and backslash \\ in change 812',
      'Looks like an escape: \\u0022 and \\n, change 812',
      'Non-ASCII: café, Zürich, 東京, change 812',
      'Astral: 𝄞 and 😀 in change 812, outside the BMP',
      'Solidus / tilde ~ and NBSP in change 812',
      'Line separator   and paragraph separator   in change 812',
    ];
    for (const reason of reasons) {
      const letter = await held(A);
      const req = await request(A, [letter.id], 'replay', reason);
      const [stored] = await admin<{ payload_digest: Buffer }>(
        'SELECT payload_digest FROM ops.dead_letter WHERE id = $1',
        [letter.id],
      );
      expect(req.canonical, reason).toBe(
        jcs({
          action: 'replay',
          items: [{ deadLetter: letter.id, payloadDigest: stored!.payload_digest.toString('hex') }],
          owner: A,
          reason,
          request: req.id,
          requestedBy: requester.userId,
        }),
      );
      expect(req.digest, reason).toBe(
        createHash('sha256').update(req.canonical, 'utf8').digest('hex'),
      );
    }
    // Control characters would need escapes the database does not write: refused before any row exists.
    const letter = await held(A);
    for (const reason of [
      'Tab\there in change 812',
      'Newline\nin change 812',
      'Bell\u0007 in change 812',
      'Delete\u007f in change 812',
      'Next line\u0085 in change 812',
    ]) {
      const response = await call(requester, 'POST', '/v1/dead-letters/requests', {
        action: 'replay',
        owner: A,
        ids: [letter.id],
        reason,
      });
      expect(response.statusCode, JSON.stringify(reason)).toBe(400);
    }
  });

  it('refuses a person deciding their own request, in the service and declaratively in the database', async () => {
    const letter = await held(A);
    const req = await request(A, [letter.id], 'replay', REASON, third);
    const response = await decide(req, A, third);
    expect(response.statusCode).toBe(403);
    expect(await stateOf(req.id)).toBe('pending');
    expect(await outboxActions(req.id)).toContain(
      'messaging.dead-letter.request-decide-refused:failure',
    );
    // Even a superuser cannot record such a decision: the CHECK constraint holds.
    await expect(
      admin(
        `INSERT INTO ops.privileged_decision (request_id, tenant_id, requested_by, digest, decided_by, decision, auth_time, amr)
         SELECT id, tenant_id, requested_by, digest, requested_by, 'approve', now(), '{otp}' FROM ops.privileged_request WHERE id = $1`,
        [req.id],
      ),
    ).rejects.toThrow(/privileged_decision_other_person/);
  });

  it('refuses an approval of anything but the exact digest, and a decision for another digest cannot exist', async () => {
    const letter = await held(A);
    const req = await request(A, [letter.id]);
    const wrong = await decide({ id: req.id, digest: 'a'.repeat(64) }, A);
    expect(wrong.statusCode).toBe(409);
    expect(await stateOf(req.id)).toBe('pending');
    await expect(
      admin(
        `INSERT INTO ops.privileged_decision (request_id, tenant_id, requested_by, digest, decided_by, decision, auth_time, amr)
         SELECT id, tenant_id, requested_by, sha256('other'), 'someone-else', 'approve', now(), '{otp}' FROM ops.privileged_request WHERE id = $1`,
        [req.id],
      ),
    ).rejects.toThrow(/privileged_decision_binding/);
  });

  it('makes the request immutable and its digest a function of its columns (AM-05)', async () => {
    const letter = await held(A);
    const req = await request(A, [letter.id]);
    await expect(
      admin(
        "UPDATE ops.privileged_request SET reason = 'A different reason, changed later' WHERE id = $1",
        [req.id],
      ),
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      admin(
        `INSERT INTO ops.privileged_request (id, action, tenant_id, dead_letter_ids, payload_digests, reason, requested_by, canonical, digest, expires_at, requested_at)
         SELECT gen_random_uuid(), action, tenant_id, dead_letter_ids, payload_digests, reason, requested_by, canonical, digest, expires_at, requested_at
           FROM ops.privileged_request WHERE id = $1`,
        [req.id],
      ),
    ).rejects.toThrow(/privileged_request_canonical/);
    await expect(
      admin(
        "UPDATE ops.privileged_request SET state = 'executed', closed_at = now(), closed_by = 'x' WHERE id = $1",
        [req.id],
      ),
    ).rejects.toThrow(/cannot go from pending to executed/);
  });

  it('lets only the requester or the approver execute, once, even when executions race', async () => {
    const letters = [await held(A), await held(A)];
    const req = await request(
      A,
      letters.map((l) => l.id),
    );
    expect((await decide(req, A)).statusCode).toBe(200);
    expect((await execute(req, A, third)).statusCode).toBe(403);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => execute(req, A, i % 2 ? approver : requester)),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    expect(
      await admin('SELECT count(*)::int AS n FROM ops.dead_letter_replay WHERE id = $1', [req.id]),
    ).toEqual([{ n: 2 }]);
  });

  it('revalidates at execution: a dead letter that changed since approval stops the request', async () => {
    const letter = await held(A);
    const req = await request(A, [letter.id]);
    expect((await decide(req, A)).statusCode).toBe(200);
    // Discarded by another approved request in the meantime.
    const discard = await request(
      A,
      [letter.id],
      'discard',
      'Duplicate of an event already applied, ticket 77',
    );
    expect((await decide(discard, A)).statusCode).toBe(200);
    expect((await execute(discard, A)).statusCode).toBe(200);
    expect((await execute(req, A)).statusCode).toBe(409);
    expect(await stateOf(req.id)).toBe('approved');
  });

  it('records rejection (with a reason) and cancellation, after which nothing executes', async () => {
    const one = await request(A, [(await held(A)).id]);
    expect((await decide(one, A, approver, { decision: 'reject' })).statusCode).toBe(400);
    const rejected = await decide(one, A, approver, {
      decision: 'reject',
      reason: 'No evidence the consumer is fixed yet',
    });
    expect(rejected.statusCode, rejected.body).toBe(200);
    expect((await execute(one, A)).statusCode).toBe(409);

    const two = await request(A, [(await held(A)).id]);
    expect(
      (await call(third, 'POST', `/v1/dead-letters/requests/${two.id}/cancellation`, { owner: A }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await call(requester, 'POST', `/v1/dead-letters/requests/${two.id}/cancellation`, {
          owner: A,
        })
      ).statusCode,
    ).toBe(200);
    expect((await decide(two, A)).statusCode).toBe(409);
    expect(await outboxActions(one.id)).toContain('messaging.dead-letter.request-rejected:success');
    expect(await outboxActions(two.id)).toContain(
      'messaging.dead-letter.request-cancelled:success',
    );
  });

  it('has no single-person route where the deployment does not list it', async () => {
    const letter = await held(A);
    const response = await call(third, 'POST', '/v1/dead-letters/replays', {
      owner: A,
      ids: [letter.id],
      reason: REASON,
    });
    expect(response.statusCode).toBe(403);
    expect((await letterOf(A, letter.id)).state).toBe('held');
  });
});

describe('approver authentication (D-6, AM-14 mechanism)', () => {
  it('needs a recent sign-in, read from the verified token', async () => {
    const req = await request(A, [(await held(A)).id]);
    const now = Math.floor(Date.now() / 1000);
    expect((await decide(req, A, approver, {}, { authTime: now - 3600 })).statusCode).toBe(403);
    expect((await decide(req, A, approver, {}, { authTime: null })).statusCode).toBe(403);
    expect((await decide(req, A, approver, {}, { authTime: now + 3600 })).statusCode).toBe(403);
    expect(await outboxActions(req.id)).toContain(
      'messaging.dead-letter.request-decide-refused:failure',
    );
    expect((await decide(req, A, approver, {}, { authTime: now - 10 })).statusCode).toBe(200);
  });

  it('needs a hardware key where the policy requires one, and refuses everything without a policy', async () => {
    const first = await request(A, [(await held(A)).id]);
    const second = await request(A, [(await held(A)).id]);
    await migrator('UPDATE ops.approval_policy SET require_hwk = true');
    try {
      expect((await decide(first, A, approver, {}, { amr: ['pwd', 'otp'] })).statusCode).toBe(403);
      expect(
        (await decide(first, A, approver, {}, { amr: ['pwd', 'otp', 'hwk'] })).statusCode,
      ).toBe(200);
      await migrator('UPDATE ops.approval_policy SET freshness_seconds = NULL');
      const unset = await decide(second, A, approver, {}, { amr: ['pwd', 'otp', 'hwk'] });
      expect(unset.statusCode).toBe(403);
      expect(unset.json().detail).toMatch(/approval policy/);
    } finally {
      await migrator('UPDATE ops.approval_policy SET require_hwk = false, freshness_seconds = 300');
    }
  });
});

describe('windows (D-11, AM-03)', () => {
  it('refuses a decision after 24 hours and the sweep records the expiry', async () => {
    const letter = await held(A);
    const id = randomUUID();
    // A request made 25 hours ago (fixture; no clock shifting). Its columns satisfy every CHECK.
    await admin(
      `INSERT INTO ops.privileged_request (id, action, tenant_id, dead_letter_ids, payload_digests, reason, requested_by, canonical, digest, requested_at, expires_at)
       SELECT $1, 'replay', $2, ARRAY[d.id], ARRAY[d.payload_digest], $3, $4, c, sha256(convert_to(c, 'UTF8')), t, t + interval '24 hours'
         FROM ops.dead_letter d,
              LATERAL (SELECT now() - interval '25 hours' AS t) times,
              LATERAL (SELECT ops.privileged_request_canonical('replay', $2, ARRAY[d.id], ARRAY[d.payload_digest], $3, $1, $4) AS c) canon
        WHERE d.id = $5`,
      [id, A, REASON, requester.userId, letter.id],
    );
    await eventually(async () => (await stateOf(id)) === 'expired');
    expect(await outboxActions(id)).toEqual(['messaging.dead-letter.request-expired:success']);
    const [row] = await admin<{ closed_by: string }>(
      'SELECT closed_by FROM ops.privileged_request WHERE id = $1',
      [id],
    );
    expect(row!.closed_by).toBe('custody-service');
  });

  it('gives an approval at most four hours, and never beyond the request', async () => {
    const req = await request(A, [(await held(A)).id]);
    const decided = (await decide(req, A)).json() as { data: PrivilegedRequest };
    const window = Date.parse(decided.data.executeBefore!) - Date.parse(decided.data.approvedAt!);
    expect(window).toBe(4 * 3600 * 1000);
  });
});

describe('discard (D-7, AM-12)', () => {
  it('needs two people, purges the payload, keeps metadata and digest, and can never be replayed', async () => {
    const letter = await held(A);
    const [before] = await admin<{ payload_digest: Buffer }>(
      'SELECT payload_digest FROM ops.dead_letter WHERE id = $1',
      [letter.id],
    );
    const req = await request(
      A,
      [letter.id],
      'discard',
      'Poison message, superseded by event 9f3, ticket 12',
    );
    expect((await execute(req, A)).statusCode).toBe(409);
    expect((await decide(req, A)).statusCode).toBe(200);
    const done = await execute(req, A, approver);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().data).toMatchObject({
      action: 'discard',
      result: { discarded: [letter.id] },
    });
    const after = await letterOf(A, letter.id);
    expect(after).toMatchObject({
      state: 'discarded',
      payloadPurged: true,
      payloadBytes: 0,
      messageId: letter.messageId,
    });
    const [row] = await admin<{ payload_digest: Buffer }>(
      'SELECT payload_digest FROM ops.dead_letter WHERE id = $1',
      [letter.id],
    );
    expect(row!.payload_digest).toEqual(before!.payload_digest);
    expect(await outboxActions(letter.id)).toEqual(['messaging.dead-letter.discarded:success']);
    // No exit from discarded, by any route.
    const again = await call(requester, 'POST', '/v1/dead-letters/requests', {
      action: 'replay',
      owner: A,
      ids: [letter.id],
      reason: REASON,
    });
    expect(again.statusCode).toBe(409);
    await expect(
      admin("UPDATE ops.dead_letter SET state = 'held' WHERE id = $1", [letter.id]),
    ).rejects.toThrow(/cannot change/);
  });

  it('discards a dead letter nobody can be attributed (platform owner) only with approval', async () => {
    const letter = await held('platform', Buffer.from('not json at all'));
    expect(letter.attribution).toBe('unreadable');
    const replay = await call(requester, 'POST', '/v1/dead-letters/requests', {
      action: 'replay',
      owner: 'platform',
      ids: [letter.id],
      reason: REASON,
    });
    expect(replay.statusCode).toBe(409);
    const req = await request(
      'platform',
      [letter.id],
      'discard',
      'Unreadable message from a broken test producer',
    );
    expect((await decide(req, 'platform')).statusCode).toBe(200);
    expect((await execute(req, 'platform')).statusCode).toBe(200);
    expect((await letterOf('platform', letter.id)).state).toBe('discarded');
  });

  it('needs the discard permission to ask, and the approve permission to decide', async () => {
    const letter = await held(A);
    const asked = await call(approver, 'POST', '/v1/dead-letters/requests', {
      action: 'discard',
      owner: A,
      ids: [letter.id],
      reason: REASON,
    });
    expect(asked.statusCode).toBe(403);
    const req = await request(A, [letter.id], 'discard');
    expect((await decide(req, A, reader)).statusCode).toBe(403);
  });
});

describe('isolation (AM-21) and privileges', () => {
  it("keeps one issuer's requests out of another issuer's context", async () => {
    const req = await request(A, [(await held(A)).id]);
    expect((await decide(req, B)).statusCode).toBe(404);
    expect((await execute(req, B)).statusCode).toBe(404);
    const listed = await call(reader, 'GET', `/v1/dead-letters/requests?owner=${B}`);
    expect((listed.json() as { data: PrivilegedRequest[] }).data.map((r) => r.id)).not.toContain(
      req.id,
    );
    // An issuer's request is not reachable as a platform one either.
    expect((await decide(req, 'platform')).statusCode).toBe(404);
  });

  it('gives neither custody login any privilege on the new tables or a way around the functions', async () => {
    for (const url of [db.roleUrl('custody-service'), db.platformRoleUrl('custody-service')]) {
      await withClient(url, async (client) => {
        for (const sql of [
          'SELECT * FROM ops.privileged_request',
          'SELECT * FROM ops.privileged_decision',
          'SELECT * FROM ops.approval_policy',
          'UPDATE ops.approval_policy SET require_hwk = false',
          'DELETE FROM ops.privileged_request',
          "SELECT * FROM ops.lock_approved_request(gen_random_uuid(), NULL, 'replay', 'x')",
        ]) {
          await expect(client.query(sql), sql).rejects.toThrow(/permission denied/);
        }
      });
    }
  });

  it('owns every new SECURITY DEFINER function by the NOLOGIN definer', async () => {
    const rows = await admin<{ name: string; owner: string }>(
      `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
        WHERE p.pronamespace = 'ops'::regnamespace AND p.prosecdef
          -- The tenant-context foundation's own definer functions belong to the migrator (ADR-034).
          AND p.proname NOT IN ('begin_platform_context', 'begin_tenant_context', 'tenant_context_all', 'tenant_context_ids')`,
    );
    for (const { name, owner } of rows) expect(owner, name).toBe('atlas_ops_definer');
    expect(rows.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'create_privileged_request',
        'decide_privileged_request',
        'execute_replay_request',
        'execute_discard_request',
        'apply_custody_retention',
        'expire_privileged_request',
      ]),
    );
  });
});

describe('retention (D-2, D-3, AM-11)', () => {
  it('purges released payloads after 30 days and deletes terminal metadata after 400, never anything else', async () => {
    const recent = await held(A);
    const old = await held(A);
    const ancient = await held(A);
    const keep = await held(A);
    const set = (id: string, at: string) =>
      admin(
        `UPDATE ops.dead_letter SET state = 'replayed', replay_request = gen_random_uuid(),
                replaying_since = now() - $2::interval, replayed_at = now() - $2::interval WHERE id = $1`,
        [id, at],
      );
    await set(recent.id, '29 days');
    await set(old.id, '31 days');
    await set(ancient.id, '401 days');
    await admin("UPDATE ops.dead_letter SET held_at = now() - interval '500 days' WHERE id = $1", [
      keep.id,
    ]);

    await eventually(async () => (await letterOf(A, old.id))?.payloadPurged);
    await eventually(async () => !(await list(A)).some((l) => l.id === ancient.id));
    expect((await letterOf(A, recent.id)).payloadPurged).toBe(false);
    expect(await letterOf(A, keep.id)).toMatchObject({ state: 'held', payloadPurged: false });
    // Even a superuser cannot delete what is not yet due.
    await expect(admin('DELETE FROM ops.dead_letter WHERE id = $1', [recent.id])).rejects.toThrow(
      /400 days/,
    );
    await expect(admin('DELETE FROM ops.dead_letter WHERE id = $1', [keep.id])).rejects.toThrow(
      /400 days/,
    );
  });

  it('keeps requests and decisions for 400 days after they closed', async () => {
    const req = await request(A, [(await held(A)).id]);
    expect((await decide(req, A)).statusCode).toBe(200);
    expect(
      (
        await call(requester, 'POST', `/v1/dead-letters/requests/${req.id}/cancellation`, {
          owner: A,
        })
      ).statusCode,
    ).toBe(200);
    await expect(
      admin('DELETE FROM ops.privileged_decision WHERE request_id = $1', [req.id]),
    ).rejects.toThrow(/400 days/);
    await expect(
      admin('DELETE FROM ops.privileged_request WHERE id = $1', [req.id]),
    ).rejects.toThrow(/400 days/);
    await expect(
      admin("UPDATE ops.privileged_decision SET decision = 'reject' WHERE request_id = $1", [
        req.id,
      ]),
    ).rejects.toThrow(/400 days/);
  });
});
