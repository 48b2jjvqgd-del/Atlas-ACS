import { randomUUID } from 'node:crypto';
import {
  invitationColumns as columns,
  sorted,
  type Invitation,
} from '@atlas/identity-service/invitations';
import * as repo from '@atlas/identity-service/repository';
import { inPlatformScope, inScope, tenantScope } from '@atlas/service-kit';
import type pg from 'pg';
import { splitName, type IdentityProviderAdmin } from './identity-provider.js';

/**
 * The invitation worker (D-15, ADR-043): prepares the account and the membership for invitations
 * that identity-service has accepted. Finding due invitations is cross-tenant and preparing an
 * account needs the identity provider, so it runs in this process and not beside the requests.
 * See identity-service/src/invitations.ts for what the issuer may and may not see.
 */
export interface InvitationWorkerOptions {
  pool: pg.Pool;
  idp: Pick<IdentityProviderAdmin, 'ensureUser' | 'sendInvitation'> | null;
  /** False once the issuer is offboarded; throws when that cannot be found out. */
  tenantAcceptsUsers(tenantId: string, correlationId: string): Promise<boolean>;
  logger: {
    info(details: object, message: string): void;
    warn(details: object, message: string): void;
    error(details: object, message: string): void;
  };
  limit?: number;
}

/** Longer than every identity-provider call of one attempt together. */
const LEASE_SECONDS = 60;
const MAX_BACKOFF_SECONDS = 15 * 60;
/** From this many failed attempts on, each failure is logged as an error, for alerting. */
export const INVITATION_ALERT_ATTEMPTS = 5;

const due = `(state = 'pending' OR email_due) AND next_attempt_at <= now()
             AND (leased_until IS NULL OR leased_until < now())`;

export interface InvitationCycle {
  processed: string[];
  failed: string[];
}

/**
 * One cycle. Only the scan is cross-tenant (reason `invitation.due-scan`); each invitation is then
 * processed in its own issuer's tenant scope, and one failure does not affect the others.
 */
export async function processDueInvitations(
  options: InvitationWorkerOptions,
): Promise<InvitationCycle> {
  const cycle = `invitations-${randomUUID()}`;
  const rows = await inPlatformScope(
    options.pool,
    { reason: 'invitation.due-scan', correlationId: cycle, actor: 'identity-service' },
    async (client) => {
      // The person has signed in since: the membership alone describes them from now on.
      await client.query(
        `DELETE FROM identity.user_invitation i USING identity.user_account u
          WHERE u.id = i.user_id AND i.state = 'processed' AND NOT i.email_due
            AND u.last_sign_in_at >= i.created_at`,
      );
      return (
        await client.query<{ id: string; tenant_id: string }>(
          `SELECT id, tenant_id FROM identity.user_invitation
            WHERE ${due} ORDER BY next_attempt_at, id LIMIT $1`,
          [options.limit ?? 20],
        )
      ).rows;
    },
  );
  const result: InvitationCycle = { processed: [], failed: [] };
  for (const row of rows) {
    const outcome = await processOne(options, cycle, row.id, row.tenant_id);
    if (outcome === 'done') result.processed.push(row.id);
    if (outcome === 'failed') result.failed.push(row.id);
  }
  return result;
}

async function processOne(
  options: InvitationWorkerOptions,
  cycle: string,
  id: string,
  tenantId: string,
): Promise<'done' | 'failed' | 'skipped'> {
  const { pool, idp, logger } = options;
  const scope = tenantScope(tenantId);
  const log = { invitationId: id, tenantId, cycle };
  let claimed: (Invitation & { state: string; attempts: number }) | undefined;
  try {
    claimed = await inScope(
      pool,
      scope,
      async (client) =>
        (
          await client.query<Invitation & { state: string; attempts: number }>(
            `UPDATE identity.user_invitation
                SET leased_until = now() + make_interval(secs => $2), attempts = attempts + 1
              WHERE id = $1 AND ${due} RETURNING ${columns}, state, attempts`,
            [id, LEASE_SECONDS],
          )
        ).rows[0],
    );
    if (!claimed) return 'skipped'; // another instance has it, or it was withdrawn
    const current = claimed;

    if (current.state === 'pending') {
      if (!(await options.tenantAcceptsUsers(tenantId, cycle))) {
        // Depends on the issuer only, so it discloses nothing about the account.
        await inScope(pool, scope, (client) =>
          client.query('DELETE FROM identity.user_invitation WHERE id = $1 AND revision = $2', [
            id,
            current.revision,
          ]),
        );
        logger.warn(log, 'invitation dropped: the issuer no longer accepts users');
        return 'done';
      }
      const known = await inScope(pool, scope, (client) =>
        repo.lookupUserByEmail(client, current.email),
      );
      // Outside any transaction: the provider can be slow, and nothing may wait for it.
      const subject =
        !known && idp
          ? await idp.ensureUser({
              email: current.email,
              ...splitName(current.display_name),
              requireMfa: false,
            })
          : null;
      const outcome = await inScope(pool, scope, (client) => join(client, current, subject));
      if (!outcome) {
        logger.info(log, 'invitation changed while it was processed; it will be processed again');
        return 'skipped';
      }
      logger.info({ ...log, ...outcome }, 'invitation processed');
    }
    await sendDueEmail(options, scope, id, current.revision);
    return 'done';
  } catch (error) {
    const attempts = claimed?.attempts ?? 0;
    const code = String(
      (error as { code?: unknown }).code ?? (error as Error).name ?? 'ERROR',
    ).slice(0, 64);
    // No error message: the provider's or the database's text may contain the email address.
    const details = { ...log, attempts, error: { code } };
    if (attempts >= INVITATION_ALERT_ATTEMPTS)
      logger.error(details, 'invitation keeps failing; will retry, needs investigation');
    else logger.warn(details, 'invitation attempt failed; will retry');
    if (claimed) {
      const seconds = Math.min(2 ** Math.min(attempts, 12), MAX_BACKOFF_SECONDS);
      await inScope(pool, scope, (client) =>
        client.query(
          `UPDATE identity.user_invitation
              SET leased_until = NULL, last_error = $3,
                  next_attempt_at = now() + make_interval(secs => $4)
            WHERE id = $1 AND revision = $2`,
          [id, claimed!.revision, code, seconds],
        ),
      ).catch(() => undefined); // the lease runs out by itself
    }
    return 'failed';
  }
}

