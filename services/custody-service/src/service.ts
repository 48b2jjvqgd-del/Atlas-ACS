import {
  authorizer,
  createPrivilegedRequestSchema,
  deadLetterQuerySchema,
  decidePrivilegedRequestSchema,
  privilegedRequestOwnerSchema,
  privilegedRequestQuerySchema,
  replayDeadLettersRequestSchema,
  type CreatePrivilegedRequest,
  type DecidePrivilegedRequest,
  type PrivilegedRequestOwner,
  type PrivilegedRequestQuery,
  type DeadLetter,
  type DeadLetterOwner,
  type DeadLetterQuery,
  type DeadLetterSummary,
  type ReplayDeadLettersRequest,
} from '@atlas/contracts';
import { createCustodyMetrics } from '@atlas/observability';
import { positiveIntSchema, uuidSchema, z } from '@atlas/schemas';
import { AtlasError } from '@atlas/shared';
import {
  accessDeniedEntry,
  actorOf,
  createAuditWriter,
  defineService,
  EventPublisher,
  inPlatformScope,
  inScope,
  OutboxRelay,
  productionSubscriptions,
  readPackageVersion,
} from '@atlas/service-kit';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { DeadLetterIngest } from './ingest.js';
import { replayDeadLetters } from './replay.js';
import {
  applyRetention,
  cancelRequest,
  createRequest,
  decideRequest,
  executeRequest,
  expireDueRequests,
  listRequests,
  type CustodyDeps,
} from './requests.js';

/**
 * Custody Service (ADR-039, slice A).
 *
 * The only process that may read a dead-letter queue and the only one that can put a dead letter
 * back. It moves every dead letter into the `ops` schema, where row-level security keeps issuers
 * apart, and lets platform staff list and replay them for one owner at a time. It serves no issuer
 * user: both of its permissions are platform-only, and only api-gateway can call it.
 *
 * It holds two database logins. Work on an issuer's dead letters uses the ordinary one, in that
 * issuer's scope. Taking messages in, counting them, and the platform's own dead letters use the
 * platform login (D-9, ADR-042). Neither login has any privilege on the custody tables.
 */
const meta = (request: FastifyRequest) => ({
  correlationId: request.correlationId,
  apiVersion: 'v1',
});
const tenantOf = (owner: DeadLetterOwner) => (owner === 'platform' ? null : owner);
const iso = (value: Date | null) => value?.toISOString() ?? null;

