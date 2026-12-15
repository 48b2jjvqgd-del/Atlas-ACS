import { randomUUID } from 'node:crypto';
import {
  changeTenantStatusBodySchema,
  createTenantBodySchema,
  issuerSettingsSchema,
  listTenantsQuerySchema,
  putTenantConfigurationBodySchema,
  tenantCreatedV1,
  tenantParamsSchema,
  tenantStatusTransitions,
  updateTenantBodySchema,
  type SuccessEnvelope,
  type TenantConfiguration,
  type TenantSummary,
} from '@atlas/contracts';
import { positiveIntSchema, type z } from '@atlas/schemas';
import {
  accessDeniedEntry,
  buildEnvelope,
  createAuditWriter,
  defineService,
  diffFields,
  enqueueEvent,
  EventPublisher,
  inScope,
  isUniqueViolation,
  OutboxRelay,
  readPackageVersion,
  inAuthorisedScope,
  inPlatformScope,
  scopeFor,
  tenantScope,
  type AuditWriter,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import * as repo from './repository.js';

/**
 * Issuer Service — Stage 1A.
 *
 * The issuer (tenant) registry: profiles, lifecycle and versioned configuration. Every change is
 * audited inside the same transaction (transactional outbox). Access is decided per request from
 * the caller's verified principal; row-level security backs that up in the database.
 */
const meta = (request: FastifyRequest) => ({
  correlationId: request.correlationId,
  apiVersion: 'v1',
});
const audit = createAuditWriter({ service: 'issuer-service', schema: 'issuer' });

/** Fields recorded with before/after values in the audit trail (non-sensitive by design). */
const profileAuditFields = ['displayName', 'internalReference', 'status'] as const;
const settingsAuditFields = [
  'timezone',
  'defaultLocale',
  'supportContactEmail',
  'supportContactPhone',
  'schemeParticipation.visa',
  'schemeParticipation.mastercard',
  'branding.primaryColour',
] as const;

const actor = (request: FastifyRequest) => ({
  type: 'user' as const,
  id: request.principal!.userId,
  displayName: request.principal!.displayName,
});

/**
 * One cycle of the offboarding job (ADR-041, F-02). Only the scan for due issuer ids is
 * cross-tenant (platform login, reason `offboarding.due-scan`). Each completion, with its audit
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
  name: 'issuer-service',
  version: readPackageVersion(import.meta.url),
  dependencies: ['postgres', 'rabbitmq'],
  configShape: {
    OUTBOX_RELAY_INTERVAL_MS: positiveIntSchema.default(250),
    /** Offboarding grace period (ADR-041): pending, and cancellable, for this long. */
    OFFBOARDING_GRACE_PERIOD_MS: positiveIntSchema.default(7 * 24 * 3600_000),
    /** How often due offboardings are completed. */
    OFFBOARDING_CHECK_INTERVAL_MS: positiveIntSchema.default(60_000),
  },
  security: {
    verifyTokens: true,
    calls: ['identity-service'],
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

    // ---- Offboarding grace period (ADR-041): complete offboardings whose grace period has ended.
    const offboardingTimer = setInterval(
      () => void completeDueOffboardings({ pool, logger: context.logger }),
      context.config.OFFBOARDING_CHECK_INTERVAL_MS,
    );
    offboardingTimer.unref();
    context.onShutdown(async () => clearInterval(offboardingTimer));

    // ---------------------------------------------------------------- registry
    app.get(
      '/v1/tenants',
      { schema: { querystring: listTenantsQuerySchema }, config: { access: { kind: 'user' } } },
      async (request) => {
        const query = request.query as z.infer<typeof listTenantsQuerySchema>;
        // The caller sees exactly the issuers on which they hold issuer.read.
        const scope = scopeFor(request.authz!, 'issuer.read');
        const { rows, total } = await inAuthorisedScope(
          pool,
          scope,
          {
            reason: 'issuer.platform-read',
            correlationId: request.correlationId,
            actor: request.principal!.userId,
          },
          (client) => repo.listTenants(client, query),
        );
        return {
          data: rows,
          meta: { ...meta(request), total, limit: query.limit, offset: query.offset },
        };
      },
    );

    app.post(
      '/v1/tenants',
      {
        schema: { body: createTenantBodySchema },
        config: { access: { kind: 'user', permission: 'issuer.create' } },
      },
      async (request, reply): Promise<SuccessEnvelope<TenantSummary>> => {
        const body = request.body as z.infer<typeof createTenantBodySchema>;
        const settings = issuerSettingsSchema.parse(body.settings ?? {});
        // Created in the new issuer's own scope: no platform-wide scope is needed (F-02).
        const id = randomUUID();
        const tenant = await inScope(pool, tenantScope(id), async (client) => {
          let created: TenantSummary;
          try {
            created = await repo.insertTenant(client, {
              id,
              slug: body.slug,
              displayName: body.displayName,
              internalReference: body.internalReference,
            });
          } catch (error) {
            if (isUniqueViolation(error, 'tenant_slug_key')) {
              throw new AtlasError('CONFLICT', {
                detail: 'An issuer with this slug already exists',
              });
            }
            if (isUniqueViolation(error, 'tenant_internal_reference_key')) {
              throw new AtlasError('CONFLICT', {
                detail: 'An issuer with this internal reference already exists',
              });
            }
            throw error;
          }
          await repo.insertConfiguration(
            client,
            created.id,
            1,
            settings,
            request.principal!.userId,
          );
          await audit.record(client, request.correlationId, {
            actor: actor(request),
            tenantId: created.id,
            action: 'issuer.created',
            resource: { type: 'issuer', id: created.id, name: created.displayName },
            outcome: 'success',
            changes: [
              ...diffFields(null, created, profileAuditFields),
              { field: 'slug', before: null, after: created.slug },
            ],
          });
          await enqueueEvent(
            client,
            'issuer',
            buildEnvelope(
              tenantCreatedV1,
              { tenantId: created.id, slug: created.slug, displayName: created.displayName },
              {
                service: 'issuer-service',
                correlationId: request.correlationId,
                tenantId: created.id,
              },
            ),
          );
          return created;
        });
        reply.status(201);
        return { data: tenant, meta: meta(request) };
      },
    );

    app.get(
      '/v1/tenants/:tenantId',
      {
        schema: { params: tenantParamsSchema },
        config: { access: { kind: 'user', permission: 'issuer.read', tenantParam: 'tenantId' } },
      },
      async (request): Promise<SuccessEnvelope<TenantSummary>> => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        const tenant = await inScope(pool, tenantScope(tenantId), (client) =>
          repo.findTenant(client, tenantId),
        );
        if (!tenant) throw new AtlasError('NOT_FOUND');
        return { data: tenant, meta: meta(request) };
      },
    );

    app.patch(
      '/v1/tenants/:tenantId',
      {
        schema: { params: tenantParamsSchema, body: updateTenantBodySchema },
        config: { access: { kind: 'user', permission: 'issuer.update', tenantParam: 'tenantId' } },
      },
      async (request): Promise<SuccessEnvelope<TenantSummary>> => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        const body = request.body as z.infer<typeof updateTenantBodySchema>;
        const tenant = await inScope(pool, tenantScope(tenantId), async (client) => {
          const before = await repo.findTenant(client, tenantId, true);
          if (!before) throw new AtlasError('NOT_FOUND');
          if (before.status === 'offboarded') {
            throw new AtlasError('CONFLICT', { detail: 'An offboarded issuer cannot be changed' });
          }
          let after: TenantSummary;
          try {
            after = await repo.updateTenant(client, tenantId, body);
          } catch (error) {
            if (isUniqueViolation(error, 'tenant_internal_reference_key')) {
              throw new AtlasError('CONFLICT', {
                detail: 'An issuer with this internal reference already exists',
              });
            }
            throw error;
          }
          const changes = diffFields(before, after, profileAuditFields);
          if (changes.length > 0) {
            await audit.record(client, request.correlationId, {
              actor: actor(request),
              tenantId,
              action: 'issuer.updated',
              resource: { type: 'issuer', id: tenantId, name: after.displayName },
              outcome: 'success',
              changes,
            });
          }
          return after;
        });
        return { data: tenant, meta: meta(request) };
      },
    );

    app.post(
      '/v1/tenants/:tenantId/status',
      {
        schema: { params: tenantParamsSchema, body: changeTenantStatusBodySchema },
        config: {
          access: { kind: 'user', permission: 'issuer.status.manage', tenantParam: 'tenantId' },
        },
      },
      async (request): Promise<SuccessEnvelope<TenantSummary>> => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        const body = request.body as z.infer<typeof changeTenantStatusBodySchema>;
        const tenant = await inScope(pool, tenantScope(tenantId), async (client) => {
          const before = await repo.findTenant(client, tenantId, true);
          if (!before) throw new AtlasError('NOT_FOUND');
          if (!tenantStatusTransitions[before.status].includes(body.status)) {
            throw new AtlasError('CONFLICT', {
              detail: `An issuer cannot move from ${before.status} to ${body.status}`,
            });
          }
          // Leaving `offboarding` cancels it, and only back to the status it had before.
          const restoresTo = before.pendingOffboarding?.restoresTo;
          if (before.status === 'offboarding' && body.status !== restoresTo) {
            throw new AtlasError('CONFLICT', {
              detail: `Cancelling this offboarding restores the issuer to ${restoresTo}`,
            });
          }
          let after: TenantSummary;
          let action: string;
          if (body.status === 'offboarding') {
            const effectiveAt = new Date(Date.now() + context.config.OFFBOARDING_GRACE_PERIOD_MS);
            after = await repo.requestOffboarding(client, tenantId, effectiveAt);
            action = 'issuer.offboarding-requested';
          } else if (before.status === 'offboarding') {
            after = await repo.cancelOffboarding(client, tenantId);
            action = 'issuer.offboarding-cancelled';
          } else {
            after = await repo.updateTenant(client, tenantId, { status: body.status });
            action = body.status === 'active' ? 'issuer.activated' : 'issuer.suspended';
          }
          await audit.record(client, request.correlationId, {
            actor: actor(request),
            tenantId,
            action,
            resource: { type: 'issuer', id: tenantId, name: after.displayName },
            outcome: 'success',
            changes: [{ field: 'status', before: before.status, after: after.status }],
            ...(after.pendingOffboarding
              ? { metadata: { effectiveAt: after.pendingOffboarding.effectiveAt } }
              : {}),
            reason: body.reason,
          });
          return after;
        });
        return { data: tenant, meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- configuration
    app.get(
      '/v1/tenants/:tenantId/configuration',
      {
        schema: { params: tenantParamsSchema },
        config: {
          access: {
            kind: 'user',
            permission: 'issuer.configuration.read',
            tenantParam: 'tenantId',
          },
        },
      },
      async (request): Promise<SuccessEnvelope<TenantConfiguration>> => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        const configuration = await inScope(pool, tenantScope(tenantId), (client) =>
          repo.currentConfiguration(client, tenantId),
        );
        if (!configuration) throw new AtlasError('NOT_FOUND');
        return { data: configuration, meta: meta(request) };
      },
    );

    app.put(
      '/v1/tenants/:tenantId/configuration',
      {
        schema: { params: tenantParamsSchema, body: putTenantConfigurationBodySchema },
        config: {
          access: {
            kind: 'user',
            permission: 'issuer.configuration.manage',
            tenantParam: 'tenantId',
          },
          // Sensitive configuration change: the gateway applies its tighter rate limit.
        },
      },
      async (request): Promise<SuccessEnvelope<TenantConfiguration>> => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        const body = request.body as z.infer<typeof putTenantConfigurationBodySchema>;
        const configuration = await inScope(pool, tenantScope(tenantId), async (client) => {
          const tenant = await repo.findTenant(client, tenantId, true);
          if (!tenant) throw new AtlasError('NOT_FOUND');
          if (tenant.status === 'offboarded') {
            throw new AtlasError('CONFLICT', {
              detail: 'An offboarded issuer cannot be reconfigured',
            });
          }
          const current = await repo.currentConfiguration(client, tenantId);
          const currentVersion = current?.version ?? 0;
          if (body.expectedVersion !== currentVersion) {
            throw new AtlasError('CONFLICT', {
              detail: `Configuration has changed (now version ${currentVersion}); reload and try again`,
            });
          }
          const changes = diffFields(current?.settings ?? null, body.settings, settingsAuditFields);
          if (changes.length === 0 && current) return current;
          const next = await repo.insertConfiguration(
            client,
            tenantId,
            currentVersion + 1,
            body.settings,
            request.principal!.userId,
          );
          await audit.record(client, request.correlationId, {
            actor: actor(request),
            tenantId,
            action: 'issuer.configuration.updated',
            resource: { type: 'issuer-configuration', id: tenantId, name: tenant.displayName },
            outcome: 'success',
            changes: changes.map((change) => ({ ...change, field: `settings.${change.field}` })),
            metadata: { version: next.version },
          });
          return next;
        });
        return { data: configuration, meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- service-only
    app.get(
      '/v1/internal/tenants/:tenantId',
      {
        schema: { params: tenantParamsSchema },
        config: { access: { kind: 'service', callers: ['identity-service'] } },
      },
      async (request): Promise<SuccessEnvelope<TenantSummary>> => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        // The caller names exactly one issuer, so the read is scoped to it (F-02).
        const tenant = await inScope(pool, tenantScope(tenantId), (client) =>
          repo.findTenant(client, tenantId),
        );
        if (!tenant) throw new AtlasError('NOT_FOUND');
        return { data: tenant, meta: meta(request) };
      },
    );
  },
});
