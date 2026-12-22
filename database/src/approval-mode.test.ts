import { describe, expect, it } from 'vitest';
import { approvalModeAction, approvalPolicyFor } from './approval-mode.js';

describe('approval mode for dead-letter replay (ADR-039)', () => {
  it('lists single-person mode only when ATLAS_ENV explicitly names a non-production environment', () => {
    for (const environment of ['development', 'test', 'simulation'] as const) {
      expect(approvalModeAction(environment, true)).toBe('list');
      // The implicit default ("development" when ATLAS_ENV is unset) never lists it.
      expect(approvalModeAction(environment, false)).toBe('none');
    }
  });

  it('delists it in staging and production on every run', () => {
    expect(approvalModeAction('staging', true)).toBe('delist');
    expect(approvalModeAction('production', true)).toBe('delist');
  });
});

describe('approver authentication policy (ADR-039 slice B, D-6)', () => {
  it('records a labelled test value only where ATLAS_ENV explicitly names a non-production environment', () => {
    expect(approvalPolicyFor('test', true, undefined)).toEqual({
      requireHwk: false,
      freshnessSeconds: 300,
    });
    expect(approvalPolicyFor('test', false, '600')).toBeNull();
  });

  it('requires a hardware key in staging and production and refuses approvals until the owner decides', () => {
    expect(approvalPolicyFor('production', true, undefined)).toEqual({
      requireHwk: true,
      freshnessSeconds: null,
    });
    expect(approvalPolicyFor('staging', true, '900')).toEqual({
      requireHwk: true,
      freshnessSeconds: 900,
    });
    // The non-production test value never leaks into production.
    expect(approvalPolicyFor('production', true, '')).toEqual({
      requireHwk: true,
      freshnessSeconds: null,
    });
  });

  it('rejects a freshness value outside 30 s to 24 h', () => {
    expect(() => approvalPolicyFor('production', true, '5')).toThrow(/30 to 86400/);
    expect(() => approvalPolicyFor('production', true, '1.5')).toThrow(/30 to 86400/);
  });
});
