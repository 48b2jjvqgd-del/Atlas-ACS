import {
  platformProcesses,
  platformProcessOwner,
  readinessResponseSchema,
  serviceCatalog,
  type Permission,
} from '@atlas/contracts';
import { definition as issuerService } from '@atlas/issuer-service/service';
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
        tokens: issuer.tokenProvider('issuer-platform-service'),
      },
    },
  );
  running.push(service);
  return service;
}

const list = async (
  service: Pick<Awaited<ReturnType<typeof start>>, 'app'>,
  caller: string,
  audience: string,
  subject?: string,
) =>
  service.app.inject({
    method: 'GET',
    url: '/v1/tenants',
    headers: {
      authorization: `Bearer ${await issuer.serviceToken(caller as 'api-gateway', audience as 'issuer-service')}`,
      ...(subject
        ? { 'x-atlas-user-token': await issuer.userToken(subject, { amr: ['pwd', 'otp'] }) }
        : {}),
    },
  });

describe('issuer-platform-service', () => {
  it('works for issuer-service, owns no schema, and gets the platform login only', async () => {
    expect(platformProcesses).toEqual({ 'issuer-platform-service': 'issuer-service' });
    expect(platformProcessOwner('issuer-platform-service')).toBe('issuer-service');
    expect(serviceCatalog['issuer-platform-service'].dataStores).toEqual({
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
    expect(body.checks.map((check) => check.name).sort()).toEqual(['postgres', 'rabbitmq']);
  });

  it('exposes one application route, and no other issuer route', async () => {
    const service = await start();
    for (const [method, url] of [
      ['POST', '/v1/tenants'],
      ['GET', `/v1/tenants/${TENANT}`],
      ['GET', `/v1/internal/tenants/${TENANT}`],
      ['PUT', `/v1/tenants/${TENANT}/configuration`],
    ] as const) {
      const response = await service.app.inject({ method, url });
      expect([401, 404], `${method} ${url}`).toContain(response.statusCode);
      expect(service.app.hasRoute({ method, url }), `${method} ${url}`).toBe(false);
    }
  });

  it('refuses every caller but the gateway, above all issuer-service', async () => {
    const service = await start();
    for (const caller of ['issuer-service', 'identity-service', 'audit-service', 'acs-core']) {
      const response = await list(
        service,
        caller,
        'issuer-platform-service',
        platformReader.subject,
      );
      expect(response.statusCode, caller).toBe(403);
    }
    // A token the gateway holds for issuer-service does not open this process.
    expect(
      (await list(service, 'api-gateway', 'issuer-service', platformReader.subject)).statusCode,
    ).toBe(401);
    expect((await list(service, 'api-gateway', 'issuer-platform-service')).statusCode).toBe(401);
  });

  it('refuses a user who reads only their own issuer', async () => {
    const service = await start();
    const response = await list(
      service,
      'api-gateway',
      'issuer-platform-service',
      issuerReader.subject,
    );
    expect(response.statusCode).toBe(403);
  });

  it('leaves the platform listing to this process: issuer-service refuses it', async () => {
    const { PLATFORM_DATABASE_URL: _platform, ...ordinary } = env;
    const service = await createService(
      issuerService,
      { ...ordinary, DATABASE_URL: 'postgres://atlas:test@127.0.0.1:1/atlas' },
      {
        overrides: {
          keySet: issuer.keySet,
          principals: staticPrincipals({ [platformReader.subject]: platformReader }),
          tokens: issuer.tokenProvider('issuer-service'),
        },
      },
    );
    running.push(service);
    const response = await list(service, 'api-gateway', 'issuer-service', platformReader.subject);
    expect(response.statusCode).toBe(403);
  });
});
