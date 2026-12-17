import { successEnvelope, tenantSummarySchema, type Permission } from '@atlas/contracts';
import { tenantIdSchema } from '@atlas/schemas';
import type { AuditWriter, ReadinessRegistry, ServiceClient } from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type { FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import * as repo from './repository.js';

/**
 * Rules that hold in both identity processes (ADR-036, ADR-042): identity-service, which serves
 * issuers on its ordinary database login, and identity-platform-service, which alone holds the
 * platform login. They are shared code so that the two cannot drift apart.
 */
export const meta = (request: FastifyRequest) => ({
  correlationId: request.correlationId,
  apiVersion: 'v1',
});

export const actorId = (request: FastifyRequest) => request.principal!.userId;
export const actorOf = (request: FastifyRequest) => ({
  type: 'user' as const,
  id: actorId(request),
  displayName: request.principal!.displayName,
});

const lastAdministratorDetail =
  'An issuer must keep at least one active Issuer Administrator: assign another first';

export async function permissionsOfRoles(client: PoolClient, roles: Iterable<string>) {
  const permissions = new Set<string>();
  for (const key of roles) {
    for (const permission of (await repo.findRole(client, key))?.permissions ?? [])
      permissions.add(permission);
  }
  return permissions;
}

export async function assertRolesHaveScope(
  client: PoolClient,
  roles: readonly string[],
  scope: 'platform' | 'tenant',
) {
  for (const key of roles) {
    const role = await repo.findRole(client, key);
    if (!role || role.scope !== scope) {
      throw new AtlasError('VALIDATION_FAILED', {
        detail: `Role ${key} cannot be assigned here`,
      });
    }
  }
}

/** Whether the issuer exists and is not offboarded (asked of its owner, issuer-service). */
export function issuerStatusCheck(issuer: ServiceClient) {
  return async (tenantId: string, correlationId: string): Promise<boolean> => {
    const response = await issuer.get(`/v1/internal/tenants/${tenantId}`, {
      correlationId,
      schema: successEnvelope(tenantSummarySchema),
    });
    return response.body.data.status !== 'offboarded';
  };
}

/**
 * System roles and the permission catalogue are written by the migration tool from
 * @atlas/contracts (database/src/catalogue.ts); row-level security stops both processes from
 * changing system roles at all. Each only verifies the copy it reads, and reports not-ready while
 * it differs from the catalogue its build was compiled with.
 */
export function registerCatalogueReadiness(
  readiness: ReadinessRegistry,
  pool: Pool,
  logger: { error(details: object, message: string): void },
): void {
  let reportedDrift = '';
  readiness.register('authorisation-catalogue', async () => {
    const drift = await repo.catalogueDrift(pool);
    const summary = drift.join(', ');
    if (summary !== reportedDrift) {
      reportedDrift = summary;
      if (drift.length > 0)
        logger.error({ drift }, 'authorisation catalogue differs from @atlas/contracts');
    }
    if (drift.length > 0) {
      throw Object.assign(new Error('authorisation catalogue drift'), {
        code: 'CATALOGUE_DRIFT',
      });
    }
  });
}

export function createAccessGuards({ pool, audit }: { pool: Pool; audit: AuditWriter }) {
  /**
   * Refuses (and audits, in the issuer's trail when there is one) a change that would hand out
   * or remove privileges the caller lacks, change the caller's own privileges, leave an issuer
   * without an active administrator, or administer an offboarded issuer's memberships.
   */
  async function denyEscalation(
    request: FastifyRequest,
    reason:
      | 'privilege-ceiling'
      | 'self-change'
      | 'last-issuer-administrator'
      | 'last-platform-super-admin'
      | 'issuer-offboarded',
    detail: string,
    tenantId?: string,
    extra: Record<string, string> = {},
  ): Promise<never> {
    await audit
      .recordDetached(pool, request.correlationId, {
        actor: actorOf(request),
        ...(tenantId ? { tenantId } : {}),
        action: 'access.denied',
        resource: {
          type: 'api-route',
          id: `${request.method} ${request.routeOptions.url ?? 'unmatched'}`.slice(0, 128),
        },
        outcome: 'denied',
        metadata: { ...extra, reason, method: request.method },
      })
      .catch((error: unknown) =>
        request.log.error({ error }, 'failed to record access-denied event'),
      );
    throw new AtlasError(reason === 'privilege-ceiling' ? 'FORBIDDEN' : 'CONFLICT', { detail });
  }

  /**
   * Issuer-role privilege ceiling (F-08, ADR-036 rule 1): every permission of every role given
   * or taken away must be one the caller holds for this issuer: their own membership plus
   * their platform-wide permissions (after the MFA rule). Platform users who have taken control
   * of the issuer (ADR-040) are no exception; take control grants nothing.
   */
  async function assertWithinIssuerCeiling(
    request: FastifyRequest,
    client: PoolClient,
    tenantId: string,
    roles: Iterable<string>,
    what: string,
  ) {
    const required = await permissionsOfRoles(client, roles);
    const missing = [...required]
      .filter((permission) => !request.authz!.can(permission as Permission, tenantId))
      .sort();
    if (missing.length > 0) {
      await denyEscalation(
        request,
        'privilege-ceiling',
        `${what} needs permissions you do not hold in this issuer: ${missing.join(', ')}`,
        tenantId,
        { missingPermissions: missing.join(' ').slice(0, 500) },
      );
    }
  }

  /**
   * Last active issuer administrator (F-08, ADR-036 rule 3): nobody, platform users included,
   * may remove, demote or disable it. `userId` is losing the role (or being disabled).
   */
  async function assertIssuerKeepsAdministrator(
    request: FastifyRequest,
    client: PoolClient,
    tenantId: string,
    userId: string,
  ) {
    if ((await repo.countActiveIssuerAdministrators(client, tenantId, userId)) === 0) {
      await denyEscalation(
        request,
        'last-issuer-administrator',
        lastAdministratorDetail,
        tenantId,
        {
          source: 'service',
        },
      );
    }
  }

  /**
   * Runs a membership change; if the database refuses it at commit because the issuer would be
   * left without an active administrator (a concurrent change won the race), audits and refuses
   * it exactly as the service check does.
   */
  async function guardLastAdministrator<T>(
    request: FastifyRequest,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (repo.isLastIssuerAdministratorViolation(error)) {
        const tenantId = tenantIdSchema.safeParse(error.detail);
        await denyEscalation(
          request,
          'last-issuer-administrator',
          lastAdministratorDetail,
          tenantId.success ? tenantId.data : undefined,
          { source: 'database' },
        );
      }
      throw error;
    }
  }

  return {
    denyEscalation,
    assertWithinIssuerCeiling,
    assertIssuerKeepsAdministrator,
    guardLastAdministrator,
  };
}
