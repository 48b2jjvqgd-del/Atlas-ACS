import { describe, expect, it } from 'vitest';
import { compare, evaluate } from './check-pnpm-install.mjs';

const good = {
  version: '12.16.1',
  virtualStoreType: 'project',
  store: { exists: true, directory: true, link: false },
};

describe('check-pnpm-install', () => {
  it('accepts the pinned pnpm with a per-project virtual store', () => {
    expect(evaluate(good)).toEqual([]);
  });

  it('refuses every pnpm 12 version before the GHSA-jg5c-8mvg-5wph fix, and accepts the fix', () => {
    for (const version of ['12.0.0', '12.3.4', '12.9.99']) {
      expect(evaluate({ ...good, version })).toEqual([
        `pnpm ${version} is affected by GHSA-jg5c-8mvg-5wph (12.0.0 up to 12.10.0)`,
      ]);
    }
    for (const version of ['11.28.10', '12.10.0', '12.17.0', '13.0.0']) {
      expect(evaluate({ ...good, version })).toEqual([]);
    }
  });

  it('fails closed on a version it cannot read', () => {
    for (const version of [undefined, '', '12.16', '12.16.1-rc.1', 'v12.16.1']) {
      expect(evaluate({ ...good, version })).toHaveLength(1);
    }
  });

  it('refuses the global virtual store, however it was selected', () => {
    for (const virtualStoreType of ['global', 'undefined', undefined]) {
      expect(evaluate({ ...good, virtualStoreType })).toHaveLength(1);
    }
  });

  it('refuses a missing, linked or non-directory node_modules/.pnpm', () => {
    expect(evaluate({ ...good, store: { exists: false, directory: false, link: false } })).toEqual([
      'node_modules/.pnpm does not exist',
    ]);
    expect(evaluate({ ...good, store: { exists: true, directory: false, link: true } })).toEqual([
      'node_modules/.pnpm is not a real directory',
    ]);
    expect(
      evaluate({ ...good, store: { exists: true, directory: false, link: false } }),
    ).toHaveLength(1);
  });

  it('compares versions numerically', () => {
    expect(compare('12.9.0', '12.10.0')).toBe(-1);
    expect(compare('12.10.0', '12.10.0')).toBe(0);
    expect(compare('12.17.0', '12.10.0')).toBe(1);
  });
});