/** Creates the account if there is none, and the membership. Nothing if the revision is stale. */
async function join(
  client: pg.PoolClient,
  invitation: Invitation,
  subject: string | null,
): Promise<{ userId: string; existingAccount: boolean } | undefined> {
  const locked = await client.query<{ member_since: string }>(
    `SELECT created_at::text AS member_since FROM identity.user_invitation
      WHERE id = $1 AND revision = $2 AND state = 'pending' FOR UPDATE`,
    [invitation.id, invitation.revision],
  );
  if (!locked.rows[0]) return undefined;
  const existing = await repo.lookupUserByEmail(client, invitation.email);
  // A disabled account gets the membership and stays disabled (D-15).
  const userId =
    existing ??
    (await repo.insertUser(client, {
      email: invitation.email,
      displayName: invitation.display_name,
      subject,
    }));
  // The invitation is the desired state, except for roles the person already held here before it.
  const held = invitation.user_id
    ? []
    : await repo.tenantRolesOf(client, userId, invitation.tenant_id);
  await repo.replaceTenantRoles(
    client,
    userId,
    invitation.tenant_id,
    sorted([...held, ...invitation.roles]),
    invitation.invited_by,
    // Not the time of processing, which would show how long the account took to prepare.
    locked.rows[0].member_since,
  );
  await client.query(
    `UPDATE identity.user_invitation
        SET state = 'processed', user_id = $2, processed_at = now(), last_error = NULL,
            email_due = email_due OR $3
      WHERE id = $1`,
    [invitation.id, userId, !existing && subject !== null],
  );
  return { userId, existingAccount: existing !== undefined };
}

/** Sends the provider's email for a new account; at least once, retried like any other failure. */
async function sendDueEmail(
  options: InvitationWorkerOptions,
  scope: ReturnType<typeof tenantScope>,
  id: string,
  revision: number,
): Promise<void> {
  const recipient = await inScope(
    options.pool,
    scope,
    async (client) =>
      (
        await client.query<{ subject: string | null }>(
          `SELECT u.idp_subject AS subject FROM identity.user_invitation i
             JOIN identity.user_account u ON u.id = i.user_id
            WHERE i.id = $1 AND i.revision = $2 AND i.email_due`,
          [id, revision],
        )
      ).rows[0],
  );
  if (recipient?.subject && options.idp) {
    if (!(await options.idp.sendInvitation(recipient.subject, false)))
      throw Object.assign(new Error('invitation email not sent'), { code: 'EMAIL_NOT_SENT' });
  }
  await inScope(options.pool, scope, (client) =>
    client.query(
      `UPDATE identity.user_invitation SET email_due = false, leased_until = NULL, last_error = NULL
        WHERE id = $1 AND revision = $2`,
      [id, revision],
    ),
  );
}

/** Runs cycles until stopped; `stop` waits for the current one. */
export function startInvitationWorker(
  options: InvitationWorkerOptions & { intervalMs: number },
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  const tick = () => {
    if (stopped) return;
    running = processDueInvitations(options)
      .then(() => undefined)
      .catch((error: unknown) =>
        options.logger.warn(
          { error: { code: (error as { code?: string }).code } },
          'invitation cycle failed; will retry',
        ),
      )
      .finally(() => {
        running = undefined;
        if (stopped) return;
        timer = setTimeout(tick, options.intervalMs);
        timer.unref();
      });
  };
  timer = setTimeout(tick, options.intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
