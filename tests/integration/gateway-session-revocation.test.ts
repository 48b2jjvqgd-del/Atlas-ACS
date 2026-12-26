import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { definition } from '@atlas/api-gateway/service';
import { csrfHeader, type Principal } from '@atlas/contracts';
import { createService, type RunningService } from '@atlas/service-kit';
import { createTestIssuer, TEST_ISSUER, type TestIssuer } from '@atlas/service-kit/testing';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { REVOCATION_MARGIN_MS, SessionStore } from '../../services/api-gateway/src/sessions.js';

/**
 * VK-4 REGRESSION TESTS: sign-out revokes the server-side session, never reports a failed
 * revocation as success, and a revoked session cannot be restored or extended
 * (docs/security/LIFECYCLE_BLOCKER_REGISTER.md, VK-4).
 *
 * Two gateway instances share the Valkey and the session key, as in a multi-instance deployment.
 * They inject faults into Valkey (ACL changes, maxmemory, FLUSHDB), so they run ONLY against a
 * dedicated, disposable, empty Valkey given in ATLAS_DEFECT_VALKEY_URL, and are skipped otherwise.
 * They refuse to run against the development Valkey (VALKEY_URL) or a non-empty instance.
 * Real code under test: the api-gateway service definition and SessionStore, through the real
 * sign-in flow. Replaced edges, as in gateway-sessions.test.ts: the OIDC client (which records
 * refresh-token revocations) and identity-service (fake fetch). RabbitMQ is unreachable, so audit
 * events stay queued in Valkey where the tests read them. All data is synthetic.
 */
const DEDICATED = process.env.ATLAS_DEFECT_VALKEY_URL;

