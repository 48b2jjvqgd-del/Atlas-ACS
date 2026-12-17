import { randomBytes, randomUUID } from 'node:crypto';
import * as worker from '@atlas/identity-platform-service/invitation-worker';
import * as invitations from '@atlas/identity-service/invitations';
import { createPostgresConnector, inScope, tenantScope } from '@atlas/service-kit';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';

/**
 * The invitation worker (D-15, ADR-043) against a real database with identity-service's own logins:
 * retries, idempotency, concurrent workers, requests that overtake the worker, and what is logged.
 * What an issuer can observe is covered in identity-tenant-isolation.test.ts.
 */
let db: TestDatabase;
let connector: ReturnType<typeof createPostgresConnector>;
const TENANT = randomUUID();
const OTHER = randomUUID();

/** A fake identity provider: one account per email, like the real one, with switchable failures. */
const provider = {
  accounts: new Map<string, string>(),
  created: 0,
  emails: [] as string[],
  down: false,
  emailDown: false,
  onEnsure: async () => undefined as void,
};
const idp = {
  ensureUser: async ({ email }: { email: string }) => {
    await provider.onEnsure();
    if (provider.down)
      throw Object.assign(new Error(`provider said no to ${email}`), {
        code: 'DEPENDENCY_UNAVAILABLE',
      });
    const known = provider.accounts.get(email);
    if (known) return known;
    provider.created += 1;
    const subject = randomUUID();
    provider.accounts.set(email, subject);
    return subject;
  },
  sendInvitation: async (subject: string) => {
    if (provider.emailDown) return false;
    provider.emails.push(subject);
    return true;
  },
};

const logs: { level: string; details: unknown; message: string }[] = [];
const log = (level: string) => (details: object, message: string) =>
  void logs.push({ level, details, message });
const logger = { info: log('info'), warn: log('warn'), error: log('error') };
let acceptsUsers: (tenantId: string) => Promise<boolean> = async () => true;

const cycle = () =>
  worker.processDueInvitations({
    pool: connector.pool,
    idp,
    tenantAcceptsUsers: (tenantId) => acceptsUsers(tenantId),
    logger,
  });

const fresh = (label: string) => `${label}.${randomBytes(4).toString('hex')}@invitation.test`;
const invite = (email: string, roles = ['reporting-user'], tenantId = TENANT) =>
  inScope(connector.pool, tenantScope(tenantId), (client) =>
    invitations.accept(client, {
      tenantId,
      email,
      displayName: 'Invited Person',
      roles,
      invitedBy: 'test',
      correlationId: 'invitation-test',
    }),
  );
const sql = async <T extends object>(text: string, values: unknown[] = []) =>
  withClient(db.migratorUrl, async (client) => (await client.query<T>(text, values)).rows);
const row = async (id: string) =>
  (
    await sql<{
      state: string;
      attempts: number;
      last_error: string | null;
      email_due: boolean;
      leased_until: Date | null;
      wait: number;
      revision: number;
    }>(
      `SELECT state, attempts, last_error, email_due, leased_until, revision,
              extract(epoch FROM next_attempt_at - now())::float AS wait
         FROM identity.user_invitation WHERE id = $1`,
      [id],
    )
  )[0];
const makeDue = (id: string) =>
  sql(
    'UPDATE identity.user_invitation SET next_attempt_at = now(), leased_until = NULL WHERE id = $1',
    [id],
  );
const accounts = (email: string) =>
  sql<{ id: string }>('SELECT id FROM identity.user_account WHERE email = $1', [email]);
const roles = async (email: string, tenantId = TENANT) =>
  (
    await sql<{ role_key: string }>(
      `SELECT a.role_key FROM identity.tenant_role_assignment a
         JOIN identity.user_account u ON u.id = a.user_id
        WHERE u.email = $1 AND a.tenant_id = $2 ORDER BY 1`,
      [email, tenantId],
    )
  ).map((r) => r.role_key);

beforeAll(async () => {
  db = await createTestDatabase('invite');
  connector = createPostgresConnector({
    url: db.roleUrl('identity-service'),
    platformUrl: db.platformRoleUrl('identity-service'),
    applicationName: 'it-invitations',
    logger: { ...logger, debug: () => undefined } as never,
    maxConnections: 10,
    tenantContextSchema: 'identity',
  });
}, 120_000);
beforeEach(async () => {
  Object.assign(provider, {
    created: 0,
    emails: [],
    down: false,
    emailDown: false,
    onEnsure: async () => undefined,
  });
  acceptsUsers = async () => true;
  logs.length = 0;
});
// Nothing left over may be picked up by the next test.
afterEach(async () => {
  await sql('DELETE FROM identity.user_invitation');
});
afterAll(async () => {
  await connector?.close();
  await db?.drop();
});

