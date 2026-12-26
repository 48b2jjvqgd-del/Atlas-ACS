import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { definition } from '@atlas/api-gateway/service';
import { ValkeyOutbox } from '@atlas/api-gateway/valkey-outbox';
import type { EventEnvelope, Principal } from '@atlas/contracts';
import { createLogger } from '@atlas/observability';
import {
  createService,
  EventPublisher,
  type RabbitMqConnector,
  type RunningService,
} from '@atlas/service-kit';
import { createTestIssuer, TEST_ISSUER, type TestIssuer } from '@atlas/service-kit/testing';
import type * as os from 'node:os';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * DEFECT CHARACTERISATION TESTS for VK-1 and VK-2 (docs/security/LIFECYCLE_BLOCKER_REGISTER.md;
 * evidence in tests/evidence/gateway/README.md). VK-4 was characterised here until its correction;
 * its regression tests are now in gateway-session-revocation.test.ts.
 *
 * These tests assert the CURRENT, DEFECTIVE behaviour. A pass means "the defect is still present
 * exactly as recorded"; it is NOT evidence of correct behaviour and passes no gate. When a defect
 * is fixed, its test fails and must be replaced by a regression test asserting the corrected
 * behaviour (each test names the assertion to invert).
 *
 * They inject faults into Valkey (ACL changes, maxmemory, FLUSHDB), so they run ONLY against a
 * dedicated, disposable, empty Valkey given in ATLAS_DEFECT_VALKEY_URL, and are skipped otherwise.
 * They refuse to run against the development Valkey (VALKEY_URL) or a non-empty instance.
 * Real code under test: the api-gateway service definition, SessionStore and ValkeyOutbox. Replaced
 * edges, as in gateway-sessions.test.ts: the OIDC client, identity-service (fake fetch) and the
 * broker (unreachable, or a stub publisher for VK-2). All data is synthetic.
 */
const DEDICATED = process.env.ATLAS_DEFECT_VALKEY_URL;

// ---------------------------------------------------------------- hostname seam (VK-2)
const host = vi.hoisted(() => ({ name: 'gw-test-default' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    default: { ...actual, hostname: () => host.name },
    hostname: () => host.name,
  };
});

// ---------------------------------------------------------------- fake identity provider
const idp = vi.hoisted(() => ({
  next: undefined as undefined | { subject: string; accessToken: string },
}));
vi.mock('../../services/api-gateway/src/oidc.js', () => ({
  createOidcClient: () => ({
    accountUrl: 'https://idp.test/account',
    async startSignIn() {
      const state = randomBytes(16).toString('base64url');
      return { url: `https://idp.test/auth?state=${state}`, state, nonce: 'n', codeVerifier: 'v' };
    },
    async completeSignIn() {
      if (!idp.next) throw new Error('no sign-in prepared');
      const { subject, accessToken } = idp.next;
      idp.next = undefined;
      return {
        accessToken,
        refreshToken: null,
        idToken: null,
        expiresAt: Date.now() + 300_000,
        subject,
        amr: ['pwd', 'otp'],
        idpSessionId: `sid-${subject}`,
      };
    },
    async refresh() {
      throw new Error('not used');
    },
    async revoke() {},
    endSessionUrl: () => 'https://idp.test/logout',
  }),
}));

