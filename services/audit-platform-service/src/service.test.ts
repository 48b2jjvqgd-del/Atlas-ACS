import {
  platformProcessOwner,
  readinessResponseSchema,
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
  PLATFORM_DATABASE_URL: 'postgres://atlas_platform:test@127.0.0.1:1/atlas',
  RABBITMQ_URL: 'amqp://atlas:test@127.0.0.1:1',
  OIDC_ISSUER_URL: TEST_ISSUER,
  SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
};
const TENANT = '1a2b0000-0000-4000-8000-000000000001';
const platformReader = principal({
  userId: '7c000000-0000-4000-8000-000000000001',
  platformPermissions: ['audit.read'] as Permission[],
});
const issuerReader = principal({
  userId: '7c000000-0000-4000-8000-000000000002',
  tenants: [{ tenantId: TENANT, roles: ['x'], permissions: ['audit.read'] as Permission[] }],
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
          [platformReader.subject]: platformReader,
          [issuerReader.subject]: issuerReader,
        }),
        tokens: issuer.tokenProvider('audit-platform-service'),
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
      authorization: `Bearer ${await issuer.serviceToken(caller as 'api-gateway', (options.audience ?? 'audit-platform-service') as 'issuer-service')}`,
      ...(options.subject
        ? { 'x-atlas-user-token': await issuer.userToken(options.subject, { amr: ['pwd', 'otp'] }) }
        : {}),
    },
    ...(options.payload ? { payload: options.payload } : {}),
  });

describe('audit-platform-service', () => {
  it('works for audit-service, owns no schema, and gets the platform login only', async () => {
    expect(platformProcessOwner('audit-platform-service')).toBe('audit-service');
    expect(serviceCatalog['audit-platform-service'].dataStores).toEqual({
      postgresSchema: null,
      postgresPlatformScope: false,
      valkeyPrefix: null,
    });
    await expect(createService(definition, { ...env, PLATFORM_DATABASE_URL: '' })).rejects.toThrow(
      /PLATFORM_DATABASE_URL/,
    );
  });

  it('reports readiness for each declared dependency', async () => {
    const service = await start();
    const response = await service.app.inject({ method: 'GET', url: '/health/ready' });
    const body = readinessResponseSchema.parse(response.json());
    expect(body.checks.map((check) => check.name).sort()).toEqual([
      'audit-consumer',
      'postgres',
      'rabbitmq',
    ]);
  });

  const platformRoutes = [
    '/v1/audit/events',
    `/v1/audit/events/${TENANT}`,
    '/v1/audit/chains/platform/verify',
  ];

  it('serves no route of one issuer and nothing that writes', async () => {
    const service = await start();
    for (const [method, url] of [
      ['GET', `/v1/tenants/${TENANT}/audit/events`],
      ['GET', `/v1/audit/chains/${TENANT}/verify`],
      ['POST', '/v1/audit/events'],
    ] as const)
      expect(service.app.hasRoute({ method, url }), `${method} ${url}`).toBe(false);
  });

  it('refuses every caller but the gateway, above all audit-service', async () => {
    const service = await start();
    for (const url of platformRoutes) {
      for (const caller of ['audit-service', 'identity-service', 'issuer-service'])
        expect(
          (await call(service, caller, 'GET', url, { subject: platformReader.subject })).statusCode,
          `${caller} ${url}`,
        ).toBe(403);
      // A token the gateway holds for audit-service does not open this process.
      expect(
        (
          await call(service, 'api-gateway', 'GET', url, {
            audience: 'audit-service',
            subject: platformReader.subject,
          })
        ).statusCode,
      ).toBe(401);
    }
  });

  it('refuses a user who may audit only their own issuer', async () => {
    const service = await start();
    for (const url of platformRoutes)
      expect(
        (await call(service, 'api-gateway', 'GET', url, { subject: issuerReader.subject }))
          .statusCode,
        url,
      ).toBe(403);
  });
});
