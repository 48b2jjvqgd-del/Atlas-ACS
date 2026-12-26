import { collectDefaultMetrics, Counter, Histogram, Registry } from '@prometheus-io/client';

/**
 * Prometheus metrics convention.
 *
 * - Each service owns its own registry (no global registry), exposed at GET /metrics.
 * - Metric names are prefixed atlas_ ; every series carries a "service" label.
 * - Labels must be low-cardinality: route templates (/v1/tenants/:tenantId), never raw URLs,
 *   and never tenant IDs, card data or correlation IDs.
 */
export interface ServiceMetrics {
  registry: Registry;
  httpRequestDuration: Histogram<'method' | 'route' | 'status_code'>;
  /** Access-control denials, by reason (forbidden, tenant-not-accessible, ...). */
  accessDenied: Counter<'reason'>;
  /** Events consumed, by event type and outcome (acked, retried, dead-lettered). */
  messagesConsumed: Counter<'event_type' | 'outcome'>;
  /** Outbox relay results, by outcome (published, failed, set-aside). */
  outboxRelayed: Counter<'outcome'>;
  /**
   * Platform-wide (all issuers) database scope declared by this process, by catalogued reason and
   * whether that reason is routine (ADR-042). Reasons are a fixed catalogue: low cardinality.
   */
  platformScopeDeclared: Counter<'reason' | 'routine'>;
}

export function createServiceMetrics(service: string): ServiceMetrics {
  const registry = new Registry();
  registry.setDefaultLabels({ service });
  collectDefaultMetrics({ register: registry, prefix: 'atlas_' });

  const httpRequestDuration = new Histogram({
    name: 'atlas_http_request_duration_seconds',
    help: 'HTTP request duration in seconds, by route template and status code',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  });

  const accessDenied = new Counter({
    name: 'atlas_access_denied_total',
    help: 'Requests denied by access control after authentication, by reason',
    labelNames: ['reason'] as const,
    registers: [registry],
  });
  const messagesConsumed = new Counter({
    name: 'atlas_messages_consumed_total',
    help: 'Events consumed, by event type and outcome (acked, retried, dead-lettered)',
    labelNames: ['event_type', 'outcome'] as const,
    registers: [registry],
  });
  const outboxRelayed = new Counter({
    name: 'atlas_outbox_relayed_total',
    help: 'Transactional outbox relay results, by outcome',
    labelNames: ['outcome'] as const,
    registers: [registry],
  });

  const platformScopeDeclared = new Counter({
    name: 'atlas_platform_scope_declared_total',
    help: 'Platform-wide (all issuers) database scope declared, by catalogued reason and routine flag',
    labelNames: ['reason', 'routine'] as const,
    registers: [registry],
  });

  return {
    registry,
    httpRequestDuration,
    accessDenied,
    messagesConsumed,
    outboxRelayed,
    platformScopeDeclared,
  };
}

/**
 * Dead-letter custody metrics (ADR-039 slice B), registered only by custody-service. Labels are fixed
 * vocabularies: an action, an event, a refusal reason or an outcome. Never ids or owners.
 */
export interface CustodyMetrics {
  /** requested, approved, rejected, cancelled, expired, executed; by action (replay, discard). */
  requestEvents: Counter<'action' | 'event'>;
  /**
   * Refused privileged operations, by action and reason: self-approval, digest-mismatch,
   * stale-authentication, second-factor, policy-unset, not-eligible, not-participant, expired,
   * wrong-state, single-person.
   */
  refusals: Counter<'action' | 'reason'>;
  /** Replayed dead letters by outcome: replayed, returned, unknown. */
  replayOutcomes: Counter<'outcome'>;
  /** Dead letters discarded (payload purged by an approved discard). */
  discarded: Counter;
  /** Retention results by kind: payload-purged, dead-letter-deleted, request-deleted, failed. */
  retention: Counter<'kind'>;
}

export function createCustodyMetrics(registry: Registry): CustodyMetrics {
  return {
    requestEvents: new Counter({
      name: 'atlas_custody_request_events_total',
      help: 'Privileged dead-letter request events, by action and event',
      labelNames: ['action', 'event'] as const,
      registers: [registry],
    }),
    refusals: new Counter({
      name: 'atlas_custody_refusals_total',
      help: 'Refused privileged dead-letter operations, by action and reason',
      labelNames: ['action', 'reason'] as const,
      registers: [registry],
    }),
    replayOutcomes: new Counter({
      name: 'atlas_custody_replay_outcomes_total',
      help: 'Replayed dead letters, by outcome (replayed, returned, unknown)',
      labelNames: ['outcome'] as const,
      registers: [registry],
    }),
    discarded: new Counter({
      name: 'atlas_custody_discarded_total',
      help: 'Dead letters discarded by an approved request',
      registers: [registry],
    }),
    retention: new Counter({
      name: 'atlas_custody_retention_total',
      help: 'Custody retention results, by kind',
      labelNames: ['kind'] as const,
      registers: [registry],
    }),
  };
}
