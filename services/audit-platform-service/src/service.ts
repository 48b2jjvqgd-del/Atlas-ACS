import {
  chainOf,
  findRecord,
  queryRecords,
  verifyChain,
  appendRecord,
} from '@atlas/audit-service/store';
import { activityRecordedV1, auditQuerySchema } from '@atlas/contracts';
import { positiveIntSchema, uuidSchema, z } from '@atlas/schemas';
import {
  accessDeniedEntry,
  createAuditWriter,
  defineService,
  EventPublisher,
  inPlatformScope,
  OutboxRelay,
  readPackageVersion,
  scopeFor,
  subscribe,
  type PlatformDeclaration,
  type Subscription,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type { FastifyRequest } from 'fastify';

/**
 * Audit Platform Service: the privileged half of the audit trail (D-9, ADR-042).
 *
 * The only process that holds audit-service's platform database login, and the only one that can
 * write the trail. It consumes `atlas.platform.activity-recorded.v1` from every producer and stores
 * it append-only with a hash chain per issuer and one for the platform (see store.ts in
 * audit-service), relays audit-service's own refusals, and answers the audit queries that span
 * issuers. Its routes are read-only, for platform-wide holders of audit.read, and only api-gateway
 * can call it. There is no update or delete of a record anywhere in either process.
 *
 * Queue names and the event source stay `audit-service`: they belong to the domain.
 */
const meta = (request: FastifyRequest) => ({
  correlationId: request.correlationId,
  apiVersion: 'v1',
});
const audit = createAuditWriter({ service: 'audit-service', schema: 'audit' });

const platformRead = (request: FastifyRequest): PlatformDeclaration => ({
  reason: 'audit.platform-read',
  correlationId: request.correlationId,
  actor: request.principal!.userId,
});

export const definition = defineService({
  name: 'audit-platform-service',
  version: readPackageVersion(import.meta.url),
  dependencies: ['postgres', 'rabbitmq'],
  configShape: {
    OUTBOX_RELAY_INTERVAL_MS: positiveIntSchema.default(250),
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
    const { logger } = context;

    // ---------------------------------------------------------------- relay
    const relay = new OutboxRelay({
      pool,
      schema: 'audit',
      publisher: new EventPublisher(context.infrastructure.rabbitmq!, 'audit-service', { logger }),
      logger,
      metrics: context.metrics,
      intervalMs: context.config.OUTBOX_RELAY_INTERVAL_MS,
    });
    relay.start();
    context.onShutdown(() => relay.stop());

    // ---------------------------------------------------------------- consumer
    let subscription: Subscription | undefined;
    let retry: NodeJS.Timeout | undefined;
    const start = () => {
      subscribe({
        connector: context.infrastructure.rabbitmq!,
        service: 'audit-service',
        name: 'activity-recorded',
        contract: activityRecordedV1,
        logger,
        metrics: context.metrics,
        prefetch: 20,
        provisioned: true,
        handler: async (event) => {
          const stored = await inPlatformScope(
            pool,
            { reason: 'audit.append', correlationId: event.correlationid, actor: 'audit-service' },
            (client) => appendRecord(client, event),
          );
          if (!stored) logger.debug({ eventId: event.id }, 'duplicate audit event ignored');
        },
      })
        .then((created) => {
          subscription = created;
          logger.info({ queue: created.queue }, 'audit consumer started');
        })
        .catch((error: unknown) => {
          logger.warn(
            { error: { name: (error as Error).name } },
            'audit consumer could not start; retrying',
          );
          retry = setTimeout(start, 2_000);
          retry.unref();
        });
    };
    start();
    context.readiness.register('audit-consumer', async () => {
      if (!subscription)
        throw Object.assign(new Error('consumer not running'), { code: 'CONSUMER_DOWN' });
    });
    context.onShutdown(async () => {
      clearTimeout(retry);
      await subscription?.cancel();
    });

    // ---------------------------------------------------------------- platform-wide queries
    app.get(
      '/v1/audit/events',
      {
        schema: { querystring: auditQuerySchema },
        config: { access: { kind: 'user', permission: 'audit.read' } },
      },
      async (request) => {
        const query = request.query as z.infer<typeof auditQuerySchema>;
        const { records, nextBefore } = await inPlatformScope(
          pool,
          platformRead(request),
          (client) => queryRecords(client, query),
        );
        return { data: records, meta: { ...meta(request), nextBefore } };
      },
    );

    app.get(
      '/v1/audit/events/:eventId',
      {
        schema: { params: z.object({ eventId: uuidSchema }) },
        config: { access: { kind: 'user', permission: 'audit.read' } },
      },
      async (request) => {
        const { eventId } = request.params as { eventId: string };
        if (scopeFor(request.authz!, 'audit.read').kind !== 'all') {
          throw new AtlasError('FORBIDDEN', { detail: 'Requires audit.read platform-wide' });
        }
        const record = await inPlatformScope(pool, platformRead(request), (client) =>
          findRecord(client, eventId),
        );
        if (!record) throw new AtlasError('NOT_FOUND');
        return { data: record, meta: meta(request) };
      },
    );

    // Issuer chains are verified by audit-service, in the issuer's own scope.
    app.get(
      '/v1/audit/chains/platform/verify',
      { config: { access: { kind: 'user', permission: 'audit.verify' } } },
      async (request) => {
        const result = await inPlatformScope(pool, platformRead(request), (client) =>
          verifyChain(client, chainOf(null)),
        );
        return {
          data: { chain: 'platform', ...result, verifiedAt: new Date().toISOString() },
          meta: meta(request),
        };
      },
    );
  },
});
