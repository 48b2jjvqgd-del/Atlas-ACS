import {
  permissionCatalog,
  systemRoles,
  readinessResponseSchema,
  hasPlatformProcess,
  serviceCatalog,
  type Permission,
} from '@atlas/contracts';
import { createService } from '@atlas/service-kit';
import {
  createTestIssuer,
  principal,
  staticPrincipals,
  TEST_ISSUER,
} from '@atlas/service-kit/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { definition } from './service.js';

// Unreachable infrastructure, as in the other services' tests.
const env = {
  ATLAS_ENV: 'test',
  LOG_LEVEL: 'silent',
  PORT: '0',
  READINESS_CHECK_TIMEOUT_MS: '1500',
  DATABASE_URL: 'postgres://atlas_ordinary:test@127.0.0.1:1/atlas',
  PLATFORM_DATABASE_URL: 'postgres://atlas_platform:test@127.0.0.1:1/atlas',
  RABBITMQ_URL: 'amqp://atlas:test@127.0.0.1:1',
  OIDC_ISSUER_URL: TEST_ISSUER,
  SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
};
const TENANT = '1a2b0000-0000-4000-8000-000000000001';
const deadLetterReader = principal({
  userId: '7c000000-0000-4000-8000-000000000001',
  platformPermissions: ['platform.dead-letters.read'] as Permission[],
});
const auditor = principal({
  userId: '7c000000-0000-4000-8000-000000000002',
  platformPermissions: ['audit.read', 'issuer.users.manage'] as Permission[],
});

let issuer: Awaited<ReturnType<typeof createTestIssuer>>;
beforeAll(async () => {
  issuer = await createTestIssuer();
});
const running: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((service) => service.stop()));
});

async function start(overrides: Record<string, string> = {}) {
  const service = await createService(
    definition,
    { ...env, ...overrides },
    {
      overrides: {
        keySet: issuer.keySet,
        principals: staticPrincipals({
          [deadLetterReader.subject]: deadLetterReader,
          [auditor.subject]: auditor,
        }),
        tokens: issuer.tokenProvider('custody-service'),
      },
    },
  );
  running.push(service);
  return service;
}

const call = async (
  service: Pick<Awaited<ReturnType<typeof start>>, 'app'>,
  caller: string,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  options: { audience?: string; subject?: string; payload?: object } = {},
) =>
  service.app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${await issuer.serviceToken(caller as 'api-gateway', (options.audience ?? 'custody-service') as 'issuer-service')}`,
      ...(options.subject
        ? { 'x-atlas-user-token': await issuer.userToken(options.subject, { amr: ['pwd', 'otp'] }) }
        : {}),
    },
    ...(options.payload ? { payload: options.payload } : {}),
  });

describe('custody-service', () => {
  it('needs both of its own database logins: no other process holds its platform login', async () => {
    expect(hasPlatformProcess('custody-service')).toBe(false);
    expect(serviceCatalog['custody-service'].dataStores).toEqual({
      postgresSchema: 'ops',
      postgresPlatformScope: true,
      valkeyPrefix: null,
    });
    for (const key of ['DATABASE_URL', 'PLATFORM_DATABASE_URL', 'RABBITMQ_URL'])
      await expect(createService(definition, { ...env, [key]: '' }), key).rejects.toThrow(key);
  });

  it('reports readiness for each declared dependency', async () => {
    const service = await start();
    const response = await service.app.inject({ method: 'GET', url: '/health/ready' });
    const body = readinessResponseSchema.parse(response.json());
    expect(body.checks.map((check) => check.name).sort()).toEqual([
      'dead-letter-consumer',
      'postgres',
      'rabbitmq',
    ]);
  });

  const routes = [
    ['GET', '/v1/dead-letters/summary'],
    ['GET', `/v1/dead-letters?owner=${TENANT}`],
    ['POST', '/v1/dead-letters/replays'],
  ] as const;
  const payload = { owner: TENANT, ids: [TENANT], reason: 'Consumer defect fixed' };
  const request = (
    service: Awaited<ReturnType<typeof start>>,
    [method, url]: (typeof routes)[number],
    caller: string,
    options: Parameters<typeof call>[4],
  ) =>
    call(service, caller, method, url, { ...options, ...(method === 'POST' ? { payload } : {}) });

  it('refuses every caller but the gateway', async () => {
    const service = await start();
    for (const route of routes) {
      for (const caller of ['audit-platform-service', 'identity-service', 'issuer-service'])
        expect(
          (await request(service, route, caller, { subject: deadLetterReader.subject })).statusCode,
          `${caller} ${route[1]}`,
        ).toBe(403);
      expect(
        (
          await request(service, route, 'api-gateway', {
            audience: 'audit-platform-service',
            subject: deadLetterReader.subject,
          })
        ).statusCode,
      ).toBe(401);
    }
  });

  it('needs its own permissions: no other platform permission opens it, and reading is not replaying', async () => {
    const service = await start();
    for (const route of routes)
      expect(
        (await request(service, route, 'api-gateway', { subject: auditor.subject })).statusCode,
        route[1],
      ).toBe(403);
    expect(
      (await request(service, routes[2], 'api-gateway', { subject: deadLetterReader.subject }))
        .statusCode,
    ).toBe(403);
  });

  it('keeps both permissions away from issuer roles and every built-in role but the super admin', () => {
    for (const permission of [
      'platform.dead-letters.read',
      'platform.dead-letters.replay',
    ] as const) {
      expect(permissionCatalog[permission].scopes).toEqual(['platform']);
      expect(
        Object.entries(systemRoles)
          .filter(([, role]) => (role.permissions as readonly string[]).includes(permission))
          .map(([key]) => key),
      ).toEqual(['platform-super-admin']);
    }
  });
});