// ---------------------------------------------------------------- fake identity-service
const principals = new Map<string, Principal>();
const identityService: typeof fetch = async (input) => {
  const path = new URL(typeof input === 'string' ? input : (input as Request).url).pathname;
  const match = /^\/v1\/internal\/principals\/([^/]+)(\/sign-ins)?$/.exec(path);
  if (!match) return new Response('{}', { status: 404 });
  const subject = decodeURIComponent(match[1]!);
  const principal = principals.get(subject) ?? {
    userId: randomUUID(),
    subject,
    email: `${subject}@example.test`,
    displayName: `User ${subject}`,
    status: 'active' as const,
    platformPermissions: [],
    tenants: [],
    platformRoles: [],
  };
  principals.set(subject, principal);
  return new Response(
    JSON.stringify({
      data: principal,
      meta: { correlationId: 'identity-fake-0001', apiVersion: 'v1' },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
};

// ---------------------------------------------------------------- harness
const SESSION = '__Host-atlas_session';
const LOGIN = '__Host-atlas_login';
const OUTBOX = 'atlas:api-gateway:outbox';
const storageKey = (id: string) =>
  `atlas:api-gateway:session:${createHash('sha256').update(id).digest('hex')}`;
const newAddress = () =>
  `2001:db8::${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}`;

function cookieFrom(setCookie: string | string[] | undefined, name: string) {
  for (const header of [setCookie ?? []].flat()) {
    const [pair] = header.split(';');
    const index = pair!.indexOf('=');
    if (pair!.slice(0, index) === name) return decodeURIComponent(pair!.slice(index + 1));
  }
  return undefined;
}

let issuer: TestIssuer;
let gateway: RunningService<NonNullable<typeof definition.configShape>>;
let admin: Redis;

/** Every fault is undone after each test, even when an assertion fails. */
async function clearFaults() {
  await admin.call('ACL', 'SETUSER', 'default', '+@all');
  await admin.config('SET', 'maxmemory', '0');
}

/** Audit actions currently queued in the gateway outbox. */
async function queuedActions(): Promise<string[]> {
  return (await admin.lrange(OUTBOX, 0, -1)).map(
    (raw) => (JSON.parse(raw) as { envelope: { data: { action: string } } }).envelope.data.action,
  );
}

async function signIn(subject: string, remoteAddress: string) {
  const login = await gateway.app.inject({
    method: 'GET',
    url: '/v1/auth/login?returnTo=/issuers',
    remoteAddress,
  });
  expect(login.statusCode, login.body).toBe(302);
  const state = cookieFrom(login.headers['set-cookie'], LOGIN)!;
  idp.next = { subject, accessToken: await issuer.userToken(subject, { amr: ['pwd', 'otp'] }) };
  const callback = await gateway.app.inject({
    method: 'GET',
    url: `/v1/auth/callback?code=c&state=${encodeURIComponent(state)}`,
    remoteAddress,
    headers: { cookie: `${LOGIN}=${state}` },
  });
  return { callback, id: cookieFrom(callback.headers['set-cookie'], SESSION) };
}

const getSession = (id: string) =>
  gateway.app.inject({
    method: 'GET',
    url: '/v1/session',
    remoteAddress: newAddress(),
    headers: { cookie: `${SESSION}=${id}` },
  });

describe.skipIf(!DEDICATED)('gateway defect characterisation (dedicated Valkey only)', () => {
  beforeAll(async () => {
    const target = new URL(DEDICATED!);
    if (process.env.VALKEY_URL) {
      const shared = new URL(process.env.VALKEY_URL);
      if (shared.host === target.host) {
        throw new Error('ATLAS_DEFECT_VALKEY_URL must not be the development Valkey (VALKEY_URL)');
      }
    }
    admin = new Redis(DEDICATED!, { maxRetriesPerRequest: 1 });
    const keyspace = await admin.info('keyspace');
    if (/^db\d+:keys=/m.test(keyspace)) {
      throw new Error('ATLAS_DEFECT_VALKEY_URL must point to an empty, disposable Valkey');
    }
    issuer = await createTestIssuer();
    gateway = await createService(
      definition,
      {
        ATLAS_ENV: 'test',
        LOG_LEVEL: 'silent',
        PORT: '0',
        VALKEY_URL: DEDICATED!,
        RABBITMQ_URL: 'amqp://x:x@127.0.0.1:1',
        OIDC_ISSUER_URL: TEST_ISSUER,
        SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
        OIDC_CLIENT_SECRET: 'test-gateway-secret-0123456789',
        SESSION_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        RATE_LIMIT_MAX: '1000',
        RATE_LIMIT_SIGN_IN_MAX: '1000',
      },
      {
        overrides: {
          keySet: issuer.keySet,
          tokens: issuer.tokenProvider('api-gateway'),
          fetch: identityService,
        },
      },
    );
    await gateway.start();
    // Stop the relay: with RabbitMQ unreachable it only retries, but it must not move items out
    // of the queue while a test inspects it.
    const client = gateway.context.infrastructure.valkey!.client;
    for (let waited = 0; client.status !== 'ready'; waited += 50) {
      if (waited > 10_000) throw new Error(`gateway Valkey connection not ready: ${client.status}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearFaults();
    await admin.flushdb();
  });

  afterAll(async () => {
    await gateway?.stop();
    if (admin) {
      await clearFaults().catch(() => undefined);
      await admin.flushdb().catch(() => undefined);
      admin.disconnect();
    }
  });

  // -------------------------------------------------------------- VK-1
  describe('VK-1: audit enqueue failure is swallowed', () => {
    it('DEFECT: sign-in succeeds with no auth.signed-in event when only LPUSH fails', async () => {
      await admin.call('ACL', 'SETUSER', 'default', '-lpush');
      const { callback, id } = await signIn(`vk-${randomUUID()}`, newAddress());
      await clearFaults();
      expect(callback.statusCode).toBe(302); // FIX (fail closed): expect an error and no cookie
      expect(id).toBeTruthy();
      expect(await admin.exists(storageKey(id!))).toBe(1);
      expect(await queuedActions()).toEqual([]);
      expect((await getSession(id!)).statusCode).toBe(200);
    });

    it('control: without the fault, sign-in queues auth.signed-in', async () => {
      const { callback } = await signIn(`vk-${randomUUID()}`, newAddress());
      expect(callback.statusCode).toBe(302);
      expect(await queuedActions()).toContain('auth.signed-in');
    });
  });

  // -------------------------------------------------------------- VK-2
  describe('VK-2: processing list stranded after a recreate with a new hostname', () => {
    const logger = createLogger({
      service: 'it',
      version: '0',
      environment: 'test',
      level: 'silent',
    });
    const prefix = `vk2-${randomBytes(3).toString('hex')}:`;
    const envelope = (label: string): EventEnvelope => ({
      specversion: '1.0',
      id: randomUUID(),
      source: 'urn:atlas:service:api-gateway',
      type: 'atlas.platform.activity-recorded.v1',
      time: new Date().toISOString(),
      datacontenttype: 'application/json',
      dataschema: 'urn:atlas:contract:event:atlas.platform.activity-recorded.v1',
      correlationid: randomUUID(),
      data: { synthetic: true, label },
    });
    class StubPublisher extends EventPublisher {
      readonly delivered: string[] = [];
      constructor(private readonly hang = false) {
        super({} as RabbitMqConnector, 'api-gateway');
      }
      override async publishEnvelope(item: EventEnvelope): Promise<void> {
        if (this.hang) await new Promise(() => undefined); // dies before the broker confirms
        this.delivered.push(item.id);
      }
    }
    const outboxAs = (name: string, publisher: StubPublisher) => {
      host.name = name;
      const redis = new Redis(DEDICATED!, { keyPrefix: prefix, maxRetriesPerRequest: 1 });
      return { outbox: new ValkeyOutbox(redis, publisher, logger), redis };
    };

    it('DEFECT: a new hostname never relays or counts the old in-flight item; the old hostname does', async () => {
      const first = envelope('e1');
      const a = outboxAs('gw-a', new StubPublisher(true));
      await a.outbox.enqueue(first);
      await a.outbox.enqueue(envelope('e2'));
      void a.outbox.drain(); // LMOVEs e1 to outbox:processing:gw-a, then never confirms
      for (let i = 0; (await admin.llen(`${prefix}outbox:processing:gw-a`)) === 0; i++) {
        if (i > 100) throw new Error('item never reached the processing list');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      a.redis.disconnect(); // the old container is gone

      const bPublisher = new StubPublisher();
      const b = outboxAs('gw-b', bPublisher);
      for (let i = 0; i < 3; i++) await b.outbox.drain();
      expect(bPublisher.delivered).not.toContain(first.id); // FIX: expect it to be relayed
      expect(await b.outbox.pending()).toBe(0); // FIX: expect the stranded item to be counted
      expect(await admin.lrange(`${prefix}outbox:processing:gw-a`, 0, -1)).toHaveLength(1);
      b.redis.disconnect();

      // Control: the same hostname comes back and relays it.
      const aPublisher = new StubPublisher();
      const again = outboxAs('gw-a', aPublisher);
      await again.outbox.drain();
      expect(aPublisher.delivered).toContain(first.id);
      expect(await admin.llen(`${prefix}outbox:processing:gw-a`)).toBe(0);
      again.redis.disconnect();
    });
  });
});
