import {
  deadLetterQuerySchema,
  replayDeadLettersRequestSchema,
  type DeadLetter,
  type DeadLetterOwner,
  type DeadLetterQuery,
  type DeadLetterSummary,
  type ReplayDeadLettersRequest,
} from '@atlas/contracts';
import { positiveIntSchema } from '@atlas/schemas';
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
          { pool, connector, logger },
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
  };
}
