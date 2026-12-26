import {
  authenticatedProducer,
  brokerUser,
  DEAD_LETTER_REASON_HEADER,
  inPlatformScope,
  producerMatchesSource,
  REPLAY_COUNT_HEADER,
  subscriptionTopology,
  type RabbitMqConnector,
  type SubscriptionRef,
} from '@atlas/service-kit';
import { platformProcesses, type ServiceName } from '@atlas/contracts';
import type { Logger, ServiceMetrics } from '@atlas/observability';
import type { ConsumeMessage } from 'amqplib';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';

/**
 * Takes dead letters from a subscription's dead-letter queue into ops.dead_letter (ADR-039, A3).
 *
 * A message is acknowledged only after the transaction that stored it committed, so a crash at any
 * point leaves it on the queue or in the table, never in neither. A second delivery of a stored
 * message is recognised by the database. If storing fails the message is returned after a pause
 * that grows to 30 seconds, so a database outage does not become a busy loop.
 */
export interface IngestOptions {
  connector: RabbitMqConnector;
  pool: pg.Pool;
  subscription: SubscriptionRef;
  logger: Logger;
  metrics?: ServiceMetrics;
}

/** The process that consumes a service's subscriptions: its platform process if it has one. */
function consumerOf(service: ServiceName): ServiceName {
  const process = Object.entries(platformProcesses).find(([, owner]) => owner === service);
  return (process?.[0] as ServiceName | undefined) ?? service;
}

const MAX_PAUSE_MS = 30_000;

export class DeadLetterIngest {
  #stopped = false;
  #channel: { close(): Promise<void> } | undefined;
  #timer: NodeJS.Timeout | undefined;
  #failures = 0;
  readonly #queue: string;
  /** Broker users believed about who first sent a message they published again. */
  readonly #relays: readonly string[];

  constructor(private readonly options: IngestOptions) {
    const { service, name, retries } = options.subscription;
    this.#queue = subscriptionTopology(service, name, retries).deadLetterQueue;
    this.#relays = [brokerUser(consumerOf(service as ServiceName)), brokerUser('custody-service')];
  }

  get running(): boolean {
    return this.#channel !== undefined;
  }

  start(): void {
    this.connect().catch((error: unknown) => {
      this.options.logger.warn(
        { queue: this.#queue, error: { name: (error as Error).name } },
        'dead-letter consumer could not start; retrying',
      );
      this.restart();
    });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    const channel = this.#channel;
    this.#channel = undefined;
    await channel?.close().catch(() => undefined);
  }

  private restart(): void {
    if (this.#stopped) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.start(), 2_000);
    this.#timer.unref();
  }

  private async connect(): Promise<void> {
    const channel = await (await this.options.connector.connection()).createChannel();
    const lost = () => {
      if (this.#channel !== channel) return;
      this.#channel = undefined;
      this.restart();
    };
    channel.on('error', () => undefined); // reported through 'close'
    channel.on('close', lost);
    try {
      await channel.prefetch(10);
      await channel.consume(this.#queue, (message) => {
        if (!message) {
          // The queue was deleted.
          lost();
          return;
        }
        void this.receive(message).then((stored) => {
          try {
            if (stored) channel.ack(message);
            else channel.nack(message, false, true);
          } catch {
            /* channel closed: the broker delivers the message again */
          }
        });
      });
    } catch (error) {
      await channel.close().catch(() => undefined);
      throw error;
    }
    if (this.#stopped) await channel.close().catch(() => undefined);
    else this.#channel = channel;
  }

  /** True once the message is safely stored; false, after a pause, if it could not be. */
  private async receive(message: ConsumeMessage): Promise<boolean> {
    const count = (outcome: string) =>
      this.options.metrics?.messagesConsumed.inc({
        event_type: this.options.subscription.routingKey,
        outcome,
      });
    try {
      const isNew = await this.store(message);
      this.#failures = 0;
      if (isNew) {
        count('held');
        this.options.logger.warn(
          { queue: this.#queue, messageId: message.properties.messageId as string | undefined },
          'dead letter taken into custody',
        );
      }
      return true;
    } catch (error) {
      count('not-held');
      this.#failures += 1;
      this.options.logger.error(
        { queue: this.#queue, error: { code: (error as { code?: string }).code } },
        'dead letter could not be stored; it stays on its queue',
      );
      const pause = Math.min(1_000 * 2 ** Math.min(this.#failures - 1, 5), MAX_PAUSE_MS);
      await new Promise((resolve) => {
        setTimeout(resolve, pause).unref();
      });
      return false;
    }
  }

  private async store(message: ConsumeMessage): Promise<boolean> {
    const { pool, subscription } = this.options;
    const { properties } = message;
    const headers = properties.headers ?? {};
    const producer = authenticatedProducer(message, this.#relays);
    const replays = Number(headers[REPLAY_COUNT_HEADER] ?? 0);
    const correlationId = `dead-letter-ingest-${randomUUID()}`;
    return inPlatformScope(
      pool,
      { reason: 'dead-letter.ingest', correlationId, actor: 'custody-service' },
      async (client) => {
        const result = await client.query<{ stored: boolean }>(
          'SELECT ops.ingest_dead_letter($1, $2, $3, $4, $5, $6, $7, $8, $9) AS stored',
          [
            `${subscription.service}.${subscription.name}`,
            text(properties.messageId),
            message.content,
            json(headers),
            json({
              contentType: properties.contentType,
              contentEncoding: properties.contentEncoding,
              correlationId: properties.correlationId,
              messageId: properties.messageId,
              type: properties.type,
              appId: properties.appId,
              timestamp: properties.timestamp,
            }),
            text(producer),
            producerMatchesSource(producer, sourceOf(message.content)),
            Number.isInteger(replays) && replays >= 0 && replays < 1_000 ? replays : 0,
            text(headers[DEAD_LETTER_REASON_HEADER] ?? headers['x-last-death-reason']),
          ],
        );
        return result.rows[0]!.stored;
      },
    );
  }
}

function sourceOf(content: Buffer): unknown {
  try {
    return (JSON.parse(content.toString('utf8')) as { source?: unknown } | null)?.source;
  } catch {
    return undefined;
  }
}

/** PostgreSQL stores no NUL in text or jsonb; a sender must not be able to block its own custody. */
const clean = (value: string) => value.replaceAll('\0', '').toWellFormed();
const text = (value: unknown) => (typeof value === 'string' ? clean(value) : null);
const json = (value: object) =>
  JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === 'string') return clean(inner);
    if (inner && typeof inner === 'object' && !Array.isArray(inner))
      return Object.fromEntries(Object.entries(inner).map(([key, v]) => [clean(key), v]));
    return inner;
  });
