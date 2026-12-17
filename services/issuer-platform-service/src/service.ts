import { randomUUID } from 'node:crypto';
import { listTenantsQuerySchema } from '@atlas/contracts';
import * as repo from '@atlas/issuer-service/repository';
import { positiveIntSchema, type z } from '@atlas/schemas';
import {
  accessDeniedEntry,
  createAuditWriter,
  defineService,
  EventPublisher,
  inPlatformScope,
  inScope,
  OutboxRelay,
  readPackageVersion,
  scopeFor,
  tenantScope,
  type AuditWriter,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type pg from 'pg';

/**
 * Issuer Platform Service: the privileged half of issuer-service (D-9, ADR-042).
 *
 * The only process that holds issuer-service's platform database login. It relays the issuer
 * outbox, completes due offboardings, and answers the platform-wide issuer listing. It has one
 * application route, read-only and for platform administrators, and takes no tenant input. Only
 * api-gateway can call it: the identity provider issues nobody else a token for it, and the route
 * policy refuses other callers as well.
 *
 * Events keep `issuer-service` as their source: that is the domain they belong to.
 */
const audit = createAuditWriter({ service: 'issuer-service', schema: 'issuer' });

/**
 * One cycle of the offboarding job (ADR-041, F-02). Only the scan for due issuer ids is
 * cross-tenant (reason `offboarding.due-scan`). Each completion, with its audit
 * record, runs in its own transaction in that issuer's tenant scope, so it cannot change another
 * issuer, and one failure neither blocks nor rolls back the others. Completion re-checks the state
 * under a row lock, so a retry, a second instance or a cancellation in between can never complete
 * (or audit) an issuer twice. Users and memberships are not touched: they belong to
 * identity-service, and a user who belongs to other issuers keeps those memberships.
 */
export async function completeDueOffboardings(options: {
  pool: pg.Pool;
  logger: {
    info(details: object, message: string): void;
    error(details: object, message: string): void;
  };
  limit?: number;
  /** Audit writer; replaceable in tests to inject a failure. */
  auditWriter?: Pick<AuditWriter, 'record'>;
}): Promise<{ cycle: string; completed: string[]; failed: string[] }> {
  const writer = options.auditWriter ?? audit;
  const cycle = `offboarding-${randomUUID()}`;
  const completed: string[] = [];
  const failed: string[] = [];
  let due: string[];
  try {
    due = await inPlatformScope(
      options.pool,
      { reason: 'offboarding.due-scan', correlationId: cycle, actor: 'issuer-service' },
      (client) => repo.dueOffboardings(client, options.limit ?? 50),
    );
  } catch (error) {
    options.logger.error({ error, cycle }, 'finding due offboardings failed; will retry');
    return { cycle, completed, failed };
  }
  for (const tenantId of due) {
    try {
      const done = await inScope(options.pool, tenantScope(tenantId), async (client) => {
        const result = await repo.completeOffboarding(client, tenantId);
        if (!result) return false;
        const { before, after } = result;
        await writer.record(client, cycle, {
          actor: { type: 'system', id: 'issuer-service' },
          tenantId: after.id,
          action: 'issuer.offboarded',
          resource: { type: 'issuer', id: after.id, name: after.displayName },
          outcome: 'success',
          changes: [{ field: 'status', before: before.status, after: after.status }],
          reason: 'Offboarding grace period ended',
        });
        return true;
      });
      // Reported only once the transaction has committed.
      if (done) {
        completed.push(tenantId);
        options.logger.info({ tenantId, cycle }, 'offboarding completed');
      }
    } catch (error) {
      failed.push(tenantId);
      options.logger.error(
        { error, tenantId, cycle },
        'completing an offboarding failed; will retry',
      );
    }
  }
  return { cycle, completed, failed };
}

export const definition = defineService({
  name: 'issuer-platform-service',
  version: readPackageVersion(import.meta.url),
  dependencies: ['postgres', 'rabbitmq'],
  configShape: {
    OUTBOX_RELAY_INTERVAL_MS: positiveIntSchema.default(250),
    /** How often due offboardings are completed (ADR-041). */
    OFFBOARDING_CHECK_INTERVAL_MS: positiveIntSchema.default(60_000),
  },
  security: {
    verifyTokens: true,
    calls: ['identity-platform-service'],
    onDenied: (context) => async (event) => {
      await audit.recordDetached(
        context.infrastructure.postgres!.pool,
        event.request.correlationId,
        accessDeniedEntry(event),
      );
    },
  },
  async register(app, context) {
    const pool = context.infrastructure.postgres!.pool;
    const publisher = new EventPublisher(context.infrastructure.rabbitmq!, 'issuer-service', {
      logger: context.logger,
    });
    const relay = new OutboxRelay({
      pool,
      schema: 'issuer',
      publisher,
      logger: context.logger,
      metrics: context.metrics,
      intervalMs: context.config.OUTBOX_RELAY_INTERVAL_MS,
    });
    relay.start();
    context.onShutdown(() => relay.stop());

    const offboardingTimer = setInterval(
      () => void completeDueOffboardings({ pool, logger: context.logger }),
      context.config.OFFBOARDING_CHECK_INTERVAL_MS,
    );
    offboardingTimer.unref();
    context.onShutdown(async () => clearInterval(offboardingTimer));

    app.get(
      '/v1/tenants',
      {
        schema: { querystring: listTenantsQuerySchema },
        config: { access: { kind: 'user', callers: ['api-gateway'] } },
      },
      async (request) => {
        const query = request.query as z.infer<typeof listTenantsQuerySchema>;
        if (scopeFor(request.authz!, 'issuer.read').kind !== 'all') {
          throw new AtlasError('FORBIDDEN', { detail: 'Requires issuer.read platform-wide' });
        }
        const { rows, total } = await inPlatformScope(
          pool,
          {
            reason: 'issuer.platform-read',
            correlationId: request.correlationId,
            actor: request.principal!.userId,
          },
          (client) => repo.listTenants(client, query),
        );
        return {
          data: rows,
          meta: {
            correlationId: request.correlationId,
            apiVersion: 'v1',
            total,
            limit: query.limit,
            offset: query.offset,
          },
        };
      },
    );
  },
});
