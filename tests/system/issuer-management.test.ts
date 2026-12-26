import { describe, expect, it } from 'vitest';
import { signedIn, unique } from './client.js';

async function auditFor(
  user: Awaited<ReturnType<typeof signedIn>>,
  tenantId: string,
  action: string,
) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await user.api(
      'GET',
      `/v1/tenants/${tenantId}/audit/events?action=${action}&limit=50`,
    );
    if (response.body.data.length > 0) return response.body.data;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`no ${action} audit record for ${tenantId}`);
}

describe('issuer management', () => {
  it('creates, edits, activates, suspends and reconfigures an issuer — each change audited', async () => {
    const admin = await signedIn('platform.admin@atlas.test');
    const slug = unique('synthetic-issuer');
    const reference = `SYN-${Date.now().toString(36).toUpperCase()}`;
    const created = await admin.api('POST', '/v1/tenants', {
      slug,
      displayName: 'Synthetic Test Bank',
      internalReference: reference,
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    expect(created.body.data).toMatchObject({
      status: 'onboarding',
      isSynthetic: true,
      internalReference: reference,
    });

    const edited = await admin.api('PATCH', `/v1/tenants/${id}`, {
      displayName: 'Synthetic Test Bank plc',
    });
    expect(edited.body.data.displayName).toBe('Synthetic Test Bank plc');

    expect(
      (
        await admin.api('POST', `/v1/tenants/${id}/status`, {
          status: 'active',
          reason: 'Onboarding complete',
        })
      ).body.data.status,
    ).toBe('active');
    expect(
      (
        await admin.api('POST', `/v1/tenants/${id}/status`, {
          status: 'suspended',
          reason: 'Test suspension',
        })
      ).body.data.status,
    ).toBe('suspended');
    expect(
      (await admin.api('POST', `/v1/tenants/${id}/status`, { status: 'active', reason: 'Resumed' }))
        .body.data.status,
    ).toBe('active');

    const configuration = await admin.api('GET', `/v1/tenants/${id}/configuration`);
    expect(configuration.body.data.version).toBe(1);
    const saved = await admin.api('PUT', `/v1/tenants/${id}/configuration`, {
      expectedVersion: 1,
      settings: {
        ...configuration.body.data.settings,
        supportContactEmail: 'help@synthetic.test',
        schemeParticipation: { visa: true, mastercard: false },
      },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.data.version).toBe(2);

    // A change based on a stale version is refused, not silently merged.
    const stale = await admin.api('PUT', `/v1/tenants/${id}/configuration`, {
      expectedVersion: 1,
      settings: configuration.body.data.settings,
    });
    expect(stale.status).toBe(409);

    const [created_] = await auditFor(admin, id, 'issuer.created');
    expect(created_.actor.id).toBe('7c000000-0000-4000-8000-000000000002');
    const [suspended] = await auditFor(admin, id, 'issuer.suspended');
    expect(suspended).toMatchObject({
      reason: 'Test suspension',
      changes: [{ field: 'status', before: 'active', after: 'suspended' }],
    });
    const [reconfigured] = await auditFor(admin, id, 'issuer.configuration.updated');
    expect(reconfigured.changes).toEqual(
      expect.arrayContaining([
        { field: 'settings.supportContactEmail', before: null, after: 'help@synthetic.test' },
        { field: 'settings.schemeParticipation.visa', before: false, after: true },
      ]),
    );
    expect((await auditFor(admin, id, 'issuer.updated'))[0].changes).toEqual([
      { field: 'displayName', before: 'Synthetic Test Bank', after: 'Synthetic Test Bank plc' },
    ]);
  });

  it('rejects invalid data, duplicates and invalid lifecycle transitions', async () => {
    const admin = await signedIn('platform.admin@atlas.test');
    const invalid = await admin.api('POST', '/v1/tenants', {
      slug: 'Not A Slug',
      displayName: '',
      internalReference: 'lower',
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('VALIDATION_FAILED');
    expect(invalid.body.issues.map((issue: { path: string }) => issue.path).sort()).toEqual([
      'body.displayName',
      'body.internalReference',
      'body.slug',
    ]);

    const duplicate = await admin.api('POST', '/v1/tenants', {
      slug: 'northstar-bank',
      displayName: 'Copy',
      internalReference: 'COPY-1',
    });
    expect(duplicate.status).toBe(409);

    const onboarding = await admin.api('POST', '/v1/tenants', {
      slug: unique('transition'),
      displayName: 'Transition Test',
      internalReference: `TT-${Date.now().toString(36).toUpperCase()}`,
    });
    const bad = await admin.api('POST', `/v1/tenants/${onboarding.body.data.id}/status`, {
      status: 'suspended',
      reason: 'not yet active',
    });
    expect(bad.status).toBe(409);
    expect(
      (
        await admin.api('POST', `/v1/tenants/${onboarding.body.data.id}/status`, {
          status: 'active',
        })
      ).status,
    ).toBe(400);
  });

  it('offboards only after a grace period, and a pending offboarding can be cancelled (ADR-041)', async () => {
    const admin = await signedIn('platform.admin@atlas.test');
    const created = await admin.api('POST', '/v1/tenants', {
      slug: unique('offboard'),
      displayName: 'Offboarding Test',
      internalReference: `OB-${Date.now().toString(36).toUpperCase()}`,
    });
    const id = created.body.data.id as string;
    const status = (body: Record<string, unknown>) =>
      admin.api('POST', `/v1/tenants/${id}/status`, body);
    await status({ status: 'active', reason: 'Go live' });

    // Offboarding cannot be requested to take effect at once.
    expect((await status({ status: 'offboarded', reason: 'Immediately' })).status).toBe(400);

    const requested = await status({ status: 'offboarding', reason: 'Contract ended' });
    expect(requested.status).toBe(200);
    expect(requested.body.data.status).toBe('offboarding');
    expect(requested.body.data.pendingOffboarding.restoresTo).toBe('active');
    expect(Date.parse(requested.body.data.pendingOffboarding.effectiveAt)).toBeGreaterThan(
      Date.now(),
    );
    await auditFor(admin, id, 'issuer.offboarding-requested');

    // Cancelling restores exactly the previous status, nothing else.
    expect((await status({ status: 'suspended', reason: 'Wrong target' })).status).toBe(409);
    const cancelled = await status({ status: 'active', reason: 'Offboarded in error' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toMatchObject({ status: 'active', pendingOffboarding: null });
    await auditFor(admin, id, 'issuer.offboarding-cancelled');
  });

  it('assigns an issuer administrator who can then manage only that issuer', async () => {
    const admin = await signedIn('platform.admin@atlas.test');
    const superAdmin = await signedIn('super.admin@atlas.test');
    const created = await admin.api('POST', '/v1/tenants', {
      slug: unique('assign'),
      displayName: 'Assignment Test',
      internalReference: `AT-${Date.now().toString(36).toUpperCase()}`,
    });
    const id = created.body.data.id as string;
    const email = `${unique('new-admin')}@assignment.test`;

    // F-08: a Platform Administrator (also through take control) lacks some of the role's
    // permissions, so cannot hand out Issuer Administrator; the refusal is audited.
    const refused = await admin.api('POST', `/v1/tenants/${id}/users`, {
      email,
      displayName: 'New Administrator',
      roles: ['issuer-administrator'],
    });
    expect(refused.status).toBe(403);
    const [denied] = await auditFor(superAdmin, id, 'access.denied');
    expect(denied.metadata).toMatchObject({ reason: 'privilege-ceiling' });

    const invited = await superAdmin.api('POST', `/v1/tenants/${id}/users`, {
      email,
      displayName: 'New Administrator',
      roles: ['issuer-administrator'],
    });
    // Accepted, not carried out: the answer repeats the request and holds no id (D-15, ADR-043).
    expect(invited.status).toBe(202);
    expect(invited.body.data).toEqual({
      status: 'accepted',
      email,
      roles: ['issuer-administrator'],
    });

    const users = await admin.api('GET', `/v1/tenants/${id}/users`);
    expect(users.body.data).toEqual([
      expect.objectContaining({ email, status: 'invited', roles: ['issuer-administrator'] }),
    ]);
    const invitationId = users.body.data[0].id as string;

    const changed = await superAdmin.api('PUT', `/v1/tenants/${id}/users/${invitationId}/roles`, {
      roles: ['issuer-administrator', 'compliance-officer'],
    });
    expect(changed.body.data.roles).toEqual(['compliance-officer', 'issuer-administrator']);
    // Platform roles can never be assigned inside an issuer.
    const escalation = await superAdmin.api(
      'PUT',
      `/v1/tenants/${id}/users/${invitationId}/roles`,
      {
        roles: ['platform-super-admin'],
      },
    );
    expect(escalation.status).toBe(400);

    const [record] = await auditFor(admin, id, 'user.tenant-roles.changed');
    expect(record.changes[0]).toMatchObject({ field: 'roles' });
    await auditFor(admin, id, 'user.invited');

    // Only invited so far, so this is not yet a protected administrator (F-08).
    const removed = await superAdmin.api('DELETE', `/v1/tenants/${id}/users/${invitationId}`);
    expect(removed.status).toBe(204);
  });

  it('never lets anyone remove, demote or disable an issuer’s last active administrator (F-08)', async () => {
    // admin@meridian.test is Meridian's only active Issuer Administrator in the seed.
    const issuerAdmin = await signedIn('admin@meridian.test');
    const { body } = await issuerAdmin.session();
    const tenantId = body.data.principal.tenants[0].tenantId as string;
    const target = body.data.principal.userId as string;
    const superAdmin = await signedIn('super.admin@atlas.test');
    // Precondition, checked before acting so seed data is never changed: exactly one active
    // Issuer Administrator, and it is admin@meridian.test.
    const members = await superAdmin.api('GET', `/v1/tenants/${tenantId}/users`);
    const activeAdmins = members.body.data.filter(
      (u: { status: string; roles: string[] }) =>
        u.status === 'active' && u.roles.includes('issuer-administrator'),
    );
    expect(activeAdmins.map((u: { id: string }) => u.id)).toEqual([target]);
    const since = new Date().toISOString();

    const demoted = await superAdmin.api('PUT', `/v1/tenants/${tenantId}/users/${target}/roles`, {
      roles: ['fraud-analyst'],
    });
    expect(demoted.status).toBe(409);
    expect((await superAdmin.api('DELETE', `/v1/tenants/${tenantId}/users/${target}`)).status).toBe(
      409,
    );
    const disabled = await superAdmin.api('POST', `/v1/identity/users/${target}/status`, {
      status: 'disabled',
      reason: 'system test: last administrator',
    });
    expect(disabled.status).toBe(409);
    const refusals = async () =>
      (await auditFor(superAdmin, tenantId, 'access.denied')).filter(
        (r: { occurredAt: string; metadata: { reason?: string } | null }) =>
          r.occurredAt >= since && r.metadata?.reason === 'last-issuer-administrator',
      );
    for (let attempt = 0; attempt < 40 && (await refusals()).length < 3; attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await refusals()).toHaveLength(3);
    expect((await issuerAdmin.session()).status).toBe(200);
  });

  it('lets an issuer administrator invite users only with issuer roles, and not change their own roles', async () => {
    const issuerAdmin = await signedIn('admin@meridian.test');
    const { body } = await issuerAdmin.session();
    const tenantId = body.data.principal.tenants[0].tenantId as string;
    const self = body.data.principal.userId as string;
    expect(
      (
        await issuerAdmin.api('PUT', `/v1/tenants/${tenantId}/users/${self}/roles`, {
          roles: ['reporting-user'],
        })
      ).status,
    ).toBe(409);
    const escalate = await issuerAdmin.api('POST', `/v1/tenants/${tenantId}/users`, {
      email: `${unique('x')}@meridian.test`,
      displayName: 'X',
      roles: ['platform-administrator'],
    });
    expect(escalate.status).toBe(400);
  });
});
