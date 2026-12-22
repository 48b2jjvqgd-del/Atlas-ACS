import { describe, expect, it } from 'vitest';
import { approvalModeAction } from './approval-mode.js';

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
