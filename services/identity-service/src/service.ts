import { randomUUID } from 'node:crypto';
import {
  createRoleBodySchema,
  inviteUserBodySchema,
  permissionCatalog,
  permissionKeys,
  permissionAllowsScope,
  roleParamsSchema,
  setRolesBodySchema,
  setUserStatusBodySchema,
  subjectParamsSchema,
  tenantParamsSchema,
  tenantSummarySchema,
  tenantUserParamsSchema,
  updateRoleBodySchema,
  userParamsSchema,
  successEnvelope,
  type Permission,
  type Principal,
  type SuccessEnvelope,
} from '@atlas/contracts';
import { booleanStringSchema, positiveIntSchema, tenantIdSchema, z } from '@atlas/schemas';
import {
  accessDeniedEntry,
  createAuditWriter,
  defineService,
  diffFields,
  EventPublisher,
  inPlatformScope,
  inScope,
  isUniqueViolation,
  OutboxRelay,
  readPackageVersion,
  referenceDataScope,
  tenantScope,
  type PlatformDeclaration,
  type PlatformReason,
  type PrincipalResolver,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type { FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { createKeycloakAdmin, splitName, type IdentityProviderAdmin } from './identity-provider.js';
import { startIdpEventIngestion } from './idp-events.js';
import * as invitations from './invitations.js';
import * as repo from './repository.js';

/**
 * Identity Service — Stage 1A.
 *
 * System of record for ATLAS users, roles, permissions and issuer memberships. The identity
 * provider (Keycloak locally) authenticates people; this service decides what they may do.
 * See docs/security/SECURITY_MODEL.md ("Authentication and authorisation").
 */
const meta = (request: FastifyRequest) => ({
  correlationId: request.correlationId,
  apiVersion: 'v1',
});

/** The calling service, or the signed-in user, for the platform access log (D-9). */
const callerOf = (request: FastifyRequest) =>
  request.principal?.userId ?? request.caller ?? 'anonymous';

/**
 * Platform-wide scope for a request (D-9): its correlation id, its caller, and a catalogued
 * reason, by default platform administration by a platform administrator.
 */
const platform = (
  request: FastifyRequest,
  reason: PlatformReason = 'identity.platform-administration',
): PlatformDeclaration => ({
  reason,
  correlationId: request.correlationId,
  actor: callerOf(request),
});

const audit = createAuditWriter({ service: 'identity-service', schema: 'identity' });

export interface IdentityServiceDependencies {
  /** Replace the identity-provider admin client (tests). */
  identityProvider?: IdentityProviderAdmin | null;
}

const configShape = {
  /** Provision accounts at the identity provider when inviting users. */
  IDP_ADMIN_ENABLED: booleanStringSchema.default(true),
  /** How often to ingest failed sign-ins from the provider; 0 disables. */
  IDP_EVENT_POLL_INTERVAL_MS: z.coerce.number().int().min(0).default(30_000),
  OUTBOX_RELAY_INTERVAL_MS: positiveIntSchema.default(250),
  /** How often accepted issuer invitations are processed (D-15, ADR-043). */
  INVITATION_INTERVAL_MS: positiveIntSchema.default(1_000),
};

function localPrincipals(context: {
  infrastructure: { postgres?: { pool: Pool } };
}): PrincipalResolver {
  return {
    async resolve(subject) {
      const pool = context.infrastructure.postgres!.pool;
      return inPlatformScope(
        pool,
        { reason: 'principal.resolve', correlationId: randomUUID(), actor: 'identity-service' },
        (client) => repo.resolvePrincipal(client, subject),
      );
    },
  };
}

export function createIdentityService(dependencies: IdentityServiceDependencies = {}) {
  return defineService({
    name: 'identity-service',
    version: readPackageVersion(import.meta.url),
    dependencies: ['postgres', 'rabbitmq'],
    configShape,
    security: {
      verifyTokens: true,
      calls: ['issuer-service'],
      principals: (context) => localPrincipals(context),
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
      const issuer = context.clients['issuer-service']!;
      const { config, logger } = context;

      const idp: IdentityProviderAdmin | null =
        dependencies.identityProvider !== undefined
          ? dependencies.identityProvider
          : config.IDP_ADMIN_ENABLED && config.SERVICE_CLIENT_SECRET
            ? createKeycloakAdmin({
                issuerBase: (config.OIDC_INTERNAL_URL ?? config.OIDC_ISSUER_URL)!,
                clientId: 'atlas-svc-identity-service',
                clientSecret: config.SERVICE_CLIENT_SECRET,
              })
            : null;

      // ---- Background work: outbox relay, system-role synchronisation, IdP event ingestion
      const publisher = new EventPublisher(context.infrastructure.rabbitmq!, 'identity-service', {
        logger,
      });
      const relay = new OutboxRelay({
        pool,
        schema: 'identity',
        publisher,
        logger,
        metrics: context.metrics,
        intervalMs: config.OUTBOX_RELAY_INTERVAL_MS,
      });
      relay.start();
      context.onShutdown(() => relay.stop());

      // System roles and the permission catalogue are written by the migration tool from
      // @atlas/contracts (database/src/catalogue.ts); row-level security stops this service from
      // changing system roles at all. The service only verifies the copy it reads, and reports
      // not-ready while it differs from the catalogue this build was compiled with.
      let reportedDrift = '';
      context.readiness.register('authorisation-catalogue', async () => {
        const drift = await repo.catalogueDrift(pool);
        const summary = drift.join(', ');
        if (summary !== reportedDrift) {
          reportedDrift = summary;
          if (drift.length > 0)
            logger.error({ drift }, 'authorisation catalogue differs from @atlas/contracts');
        }
        if (drift.length > 0) {
          throw Object.assign(new Error('authorisation catalogue drift'), {
            code: 'CATALOGUE_DRIFT',
          });
        }
      });

      if (idp && config.IDP_EVENT_POLL_INTERVAL_MS > 0) {
        const stop = startIdpEventIngestion({
          pool,
          idp,
          logger,
          audit,
          intervalMs: config.IDP_EVENT_POLL_INTERVAL_MS,
        });
        context.onShutdown(stop);
      }

      context.onShutdown(
        invitations.startInvitationWorker({
          pool,
          idp,
          logger,
          tenantAcceptsUsers,
          intervalMs: config.INVITATION_INTERVAL_MS,
        }),
      );

      const actorId = (request: FastifyRequest) => request.principal!.userId;
      const actorOf = (request: FastifyRequest) => ({
        type: 'user' as const,
        id: actorId(request),
        displayName: request.principal!.displayName,
      });

      /**
       * Refuses (and audits, in the issuer's trail when there is one) a change that would hand out
       * or remove privileges the caller lacks, change the caller's own privileges, leave an issuer
       * without an active administrator, or administer an offboarded issuer's memberships.
       */
      async function denyEscalation(
        request: FastifyRequest,
        reason:
          | 'privilege-ceiling'
          | 'self-change'
          | 'last-issuer-administrator'
          | 'last-platform-super-admin'
          | 'issuer-offboarded',
        detail: string,
        tenantId?: string,
        extra: Record<string, string> = {},
      ): Promise<never> {
        await audit
          .recordDetached(pool, request.correlationId, {
            actor: actorOf(request),
            ...(tenantId ? { tenantId } : {}),
            action: 'access.denied',
            resource: {
              type: 'api-route',
              id: `${request.method} ${request.routeOptions.url ?? 'unmatched'}`.slice(0, 128),
            },
            outcome: 'denied',
            metadata: { ...extra, reason, method: request.method },
          })
          .catch((error: unknown) =>
            request.log.error({ error }, 'failed to record access-denied event'),
          );
        throw new AtlasError(reason === 'privilege-ceiling' ? 'FORBIDDEN' : 'CONFLICT', { detail });
      }

      /**
       * Issuer-role privilege ceiling (F-08, ADR-036 rule 1): every permission of every role given
       * or taken away must be one the caller holds for this issuer: their own membership plus
       * their platform-wide permissions (after the MFA rule). Platform users who have taken control
       * of the issuer (ADR-040) are no exception; take control grants nothing.
       */
      async function assertWithinIssuerCeiling(
        request: FastifyRequest,
        client: PoolClient,
        tenantId: string,
        roles: Iterable<string>,
        what: string,
      ) {
        const required = await permissionsOfRoles(client, roles);
        const missing = [...required]
          .filter((permission) => !request.authz!.can(permission as Permission, tenantId))
          .sort();
        if (missing.length > 0) {
          await denyEscalation(
            request,
            'privilege-ceiling',
            `${what} needs permissions you do not hold in this issuer: ${missing.join(', ')}`,
            tenantId,
            { missingPermissions: missing.join(' ').slice(0, 500) },
          );
        }
      }

      /**
       * Last active issuer administrator (F-08, ADR-036 rule 3): nobody, platform users included,
       * may remove, demote or disable it. `userId` is losing the role (or being disabled).
       */
      async function assertIssuerKeepsAdministrator(
        request: FastifyRequest,
        client: PoolClient,
        tenantId: string,
        userId: string,
      ) {
        if ((await repo.countActiveIssuerAdministrators(client, tenantId, userId)) === 0) {
          await denyEscalation(
            request,
            'last-issuer-administrator',
            lastAdministratorDetail,
            tenantId,
            {
              source: 'service',
            },
          );
        }
      }

      const lastAdministratorDetail =
        'An issuer must keep at least one active Issuer Administrator: assign another first';

      /**
       * Runs a membership change; if the database refuses it at commit because the issuer would be
       * left without an active administrator (a concurrent change won the race), audits and refuses
       * it exactly as the service check does.
       */
      async function guardLastAdministrator<T>(
        request: FastifyRequest,
        work: () => Promise<T>,
      ): Promise<T> {
        try {
          return await work();
        } catch (error) {
          if (repo.isLastIssuerAdministratorViolation(error)) {
            const tenantId = tenantIdSchema.safeParse(error.detail);
            await denyEscalation(
              request,
              'last-issuer-administrator',
              lastAdministratorDetail,
              tenantId.success ? tenantId.data : undefined,
              { source: 'database' },
            );
          }
          throw error;
        }
      }

      /**
       * Privilege ceiling for platform administration: a caller may grant, remove, define or
       * otherwise act on platform privileges only within the permissions they hold platform-wide
       * themselves. A holder of a narrow custom role with platform.users.manage can therefore not
       * make anyone (including a second account of their own) a Platform Super Admin, nor demote
       * or disable someone more privileged than they are.
       */
      async function assertWithinCeiling(
        request: FastifyRequest,
        permissions: Iterable<string>,
        what: string,
      ) {
        const held = new Set<string>(request.principal!.platformPermissions);
        const missing = [...new Set(permissions)].filter((p) => !held.has(p)).sort();
        if (missing.length > 0) {
          await denyEscalation(
            request,
            'privilege-ceiling',
            `${what} needs permissions you do not hold: ${missing.join(', ')}`,
          );
        }
      }

      async function permissionsOfRoles(client: PoolClient, roles: Iterable<string>) {
        const permissions = new Set<string>();
        for (const key of roles) {
          for (const permission of (await repo.findRole(client, key))?.permissions ?? [])
            permissions.add(permission);
        }
        return permissions;
      }

      /**
       * A user newly given platform-wide roles must have a second factor: platform permissions are
       * honoured only for sign-ins with one (applyMfaPolicy), so without this the promotion would be
       * unusable — and the account would never be asked to enrol. Returns true when enrolment had to
       * be required, in which case the user's existing sessions are ended after commit so the next
       * sign-in goes through enrolment.
       */
      async function requireSecondFactorFor(row: { id: string; idp_subject: string | null }) {
        if (!row.idp_subject) return false;
        if (!idp) {
          logger.warn(
            { userId: row.id },
            'platform roles granted but no identity-provider admin is configured to require a second factor',
          );
          return false;
        }
        return idp.requireSecondFactor(row.idp_subject);
      }

      // ---------------------------------------------------------- service-only
      app.get(
        '/v1/internal/principals/:subject',
        {
          schema: { params: subjectParamsSchema },
          config: {
            access: {
              kind: 'service',
              callers: [
                'api-gateway',
                'issuer-service',
                'issuer-platform-service',
                'audit-service',
              ],
            },
          },
        },
        async (request, reply): Promise<SuccessEnvelope<Principal>> => {
          const { subject } = request.params as z.infer<typeof subjectParamsSchema>;
          const principal = await inPlatformScope(
            pool,
            {
              reason: 'principal.resolve',
              correlationId: request.correlationId,
              actor: callerOf(request),
            },
            (client) => repo.resolvePrincipal(client, subject),
          );
          if (!principal) {
            reply.status(404);
            throw new AtlasError('NOT_FOUND', { detail: 'No ATLAS account for this subject' });
          }
          return { data: principal, meta: meta(request) };
        },
      );

      app.post(
        '/v1/internal/principals/:subject/sign-ins',
        {
          schema: { params: subjectParamsSchema },
          config: { access: { kind: 'service', callers: ['api-gateway'] } },
        },
        async (request): Promise<SuccessEnvelope<Principal>> => {
          const { subject } = request.params as z.infer<typeof subjectParamsSchema>;
          const principal = await inPlatformScope(
            pool,
            platform(request, 'principal.resolve'),
            async (client) => {
              await repo.recordSignIn(client, subject);
              return repo.resolvePrincipal(client, subject);
            },
          );
          if (!principal)
            throw new AtlasError('NOT_FOUND', { detail: 'No ATLAS account for this subject' });
          return { data: principal, meta: meta(request) };
        },
      );

      // ---------------------------------------------------------- the caller
      app.get('/v1/identity/me', { config: { access: { kind: 'user' } } }, async (request) => ({
        data: request.principal!,
        meta: meta(request),
      }));

      app.get(
        '/v1/identity/permissions',
        { config: { access: { kind: 'user' } } },
        async (request) => ({
          data: permissionKeys.map((key) => ({
            key,
            description: permissionCatalog[key].description,
            category: permissionCatalog[key].category,
            scopes: [...permissionCatalog[key].scopes],
          })),
          meta: meta(request),
        }),
      );

      // ---------------------------------------------------------- roles
      app.get('/v1/identity/roles', { config: { access: { kind: 'user' } } }, async (request) => ({
        // Roles are shared reference data (role_read is USING (true)): no tenant, no platform scope.
        data: await inScope(pool, referenceDataScope, (client) => repo.listRoles(client)),
        meta: meta(request),
      }));

      app.post(
        '/v1/identity/roles',
        {
          schema: { body: createRoleBodySchema },
          config: { access: { kind: 'user', permission: 'platform.roles.manage' } },
        },
        async (request, reply) => {
          const body = request.body as z.infer<typeof createRoleBodySchema>;
          const invalid = body.permissions.filter((p) => !permissionAllowsScope(p, body.scope));
          if (invalid.length > 0) {
            throw new AtlasError('VALIDATION_FAILED', {
              detail: `Not permitted in a ${body.scope} role: ${invalid.join(', ')}`,
            });
          }
          const permissions = [...new Set(body.permissions)].sort();
          await assertWithinCeiling(request, permissions, 'Defining this role');
          const role = await inPlatformScope(pool, platform(request), async (client) => {
            try {
              await repo.insertRole(client, { ...body, permissions });
            } catch (error) {
              if (isUniqueViolation(error))
                throw new AtlasError('CONFLICT', { detail: 'A role with this key exists' });
              throw error;
            }
            await audit.record(client, request.correlationId, {
              actor: {
                type: 'user',
                id: actorId(request),
                displayName: request.principal!.displayName,
              },
              action: 'role.created',
              resource: { type: 'role', id: body.key, name: body.name },
              outcome: 'success',
              changes: [
                { field: 'scope', before: null, after: body.scope },
                { field: 'permissions', before: null, after: permissions.join(' ') },
              ],
            });
            return repo.findRole(client, body.key);
          });
          reply.status(201);
          return { data: role, meta: meta(request) };
        },
      );

      app.put(
        '/v1/identity/roles/:roleKey',
        {
          schema: { params: roleParamsSchema, body: updateRoleBodySchema },
          config: { access: { kind: 'user', permission: 'platform.roles.manage' } },
        },
        async (request) => {
          const { roleKey } = request.params as z.infer<typeof roleParamsSchema>;
          const body = request.body as z.infer<typeof updateRoleBodySchema>;
          const role = await inPlatformScope(pool, platform(request), async (client) => {
            const existing = await repo.findRole(client, roleKey);
            if (!existing) throw new AtlasError('NOT_FOUND');
            if (existing.isSystem)
              throw new AtlasError('CONFLICT', { detail: 'System roles are read-only' });
            const invalid = body.permissions.filter(
              (p) => !permissionAllowsScope(p, existing.scope),
            );
            if (invalid.length > 0) {
              throw new AtlasError('VALIDATION_FAILED', {
                detail: `Not permitted in a ${existing.scope} role: ${invalid.join(', ')}`,
              });
            }
            const permissions = [...new Set(body.permissions)].sort();
            const held =
              request.principal!.platformRoles.includes(roleKey) ||
              request.principal!.tenants.some((t) => t.roles.includes(roleKey));
            if (held) {
              await denyEscalation(request, 'self-change', 'You cannot change a role you hold');
            }
            // Both what the role grants now and what it will grant must be within the ceiling.
            await assertWithinCeiling(
              request,
              [...existing.permissions, ...permissions],
              'Changing this role',
            );
            await repo.updateRole(client, roleKey, { ...body, permissions });
            const changes = diffFields(
              {
                name: existing.name,
                description: existing.description,
                permissions: existing.permissions.join(' '),
              },
              {
                name: body.name,
                description: body.description,
                permissions: permissions.join(' '),
              },
              ['name', 'description', 'permissions'],
            );
            await audit.record(client, request.correlationId, {
              actor: {
                type: 'user',
                id: actorId(request),
                displayName: request.principal!.displayName,
              },
              action: 'role.updated',
              resource: { type: 'role', id: roleKey, name: body.name },
              outcome: 'success',
              changes,
            });
            return repo.findRole(client, roleKey);
          });
          return { data: role, meta: meta(request) };
        },
      );

      // ---------------------------------------------------------- platform users
      app.get(
        '/v1/identity/platform-users',
        { config: { access: { kind: 'user', permission: 'platform.users.read' } } },
        async (request) => ({
          data: await inPlatformScope(pool, platform(request), (client) =>
            repo.listPlatformUsers(client),
          ),
          meta: meta(request),
        }),
      );

      app.post(
        '/v1/identity/platform-users',
        {
          schema: { body: inviteUserBodySchema },
          config: { access: { kind: 'user', permission: 'platform.users.manage' } },
        },
        async (request, reply) => {
          const body = request.body as z.infer<typeof inviteUserBodySchema>;
          let endSessionsOf: string | null = null;
          const user = await inPlatformScope(pool, platform(request), async (client) => {
            await assertRolesHaveScope(client, body.roles, 'platform');
            await assertWithinCeiling(
              request,
              await permissionsOfRoles(client, body.roles),
              'Granting these roles',
            );
            const existing = await repo.findUserByEmail(client, body.email);
            if (existing?.id === actorId(request)) {
              await denyEscalation(request, 'self-change', 'You cannot change your own roles');
            }
            if (existing) {
              await assertWithinCeiling(
                request,
                await permissionsOfRoles(client, await repo.platformRolesOf(client, existing.id)),
                'Changing this user',
              );
            }
            const { id, created: invited } = await ensureLocalUser(client, body);
            const row = await readUser(client, id);
            const before = await repo.platformRolesOf(client, row.id);
            const roles = [...new Set([...before, ...body.roles])].sort();
            await repo.replacePlatformRoles(client, row.id, roles, actorId(request));
            const secondFactorRequired =
              !invited && before.length === 0 && (await requireSecondFactorFor(row));
            if (secondFactorRequired) endSessionsOf = row.idp_subject;
            const actor = actorOf(request);
            if (invited) {
              await audit.record(client, request.correlationId, {
                actor,
                action: 'user.invited',
                resource: { type: 'user', id: row.id, name: row.email },
                outcome: 'success',
                changes: [{ field: 'email', before: null, after: row.email }],
                metadata: { userType: 'platform' },
              });
            }
            await audit.record(client, request.correlationId, {
              actor,
              action: 'user.platform-roles.changed',
              resource: { type: 'user', id: row.id, name: row.email },
              outcome: 'success',
              changes: [
                {
                  field: 'platformRoles',
                  before: before.join(' ') || null,
                  after: roles.join(' '),
                },
              ],
              ...(secondFactorRequired ? { metadata: { secondFactorRequired: true } } : {}),
            });
            return { ...repo.toUserSummary(row), roles };
          });
          if (idp && endSessionsOf) await idp.endSessions(endSessionsOf).catch(() => undefined);
          reply.status(201);
          return { data: user, meta: meta(request) };
        },
      );

      app.put(
        '/v1/identity/platform-users/:userId/roles',
        {
          schema: { params: userParamsSchema, body: setRolesBodySchema },
          config: { access: { kind: 'user', permission: 'platform.users.manage' } },
        },
        async (request) => {
          const { userId } = request.params as z.infer<typeof userParamsSchema>;
          const { roles } = request.body as z.infer<typeof setRolesBodySchema>;
          if (userId === actorId(request)) {
            throw new AtlasError('CONFLICT', { detail: 'You cannot change your own roles' });
          }
          let endSessionsOf: string | null = null;
          const result = await inPlatformScope(pool, platform(request), async (client) => {
            const user = await repo.findUser(client, userId);
            if (!user) throw new AtlasError('NOT_FOUND');
            await assertRolesHaveScope(client, roles, 'platform');
            const before = await repo.platformRolesOf(client, userId);
            const after = [...new Set(roles)].sort();
            // The caller must hold everything the user has now and everything granted.
            await assertWithinCeiling(
              request,
              await permissionsOfRoles(client, [...before, ...after]),
              'Changing these roles',
            );
            if (
              before.includes('platform-super-admin') &&
              !after.includes('platform-super-admin')
            ) {
              if ((await repo.countActiveSuperAdmins(client, userId)) === 0) {
                throw new AtlasError('CONFLICT', {
                  detail: 'At least one active Platform Super Admin must remain',
                });
              }
            }
            await repo.replacePlatformRoles(client, userId, after, actorId(request));
            const secondFactorRequired =
              before.length === 0 && after.length > 0 && (await requireSecondFactorFor(user));
            if (secondFactorRequired) endSessionsOf = user.idp_subject;
            await audit.record(client, request.correlationId, {
              actor: actorOf(request),
              ...(secondFactorRequired ? { metadata: { secondFactorRequired: true } } : {}),
              action: 'user.platform-roles.changed',
              resource: { type: 'user', id: userId, name: user.email },
              outcome: 'success',
              changes: [
                {
                  field: 'platformRoles',
                  before: before.join(' ') || null,
                  after: after.join(' ') || null,
                },
              ],
            });
            return { ...repo.toUserSummary(user), roles: after };
          });
          if (idp && endSessionsOf) await idp.endSessions(endSessionsOf).catch(() => undefined);
          return { data: result, meta: meta(request) };
        },
      );

      app.post(
        '/v1/identity/users/:userId/status',
        {
          schema: { params: userParamsSchema, body: setUserStatusBodySchema },
          config: { access: { kind: 'user' } },
        },
        async (request) => {
          const { userId } = request.params as z.infer<typeof userParamsSchema>;
          const body = request.body as z.infer<typeof setUserStatusBodySchema>;
          if (userId === actorId(request)) {
            throw new AtlasError('CONFLICT', {
              detail: 'You cannot change your own account status',
            });
          }
          // Authorising this needs the user's memberships in every issuer, so it is a declared
          // platform-wide operation (reason identity.account-status), whoever the caller is.
          const user = await guardLastAdministrator(request, () =>
            inPlatformScope(pool, platform(request, 'identity.account-status'), async (client) => {
              const user = await repo.findUser(client, userId);
              if (!user) throw new AtlasError('NOT_FOUND');
              // An account's status affects everything it holds. Platform roles need a platform
              // user administrator within the platform ceiling; every issuer membership needs
              // issuer.users.manage in that issuer and the issuer-role ceiling there (F-08),
              // whether or not the account also holds platform roles.
              const platformRoles = await repo.platformRolesOf(client, userId);
              const tenants = await repo.tenantsOf(client, userId);
              // D-15: a caller who could manage this account in no context at all is told the same
              // as for an id that does not exist, so ids of other issuers' users and of platform
              // users cannot be confirmed.
              const manageable = request.authz!.tenantIds('issuer.users.manage');
              const reachable =
                request.authz!.can('platform.users.manage') ||
                (platformRoles.length === 0 &&
                  tenants.some((tenant) => manageable === 'all' || manageable.includes(tenant)));
              if (!reachable) throw new AtlasError('NOT_FOUND');
              if (platformRoles.length > 0 || tenants.length === 0) {
                await request.authorize('platform.users.manage');
                await assertWithinCeiling(
                  request,
                  await permissionsOfRoles(client, platformRoles),
                  'Changing this user',
                );
                if (body.status === 'disabled' && platformRoles.includes('platform-super-admin')) {
                  if ((await repo.countActiveSuperAdmins(client, userId)) === 0) {
                    await denyEscalation(
                      request,
                      'last-platform-super-admin',
                      'At least one active Platform Super Admin must remain',
                    );
                  }
                }
              } else {
                for (const tenantId of tenants)
                  await request.authorize('issuer.users.manage', tenantId);
              }
              for (const tenantId of tenants) {
                await request.authorize('issuer.users.manage', tenantId);
                // Disabling or re-enabling takes away or gives back every role the user holds.
                await assertWithinIssuerCeiling(
                  request,
                  client,
                  tenantId,
                  await repo.tenantRolesOf(client, userId, tenantId),
                  body.status === 'disabled' ? 'Disabling this user' : 'Enabling this user',
                );
              }
              // Whoever the caller is, an issuer's last active administrator stays enabled.
              if (body.status === 'disabled' && user.status === 'active') {
                for (const tenantId of tenants) {
                  if (await repo.isActiveIssuerAdministrator(client, tenantId, userId))
                    await assertIssuerKeepsAdministrator(request, client, tenantId, userId);
                }
              }
              await repo.setUserStatus(client, userId, body.status);
              await audit.record(client, request.correlationId, {
                actor: {
                  type: 'user',
                  id: actorId(request),
                  displayName: request.principal!.displayName,
                },
                action: body.status === 'disabled' ? 'user.disabled' : 'user.enabled',
                resource: { type: 'user', id: userId, name: user.email },
                outcome: 'success',
                changes: [{ field: 'status', before: user.status, after: body.status }],
                reason: body.reason,
              });
              return user;
            }),
          );
          // The identity provider is updated after commit: a disabled ATLAS account already has no
          // permissions, so a provider failure cannot leave access open.
          if (idp && user.idp_subject) {
            await idp.setEnabled(user.idp_subject, body.status === 'active');
            if (body.status === 'disabled')
              await idp.endSessions(user.idp_subject).catch(() => undefined);
          }
          return {
            data: { ...repo.toUserSummary(user), status: body.status },
            meta: meta(request),
          };
        },
      );

      // ---------------------------------------------------------- issuer users
      app.get(
        '/v1/tenants/:tenantId/users',
        {
          schema: { params: tenantParamsSchema },
          config: {
            access: { kind: 'user', permission: 'issuer.users.read', tenantParam: 'tenantId' },
          },
        },
        async (request) => {
          const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
          return {
            data: await inScope(pool, tenantScope(tenantId), async (client) =>
              [
                ...(await repo.listTenantUsers(client, tenantId)),
                ...(await invitations.listOpen(client, tenantId)),
              ].sort(
                (a, b) => a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id),
              ),
            ),
            meta: meta(request),
          };
        },
      );

      app.post(
        '/v1/tenants/:tenantId/users',
        {
          schema: { params: tenantParamsSchema, body: inviteUserBodySchema },
          config: {
            access: { kind: 'user', permission: 'issuer.users.manage', tenantParam: 'tenantId' },
          },
        },
        async (request, reply) => {
          const { tenantId } = request.params as z.infer<typeof tenantParamsSchema>;
          const body = request.body as z.infer<typeof inviteUserBodySchema>;
          // D-15 (ADR-043): accepted, not carried out. This handler never looks the account up, and
          // the answer repeats only what the caller sent, so it is the same for every email.
          if (body.email === request.principal!.email) {
            await denyEscalation(
              request,
              'self-change',
              'You cannot change your own roles',
              tenantId,
            );
          }
          await assertMembershipNotFrozen(request, tenantId);
          const requested = [...new Set(body.roles)].sort();
          await inScope(pool, tenantScope(tenantId), async (client) => {
            await assertRolesHaveScope(client, requested, 'tenant');
            // Every role asked for must be within the caller's ceiling for this issuer (F-08). It
            // depends on the request only, so it discloses nothing about the account (D-15).
            await assertWithinIssuerCeiling(
              request,
              client,
              tenantId,
              requested,
              'Granting these roles',
            );
            // Someone this issuer already sees as a member: nothing to find out, add the roles.
            const member = await repo.findTenantUserByEmail(client, tenantId, body.email);
            let id: string;
            let before: string[];
            let after: string[];
            if (member) {
              id = member.id;
              before = member.roles;
              after = [...new Set([...before, ...requested])].sort();
              await repo.replaceTenantRoles(client, id, tenantId, after, actorId(request));
            } else {
              ({ id, before, after } = await invitations.accept(client, {
                tenantId,
                email: body.email,
                displayName: body.displayName,
                roles: requested,
                invitedBy: actorId(request),
                correlationId: request.correlationId,
              }));
            }
            // Audited when the issuer asks, never when the worker finishes: the time between the
            // two would tell a new account from an existing one.
            if (before.length === 0) {
              await audit.record(client, request.correlationId, {
                actor: actorOf(request),
                tenantId,
                action: 'user.invited',
                resource: { type: 'user', id, name: body.email },
                outcome: 'success',
                changes: [{ field: 'email', before: null, after: body.email }],
                metadata: { userType: 'issuer' },
              });
            }
            await audit.record(client, request.correlationId, {
              actor: actorOf(request),
              tenantId,
              action: 'user.tenant-roles.changed',
              resource: { type: 'user', id, name: body.email },
              outcome: 'success',
              changes: [
                { field: 'roles', before: before.join(' ') || null, after: after.join(' ') },
              ],
            });
          });
          reply.status(202);
          return {
            data: { status: 'accepted' as const, email: body.email, roles: requested },
            meta: meta(request),
          };
        },
      );

      app.put(
        '/v1/tenants/:tenantId/users/:userId/roles',
        {
          schema: { params: tenantUserParamsSchema, body: setRolesBodySchema },
          config: {
            access: { kind: 'user', permission: 'issuer.users.manage', tenantParam: 'tenantId' },
          },
        },
        async (request) => {
          const { tenantId, userId } = request.params as z.infer<typeof tenantUserParamsSchema>;
          const { roles } = request.body as z.infer<typeof setRolesBodySchema>;
          if (roles.length === 0) {
            throw new AtlasError('VALIDATION_FAILED', {
              detail: 'Remove the user from the issuer instead',
            });
          }
          if (userId === actorId(request)) {
            throw new AtlasError('CONFLICT', { detail: 'You cannot change your own roles' });
          }
          await assertMembershipNotFrozen(request, tenantId);
          const result = await guardLastAdministrator(request, () =>
            inScope(pool, tenantScope(tenantId), async (client) => {
              const after = [...new Set(roles)].sort();
              // The id of an invitation, until the person signs in; then the id of the user.
              const invitation = await invitations.find(client, tenantId, userId);
              const listed = await repo.findTenantUser(client, tenantId, userId);
              if (!invitation && !listed) throw new AtlasError('NOT_FOUND');
              await refuseOwnInvitation(request, invitation, tenantId);
              await assertRolesHaveScope(client, roles, 'tenant');
              const before = invitation?.roles ?? listed!.roles;
              const email = invitation?.email ?? listed!.email;
              // Every role given or taken away must be within the caller's ceiling (F-08).
              const added = after.filter((role) => !before.includes(role));
              const removed = before.filter((role) => !after.includes(role));
              await assertWithinIssuerCeiling(
                request,
                client,
                tenantId,
                [...added, ...removed],
                'Changing these roles',
              );
              if (removed.includes(repo.ISSUER_ADMINISTRATOR))
                await assertNotLastAdministrator(request, client, tenantId, invitation, userId);
              const changedInvitation = invitation
                ? await invitations.changeRoles(
                    client,
                    invitation,
                    after,
                    actorId(request),
                    request.correlationId,
                  )
                : undefined;
              if (!invitation) {
                await repo.replaceTenantRoles(client, userId, tenantId, after, actorId(request));
                await invitations.closeFor(client, tenantId, userId);
              }
              await audit.record(client, request.correlationId, {
                actor: {
                  type: 'user',
                  id: actorId(request),
                  displayName: request.principal!.displayName,
                },
                tenantId,
                action: 'user.tenant-roles.changed',
                resource: { type: 'user', id: userId, name: email },
                outcome: 'success',
                changes: [{ field: 'roles', before: before.join(' '), after: after.join(' ') }],
              });
              // As this issuer sees the member (D-15).
              return changedInvitation
                ? invitations.invitationView(changedInvitation)
                : (await repo.findTenantUser(client, tenantId, userId))!;
            }),
          );
          return { data: result, meta: meta(request) };
        },
      );

      app.delete(
        '/v1/tenants/:tenantId/users/:userId',
        {
          schema: { params: tenantUserParamsSchema },
          config: {
            access: { kind: 'user', permission: 'issuer.users.manage', tenantParam: 'tenantId' },
          },
        },
        async (request, reply) => {
          const { tenantId, userId } = request.params as z.infer<typeof tenantUserParamsSchema>;
          if (userId === actorId(request)) {
            throw new AtlasError('CONFLICT', {
              detail: 'You cannot remove yourself from an issuer',
            });
          }
          await assertMembershipNotFrozen(request, tenantId);
          await guardLastAdministrator(request, () =>
            inScope(pool, tenantScope(tenantId), async (client) => {
              const invitation = await invitations.find(client, tenantId, userId);
              const listed = await repo.findTenantUser(client, tenantId, userId);
              if (!invitation && !listed) throw new AtlasError('NOT_FOUND');
              await refuseOwnInvitation(request, invitation, tenantId);
              const before = invitation?.roles ?? listed!.roles;
              const email = invitation?.email ?? listed!.email;
              // Removing someone takes away every role they hold here (F-08).
              await assertWithinIssuerCeiling(
                request,
                client,
                tenantId,
                before,
                'Removing this user',
              );
              if (before.includes(repo.ISSUER_ADMINISTRATOR))
                await assertNotLastAdministrator(request, client, tenantId, invitation, userId);
              if (invitation) {
                await invitations.withdraw(client, invitation);
              } else {
                await repo.replaceTenantRoles(client, userId, tenantId, [], actorId(request));
                await invitations.closeFor(client, tenantId, userId);
              }
              await audit.record(client, request.correlationId, {
                actor: {
                  type: 'user',
                  id: actorId(request),
                  displayName: request.principal!.displayName,
                },
                tenantId,
                action: 'user.tenant-membership.removed',
                resource: { type: 'user', id: userId, name: email },
                outcome: 'success',
                changes: [{ field: 'roles', before: before.join(' '), after: null }],
              });
            }),
          );
          reply.status(204);
        },
      );

      // ---------------------------------------------------------- helpers
      /** The caller may be invited here too, under an id that is not their user id. */
      async function refuseOwnInvitation(
        request: FastifyRequest,
        invitation: invitations.Invitation | undefined,
        tenantId: string,
      ) {
        if (invitation?.email === request.principal!.email) {
          await denyEscalation(
            request,
            'self-change',
            'You cannot change your own access',
            tenantId,
          );
        }
      }

      async function assertRolesHaveScope(
        client: PoolClient,
        roles: readonly string[],
        scope: 'platform' | 'tenant',
      ) {
        for (const key of roles) {
          const role = await repo.findRole(client, key);
          if (!role || role.scope !== scope) {
            throw new AtlasError('VALIDATION_FAILED', {
              detail: `Role ${key} cannot be assigned here`,
            });
          }
        }
      }

      /** Finds or creates the account for a platform invitation (issuers: invitations.ts). */
      async function ensureLocalUser(
        client: PoolClient,
        body: z.infer<typeof inviteUserBodySchema>,
      ) {
        const existing = await repo.lookupUserByEmail(client, body.email);
        if (existing) {
          // Platform administrators see every account, so they are told. An issuer is not (D-15).
          if ((await repo.findUser(client, existing))?.status === 'disabled') {
            throw new AtlasError('CONFLICT', {
              detail: 'This account is disabled; enable it first',
            });
          }
          return { id: existing, created: false };
        }
        let subject: string | null = null;
        if (idp) {
          subject = await idp.ensureUser({
            email: body.email,
            ...splitName(body.displayName),
            requireMfa: true,
          });
        }
        const id = await repo.insertUser(client, {
          email: body.email,
          displayName: body.displayName,
          subject,
        });
        if (idp && subject) {
          const sent = await idp.sendInvitation(subject, true);
          if (!sent) logger.warn({ userId: id }, 'invitation email could not be sent');
        }
        return { id, created: true };
      }

      /** A user the current scope can see; a user just created or joined must be visible. */
      async function readUser(client: PoolClient, id: string) {
        const row = await repo.findUser(client, id);
        if (!row) throw new Error('user is not visible in the current tenant context');
        return row;
      }

      /**
       * An offboarded issuer's memberships are frozen (F-08, ADR-036 rule 5); exceptional recovery
       * needs a separately authorised mechanism, which does not exist. While offboarding is only
       * pending (`offboarding`, cancellable) memberships are administered normally.
       */
      async function assertMembershipNotFrozen(request: FastifyRequest, tenantId: string) {
        if (!(await tenantAcceptsUsers(tenantId, request.correlationId))) {
          await denyEscalation(
            request,
            'issuer-offboarded',
            'Memberships of an offboarded issuer cannot be changed',
            tenantId,
          );
        }
      }

      /**
       * Refuses to take the administrator role from an issuer's last active administrator. The same
       * statement runs for an invitation and for a member. Somebody who was only invited is never an
       * active administrator, whether or not they had an account, so withdrawing or changing an
       * invitation gives the same answer either way (D-15).
       */
      async function assertNotLastAdministrator(
        request: FastifyRequest,
        client: PoolClient,
        tenantId: string,
        invitation: invitations.Invitation | undefined,
        userId: string,
      ) {
        const memberId = invitation ? invitation.user_id : userId;
        if (await repo.isActiveIssuerAdministrator(client, tenantId, memberId))
          await assertIssuerKeepsAdministrator(request, client, tenantId, memberId!);
      }

      /** Whether the issuer exists and is not offboarded (asked of its owner, issuer-service). */
      async function tenantAcceptsUsers(tenantId: string, correlationId: string) {
        const response = await issuer.get(`/v1/internal/tenants/${tenantId}`, {
          correlationId,
          schema: successEnvelope(tenantSummarySchema),
        });
        return response.body.data.status !== 'offboarded';
      }
    },
  });
}

export const definition = createIdentityService();
