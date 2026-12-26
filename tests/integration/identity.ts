import { upstreamFor } from '@atlas/api-gateway/upstream-service';
import type { Principal } from '@atlas/contracts';
import {
  createIdentityPlatformService,
  type IdentityPlatformServiceDependencies,
} from '@atlas/identity-platform-service/service';
import { definition as identityService } from '@atlas/identity-service/service';
import { createService } from '@atlas/service-kit';
import { staticPrincipals, TEST_ISSUER, type createTestIssuer } from '@atlas/service-kit/testing';
import type { TestDatabase } from './database.js';
import { brokerUrlOf } from './env.js';

type Tokens = Awaited<ReturnType<typeof createTestIssuer>>;

/**
 * Both identity processes against one test database, each with only the logins it gets in a real
 * deployment (D-9, ADR-042): identity-service its ordinary login and no broker,
 * identity-platform-service the platform login. Requests are routed as the gateway routes them.
 */
/** The part of an injected response the tests use. */
export interface TestResponse {
  statusCode: number;
  body: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as light-my-request declares it
  json(): any;
}

export async function startIdentity(options: {
  db: TestDatabase;
  tokens: Tokens;
  actors: Record<string, Principal>;
  identityProvider: IdentityPlatformServiceDependencies['identityProvider'];
  fetch?: typeof fetch;
  env?: Record<string, string>;
  /** Changes both connection URLs, for example to add connection options. */
  url?: (value: string) => string;
}) {
  const { db, tokens } = options;
  const url = options.url ?? ((value: string) => value);
  const env = {
    ATLAS_ENV: 'test',
    LOG_LEVEL: 'silent',
    PORT: '0',
    OIDC_ISSUER_URL: TEST_ISSUER,
    SERVICE_CLIENT_SECRET: 'test-client-secret-0123456789',
    IDP_EVENT_POLL_INTERVAL_MS: '0',
    ...options.env,
  };
  const overrides = {
    keySet: tokens.keySet,
    principals: staticPrincipals(options.actors),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  const tenant = await createService(
    identityService,
    { ...env, DATABASE_URL: url(db.roleUrl('identity-service')) },
    { overrides: { ...overrides, tokens: tokens.tokenProvider('identity-service') } },
  );
  const platform = await createService(
    createIdentityPlatformService({ identityProvider: options.identityProvider ?? null }),
    {
      ...env,
      PLATFORM_DATABASE_URL: url(db.platformRoleUrl('identity-service')),
      RABBITMQ_URL: brokerUrlOf('identity-platform-service'),
    },
    { overrides: { ...overrides, tokens: tokens.tokenProvider('identity-platform-service') } },
  );
  const processes = { 'identity-service': tenant, 'identity-platform-service': platform };

  return {
    tenant,
    platform,
    async request(
      actor: string,
      method: string,
      path: string,
      payload?: unknown,
      headers: Record<string, string> = {},
    ): Promise<TestResponse> {
      // No identity route depends on what the caller holds platform-wide.
      const target = await upstreamFor(method, path, () => false);
      if (target !== 'identity-service' && target !== 'identity-platform-service')
        throw new Error(`not an identity route: ${method} ${path}`);
      return processes[target].app.inject({
        method: method as 'GET',
        url: path,
        headers: {
          authorization: `Bearer ${await tokens.serviceToken('api-gateway', target)}`,
          'x-atlas-user-token': await tokens.userToken(actor, { amr: ['pwd', 'otp'] }),
          ...(payload ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        ...(payload ? { payload: payload as object } : {}),
      });
    },
    async stop() {
      await Promise.all([tenant.stop(), platform.stop()]);
    },
  };
}

export type RunningIdentity = Awaited<ReturnType<typeof startIdentity>>;
