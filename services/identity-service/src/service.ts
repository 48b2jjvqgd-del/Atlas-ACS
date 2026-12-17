import {
  inviteUserBodySchema,
  permissionCatalog,
  permissionKeys,
  setRolesBodySchema,
  tenantParamsSchema,
  tenantUserParamsSchema,
} from '@atlas/contracts';
import type { z } from '@atlas/schemas';
import {
  accessDeniedEntry,
  createAuditWriter,
  createRemotePrincipalResolver,
  defineService,
  inScope,
  readPackageVersion,
  referenceDataScope,
  tenantScope,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import {
  actorId,
  actorOf,
  assertRolesHaveScope,
  createAccessGuards,
  issuerStatusCheck,
  meta,
  registerCatalogueReadiness,
} from './guards.js';
import * as invitations from './invitations.js';
import * as repo from './repository.js';

/**
 * Identity Service: the tenant-facing half of identity (D-9, ADR-042).
 *
 * Serves an issuer's users and invitations, the signed-in user's own view, and the role and
 * permission catalogue. It holds the ordinary database login only, so no request it serves can
 * reach across issuers whatever the code does, and it holds no broker, cache or identity-provider
 * administration credential. Everything that needs one of those is in identity-platform-service:
 * resolving principals, platform users and roles, account status, the invitation worker, sign-in
 * events and the outbox relay. It refuses to start if it is given the platform login.
 *
 * See docs/security/SECURITY_MODEL.md ("Authentication and authorisation").
 */
const audit = createAuditWriter({ service: 'identity-service', schema: 'identity' });

export const definition = defineService({
  name: 'identity-service',
  version: readPackageVersion(import.meta.url),
  dependencies: ['postgres'],
  security: {
    verifyTokens: true,
    calls: ['identity-platform-service', 'issuer-service'],
    // Not cached: this service changes who may do what, so a role or account withdrawn a moment
    // ago must not still count here. Others may use a principal for a few seconds.
    principals: (context) =>
      createRemotePrincipalResolver({
        principalService: context.clients['identity-platform-service']!,
        ttlMs: 0,
      }),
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
    const tenantAcceptsUsers = issuerStatusCheck(context.clients['issuer-service']!);
    registerCatalogueReadiness(context.readiness, pool, context.logger);
    const {
      denyEscalation,
      assertWithinIssuerCeiling,
      assertIssuerKeepsAdministrator,
      guardLastAdministrator,
    } = createAccessGuards({ pool, audit });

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
            changes: [{ field: 'roles', before: before.join(' ') || null, after: after.join(' ') }],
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
        await denyEscalation(request, 'self-change', 'You cannot change your own access', tenantId);
      }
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
  },
});
