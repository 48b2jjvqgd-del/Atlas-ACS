import { randomUUID } from 'node:crypto';
import {
  activityRecordedV1,
  type DiscardResult,
  type PrivilegedAction,
  type PrivilegedRequest,
  type ReplayDeadLettersResult,
} from '@atlas/contracts';
import { injectTraceContext, type CustodyMetrics, type Logger } from '@atlas/observability';
import {
  buildEnvelope,
  inPlatformScope,
  type AuditWriter,
  type RabbitMqConnector,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type pg from 'pg';
import { ownerScope, publishReleased, type Released } from './replay.js';

/**
 * Two-person requests to replay or discard dead letters (ADR-039 slice B, increment B1;
 * docs/security/F02_SLICE_B_DESIGN.md).
 *
 * The database decides. This module builds the audit event each change must commit with, maps the
 * database's refusals to API errors, counts them, and records the security-relevant ones (somebody
 * deciding their own request, a digest that does not match, a stale sign-in, a missing second factor,
 * no policy) as failed audit entries, so attempts to get around the approval are visible.
 */
export interface Operator {
  id: string;
  displayName: string;
}

export interface CustodyDeps {
  pool: pg.Pool;
  connector: RabbitMqConnector;
  logger: Logger;
  custodyMetrics: CustodyMetrics;
  audit: AuditWriter;
}

interface Context {
  tenantId: string | null;
  operator: Operator;
  correlationId: string;
}

type Refusal =
  | 'self-approval'
  | 'not-participant'
  | 'digest-mismatch'
  | 'stale-authentication'
  | 'second-factor'
  | 'policy-unset'
  | 'not-eligible'
  | 'wrong-state'
  | 'expired';

/** Refusals that may be an attempt to get around the approval: audited as failures. */
const suspicious: ReadonlySet<Refusal> = new Set([
  'self-approval',
  'not-participant',
  'digest-mismatch',
  'stale-authentication',
  'second-factor',
]);

const scope = (deps: CustodyDeps, context: Context) =>
  ownerScope(deps.pool, {
    tenantId: context.tenantId,
    correlationId: context.correlationId,
    actor: context.operator.id,
    reason: 'dead-letter.platform-request',
  });

function event(
  context: Context,
  action: string,
  resource: { type: string; id: string },
  extra: { reason?: string; metadata?: Record<string, string> } = {},
  actor: { type: 'user' | 'service'; id: string; displayName?: string } = {
    type: 'user',
    id: context.operator.id,
    displayName: context.operator.displayName,
  },
) {
  const { tenantId, correlationId } = context;
  return buildEnvelope(
    activityRecordedV1,
    {
      occurredAt: new Date().toISOString(),
      actor,
      ...(tenantId ? { tenantId } : {}),
      action,
      resource,
      outcome: 'success',
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
    },
    { service: 'custody-service', correlationId, ...(tenantId ? { tenantId } : {}) },
  );
}

const traceparent = () => injectTraceContext().traceparent ?? null;

/** Maps a refusal of the database to an API error; counts and, where suspicious, audits it. */
async function refused(
  deps: CustodyDeps,
  context: Context,
  action: PrivilegedAction | 'unknown',
  requestId: string,
  error: unknown,
  operation: 'create' | 'decide' | 'cancel' | 'execute',
): Promise<never> {
  const { code } = error as { code?: string };
  const map: Record<string, [Refusal, AtlasError]> = {
    DL401: [
      'stale-authentication',
      new AtlasError('FORBIDDEN', { detail: 'Sign in again before deciding this request' }),
    ],
    DL402: [
      'second-factor',
      new AtlasError('FORBIDDEN', {
        detail: 'Deciding needs a second factor (a hardware key in production)',
      }),
    ],
    DL403: [
      operation === 'decide' ? 'self-approval' : 'not-participant',
      new AtlasError('FORBIDDEN', {
        detail:
          operation === 'decide'
            ? 'A request is approved or rejected by somebody other than the person who made it'
            : 'Only the person who made the request, or who approved it, can do this',
      }),
    ],
    DL404: ['wrong-state', new AtlasError('NOT_FOUND')],
    DL409: [
      operation === 'create' || operation === 'execute' ? 'not-eligible' : 'wrong-state',
      new AtlasError('CONFLICT', {
        detail:
          operation === 'create' || operation === 'execute'
            ? 'At least one dead letter cannot be handled this way now, or the request is not in a state that allows it'
            : 'The request is not in a state that allows this',
      }),
    ],
    DL410: [
      'expired',
      new AtlasError('CONFLICT', { detail: 'The request or its approval has expired' }),
    ],
    DL412: [
      'digest-mismatch',
      new AtlasError('CONFLICT', {
        detail: 'The digest does not match this request; review the request again',
      }),
    ],
    DL428: [
      'policy-unset',
      new AtlasError('FORBIDDEN', {
        detail: 'Approvals are not configured for this deployment (approval policy not recorded)',
      }),
    ],
  };
  const mapped = code ? map[code] : undefined;
  if (!mapped) throw error;
  const [reason, apiError] = mapped;
  deps.custodyMetrics.refusals.inc({ action, reason });
  if (suspicious.has(reason)) {
    deps.logger.warn(
      { requestId, operation, refusal: reason, actor: context.operator.id },
      'privileged dead-letter operation refused',
    );
    await deps.audit
      .recordDetached(deps.pool, context.correlationId, {
        actor: { type: 'user', id: context.operator.id, displayName: context.operator.displayName },
        ...(context.tenantId ? { tenantId: context.tenantId } : {}),
        action: `messaging.dead-letter.request-${operation}-refused`,
        resource: { type: 'dead-letter-request', id: requestId },
        outcome: 'failure',
        metadata: { refusal: reason },
      })
      .catch((auditError: unknown) =>
        deps.logger.error(
          { requestId, error: { name: (auditError as Error).name } },
          'refusal could not be audited',
        ),
      );
  }
  throw apiError;
}

interface RequestRow {
  id: string;
  action: PrivilegedAction;
  tenant_id: string | null;
  dead_letter_ids: string[];
  reason: string;
  requested_by: string;
  canonical: string;
  digest: Buffer;
  requested_at: Date;
  expires_at: Date;
  state: PrivilegedRequest['state'];
  approved_by: string | null;
  approved_at: Date | null;
  execute_before: Date | null;
  closed_at: Date | null;
  closed_by: string | null;
}

const iso = (value: Date | null) => value?.toISOString() ?? null;

export function toPrivilegedRequest(row: RequestRow): PrivilegedRequest {
  return {
    id: row.id,
    action: row.action,
    tenantId: row.tenant_id,
    ids: row.dead_letter_ids,
    reason: row.reason,
    requestedBy: row.requested_by,
    canonical: row.canonical,
    digest: row.digest.toString('hex'),
    requestedAt: row.requested_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    state: row.state,
    approvedBy: row.approved_by,
    approvedAt: iso(row.approved_at),
    executeBefore: iso(row.execute_before),
    closedAt: iso(row.closed_at),
    closedBy: row.closed_by,
  };
}

async function findRequest(
  client: pg.PoolClient,
  tenantId: string | null,
  id: string,
): Promise<RequestRow | undefined> {
  const result = await client.query<RequestRow>(
    'SELECT * FROM ops.list_privileged_requests($1, NULL, 200) WHERE id = $2',
    [tenantId, id],
  );
  return result.rows[0];
}

export async function listRequests(
  deps: CustodyDeps,
  context: Context,
  state: PrivilegedRequest['state'] | undefined,
  limit: number,
): Promise<PrivilegedRequest[]> {
  return scope(
    deps,
    context,
  )(async (client) => {
    const result = await client.query<RequestRow>(
      'SELECT * FROM ops.list_privileged_requests($1, $2, $3)',
      [context.tenantId, state ?? null, limit],
    );
    await deps.audit.record(client, context.correlationId, {
      actor: { type: 'user', id: context.operator.id, displayName: context.operator.displayName },
      ...(context.tenantId ? { tenantId: context.tenantId } : {}),
      action: 'messaging.dead-letter.requests-viewed',
      resource: { type: 'dead-letter-requests', id: context.tenantId ?? 'platform' },
      outcome: 'success',
      metadata: { count: result.rows.length },
    });
    return result.rows.map(toPrivilegedRequest);
  });
}

export async function createRequest(
  deps: CustodyDeps,
  context: Context,
  body: { action: PrivilegedAction; ids: readonly string[]; reason: string },
): Promise<PrivilegedRequest> {
  const requestId = randomUUID();
  const audit = event(
    context,
    'messaging.dead-letter.request-created',
    { type: 'dead-letter-request', id: requestId },
    {
      reason: body.reason,
      metadata: { requestAction: body.action, deadLetters: String(body.ids.length) },
    },
  );
  const row = await scope(
    deps,
    context,
  )(async (client) => {
    await client.query(
      'SELECT * FROM ops.create_privileged_request($1, $2, $3, $4::uuid[], $5, $6, $7, $8)',
      [
        requestId,
        body.action,
        context.tenantId,
        [...body.ids],
        context.operator.id,
        body.reason,
        JSON.stringify(audit),
        traceparent(),
      ],
    );
    return findRequest(client, context.tenantId, requestId);
  }).catch((error: unknown) => refused(deps, context, body.action, requestId, error, 'create'));
  deps.custodyMetrics.requestEvents.inc({ action: body.action, event: 'requested' });
  return toPrivilegedRequest(row!);
}

export async function decideRequest(
  deps: CustodyDeps,
  context: Context,
  requestId: string,
  body: { decision: 'approve' | 'reject'; digest: string; reason?: string | undefined },
  authentication: { authTime: Date | undefined; amr: readonly string[] },
): Promise<PrivilegedRequest> {
  let action: PrivilegedAction | 'unknown' = 'unknown';
  const audit = event(
    context,
    body.decision === 'approve'
      ? 'messaging.dead-letter.request-approved'
      : 'messaging.dead-letter.request-rejected',
    { type: 'dead-letter-request', id: requestId },
    body.reason === undefined ? {} : { reason: body.reason },
  );
  const row = await scope(
    deps,
    context,
  )(async (client) => {
    action = (await findRequest(client, context.tenantId, requestId))?.action ?? 'unknown';
    await client.query(
      `SELECT * FROM ops.decide_privileged_request($1, $2, $3, $4, decode($5, 'hex'), $6, $7::text[], $8, $9, $10)`,
      [
        requestId,
        context.tenantId,
        context.operator.id,
        body.decision,
        body.digest,
        authentication.authTime ?? null,
        [...authentication.amr],
        body.reason ?? null,
        JSON.stringify(audit),
        traceparent(),
      ],
    );
    return findRequest(client, context.tenantId, requestId);
  }).catch((error: unknown) => refused(deps, context, action, requestId, error, 'decide'));
  deps.custodyMetrics.requestEvents.inc({
    action: row!.action,
    event: body.decision === 'approve' ? 'approved' : 'rejected',
  });
  return toPrivilegedRequest(row!);
}

export async function cancelRequest(
  deps: CustodyDeps,
  context: Context,
  requestId: string,
): Promise<PrivilegedRequest> {
  let action: PrivilegedAction | 'unknown' = 'unknown';
  const audit = event(context, 'messaging.dead-letter.request-cancelled', {
    type: 'dead-letter-request',
    id: requestId,
  });
  const row = await scope(
    deps,
    context,
  )(async (client) => {
    action = (await findRequest(client, context.tenantId, requestId))?.action ?? 'unknown';
    await client.query('SELECT ops.cancel_privileged_request($1, $2, $3, $4, $5)', [
      requestId,
      context.tenantId,
      context.operator.id,
      JSON.stringify(audit),
      traceparent(),
    ]);
    return findRequest(client, context.tenantId, requestId);
  }).catch((error: unknown) => refused(deps, context, action, requestId, error, 'cancel'));
  deps.custodyMetrics.requestEvents.inc({ action: row!.action, event: 'cancelled' });
  return toPrivilegedRequest(row!);
}

export async function executeRequest(
  deps: CustodyDeps,
  context: Context,
  requestId: string,
): Promise<
  | { action: 'replay'; result: ReplayDeadLettersResult }
  | { action: 'discard'; result: DiscardResult }
> {
  const inOwnersScope = scope(deps, context);
  const request = await inOwnersScope((client) => findRequest(client, context.tenantId, requestId));
  if (!request) throw new AtlasError('NOT_FOUND');
  const action = request.action;
  const events = request.dead_letter_ids.map((id) =>
    event(
      context,
      action === 'replay'
        ? 'messaging.dead-letter.replay-requested'
        : 'messaging.dead-letter.discarded',
      { type: 'dead-letter', id },
      {
        reason: request.reason,
        metadata: {
          ...(action === 'replay' ? { replayRequest: requestId } : { discardRequest: requestId }),
          requestedBy: request.requested_by,
          approvedBy: request.approved_by ?? '',
        },
      },
    ),
  );
  const fn = action === 'replay' ? 'execute_replay_request' : 'execute_discard_request';
  const rows = await inOwnersScope(async (client) =>
    client.query<Released & { id: string }>(
      `SELECT * FROM ops.${fn}($1, $2, $3, $4::jsonb[], $5)`,
      [
        requestId,
        context.tenantId,
        context.operator.id,
        events.map((e) => JSON.stringify(e)),
        traceparent(),
      ],
    ),
  ).catch((error: unknown) => refused(deps, context, action, requestId, error, 'execute'));
  deps.custodyMetrics.requestEvents.inc({ action, event: 'executed' });
  if (action === 'discard') {
    deps.custodyMetrics.discarded.inc(rows.rows.length);
    deps.logger.warn(
      { requestId, discarded: rows.rows.length, actor: context.operator.id },
      'dead letters discarded',
    );
    return { action, result: { requestId, discarded: rows.rows.map((r) => r.id) } };
  }
  const result = await publishReleased(deps, {
    requestId,
    tenantId: context.tenantId,
    released: rows.rows,
    inOwnersScope,
  });
  return { action, result };
}

// ------------------------------------------------------------------------------------- sweeps

/** Closes requests whose 24-hour or 4-hour window has passed, with an audit event each. */
export async function expireDueRequests(deps: CustodyDeps): Promise<number> {
  const correlationId = `custody-sweep-${randomUUID()}`;
  const due = await inPlatformScope(
    deps.pool,
    { reason: 'dead-letter.request-sweep', correlationId, actor: 'custody-service' },
    async (client) =>
      (
        await client.query<{ id: string; tenant_id: string | null; action?: string }>(
          'SELECT * FROM ops.due_privileged_requests(100)',
        )
      ).rows,
  );
  let expired = 0;
  for (const item of due) {
    const context: Context = {
      tenantId: item.tenant_id,
      operator: { id: 'custody-service', displayName: 'custody-service' },
      correlationId,
    };
    const audit = event(
      context,
      'messaging.dead-letter.request-expired',
      { type: 'dead-letter-request', id: item.id },
      {},
      { type: 'service', id: 'custody-service' },
    );
    try {
      const done = await ownerScope(deps.pool, {
        tenantId: item.tenant_id,
        correlationId,
        actor: 'custody-service',
        reason: 'dead-letter.platform-request',
      })(async (client) => {
        const request = await findRequest(client, item.tenant_id, item.id);
        const result = await client.query<{ expire_privileged_request: boolean }>(
          'SELECT ops.expire_privileged_request($1, $2, $3, $4)',
          [item.id, item.tenant_id, JSON.stringify(audit), traceparent()],
        );
        return result.rows[0]?.expire_privileged_request ? (request?.action ?? 'replay') : null;
      });
      if (done) {
        expired += 1;
        deps.custodyMetrics.requestEvents.inc({ action: done, event: 'expired' });
      }
    } catch (error) {
      deps.logger.error(
        { requestId: item.id, error: { code: (error as { code?: string }).code } },
        'expired request could not be closed',
      );
    }
  }
  return expired;
}

/** D-2 and D-3. Records a platform audit entry whenever anything was purged or deleted. */
export async function applyRetention(deps: CustodyDeps): Promise<void> {
  const correlationId = `custody-retention-${randomUUID()}`;
  try {
    await inPlatformScope(
      deps.pool,
      { reason: 'dead-letter.retention', correlationId, actor: 'custody-service' },
      async (client) => {
        const { rows } = await client.query<{
          payloads_purged: number;
          dead_letters_deleted: number;
          requests_deleted: number;
        }>('SELECT * FROM ops.apply_custody_retention(500)');
        const counts = rows[0]!;
        deps.custodyMetrics.retention.inc({ kind: 'payload-purged' }, counts.payloads_purged);
        deps.custodyMetrics.retention.inc(
          { kind: 'dead-letter-deleted' },
          counts.dead_letters_deleted,
        );
        deps.custodyMetrics.retention.inc({ kind: 'request-deleted' }, counts.requests_deleted);
        if (counts.payloads_purged + counts.dead_letters_deleted + counts.requests_deleted > 0) {
          await deps.audit.record(client, correlationId, {
            actor: { type: 'service', id: 'custody-service' },
            action: 'messaging.dead-letters.retention-applied',
            resource: { type: 'dead-letters', id: 'retention' },
            outcome: 'success',
            metadata: {
              payloadsPurged: counts.payloads_purged,
              deadLettersDeleted: counts.dead_letters_deleted,
              requestsDeleted: counts.requests_deleted,
            },
          });
        }
      },
    );
  } catch (error) {
    deps.custodyMetrics.retention.inc({ kind: 'failed' });
    deps.logger.error({ error: { code: (error as { code?: string }).code } }, 'retention failed');
  }
}
