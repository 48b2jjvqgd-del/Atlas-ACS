import { randomUUID } from 'node:crypto';
import type { TenantUser } from '@atlas/contracts';
import type { Queryable } from '@atlas/service-kit';

/**
 * Issuer invitations, processed in the background (D-15, ADR-043).
 *
 * The request only writes the issuer's desired state (`accept`, `changeRoles`, `withdraw`), with
 * the same statements for every email address. The worker in identity-platform-service
 * (`processDueInvitations` in invitation-worker.ts) later looks the account up,
 * creates it if needed, and adds the membership. Nothing it does shows in the issuer's API or audit
 * trail: until the person signs in, the issuer sees the invitation row itself, and a failure is
 * visible to operators only (service log and the row's internal columns). A visible failure would
 * disclose as much as a visible success, because only a new account needs the identity provider.
 *
 * Delivery is at least once. The row is leased, never locked, while the identity provider is
 * called, and every request increments `revision`, so a worker holding an older revision commits
 * nothing. Finding or creating an account and adding a membership are both idempotent.
 */
export interface Invitation {
  id: string;
  tenant_id: string;
  email: string;
  display_name: string;
  roles: string[];
  invited_by: string;
  created_at: Date;
  revision: number;
  user_id: string | null;
}
export const invitationColumns =
  'id, tenant_id, email, display_name, roles, invited_by, created_at, revision, user_id';
export const sorted = (roles: readonly string[]) => [...new Set(roles)].sort();

/** An invitation as the issuer sees it: made only from what the issuer itself supplied. */
export function invitationView(row: Invitation): TenantUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.email,
    status: 'invited',
    isSynthetic: true,
    lastSignInAt: null,
    createdAt: row.created_at.toISOString(),
    tenantId: row.tenant_id,
    roles: row.roles,
  };
}

// ---------------------------------------------------------------- requests (tenant scope)

/** Stores an invitation, or adds the roles to the one this issuer already has for the email. */
export async function accept(
  client: Queryable,
  request: {
    tenantId: string;
    email: string;
    displayName: string;
    roles: readonly string[];
    invitedBy: string;
    correlationId: string;
  },
): Promise<{ id: string; before: string[]; after: string[] }> {
  const open = await client.query<{ roles: string[] }>(
    'SELECT roles FROM identity.user_invitation WHERE tenant_id = $1 AND email = $2 FOR UPDATE',
    [request.tenantId, request.email],
  );
  const before = open.rows[0]?.roles ?? [];
  const stored = await client.query<{ id: string; roles: string[] }>(
    `INSERT INTO identity.user_invitation AS i
       (id, tenant_id, email, display_name, roles, invited_by, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (tenant_id, email) DO UPDATE
       SET roles = ARRAY(SELECT DISTINCT r FROM unnest(i.roles || EXCLUDED.roles) r ORDER BY r),
           invited_by = EXCLUDED.invited_by, correlation_id = EXCLUDED.correlation_id,
           revision = i.revision + 1, state = 'pending', attempts = 0, next_attempt_at = now(),
           leased_until = NULL
     RETURNING id, roles`,
    [
      randomUUID(),
      request.tenantId,
      request.email,
      request.displayName,
      sorted(request.roles),
      request.invitedBy,
      request.correlationId,
    ],
  );
  return { id: stored.rows[0]!.id, before, after: stored.rows[0]!.roles };
}

export async function find(
  client: Queryable,
  tenantId: string,
  id: string,
): Promise<Invitation | undefined> {
  const result = await client.query<Invitation>(
    `SELECT ${invitationColumns} FROM identity.user_invitation WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [tenantId, id],
  );
  return result.rows[0];
}

/** Roles taken away stop counting at once; roles added are granted by the worker. */
export async function changeRoles(
  client: Queryable,
  invitation: Invitation,
  roles: readonly string[],
  changedBy: string,
  correlationId: string,
): Promise<Invitation> {
  await client.query(
    `DELETE FROM identity.tenant_role_assignment
      WHERE tenant_id = $1 AND user_id = $2 AND NOT (role_key = ANY ($3::text[]))`,
    [invitation.tenant_id, invitation.user_id, [...roles]],
  );
  const result = await client.query<Invitation>(
    `UPDATE identity.user_invitation
        SET roles = $2, invited_by = $3, correlation_id = $4, revision = revision + 1,
            state = 'pending', attempts = 0, next_attempt_at = now(), leased_until = NULL
      WHERE id = $1 RETURNING ${invitationColumns}`,
    [invitation.id, sorted(roles), changedBy, correlationId],
  );
  return result.rows[0]!;
}

/** Withdraws an invitation together with any membership it led to, in one transaction. */
export async function withdraw(client: Queryable, invitation: Invitation): Promise<void> {
  await client.query(
    'DELETE FROM identity.tenant_role_assignment WHERE tenant_id = $1 AND user_id = $2',
    [invitation.tenant_id, invitation.user_id],
  );
  await client.query('DELETE FROM identity.user_invitation WHERE id = $1', [invitation.id]);
}

/** Once a member is managed by user id, an invitation left over for them must not be replayed. */
export async function closeFor(client: Queryable, tenantId: string, userId: string): Promise<void> {
  await client.query('DELETE FROM identity.user_invitation WHERE tenant_id = $1 AND user_id = $2', [
    tenantId,
    userId,
  ]);
}

/** Invitations whose person has not signed in since. */
export async function listOpen(client: Queryable, tenantId: string): Promise<TenantUser[]> {
  const result = await client.query<Invitation>(
    `SELECT ${invitationColumns
      .split(', ')
      .map((c) => `i.${c}`)
      .join(', ')}
       FROM identity.user_invitation i LEFT JOIN identity.user_account u ON u.id = i.user_id
      WHERE i.tenant_id = $1 AND (u.last_sign_in_at >= i.created_at) IS NOT TRUE`,
    [tenantId],
  );
  return result.rows.map(invitationView);
}
