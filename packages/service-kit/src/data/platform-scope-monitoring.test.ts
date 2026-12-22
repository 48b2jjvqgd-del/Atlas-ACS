import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  declarePlatformContext,
  observePlatformScope,
  platformReasons,
  routinePlatformReasons,
} from './scope.js';

/** ADR-042 monitoring: platform-wide declarations become observable, routine ones distinguished. */
const migrations = join(import.meta.dirname, '..', '..', '..', '..', 'database', 'migrations');
const catalogued = new Map<string, boolean>();
for (const schema of readdirSync(migrations))
  for (const file of readdirSync(join(migrations, schema)).filter((f) => f.endsWith('.sql'))) {
    const up = readFileSync(join(migrations, schema, file), 'utf8').split('-- Down Migration')[0]!;
    for (const [, reason, routine] of up.matchAll(/\('([a-z][a-z.-]+)',\s*(true|false)\s*,/g))
      catalogued.set(reason!, routine === 'true');
  }

afterEach(() => observePlatformScope(undefined));

describe('platform-scope monitoring (ADR-042)', () => {
  it('treats as routine exactly the reasons the database catalogues as routine', () => {
    for (const reason of platformReasons) {
      expect(catalogued.has(reason), `${reason} is catalogued`).toBe(true);
      expect(routinePlatformReasons.has(reason), reason).toBe(catalogued.get(reason));
    }
  });

  it('reports a declaration only after the database accepted it, and never breaks it', async () => {
    const seen: string[] = [];
    observePlatformScope(({ reason, schema }) => seen.push(`${schema}:${reason}`));
    const accepting = { query: async () => ({ rows: [] }) };
    const declaration = { reason: 'issuer.platform-read' as const, correlationId: 'c', actor: 'u' };
    await declarePlatformContext(accepting as never, 'issuer', declaration);
    expect(seen).toEqual(['issuer:issuer.platform-read']);

    const refusing = { query: async () => Promise.reject(new Error('permission denied')) };
    await expect(
      declarePlatformContext(refusing as never, 'issuer', declaration),
    ).rejects.toThrow();
    expect(seen).toHaveLength(1);

    observePlatformScope(() => {
      throw new Error('observer failure');
    });
    await expect(
      declarePlatformContext(accepting as never, 'issuer', declaration),
    ).resolves.toBeUndefined();
  });
});
