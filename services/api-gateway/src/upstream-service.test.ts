import { describe, expect, it } from 'vitest';
import { upstreamFor } from './upstream-service.js';

const T = '1a2b0000-0000-4000-8000-000000000001';
const issuerUser = () => false;
const platformUser = () => true;

describe('which process answers', () => {
  it.each([
    ['GET', `/v1/tenants/${T}/users`, 'identity-service'],
    ['DELETE', `/v1/tenants/${T}/users/${T}`, 'identity-service'],
    ['GET', `/v1/tenants/${T}/audit/events`, 'audit-service'],
    ['GET', `/v1/tenants/${T}`, 'issuer-service'],
    ['POST', '/v1/tenants', 'issuer-service'],
    ['GET', '/v1/identity/me', 'identity-service'],
    ['GET', '/v1/identity/permissions', 'identity-service'],
    ['GET', '/v1/identity/roles', 'identity-service'],
    ['POST', '/v1/identity/roles', 'identity-platform-service'],
    ['PUT', '/v1/identity/roles/custom', 'identity-platform-service'],
    ['GET', '/v1/identity/platform-users', 'identity-platform-service'],
    ['PUT', `/v1/identity/platform-users/${T}/roles`, 'identity-platform-service'],
    ['POST', `/v1/identity/users/${T}/status`, 'identity-platform-service'],
    ['GET', '/v1/dead-letters', 'custody-service'],
    ['POST', '/v1/dead-letters/replays', 'custody-service'],
    ['GET', '/v1/audit/events', 'audit-platform-service'],
    ['GET', `/v1/audit/chains/${T}/verify`, 'audit-service'],
    ['GET', '/v1/audit/chains/platform/verify', 'audit-platform-service'],
  ])('%s %s → %s, whoever asks', async (method, path, service) => {
    expect(await upstreamFor(method, path, issuerUser)).toBe(service);
    expect(await upstreamFor(method, path, platformUser)).toBe(service);
  });

  it('sends the issuer listing and single audit records by what the caller holds', async () => {
    const record = `/v1/audit/events/${T}`;
    expect(await upstreamFor('GET', '/v1/tenants', issuerUser)).toBe('issuer-service');
    expect(await upstreamFor('GET', '/v1/tenants', platformUser)).toBe('issuer-platform-service');
    expect(await upstreamFor('GET', record, issuerUser)).toBe('audit-service');
    expect(await upstreamFor('GET', record, platformUser)).toBe('audit-platform-service');
  });

  it('knows no other path', async () => {
    for (const path of ['/v1/internal/principals/x', '/v1/other', '/v1/identity', '/v1/audit'])
      expect(await upstreamFor('GET', path, platformUser), path).toBeUndefined();
  });
});