// ---------------------------------------------------------------- fake identity provider
const idp = vi.hoisted(() => ({
  next: undefined as undefined | { subject: string; accessToken: string },
  revoked: [] as string[],
  /** When set, token refresh succeeds after awaiting this hook (used to hold a refresh open). */
  onRefresh: undefined as undefined | (() => Promise<void>),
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
        refreshToken: `synthetic-refresh-${subject}`,
        idToken: 'synthetic-id-token',
        expiresAt: Date.now() + 300_000,
        subject,
        amr: ['pwd', 'otp'],
        idpSessionId: `sid-${subject}`,
      };
    },
    async refresh(refreshToken: string) {
      if (!idp.onRefresh) throw new Error('refresh not enabled in this test');
      await idp.onRefresh();
      return {
        accessToken: `refreshed-${refreshToken}`,
        refreshToken: `${refreshToken}-rotated`,
        idToken: 'synthetic-id-token',
        expiresAt: Date.now() + 3_600_000,
      };
    },
    async revoke(refreshToken: string) {
      idp.revoked.push(refreshToken);
    },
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
const ORIGIN = 'http://localhost:8080';
const OUTBOX = 'atlas:api-gateway:outbox';
const storageKey = (id: string) =>
  `atlas:api-gateway:session:${createHash('sha256').update(id).digest('hex')}`;
const markerKey = (id: string) =>
  `atlas:api-gateway:session-revoked:${createHash('sha256').update(id).digest('hex')}`;
/** Shared by every gateway instance in this file, as in a real multi-instance deployment. */
const SESSION_ENCRYPTION_KEY = randomBytes(32).toString('hex');
const ABSOLUTE_TIMEOUT_MS = 8 * 3600_000; // the gateway default
const newAddress = () =>
  `2001:db8::${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}`;

type Gateway = RunningService<NonNullable<typeof definition.configShape>>;
let issuer: TestIssuer;
/** Two independent gateway instances (separate processes' worth of state, one Valkey). */
let gateway: Gateway;
let gatewayB: Gateway;
let admin: Redis;

async function startGateway(extraEnv: Record<string, string> = {}): Promise<Gateway> {
  const instance = await createService(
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
      SESSION_ENCRYPTION_KEY,
      RATE_LIMIT_MAX: '1000',
      RATE_LIMIT_SIGN_IN_MAX: '1000',
      ...extraEnv,
    },
    {
      overrides: {
        keySet: issuer.keySet,
        tokens: issuer.tokenProvider('api-gateway'),
        fetch: identityService,
      },
    },
  );
  await instance.start();
  const client = instance.context.infrastructure.valkey!.client;
  for (let waited = 0; client.status !== 'ready'; waited += 50) {
    if (waited > 10_000) throw new Error(`gateway Valkey connection not ready: ${client.status}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return instance;
}

function setCookieFor(headers: Record<string, unknown>, name: string): string | undefined {
  return [(headers['set-cookie'] as string | string[] | undefined) ?? []]
    .flat()
    .find((header) => header.startsWith(`${name}=`));
}

/** The response expires the browser's session cookie (empty value, Max-Age=0). */
function expectCookieExpired(headers: Record<string, unknown>) {
  const cookie = setCookieFor(headers, SESSION);
  expect(cookie, 'a Set-Cookie for the session cookie').toBeDefined();
  expect(cookie).toMatch(new RegExp(`^${SESSION}=;`));
  expect(cookie).toMatch(/Max-Age=0/);
}

async function clearFaults() {
  await admin.call('REPLICAOF', 'NO', 'ONE');
  await admin.call('ACL', 'SETUSER', 'default', '+@all');
  await admin.config('SET', 'maxmemory', '0');
}

async function queuedActions(): Promise<{ action: string; outcome: string }[]> {
  return (await admin.lrange(OUTBOX, 0, -1)).map((raw) => {
    const { data } = (
      JSON.parse(raw) as { envelope: { data: { action: string; outcome: string } } }
    ).envelope;
    return { action: data.action, outcome: data.outcome };
  });
}

async function signIn(subject: string) {
  const remoteAddress = newAddress();
  const login = await gateway.app.inject({
    method: 'GET',
    url: '/v1/auth/login?returnTo=/issuers',
    remoteAddress,
  });
  expect(login.statusCode, login.body).toBe(302);
  const state = /^__Host-atlas_login=([^;]*)/.exec(setCookieFor(login.headers, LOGIN) ?? '')?.[1];
  idp.next = { subject, accessToken: await issuer.userToken(subject, { amr: ['pwd', 'otp'] }) };
  const callback = await gateway.app.inject({
    method: 'GET',
    url: `/v1/auth/callback?code=c&state=${state}`,
    remoteAddress,
    headers: { cookie: `${LOGIN}=${state}` },
  });
  const id = /^__Host-atlas_session=([^;]+)/.exec(
    setCookieFor(callback.headers, SESSION) ?? '',
  )?.[1];
  return { callback, id: id ? decodeURIComponent(id) : undefined };
}

const getSession = (id: string, target: Gateway = gateway) =>
  target.app.inject({
    method: 'GET',
    url: '/v1/session',
    remoteAddress: newAddress(),
    headers: { cookie: `${SESSION}=${id}` },
  });

const logout = (
  id: string | undefined,
  headers: Record<string, string> = {},
  target: Gateway = gateway,
) =>
  target.app.inject({
    method: 'POST',
    url: '/v1/auth/logout',
    remoteAddress: newAddress(),
    headers: { ...(id ? { cookie: `${SESSION}=${id}` } : {}), origin: ORIGIN, ...headers },
  });

async function freshSession() {
  const subject = `vk4-${randomUUID()}`;
  const { callback, id } = await signIn(subject);
  expect(callback.statusCode, callback.body).toBe(302);
  const view = await getSession(id!);
  expect(view.statusCode, view.body).toBe(200);
  const csrfToken = (view.json() as { data: { csrfToken: string } }).data.csrfToken;
  return { id: id!, csrfToken, subject, csrf: { [csrfHeader]: csrfToken } };
}

/** Makes the next requests run `ms` later, as if the user had been idle (Date only). */
function advanceClock(ms: number) {
  const real = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ms);
}

async function waitFor(condition: () => Promise<boolean>, what: string, timeoutMs = 5_000) {
  for (let waited = 0; !(await condition()); waited += 50) {
    if (waited > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.skipIf(!DEDICATED)('VK-4: sign-out session revocation (dedicated Valkey only)', () => {
  beforeAll(async () => {
    const target = new URL(DEDICATED!);
    if (process.env.VALKEY_URL && new URL(process.env.VALKEY_URL).host === target.host) {
      throw new Error('ATLAS_DEFECT_VALKEY_URL must not be the development Valkey (VALKEY_URL)');
    }
    admin = new Redis(DEDICATED!, { maxRetriesPerRequest: 1 });
    if (/^db\d+:keys=/m.test(await admin.info('keyspace'))) {
      throw new Error('ATLAS_DEFECT_VALKEY_URL must point to an empty, disposable Valkey');
    }
    issuer = await createTestIssuer();
    gateway = await startGateway();
    gatewayB = await startGateway();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearFaults();
    await admin.flushdb();
    idp.revoked.length = 0;
    idp.onRefresh = undefined;
  });

  afterAll(async () => {
    await gateway?.stop();
    await gatewayB?.stop();
    if (admin) {
      await clearFaults().catch(() => undefined);
      await admin.flushdb().catch(() => undefined);
      admin.disconnect();
    }
  });

  // -------------------------------------------------------------- normal operation
  it('normal sign-out deletes the server-side session, expires the cookie, and the old id is refused', async () => {
    const { id, csrf, subject } = await freshSession();
    advanceClock(61_000);
    const out = await logout(id, csrf);
    expect(out.statusCode, out.body).toBe(200);
    expect(out.json()).toMatchObject({ data: { endSessionUrl: 'https://idp.test/logout' } });
    expectCookieExpired(out.headers);
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect(await admin.pttl(markerKey(id))).toBeGreaterThanOrEqual(ABSOLUTE_TIMEOUT_MS);
    expect((await getSession(id)).statusCode).toBe(401);
    // Provider side: only the grant revocation is requested; the SSO session ends only if the
    // browser follows endSessionUrl, which the audit record states explicitly.
    expect(idp.revoked).toEqual([`synthetic-refresh-${subject}`]);
    const event = (await admin.lrange(OUTBOX, 0, -1))
      .map(
        (raw) => (JSON.parse(raw) as { envelope: { data: Record<string, unknown> } }).envelope.data,
      )
      .find((data) => data.action === 'auth.signed-out');
    expect(event).toMatchObject({
      outcome: 'success',
      metadata: {
        localSession: 'revoked',
        'provider.grantRevocation': 'succeeded',
        'provider.logout': 'redirect-issued',
      },
    });
  });

  it('still refuses a sign-out without the CSRF token, and keeps the session', async () => {
    const { id } = await freshSession();
    const out = await logout(id, { [csrfHeader]: SessionStore.newCsrfToken() });
    expect(out.statusCode).toBe(403);
    expect(await admin.exists(storageKey(id))).toBe(1);
  });

  // -------------------------------------------------------------- refused writes
  it('original VK-4 fault (writes refused, deletes allowed): sign-out now really revokes', async () => {
    const { id, csrf } = await freshSession();
    advanceClock(61_000); // the old route would have tried to save the slid expiry here
    await admin.config('SET', 'maxmemory', '1');
    const out = await logout(id, csrf);
    await clearFaults();
    expect(out.statusCode, out.body).toBe(200);
    expectCookieExpired(out.headers);
    expect(await admin.exists(storageKey(id))).toBe(0);
    // After the fault clears, the old session id cannot authenticate.
    expect((await getSession(id)).statusCode).toBe(401);
  });

  it('a refused delete is never reported as success: 503, cookie expired, id blocked, delete retried', async () => {
    const { id, csrf, subject } = await freshSession();
    await admin.call('ACL', 'SETUSER', 'default', '-del');
    const out = await logout(id, csrf);
    expect(out.statusCode, out.body).toBe(503);
    expect(out.json()).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(JSON.stringify(out.json())).toContain('could not be confirmed');
    expectCookieExpired(out.headers);
    // Honest state: the key is still there while the fault lasts...
    expect(await admin.exists(storageKey(id))).toBe(1);
    // ...but the old id is already refused by the gateway that took the sign-out, and by every
    // other instance: the revocation marker is written before the DEL that was refused.
    expect(await admin.exists(markerKey(id))).toBe(1);
    expect((await getSession(id)).statusCode).toBe(401);
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
    // and the provider grant was revoked to bound any other use.
    expect(idp.revoked).toEqual([`synthetic-refresh-${subject}`]);

    // After the fault clears, the deferred delete removes the session and the id stays refused.
    await clearFaults();
    await waitFor(async () => (await admin.exists(storageKey(id))) === 0, 'the deferred delete');
    expect((await getSession(id)).statusCode).toBe(401);
    expect(await queuedActions()).toContainEqual({ action: 'auth.signed-out', outcome: 'failure' });
  });

  it('with the store unreadable and undeletable, sign-out fails closed (403 without the CSRF header, else 503)', async () => {
    const { id, csrf } = await freshSession();
    await admin.call('ACL', 'SETUSER', 'default', '-get', '-del');
    const forged = await logout(id);
    expect(forged.statusCode).toBe(403);
    const out = await logout(id, csrf);
    expect(out.statusCode, out.body).toBe(503);
    expectCookieExpired(out.headers);
    await clearFaults();
    await waitFor(async () => (await admin.exists(storageKey(id))) === 0, 'the deferred delete');
    expect((await getSession(id)).statusCode).toBe(401);
  });

  // -------------------------------------------------------------- missing and repeated
  it('handles a missing session safely: no cookie, malformed cookie, unknown id', async () => {
    for (const out of [
      await logout(undefined),
      await logout('%E0%A4%A'),
      await logout(SessionStore.newId()),
    ]) {
      expect(out.statusCode, out.body).toBe(200);
      expect(out.json()).toMatchObject({ data: { endSessionUrl: null } });
      expectCookieExpired(out.headers);
    }
  });

  it('repeated sign-out is safe and idempotent', async () => {
    const { id, csrf } = await freshSession();
    const first = await logout(id, csrf);
    const second = await logout(id, csrf);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ data: { endSessionUrl: null } });
    expectCookieExpired(second.headers);
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect((await getSession(id)).statusCode).toBe(401);
    // One sign-out event, for the sign-out that actually revoked something.
    expect((await queuedActions()).filter((e) => e.action === 'auth.signed-out')).toHaveLength(1);
  });

  // -------------------------------------------------------------- concurrency
  it('a request that loaded the session before sign-out cannot restore or extend it', async () => {
    const { id, csrf } = await freshSession();
    let resumeLoad!: () => void;
    const gate = new Promise<void>((resolve) => (resumeLoad = resolve));
    let signalLoaded!: () => void;
    const loaded = new Promise<void>((resolve) => (signalLoaded = resolve));
    const original = SessionStore.prototype.load;
    vi.spyOn(SessionStore.prototype, 'load').mockImplementationOnce(async function (
      this: SessionStore,
      sessionId: string,
    ) {
      const result = await original.call(this, sessionId);
      signalLoaded();
      await gate; // hold the request between its read and its write
      return result;
    });
    advanceClock(61_000); // so the held request will try to persist a slid idle expiry

    const held = getSession(id);
    await loaded;
    const out = await logout(id, csrf);
    expect(out.statusCode).toBe(200);
    expect(await admin.exists(storageKey(id))).toBe(0);
    resumeLoad();

    const late = await held;
    expect(late.statusCode, late.body).toBe(401);
    expect(await admin.exists(storageKey(id))).toBe(0); // not recreated
    expect((await getSession(id)).statusCode).toBe(401);
  });

  // -------------------------------------------------------------- audit independence
  it('does not depend on the audit enqueue: revokes with LPUSH refused', async () => {
    const { id, csrf } = await freshSession();
    await admin.call('ACL', 'SETUSER', 'default', '-lpush');
    const out = await logout(id, csrf);
    await clearFaults();
    expect(out.statusCode).toBe(200);
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect((await getSession(id)).statusCode).toBe(401);
    // The audit event is lost exactly as before: VK-1 is unchanged by this fix.
    expect((await queuedActions()).map((e) => e.action)).not.toContain('auth.signed-out');
  });

  // -------------------------------------------------------------- shared revocation marker
  it('a revoked id stays refused even if its record reappears (replay of the stored session)', async () => {
    const { id, csrf } = await freshSession();
    const stored = await admin.get(storageKey(id));
    expect(stored).toBeTruthy();
    expect((await logout(id, csrf)).statusCode).toBe(200);
    // Simulate any route by which the old record could come back (restore, stray write).
    await admin.set(storageKey(id), stored!, 'PX', 60_000);
    for (const target of [gateway, gatewayB]) {
      expect((await getSession(id, target)).statusCode).toBe(401);
    }
    // Nothing can extend it either: the marker blocks every write path.
    advanceClock(61_000);
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
    expect(await admin.pttl(storageKey(id))).toBeLessThanOrEqual(60_000);
  });

  it('multiple gateway instances: a sign-out on one is honoured by the other', async () => {
    const { id, csrf } = await freshSession(); // signed in through instance A
    expect((await getSession(id, gatewayB)).statusCode).toBe(200);
    const out = await logout(id, csrf, gatewayB);
    expect(out.statusCode, out.body).toBe(200);
    expect((await getSession(id, gateway)).statusCode).toBe(401);
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
  });

  it('multiple gateway instances: a request held on B cannot recreate a session revoked on A', async () => {
    const { id, csrf } = await freshSession();
    let resumeLoad!: () => void;
    const gate = new Promise<void>((resolve) => (resumeLoad = resolve));
    let signalLoaded!: () => void;
    const loaded = new Promise<void>((resolve) => (signalLoaded = resolve));
    const original = SessionStore.prototype.load;
    vi.spyOn(SessionStore.prototype, 'load').mockImplementationOnce(async function (
      this: SessionStore,
      sessionId: string,
    ) {
      const result = await original.call(this, sessionId);
      signalLoaded();
      await gate;
      return result;
    });
    advanceClock(61_000);
    const held = getSession(id, gatewayB);
    await loaded;
    expect((await logout(id, csrf, gateway)).statusCode).toBe(200);
    resumeLoad();
    expect((await held).statusCode).toBe(401);
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect(await admin.exists(markerKey(id))).toBe(1);
  });

  it('a token refresh in flight during sign-out cannot resurrect the session', async () => {
    const { id, csrf } = await freshSession();
    let resumeRefresh!: () => void;
    const gate = new Promise<void>((resolve) => (resumeRefresh = resolve));
    let signalRefreshing!: () => void;
    const refreshing = new Promise<void>((resolve) => (signalRefreshing = resolve));
    idp.onRefresh = async () => {
      signalRefreshing();
      await gate; // the provider has not answered yet
    };
    advanceClock(250_000); // access token within 60 s of expiry: the next request refreshes it
    const held = getSession(id, gatewayB);
    await refreshing;
    expect((await logout(id, csrf, gateway)).statusCode).toBe(200);
    resumeRefresh(); // the provider now returns fresh tokens; the gateway tries to persist them
    const late = await held;
    expect(late.statusCode, late.body).toBe(401);
    expect(await admin.exists(storageKey(id))).toBe(0);
    for (const target of [gateway, gatewayB]) {
      expect((await getSession(id, target)).statusCode).toBe(401);
    }
  });

  it('concurrent idle-expiry slides on two instances racing a sign-out never resurrect it', async () => {
    const { id, csrf } = await freshSession();
    advanceClock(61_000); // every request below will try to persist a slid idle expiry
    const requests = Array.from({ length: 40 }, (_, i) =>
      getSession(id, i % 2 ? gatewayB : gateway),
    );
    const out = logout(id, csrf, gateway);
    const results = await Promise.all([...requests, out]);
    expect(results.at(-1)!.statusCode).toBe(200);
    // Requests may have completed (200) before the revocation or been refused (401) after it;
    // nothing else, and nothing may have written the session back.
    for (const result of results.slice(0, -1)) expect([200, 401]).toContain(result.statusCode);
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect(await admin.exists(markerKey(id))).toBe(1);
    for (const target of [gateway, gatewayB]) {
      expect((await getSession(id, target)).statusCode).toBe(401);
    }
  });

  it('all writes refused: 503, never claimed, revoked on recovery for every instance', async () => {
    const { id, csrf } = await freshSession();
    await admin.call('ACL', 'SETUSER', 'default', '-@write');
    const out = await logout(id, csrf);
    expect(out.statusCode, out.body).toBe(503);
    expectCookieExpired(out.headers);
    // Honest state: nothing shared could be written.
    expect(await admin.exists(markerKey(id))).toBe(0);
    expect(await admin.exists(storageKey(id))).toBe(1);
    // The instance that took the sign-out refuses the id at once...
    expect((await getSession(id)).statusCode).toBe(401);
    // ...but another instance cannot know yet (documented limitation, VK-4 register): it still
    // accepts the id while Valkey refuses every write.
    expect((await getSession(id, gatewayB)).statusCode).toBe(200);
    await clearFaults();
    await waitFor(async () => (await admin.exists(markerKey(id))) === 1, 'the deferred revocation');
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
  });

  it('a restarted gateway instance still refuses a revoked id', async () => {
    const { id, csrf } = await freshSession();
    expect((await logout(id, csrf)).statusCode).toBe(200);
    await gatewayB.stop();
    gatewayB = await startGateway(); // no in-memory state survives; only Valkey does
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
  });

  it('the marker outlives any session it revokes, even after the configured lifetime shrinks', async () => {
    const client = new Redis(DEDICATED!, { keyPrefix: 'atlas:api-gateway:' });
    try {
      // A store configured with a 1-minute absolute lifetime revoking sessions that were
      // created under a 10-hour one (configuration changed in between).
      const store = new SessionStore(client, SESSION_ENCRYPTION_KEY, {
        idleMs: 60_000,
        absoluteMs: 60_000,
      });
      const tenHours = 10 * 3600_000;
      const longLived = {
        ...store.create({
          subject: 'synthetic',
          userId: randomUUID(),
          displayName: 'Synthetic',
          idpSessionId: null,
          accessToken: 'a',
          accessExpiresAt: Date.now() + 300_000,
          refreshToken: null,
          idToken: null,
          amr: ['pwd'],
        }),
        idleExpiresAt: Date.now() + tenHours,
        absoluteExpiresAt: Date.now() + tenHours,
      };
      // Record known to the caller: the marker covers its own absolute expiry.
      const known = SessionStore.newId();
      expect(await store.save(known, longLived)).toBe(true);
      expect(await store.destroy(known, longLived)).toBe(true);
      expect(await admin.pttl(markerKey(known))).toBeGreaterThan(tenHours);
      // Record unknown to the caller (read failed): the marker covers the key's remaining TTL.
      const unknown = SessionStore.newId();
      expect(await store.save(unknown, longLived)).toBe(true);
      expect(await store.destroy(unknown)).toBe(true);
      expect(await admin.pttl(markerKey(unknown))).toBeGreaterThan(tenHours);
      // A later revocation never shortens an existing marker.
      expect(await store.destroy(unknown)).toBe(false);
      expect(await admin.pttl(markerKey(unknown))).toBeGreaterThan(tenHours);
      // And a revoked id can never be created again.
      expect(await store.save(unknown, longLived)).toBe(false);
      expect(await admin.exists(storageKey(unknown))).toBe(0);
    } finally {
      client.disconnect();
    }
  });

  // -------------------------------------------------------------- pending-revocation capacity (A1)
  it('capacity reached: a failed sign-out that cannot be queued is still refused by that instance, as is every older session', async () => {
    const gatewayC = await startGateway({ SESSION_PENDING_REVOCATION_MAX: '1' });
    try {
      const older = await freshSession();
      const queued = await freshSession();
      const unqueued = await freshSession();
      // Reads work, writes are refused: the condition in which an unremembered id was accepted.
      await admin.call('ACL', 'SETUSER', 'default', '-@write');
      expect((await logout(queued.id, queued.csrf, gatewayC)).statusCode).toBe(503); // fills it
      const out = await logout(unqueued.id, unqueued.csrf, gatewayC);
      expect(out.statusCode, out.body).toBe(503);
      expectCookieExpired(out.headers);
      expect(await admin.exists(markerKey(unqueued.id))).toBe(0); // nothing shared was written
      // Within 30 s of its last write no slide is needed, so without the guard this was a 200.
      expect((await getSession(unqueued.id, gatewayC)).statusCode).toBe(401);
      expect((await getSession(queued.id, gatewayC)).statusCode).toBe(401);
      // The price: a session at least as old is refused on this instance too.
      expect((await getSession(older.id, gatewayC)).statusCode).toBe(401);
      // And when a slide would be due.
      advanceClock(61_000);
      expect((await getSession(unqueued.id, gatewayC)).statusCode).toBe(401);
    } finally {
      await gatewayC.stop();
    }
  });

  it('capacity reached, then writes resume: queued id revoked everywhere; unqueued id refused only on that instance; new sessions work', async () => {
    const gatewayC = await startGateway({ SESSION_PENDING_REVOCATION_MAX: '1' });
    try {
      const queued = await freshSession();
      const unqueued = await freshSession();
      await admin.call('ACL', 'SETUSER', 'default', '-@write');
      expect((await logout(queued.id, queued.csrf, gatewayC)).statusCode).toBe(503);
      expect((await logout(unqueued.id, unqueued.csrf, gatewayC)).statusCode).toBe(503);
      await clearFaults();
      await waitFor(
        async () => (await admin.exists(markerKey(queued.id))) === 1,
        'the deferred revocation of the queued sign-out',
      );
      for (const target of [gateway, gatewayB, gatewayC]) {
        expect((await getSession(queued.id, target)).statusCode).toBe(401);
      }
      // The unqueued id is still refused by the instance that took its sign-out...
      expect((await getSession(unqueued.id, gatewayC)).statusCode).toBe(401);
      // ...but it was never revoked in Valkey, so another instance accepts it (documented residual).
      expect(await admin.exists(markerKey(unqueued.id))).toBe(0);
      expect((await getSession(unqueued.id, gatewayB)).statusCode).toBe(200);
      // A session created after the overflow is not affected.
      const later = await freshSession();
      expect((await getSession(later.id, gatewayC)).statusCode).toBe(200);
    } finally {
      await gatewayC.stop();
    }
  });

  it('capacity reached, then the instance restarts: its in-memory refusals are lost (documented residual)', async () => {
    let gatewayC = await startGateway({ SESSION_PENDING_REVOCATION_MAX: '1' });
    const queued = await freshSession();
    const unqueued = await freshSession();
    await admin.call('ACL', 'SETUSER', 'default', '-@write');
    expect((await logout(queued.id, queued.csrf, gatewayC)).statusCode).toBe(503);
    expect((await logout(unqueued.id, unqueued.csrf, gatewayC)).statusCode).toBe(503);
    await gatewayC.stop(); // the shutdown retry fails while writes are refused; logged at error
    await clearFaults();
    gatewayC = await startGateway({ SESSION_PENDING_REVOCATION_MAX: '1' });
    try {
      for (const id of [queued.id, unqueued.id]) {
        expect(await admin.exists(markerKey(id))).toBe(0);
        expect((await getSession(id, gatewayC)).statusCode).toBe(200);
      }
    } finally {
      await gatewayC.stop();
    }
  });

  // -------------------------------------------------------------- cross-instance bound (A2)
  it('all writes refused: another instance accepts the id only while no write is needed, then fails', async () => {
    const { id, csrf } = await freshSession();
    await admin.call('ACL', 'SETUSER', 'default', '-@write');
    expect((await logout(id, csrf)).statusCode).toBe(503);
    // Within 30 s of the session's last write nothing is written, so B accepts it (residual)...
    expect((await getSession(id, gatewayB)).statusCode).toBe(200);
    // ...after that every request must persist the slid idle expiry, which Valkey refuses.
    advanceClock(31_000);
    const late = await getSession(id, gatewayB);
    expect(late.statusCode, late.body).toBe(500);
    await clearFaults();
    await waitFor(async () => (await admin.exists(markerKey(id))) === 1, 'the deferred revocation');
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
  });

  it('Valkey demoted to a read-only replica (failover-like): 503, never claimed; revoked once writable', async () => {
    const { id, csrf } = await freshSession();
    // An unreachable primary: the dataset is kept and every write is refused with READONLY.
    await admin.call('REPLICAOF', '127.0.0.1', '1');
    expect(await admin.exists(storageKey(id))).toBe(1);
    const out = await logout(id, csrf);
    expect(out.statusCode, out.body).toBe(503);
    expectCookieExpired(out.headers);
    expect(await admin.exists(markerKey(id))).toBe(0);
    expect((await getSession(id)).statusCode).toBe(401);
    await clearFaults(); // REPLICAOF NO ONE
    await waitFor(async () => (await admin.exists(markerKey(id))) === 1, 'the deferred revocation');
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect((await getSession(id, gatewayB)).statusCode).toBe(401);
  });

  // -------------------------------------------------------------- revoke script edge cases (A3)
  it('revoke script edge cases on real Valkey: missing, persistent and expired sessions; persistent marker; command errors', async () => {
    const client = new Redis(DEDICATED!, { keyPrefix: 'atlas:api-gateway:' });
    const configured = 60_000;
    const store = new SessionStore(client, SESSION_ENCRYPTION_KEY, {
      idleMs: configured,
      absoluteMs: configured,
    });
    const record = (absoluteExpiresAt: number) => ({
      ...store.create({
        subject: 'synthetic',
        userId: randomUUID(),
        displayName: 'Synthetic',
        idpSessionId: null,
        accessToken: 'a',
        accessExpiresAt: Date.now() + 300_000,
        refreshToken: null,
        idToken: null,
        amr: ['pwd'],
      }),
      absoluteExpiresAt,
    });
    const bounded = async (id: string) => {
      const ttl = await admin.pttl(markerKey(id));
      expect(ttl).toBeGreaterThan(configured);
      expect(ttl).toBeLessThanOrEqual(configured + REVOCATION_MARGIN_MS);
    };
    try {
      // Missing session key: nothing deleted, but a bounded marker still blocks the id.
      const missing = SessionStore.newId();
      expect(await store.destroy(missing)).toBe(false);
      await bounded(missing);
      expect(await store.save(missing, record(Date.now() + configured))).toBe(false);

      // Persistent session key (no TTL, not written by this code): deleted; bounded marker.
      const persistent = SessionStore.newId();
      await admin.set(storageKey(persistent), 'unexpected');
      expect(await store.destroy(persistent)).toBe(true);
      expect(await admin.exists(storageKey(persistent))).toBe(0);
      await bounded(persistent);

      // Persistent marker (no TTL): left without an expiry, never shortened to a finite one.
      const marked = SessionStore.newId();
      await admin.set(markerKey(marked), '1');
      await admin.set(storageKey(marked), 'stray', 'PX', 60_000);
      expect(await store.destroy(marked)).toBe(true);
      expect(await admin.pttl(markerKey(marked))).toBe(-1);
      expect(await admin.exists(storageKey(marked))).toBe(0);

      // Record already past its absolute expiry: the configured bound still applies.
      const expired = SessionStore.newId();
      expect(await store.destroy(expired, record(Date.now() - 60_000))).toBe(false);
      await bounded(expired);

      // DEL refused inside the script: the marker (written first) stays, the error surfaces.
      const delRefused = SessionStore.newId();
      expect(await store.save(delRefused, record(Date.now() + configured))).toBe(true);
      await admin.call('ACL', 'SETUSER', 'default', '-del');
      await expect(store.destroy(delRefused)).rejects.toThrow();
      await clearFaults();
      expect(await admin.exists(markerKey(delRefused))).toBe(1);
      expect(await admin.exists(storageKey(delRefused))).toBe(1);
      expect(await store.read(delRefused)).toBeUndefined();

      // SET refused inside the script: nothing is written and the error surfaces.
      const setRefused = SessionStore.newId();
      expect(await store.save(setRefused, record(Date.now() + configured))).toBe(true);
      await admin.call('ACL', 'SETUSER', 'default', '-set');
      await expect(store.destroy(setRefused)).rejects.toThrow();
      await clearFaults();
      expect(await admin.exists(markerKey(setRefused))).toBe(0);
      expect(await admin.exists(storageKey(setRefused))).toBe(1);
    } finally {
      client.disconnect();
    }
  });

  // -------------------------------------------------------------- unchanged behaviour
  it('sign-in still creates a usable session and queues auth.signed-in', async () => {
    const { id } = await freshSession();
    expect(await admin.exists(storageKey(id))).toBe(1);
    expect(await queuedActions()).toContainEqual({ action: 'auth.signed-in', outcome: 'success' });
  });

  it('an idle session still expires: 401, deleted, auth.session.expired queued', async () => {
    const { id } = await freshSession();
    advanceClock(31 * 60_000); // default idle timeout is 30 minutes
    const late = await getSession(id);
    expect(late.statusCode).toBe(401);
    expect(await admin.exists(storageKey(id))).toBe(0);
    expect(await queuedActions()).toContainEqual({
      action: 'auth.session.expired',
      outcome: 'failure',
    });
  });

  it('an active session still slides its idle expiry', async () => {
    const { id } = await freshSession();
    const full = await admin.pttl(storageKey(id));
    // The test clock does not move Valkey's clock, so a rewrite sets the same full idle TTL
    // as the first write did, and comparing the two raced on the millisecond (CI run
    // 50945235939). Shorten the stored TTL instead: only a rewrite can lengthen it again.
    const shortened = 60_000;
    await admin.pexpire(storageKey(id), shortened);
    advanceClock(61_000);
    expect((await getSession(id)).statusCode).toBe(200);
    const after = await admin.pttl(storageKey(id));
    expect(after).toBeGreaterThan(shortened);
    expect(after).toBeGreaterThan(full - 5_000);
  });
});