describe('invitation worker', () => {
  it('creates the account, the membership and one email, and then has nothing to do', async () => {
    const email = fresh('new');
    const { id } = await invite(email);
    expect((await cycle()).processed).toEqual([id]);
    expect(await accounts(email)).toHaveLength(1);
    expect(await roles(email)).toEqual(['reporting-user']);
    expect(provider.emails).toEqual([provider.accounts.get(email)]);
    expect(await row(id)).toMatchObject({ state: 'processed', email_due: false, last_error: null });
    expect(await cycle()).toEqual({ processed: [], failed: [] });
    expect(provider.emails).toHaveLength(1);
  });

  it('keeps an invitation through a provider outage, backs off, and completes it afterwards', async () => {
    const email = fresh('outage');
    const { id } = await invite(email);
    provider.down = true;
    const waits: number[] = [];
    for (let attempt = 1; attempt <= worker.INVITATION_ALERT_ATTEMPTS; attempt += 1) {
      expect((await cycle()).failed).toEqual([id]);
      const state = (await row(id))!;
      expect(state).toMatchObject({
        state: 'pending',
        attempts: attempt,
        last_error: 'DEPENDENCY_UNAVAILABLE',
        leased_until: null,
      });
      waits.push(state.wait);
      expect((await cycle()).failed, 'not retried before its time').toEqual([]);
      await makeDue(id);
    }
    for (const [index, wait] of waits.entries()) {
      expect(wait).toBeGreaterThan(2 ** (index + 1) - 2);
      expect(wait).toBeLessThanOrEqual(2 ** (index + 1));
    }
    expect(await accounts(email)).toEqual([]);
    // Operators are told, with ids and codes; the email and the provider's text are not logged.
    expect(logs.filter((l) => l.level === 'error')).toHaveLength(1);
    expect(logs.at(-1)!.details).toMatchObject({ invitationId: id, tenantId: TENANT });
    expect(JSON.stringify(logs)).not.toContain(email);

    provider.down = false;
    expect((await cycle()).processed).toEqual([id]);
    expect(await roles(email)).toEqual(['reporting-user']);
  });

  it('caps the back-off and never gives up', async () => {
    const { id } = await invite(fresh('long'));
    provider.down = true;
    await sql('UPDATE identity.user_invitation SET attempts = 500 WHERE id = $1', [id]);
    expect((await cycle()).failed).toEqual([id]);
    const state = (await row(id))!;
    expect(state.state).toBe('pending');
    expect(state.wait).toBeGreaterThan(890);
    expect(state.wait).toBeLessThanOrEqual(900);
  });

  it('is idempotent when it crashes after the provider call and before the commit', async () => {
    const email = fresh('crash');
    const { id } = await invite(email);
    // The account exists at the provider and the lease is still held: a worker died in between.
    provider.accounts.set(email, randomUUID());
    await sql(
      "UPDATE identity.user_invitation SET leased_until = now() + interval '1 minute', attempts = 1 WHERE id = $1",
      [id],
    );
    expect(await cycle()).toEqual({ processed: [], failed: [] });
    await sql(
      "UPDATE identity.user_invitation SET leased_until = now() - interval '1 second' WHERE id = $1",
      [id],
    );
    expect((await cycle()).processed).toEqual([id]);
    expect(provider.created).toBe(0);
    expect(await accounts(email)).toHaveLength(1);
  });

  it('processes each invitation once when several workers run at the same time', async () => {
    const emails = Array.from({ length: 12 }, (_, n) => fresh(`many-${n}`));
    for (const email of emails) await invite(email);
    const outcomes = await Promise.all([cycle(), cycle(), cycle()]);
    expect(outcomes.flatMap((o) => o.failed)).toEqual([]);
    expect(outcomes.flatMap((o) => o.processed)).toHaveLength(emails.length);
    expect(provider.emails).toHaveLength(emails.length);
    for (const email of emails) expect(await accounts(email), email).toHaveLength(1);
  });

  it('ends with one account when two issuers invite the same new person at the same time', async () => {
    const email = fresh('both');
    const a = await invite(email, ['reporting-user'], TENANT);
    const b = await invite(email, ['fraud-analyst'], OTHER);
    await Promise.all([cycle(), cycle()]);
    for (const id of [a.id, b.id]) await makeDue(id); // the loser of the race retries
    expect((await cycle()).failed).toEqual([]);
    expect(await accounts(email)).toHaveLength(1);
    expect(await roles(email, TENANT)).toEqual(['reporting-user']);
    expect(await roles(email, OTHER)).toEqual(['fraud-analyst']);
  });

  it('writes nothing from an older revision when the roles change while it waits for the provider', async () => {
    const email = fresh('stale');
    const { id } = await invite(email, ['fraud-manager']);
    provider.onEnsure = async () => {
      provider.onEnsure = async () => undefined;
      await inScope(connector.pool, tenantScope(TENANT), async (client) => {
        const open = (await invitations.find(client, TENANT, id))!;
        await invitations.changeRoles(client, open, ['reporting-user'], 'test', 'invitation-test');
      });
    };
    expect(await cycle()).toEqual({ processed: [], failed: [] });
    expect(await roles(email)).toEqual([]);
    expect((await cycle()).processed).toEqual([id]);
    expect(await roles(email)).toEqual(['reporting-user']);
  });

  it('grants nothing when the invitation is withdrawn while it waits for the provider', async () => {
    const email = fresh('withdrawn');
    const { id } = await invite(email);
    provider.onEnsure = () =>
      inScope(connector.pool, tenantScope(TENANT), async (client) =>
        invitations.withdraw(client, (await invitations.find(client, TENANT, id))!),
      );
    expect(await cycle()).toEqual({ processed: [], failed: [] });
    expect(await roles(email)).toEqual([]);
    expect(await accounts(email)).toEqual([]);
    expect(provider.emails).toEqual([]);
  });

  it('withdraws the membership too when the invitation was already processed', async () => {
    const email = fresh('late-withdrawal');
    const { id } = await invite(email);
    await cycle();
    await inScope(connector.pool, tenantScope(TENANT), async (client) =>
      invitations.withdraw(client, (await invitations.find(client, TENANT, id))!),
    );
    expect(await roles(email)).toEqual([]);
    expect(await cycle()).toEqual({ processed: [], failed: [] });
  });

  it('takes roles away at once and adds roles through the worker', async () => {
    const email = fresh('roles');
    const { id } = await invite(email, ['fraud-manager', 'reporting-user']);
    await cycle();
    await inScope(connector.pool, tenantScope(TENANT), async (client) =>
      invitations.changeRoles(
        client,
        (await invitations.find(client, TENANT, id))!,
        ['customer-support', 'reporting-user'],
        'test',
        'invitation-test',
      ),
    );
    expect(await roles(email)).toEqual(['reporting-user']);
    await cycle();
    expect(await roles(email)).toEqual(['customer-support', 'reporting-user']);
  });

  it('retries only the email when only the email failed', async () => {
    const email = fresh('email');
    const { id } = await invite(email);
    provider.emailDown = true;
    expect((await cycle()).failed).toEqual([id]);
    expect(await row(id)).toMatchObject({
      state: 'processed',
      email_due: true,
      last_error: 'EMAIL_NOT_SENT',
    });
    expect(await roles(email)).toEqual(['reporting-user']);
    provider.emailDown = false;
    await makeDue(id);
    expect((await cycle()).processed).toEqual([id]);
    expect(provider.created).toBe(1);
    expect(provider.emails).toHaveLength(1);
  });

  it('sends no email to someone who already has an account', async () => {
    const email = fresh('known');
    await sql(
      "INSERT INTO identity.user_account (idp_subject, email, display_name, status) VALUES ($1, $2, 'Known', 'active')",
      [randomUUID(), email],
    );
    await invite(email);
    await cycle();
    expect(await roles(email)).toEqual(['reporting-user']);
    expect(provider).toMatchObject({ created: 0, emails: [] });
  });

  it('keeps roles a member already held, and drops the invitation of an offboarded issuer', async () => {
    const email = fresh('held');
    await invite(email, ['reporting-user']);
    await cycle();
    await sql('DELETE FROM identity.user_invitation');
    await invite(email, ['customer-support']);
    await cycle();
    expect(await roles(email)).toEqual(['customer-support', 'reporting-user']);

    const late = fresh('offboarded');
    const { id } = await invite(late);
    acceptsUsers = async () => false;
    await cycle();
    expect(await row(id)).toBeUndefined();
    expect(await accounts(late)).toEqual([]);
  });

  it('waits, rather than dropping anything, while issuer-service cannot be asked', async () => {
    const { id } = await invite(fresh('unknown'));
    acceptsUsers = async () => {
      throw Object.assign(new Error('unreachable'), { code: 'DEPENDENCY_UNAVAILABLE' });
    };
    expect((await cycle()).failed).toEqual([id]);
    expect(await row(id)).toMatchObject({ state: 'pending' });
  });

  it('does not let one failing invitation hold up the others', async () => {
    const bad = await invite(fresh('bad'), ['reporting-user'], OTHER);
    const good = await invite(fresh('good'));
    acceptsUsers = async (tenantId) => {
      if (tenantId === OTHER) throw new Error('no answer');
      return true;
    };
    expect(await cycle()).toEqual({ processed: [good.id], failed: [bad.id] });
  });

  it('runs in the background until stopped, and stop waits for the cycle under way', async () => {
    const email = fresh('background');
    await invite(email);
    let entered = () => undefined as void;
    const inProvider = new Promise<void>((resolve) => (entered = resolve));
    let release = () => undefined as void;
    provider.onEnsure = () => {
      entered();
      return new Promise<void>((resolve) => (release = resolve));
    };
    const stop = worker.startInvitationWorker({
      pool: connector.pool,
      idp,
      tenantAcceptsUsers: async () => true,
      logger,
      intervalMs: 10,
    });
    await inProvider;
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(await roles(email)).toEqual(['reporting-user']);
  });
});
