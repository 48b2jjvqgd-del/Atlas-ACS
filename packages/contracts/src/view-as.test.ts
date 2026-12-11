import { describe, expect, it } from 'vitest';
import {
  authorizer,
  canViewAs,
  formatViewAsHeader,
  narrowPrincipal,
  parseViewAsHeader,
  systemRoles,
  viewAsRoleKeys,
  type Principal,
} from './index.js';

const TENANT = '1a2b0000-0000-4000-8000-000000000002';
const OTHER = '1a2b0000-0000-4000-8000-000000000003';

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    userId: '7c000000-0000-4000-8000-000000000001',
    subject: 'subject',
    email: 'someone@atlas.test',
    displayName: 'Someone',
    status: 'active',
    platformPermissions: [],
    platformRoles: [],
    tenants: [],
    ...overrides,
  };
}

const superAdmin = principal({
  platformRoles: ['platform-super-admin'],
  platformPermissions: [...systemRoles['platform-super-admin'].permissions],
});
const techAdmin = principal({
  platformRoles: ['technical-administrator'],
  platformPermissions: [...systemRoles['technical-administrator'].permissions],
});

describe('view as issuer (ADR-040)', () => {
  it('offers only issuer (tenant) roles', () => {
    expect(viewAsRoleKeys.length).toBeGreaterThan(0);
    for (const key of viewAsRoleKeys) expect(systemRoles[key].scope).toBe('tenant');
  });

  it('is available only to active platform users who can read every issuer', () => {
    expect(canViewAs(superAdmin)).toBe(true);
    expect(canViewAs(techAdmin)).toBe(true);
    expect(canViewAs({ ...superAdmin, status: 'disabled' })).toBe(false);
    const issuerAdmin = principal({
      tenants: [
        { tenantId: TENANT, roles: ['issuer-administrator'], permissions: ['issuer.read'] },
      ],
    });
    expect(canViewAs(issuerAdmin)).toBe(false);
  });

  it('gives exactly the role within one issuer, and nothing platform-wide', () => {
    const narrowed = authorizer(
      narrowPrincipal(superAdmin, { tenantId: TENANT, role: 'fraud-analyst' }),
    );
    for (const permission of systemRoles['fraud-analyst'].permissions) {
      expect(narrowed.can(permission, TENANT)).toBe(true);
    }
    expect(narrowed.can('issuer.configuration.read', TENANT)).toBe(false);
    expect(narrowed.can('issuer.read', OTHER)).toBe(false);
    expect(narrowed.can('issuer.create')).toBe(false);
    expect(narrowed.isPlatformUser).toBe(false);
    expect(narrowed.tenantIds('issuer.read')).toEqual([TENANT]);
  });

  it('never grants a permission the user does not already hold', () => {
    // The technical administrator cannot change configuration or read authentication activity.
    const narrowed = authorizer(
      narrowPrincipal(techAdmin, { tenantId: TENANT, role: 'issuer-administrator' }),
    );
    expect(narrowed.can('issuer.read', TENANT)).toBe(true);
    expect(narrowed.can('issuer.configuration.manage', TENANT)).toBe(false);
    expect(narrowed.can('authentication.read', TENANT)).toBe(false);
  });

  it('round-trips the header and rejects anything else', () => {
    const value = formatViewAsHeader({ tenantId: TENANT, role: 'customer-support' });
    expect(parseViewAsHeader(value)).toEqual({ tenantId: TENANT, role: 'customer-support' });
    for (const bad of [
      '',
      TENANT,
      `${TENANT};platform-super-admin`,
      `${TENANT};customer-support;x`,
      `nope;customer-support`,
    ]) {
      expect(parseViewAsHeader(bad), bad).toBeNull();
    }
  });
});
