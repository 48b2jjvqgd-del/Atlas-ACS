import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEAD_LETTER_EXCHANGE,
  DEAD_LETTER_QUEUE_ARGUMENTS,
  DEFAULT_RETRY_DELAYS_MS,
  EVENTS_EXCHANGE,
  authenticatedProducer,
  brokerUser,
  mainQueueArguments,
  PRODUCER_HEADER,
  producerMatchesSource,
  retryQueueArguments,
  subscriptionTopology,
} from './messaging.js';
import { productionSubscriptions } from './messaging-migration.js';

/**
 * The broker's topology is provisioned from definitions.json, and no service may declare it
 * (ADR-039). This keeps that file identical to what the code expects.
 */
interface Definitions {
  exchanges: { name: string; type: string; durable: boolean }[];
  queues: { name: string; durable: boolean; arguments: Record<string, unknown> }[];
  bindings: { source: string; destination: string; routing_key: string }[];
}
const definitions = JSON.parse(
  readFileSync(
    join(import.meta.dirname, '../../../infrastructure/docker/rabbitmq/definitions.json'),
    'utf8',
  ),
) as Definitions;

describe('provisioned broker topology', () => {
  const exchanges: Record<string, string> = {
    [EVENTS_EXCHANGE]: 'topic',
    [DEAD_LETTER_EXCHANGE]: 'topic',
    'atlas.events.unrouted': 'fanout',
  };
  const queues: Record<string, Record<string, unknown>> = {
    'atlas.events.unrouted': { 'x-queue-type': 'quorum' },
  };
  const bindings = ['atlas.events.unrouted --> atlas.events.unrouted'];
  for (const { service, name, retries, routingKey } of productionSubscriptions) {
    const t = subscriptionTopology(service, name, retries);
    exchanges[t.transferExchange] = 'direct';
    exchanges[t.replayExchange] = 'direct';
    queues[t.queue] = mainQueueArguments(t);
    queues[t.deadLetterQueue] = { ...DEAD_LETTER_QUEUE_ARGUMENTS };
    bindings.push(
      `${EVENTS_EXCHANGE} -${routingKey}-> ${t.queue}`,
      `${DEAD_LETTER_EXCHANGE} -${t.queue}-> ${t.deadLetterQueue}`,
      `${t.replayExchange} -${t.queue}-> ${t.queue}`,
      `${t.transferExchange} -${t.deadLetterQueue}-> ${t.deadLetterQueue}`,
    );
    for (const [index, queue] of t.retryQueues.entries()) {
      queues[queue] = retryQueueArguments(t, DEFAULT_RETRY_DELAYS_MS[index]!);
      bindings.push(`${t.transferExchange} -${queue}-> ${queue}`);
    }
  }

  it('declares exactly the exchanges, queues and bindings of every production subscription', () => {
    expect(Object.fromEntries(definitions.exchanges.map((e) => [e.name, e.type]))).toEqual(
      exchanges,
    );
    expect(Object.fromEntries(definitions.queues.map((q) => [q.name, q.arguments]))).toEqual(
      queues,
    );
    expect(
      definitions.bindings.map((b) => `${b.source} -${b.routing_key}-> ${b.destination}`).sort(),
    ).toEqual(bindings.sort());
    for (const entry of [...definitions.exchanges, ...definitions.queues])
      expect(entry.durable, entry.name).toBe(true);
  });
});

describe('who sent a message', () => {
  const relays = [brokerUser('audit-platform-service'), brokerUser('custody-service')];
  const from = (userId: string | undefined, stated?: string) =>
    authenticatedProducer(
      {
        properties: { userId, headers: stated !== undefined ? { [PRODUCER_HEADER]: stated } : {} },
      } as unknown as Parameters<typeof authenticatedProducer>[0],
      relays,
    );

  it('is the broker user, whatever the message says', () => {
    expect(from('atlas_api_gateway')).toBe('atlas_api_gateway');
    expect(from('atlas_api_gateway', 'atlas_issuer_platform_service')).toBe('atlas_api_gateway');
    expect(from(undefined, 'atlas_issuer_platform_service')).toBeUndefined();
  });

  it('is who a trusted relay says it was, or unknown if the relay says so', () => {
    expect(from('atlas_custody_service', 'atlas_api_gateway')).toBe('atlas_api_gateway');
    expect(from('atlas_audit_platform_service', 'atlas_api_gateway')).toBe('atlas_api_gateway');
    expect(from('atlas_custody_service', '')).toBeUndefined();
    expect(from('atlas_audit_platform_service', '')).toBeUndefined();
  });

  it('is the relay itself for its own events, which carry no such header', () => {
    expect(from('atlas_custody_service')).toBe('atlas_custody_service');
    expect(from('atlas_audit_platform_service')).toBe('atlas_audit_platform_service');
  });

  it('may speak only for its own service', () => {
    const source = (service: string) => `urn:atlas:service:${service}`;
    expect(producerMatchesSource('atlas_api_gateway', source('api-gateway'))).toBe(true);
    expect(producerMatchesSource('atlas_issuer_platform_service', source('issuer-service'))).toBe(
      true,
    );
    for (const [user, service] of [
      ['atlas_api_gateway', 'issuer-service'],
      ['atlas_issuer_platform_service', 'identity-service'],
      ['atlas_issuer_platform_service', 'issuer-platform-service'],
      ['atlas', 'api-gateway'],
      ['api_gateway', 'api-gateway'],
      ['atlas_unknown', 'unknown'],
      [undefined, 'api-gateway'],
    ] as const)
      expect(producerMatchesSource(user, source(service)), `${user} ${service}`).toBe(false);
    expect(producerMatchesSource('atlas_api_gateway', undefined)).toBe(false);
  });
});
