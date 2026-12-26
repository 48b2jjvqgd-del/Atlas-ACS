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
  IDP_ADMIN_ENABLED: 'false',
  SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
};
const TENANT = '1a2b0000-0000-4000-8000-000000000001';
const platformReader = principal({
  userId: '7c000000-0000-4000-8000-000000000001',
  platformPermissions: ['issuer.read'] as Permission[],
});
const issuerReader = principal({
  userId: '7c000000-0000-4000-8000-000000000002',
  tenants: [{ tenantId: TENANT, roles: ['x'], permissions: ['issuer.read'] as Permission[] }],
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
        tokens: issuer.tokenProvider('identity-platform-service'),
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
      authorization: `Bearer ${await issuer.serviceToken(caller as 'api-gateway', (options.audience ?? 'identity-platform-service') as 'issuer-service')}`,
      ...(options.subject
        ? { 'x-atlas-user-token': await issuer.userToken(options.subject, { amr: ['pwd', 'otp'] }) }
        : {}),
    },
    ...(options.payload ? { payload: options.payload } : {}),
  });

describe('identity-platform-service', () => {
  it('works for identity-service, owns no schema, and gets the platform login only', async () => {
    expect(platformProcessOwner('identity-platform-service')).toBe('identity-service');
    expect(serviceCatalog['identity-platform-service'].dataStores).toEqual({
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
      'authorisation-catalogue',
      'postgres',
      'rabbitmq',
    ]);
  });

  it('serves no route that takes an issuer', async () => {
    const service = await start();
    for (const [method, url] of [
      ['GET', `/v1/tenants/${TENANT}/users`],
      ['POST', `/v1/tenants/${TENANT}/users`],
      ['PUT', `/v1/tenants/${TENANT}/users/${TENANT}/roles`],
      ['DELETE', `/v1/tenants/${TENANT}/users/${TENANT}`],
    ] as const)
      expect(service.app.hasRoute({ method, url }), `${method} ${url}`).toBe(false);
  });

  it('resolves principals for services only, and records sign-ins for the gateway only', async () => {
    const service = await start();
    const lookup = `/v1/internal/principals/${platformReader.subject}`;
    for (const caller of ['acs-core', 'reporting-service'])
      expect((await call(service, caller, 'GET', lookup)).statusCode, caller).toBe(403);
    for (const caller of ['identity-service', 'issuer-service', 'audit-service'])
      expect((await call(service, caller, 'POST', `${lookup}/sign-ins`)).statusCode, caller).toBe(
        403,
      );
  });

  it('refuses identity-service on every administration route, whoever the user is', async () => {
    const service = await start();
    for (const [method, url, payload] of [
      ['GET', '/v1/identity/platform-users', undefined],
      [
        'POST',
        '/v1/identity/users/7c000000-0000-4000-8000-000000000009/status',
        { status: 'disabled', reason: 'boundary test' },
      ],
      ['PUT', '/v1/identity/roles/custom', { name: 'x', description: '', permissions: [] }],
    ] as const)
      expect(
        (
          await call(service, 'identity-service', method, url, {
            subject: platformReader.subject,
            ...(payload ? { payload } : {}),
          })
        ).statusCode,
        url,
      ).toBe(403);
  });
});
