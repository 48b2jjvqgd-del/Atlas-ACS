import { randomUUID } from 'node:crypto';
import { activityRecordedV1, type ReplayDeadLettersResult } from '@atlas/contracts';
import { injectTraceContext, type CustodyMetrics, type Logger } from '@atlas/observability';
import {
  buildEnvelope,
  inPlatformScope,
  inScope,
  PRODUCER_HEADER,
  type PlatformReason,
  productionSubscriptions,
  publishConfirmed,
  replayHeaders,
  subscriptionTopology,
  UnroutableMessageError,
  type RabbitMqConnector,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type pg from 'pg';

/**
 * Replays dead letters of one owner (ADR-039, A4): an issuer, or the platform (`tenantId` null).
 *
 *   1. one transaction, in that owner's scope: the database releases the messages and stores an
 *      audit event for each, or does neither;
 *   2. each message is published, with a confirm, to its subscription's replay exchange;
 *   3. each outcome is recorded.
 *
 * A crash after 1 leaves messages `replaying`; they can be requested again after ten minutes. A
 * message may then be delivered twice, which the idempotent consumer absorbs. It is never lost.
 */
export interface ReplayRequest {
  tenantId: string | null;
  ids: readonly string[];
  reason: string;
  operator: { id: string; displayName: string };
  correlationId: string;
}

export interface Released {
  id: string;
  subscription: string;
  payload: Buffer;
  headers: Record<string, unknown>;
  properties: Record<string, unknown>;
  producer: string | null;
}

export async function replayDeadLetters(
  deps: {
    pool: pg.Pool;
    connector: RabbitMqConnector;
    logger: Logger;
    custodyMetrics?: CustodyMetrics;
  },
  request: ReplayRequest,
): Promise<ReplayDeadLettersResult> {
  const { tenantId, operator, correlationId } = request;
  const requestId = randomUUID();
  const inOwnersScope = ownerScope(deps.pool, {
    tenantId,
    correlationId,
    actor: operator.id,
    reason: 'dead-letter.platform-replay',
  });

  const events = request.ids.map((id) =>
    buildEnvelope(
      activityRecordedV1,
      {
        occurredAt: new Date().toISOString(),
        actor: { type: 'user', id: operator.id, displayName: operator.displayName },
        ...(tenantId ? { tenantId } : {}),
        action: 'messaging.dead-letter.replay-requested',
        resource: { type: 'dead-letter', id },
        outcome: 'success',
        reason: request.reason,
        metadata: { replayRequest: requestId },
      },
      { service: 'custody-service', correlationId, ...(tenantId ? { tenantId } : {}) },
    ),
  );
  const released = await inOwnersScope(async (client) =>
    client.query<Released>(
      'SELECT * FROM ops.request_dead_letter_replay($1, $2, $3::uuid[], $4, $5, $6::jsonb[], $7)',
      [
        requestId,
        tenantId,
        [...request.ids],
        operator.id,
        request.reason,
        events.map((event) => JSON.stringify(event)),
        injectTraceContext().traceparent ?? null,
      ],
    ),
  ).catch((error: unknown) => {
    const { code } = error as { code?: string };
    // Which of them, and whether it exists for someone else, is not said.
    if (code === 'DL404') throw new AtlasError('NOT_FOUND');
    if (code === 'DL403') {
      deps.custodyMetrics?.refusals.inc({ action: 'replay', reason: 'single-person' });
      // ADR-039: this deployment does not list single-person replay (slice B: two people).
      throw new AtlasError('FORBIDDEN', {
        detail:
          'Replay by one person is not permitted in this deployment; request it at /v1/dead-letters/requests for a second person to approve',
      });
    }
    if (code === 'DL409') {
      throw new AtlasError('CONFLICT', {
        detail:
          'At least one of these cannot be replayed: it is already replayed or in progress, has been released three times, or cannot be attributed safely',
      });
    }
    throw error;
  });

  return publishReleased(deps, { requestId, released: released.rows, inOwnersScope, tenantId });
}

/**
 * Publishes released dead letters and records each outcome (shared by single-person replay and by
 * an approved two-person request, whose id is the replay request id).
 */
export async function publishReleased(
  deps: { connector: RabbitMqConnector; logger: Logger; custodyMetrics?: CustodyMetrics },
  options: {
    requestId: string;
    tenantId: string | null;
    released: readonly Released[];
    inOwnersScope: <T>(work: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
  },
): Promise<ReplayDeadLettersResult> {
  const { requestId, tenantId, inOwnersScope } = options;
  const result: ReplayDeadLettersResult = { requestId, replayed: [], returned: [], unknown: [] };
  for (const letter of options.released) {
    let published: boolean;
    try {
      await publish(deps.connector, letter);
      published = true;
    } catch (error) {
      deps.logger.error(
        { deadLetterId: letter.id, requestId, error: { name: (error as Error).name } },
        'dead letter could not be published again',
      );
      if (!(error instanceof UnroutableMessageError)) {
        // The broker may or may not have it. Say so, rather than guess.
        result.unknown.push(letter.id);
        deps.custodyMetrics?.replayOutcomes.inc({ outcome: 'unknown' });
        continue;
      }
      published = false;
    }
    try {
      await inOwnersScope((client) =>
        client.query('SELECT ops.finish_dead_letter_replay($1, $2, $3, $4)', [
          requestId,
          tenantId,
          letter.id,
          published,
        ]),
      );
      (published ? result.replayed : result.returned).push(letter.id);
      deps.custodyMetrics?.replayOutcomes.inc({ outcome: published ? 'replayed' : 'returned' });
    } catch (error) {
      deps.logger.error(
        { deadLetterId: letter.id, requestId, error: { code: (error as { code?: string }).code } },
        'outcome of a replay could not be recorded',
      );
      result.unknown.push(letter.id);
      deps.custodyMetrics?.replayOutcomes.inc({ outcome: 'unknown' });
    }
  }
  return result;
}

/** The database scope of one owner: that issuer alone, or the platform for a recorded reason. */
export function ownerScope(
  pool: pg.Pool,
  options: {
    tenantId: string | null;
    correlationId: string;
    actor: string;
    reason: PlatformReason;
  },
) {
  return <T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> =>
    options.tenantId
      ? inScope(pool, { kind: 'tenant', tenantIds: [options.tenantId] }, work)
      : inPlatformScope(
          pool,
          { reason: options.reason, correlationId: options.correlationId, actor: options.actor },
          work,
        );
}

async function publish(connector: RabbitMqConnector, letter: Released): Promise<void> {
  const ref = productionSubscriptions.find((s) => `${s.service}.${s.name}` === letter.subscription);
  if (!ref) throw new UnroutableMessageError(letter.subscription);
  const topology = subscriptionTopology(ref.service, ref.name, ref.retries);
  const channel = await connector.createConfirmChannel();
  channel.on('error', () => undefined);
  try {
    await publishConfirmed(channel, topology.replayExchange, topology.queue, letter.payload, {
      ...letter.properties,
      userId: connector.username,
      headers: { ...replayHeaders(letter.headers), [PRODUCER_HEADER]: letter.producer ?? '' },
    });
  } finally {
    await channel.close().catch(() => undefined);
  }
}