export const definition = defineService({
  name: 'custody-service',
  version: readPackageVersion(import.meta.url),
  dependencies: ['postgres', 'rabbitmq'],
  configShape: {
    OUTBOX_RELAY_INTERVAL_MS: positiveIntSchema.default(250),
    /** Expiry sweep of privileged requests (D-11 windows). */
    CUSTODY_REQUEST_SWEEP_INTERVAL_MS: positiveIntSchema.default(60_000),
    /** Retention (D-2, D-3). */
    CUSTODY_RETENTION_INTERVAL_MS: positiveIntSchema.default(3_600_000),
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
    const connector = context.infrastructure.rabbitmq!;
    const { logger } = context;
    const custodyMetrics = createCustodyMetrics(context.metrics.registry);
    const deps: CustodyDeps = { pool, connector, logger, custodyMetrics, audit };

    const relay = new OutboxRelay({
      pool,
      schema: 'ops',
      publisher: new EventPublisher(connector, 'custody-service', { logger }),
      logger,
      metrics: context.metrics,
      intervalMs: context.config.OUTBOX_RELAY_INTERVAL_MS,
    });
    relay.start();
    context.onShutdown(() => relay.stop());

    // ---------------------------------------------------------------- taking dead letters in
    const ingests = productionSubscriptions.map(
      (subscription) =>
        new DeadLetterIngest({ connector, pool, subscription, logger, metrics: context.metrics }),
    );
    for (const ingest of ingests) ingest.start();
    context.readiness.register('dead-letter-consumer', async () => {
      if (!ingests.every((ingest) => ingest.running))
        throw Object.assign(new Error('consumer not running'), { code: 'CONSUMER_DOWN' });
    });
    context.onShutdown(async () => {
      await Promise.all(ingests.map((ingest) => ingest.stop()));
    });

    // ---------------------------------------------------------------- sweeps (slice B)
    const sweep = (name: string, intervalMs: number, work: () => Promise<unknown>) => {
      let running = false;
      const timer = setInterval(() => {
        if (running) return;
        running = true;
        work()
          .catch((error: unknown) =>
            logger.error({ sweep: name, error: { name: (error as Error).name } }, 'sweep failed'),
          )
          .finally(() => {
            running = false;
          });
      }, intervalMs);
      timer.unref();
      context.onShutdown(async () => clearInterval(timer));
    };
    sweep('request-expiry', context.config.CUSTODY_REQUEST_SWEEP_INTERVAL_MS, () =>
      expireDueRequests(deps),
    );
    sweep('retention', context.config.CUSTODY_RETENTION_INTERVAL_MS, () => applyRetention(deps));

    // ---------------------------------------------------------------- reading
    app.get(
      '/v1/dead-letters/summary',
      { config: { access: { kind: 'user', permission: 'platform.dead-letters.read' } } },
      async (request) => {
        const rows = await inPlatformScope(
          pool,
          {
            reason: 'dead-letter.platform-read',
            correlationId: request.correlationId,
            actor: request.principal!.userId,
          },
          async (client) => {
            const result = await client.query<SummaryRow>(
              'SELECT * FROM ops.dead_letter_summary()',
            );
            await audit.record(client, request.correlationId, {
              actor: actorOf(request),
              action: 'messaging.dead-letters.summarised',
              resource: { type: 'dead-letters', id: 'summary' },
              outcome: 'success',
            });
            return result.rows;
          },
        );
        const data: DeadLetterSummary[] = rows.map((row) => ({
          tenantId: row.tenant_id,
          attribution: row.attribution,
          state: row.state,
          deadLetters: row.dead_letters,
          oldestHeldAt: row.oldest_held_at.toISOString(),
        }));
        return { data, meta: meta(request) };
      },
    );

    app.get(
      '/v1/dead-letters',
      {
        schema: { querystring: deadLetterQuerySchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.read' } },
      },
      async (request) => {
        const query = request.query as DeadLetterQuery;
        const tenantId = tenantOf(query.owner);
        const list = async (client: pg.PoolClient) => {
          const result = await client.query<DeadLetterRow>(
            'SELECT * FROM ops.list_dead_letters($1, $2, $3)',
            [tenantId, query.state ?? null, query.limit],
          );
          await audit.record(client, request.correlationId, {
            actor: actorOf(request),
            ...(tenantId ? { tenantId } : {}),
            action: 'messaging.dead-letters.viewed',
            resource: { type: 'dead-letters', id: query.owner },
            outcome: 'success',
            metadata: { count: result.rows.length },
          });
          return result.rows;
        };
        const rows = tenantId
          ? await inScope(pool, { kind: 'tenant', tenantIds: [tenantId] }, list)
          : await inPlatformScope(
              pool,
              {
                reason: 'dead-letter.platform-read',
                correlationId: request.correlationId,
                actor: request.principal!.userId,
              },
              list,
            );
        return { data: rows.map(toDeadLetter), meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- replay
    app.post(
      '/v1/dead-letters/replays',
      {
        schema: { body: replayDeadLettersRequestSchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.replay' } },
      },
      async (request) => {
        const body = request.body as ReplayDeadLettersRequest;
        const { userId, displayName } = request.principal!;
        const data = await replayDeadLetters(
          { pool, connector, logger, custodyMetrics },
          {
            tenantId: tenantOf(body.owner),
            ids: body.ids,
            reason: body.reason,
            operator: { id: userId, displayName },
            correlationId: request.correlationId,
          },
        );
        return { data, meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- two-person requests (slice B)
    const contextOf = (request: FastifyRequest, owner: PrivilegedRequestOwner['owner']) => ({
      tenantId: tenantOf(owner),
      operator: { id: request.principal!.userId, displayName: request.principal!.displayName },
      correlationId: request.correlationId,
    });
    const idParams = z.object({ id: uuidSchema });

    app.get(
      '/v1/dead-letters/requests',
      {
        schema: { querystring: privilegedRequestQuerySchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.read' } },
      },
      async (request) => {
        const query = request.query as PrivilegedRequestQuery;
        const data = await listRequests(
          deps,
          contextOf(request, query.owner),
          query.state,
          query.limit,
        );
        return { data, meta: meta(request) };
      },
    );

    app.post(
      '/v1/dead-letters/requests',
      {
        schema: { body: createPrivilegedRequestSchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.read' } },
      },
      async (request, reply) => {
        const body = request.body as CreatePrivilegedRequest;
        const needed =
          body.action === 'replay'
            ? 'platform.dead-letters.replay'
            : 'platform.dead-letters.discard';
        if (!authorizer(request.principal!).can(needed)) {
          throw new AtlasError('FORBIDDEN', { detail: `This needs ${needed}` });
        }
        const data = await createRequest(deps, contextOf(request, body.owner), body);
        return reply.status(201).send({ data, meta: meta(request) });
      },
    );

    app.post(
      '/v1/dead-letters/requests/:id/decision',
      {
        schema: { params: idParams, body: decidePrivilegedRequestSchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.approve' } },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = request.body as DecidePrivilegedRequest;
        const data = await decideRequest(deps, contextOf(request, body.owner), id, body, {
          authTime: request.user?.authTime,
          amr: request.user?.amr ?? [],
        });
        return { data, meta: meta(request) };
      },
    );

    app.post(
      '/v1/dead-letters/requests/:id/cancellation',
      {
        schema: { params: idParams, body: privilegedRequestOwnerSchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.read' } },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = request.body as PrivilegedRequestOwner;
        const data = await cancelRequest(deps, contextOf(request, body.owner), id);
        return { data, meta: meta(request) };
      },
    );

    app.post(
      '/v1/dead-letters/requests/:id/execution',
      {
        schema: { params: idParams, body: privilegedRequestOwnerSchema },
        config: { access: { kind: 'user', permission: 'platform.dead-letters.read' } },
      },
      async (request) => {
        const { id } = request.params as { id: string };
        const body = request.body as PrivilegedRequestOwner;
        const can = authorizer(request.principal!);
        // The database also requires the requester or the approver; either holds one of these.
        if (
          !can.can('platform.dead-letters.approve') &&
          !can.can('platform.dead-letters.replay') &&
          !can.can('platform.dead-letters.discard')
        ) {
          throw new AtlasError('FORBIDDEN', { detail: 'This needs a dead-letter permission' });
        }
        const data = await executeRequest(deps, contextOf(request, body.owner), id);
        return { data, meta: meta(request) };
      },
    );
  },
});

const audit = createAuditWriter({ service: 'custody-service', schema: 'ops' });

interface SummaryRow {
  tenant_id: string | null;
  attribution: DeadLetterSummary['attribution'];
  state: DeadLetterSummary['state'];
  dead_letters: number;
  oldest_held_at: Date;
}

interface DeadLetterRow {
  id: string;
  subscription: string;
  tenant_id: string | null;
  attribution: DeadLetter['attribution'];
  message_id: string | null;
  event_type: string | null;
  event_source: string | null;
  correlation_id: string | null;
  producer: string | null;
  death_reason: string | null;
  payload_bytes: number;
  replays: number;
  state: DeadLetter['state'];
  held_at: Date;
  replaying_since: Date | null;
  replayed_at: Date | null;
  discarded_at: Date | null;
  payload_purged: boolean;
}

function toDeadLetter(row: DeadLetterRow): DeadLetter {
  return {
    id: row.id,
    subscription: row.subscription,
    tenantId: row.tenant_id,
    attribution: row.attribution,
    messageId: row.message_id,
    eventType: row.event_type,
    eventSource: row.event_source,
    correlationId: row.correlation_id,
    producer: row.producer,
    deathReason: row.death_reason,
    payloadBytes: row.payload_bytes,
    replays: row.replays,
    state: row.state,
    heldAt: row.held_at.toISOString(),
    replayingSince: iso(row.replaying_since),
    replayedAt: iso(row.replayed_at),
    discardedAt: iso(row.discarded_at),
    payloadPurged: row.payload_purged,
  };
}
