import { auditChainParamsSchema, auditQuerySchema, tenantParamsSchema } from '@atlas/contracts';
import { uuidSchema, z } from '@atlas/schemas';
import {
  accessDeniedEntry,
  createAuditWriter,
  defineService,
  inScope,
  readPackageVersion,
  scopeFor,
  tenantScope,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type { FastifyRequest } from 'fastify';
import { chainOf, findRecord, queryRecords, verifyChain } from './store.js';

/**
 * Audit Service: the tenant-facing, read-only half of the audit trail (D-9, ADR-042).
 *
 * Serves each issuer's own trail to holders of that issuer's audit.read. It holds the ordinary
 * database login only, which can read records of the declared issuers and cannot write the trail at
 * all, and it holds no broker credential. Consuming events, writing the hash chains, the platform
 * chain and platform-wide queries are in audit-platform-service. It refuses to start if it is given
 * the platform login.
 *
 * Refused requests of this API are events like any other: they go into audit.outbox and reach the
 * trail through the broker and the same consumer as every producer's.
 */
const meta = (request: FastifyRequest) => ({
  correlationId: request.correlationId,
  apiVersion: 'v1',
});
const audit = createAuditWriter({ service: 'audit-service', schema: 'audit' });

export const definition = defineService({
  name: 'audit-service',
  version: readPackageVersion(import.meta.url),
  dependencies: ['postgres'],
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

    app.get(
      '/v1/tenants/:tenantId/audit/events',
      {
        schema: { params: tenantParamsSchema, querystring: auditQuerySchema },
        config: { access: { kind: 'user', permission: 'audit.read', tenantParam: 'tenantId' } },
      },
      async (request) => {
        const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
        const query = request.query as z.infer<typeof auditQuerySchema>;
        const { records, nextBefore } = await inScope(pool, tenantScope(tenantId), (client) =>
          queryRecords(client, { ...query, tenantId }),
        );
        return { data: records, meta: { ...meta(request), nextBefore } };
      },
    );

    app.get(
      '/v1/audit/events/:eventId',
      {
        schema: { params: z.object({ eventId: uuidSchema }) },
        config: { access: { kind: 'user' } },
      },
      async (request) => {
        const { eventId } = request.params as { eventId: string };
        if (!request.authz!.canAnywhere('audit.read')) await request.authorize('audit.read');
        const scope = scopeFor(request.authz!, 'audit.read');
        if (scope.kind === 'all') {
          throw new AtlasError('FORBIDDEN', {
            detail: 'Platform-wide audit reads are served by audit-platform-service',
          });
        }
        // Row-level security limits the lookup to the issuers the caller may audit.
        const record = await inScope(pool, scope, (client) => findRecord(client, eventId));
        if (!record) throw new AtlasError('NOT_FOUND');
        return { data: record, meta: meta(request) };
      },
    );

    app.get(
      '/v1/audit/chains/:chain/verify',
      {
        schema: { params: auditChainParamsSchema },
        config: { access: { kind: 'user', permission: 'audit.verify' } },
      },
      async (request) => {
        const { chain } = request.params as z.infer<typeof auditChainParamsSchema>;
        if (chain === 'platform') {
          throw new AtlasError('FORBIDDEN', {
            detail: 'The platform chain is verified by audit-platform-service',
          });
        }
        const result = await inScope(pool, tenantScope(chain), (client) =>
          verifyChain(client, chainOf(chain)),
        );
        return {
          data: { chain, ...result, verifiedAt: new Date().toISOString() },
          meta: meta(request),
        };
      },
    );
  },
});
