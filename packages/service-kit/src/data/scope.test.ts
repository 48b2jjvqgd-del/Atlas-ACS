import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  bindPlatformPool,
  bindTenantContext,
  inAuthorisedScope,
  inPlatformScope,
  inScope,
  platformPoolFor,
} from './scope.js';

describe('inScope', () => {
  it('fails closed for a pool without a tenant-context schema, before connecting', async () => {
    const pool = new pg.Pool({ connectionString: 'postgres://x:y@127.0.0.1:1/x' });
    await expect(
      inScope(
        pool,
        { kind: 'tenant', tenantIds: ['00000000-0000-4000-8000-000000000001'] },
        async () => 1,
      ),
    ).rejects.toThrow(/no tenant-context schema/);
    await pool.end();
  });

  it('refuses platform-wide scope outright (D-9), before connecting', async () => {
    const pool = bindTenantContext(
      new pg.Pool({ connectionString: 'postgres://x:y@127.0.0.1:1/x' }),
      'issuer',
    );
    await expect(inScope(pool, { kind: 'all' }, async () => 1)).rejects.toThrow(
      /tenant scope only/,
    );
    await pool.end();
  });
});

describe('platform-wide scope (D-9)', () => {
  const declaration = { reason: 'outbox.relay', correlationId: 'c-1' } as const;

  it('needs a separately bound platform pool, and fails closed without one', async () => {
    const pool = bindTenantContext(
      new pg.Pool({ connectionString: 'postgres://x:y@127.0.0.1:1/x' }),
      'issuer',
    );
    expect(() => platformPoolFor(pool)).toThrow(/PLATFORM_DATABASE_URL/);
    await expect(inPlatformScope(pool, declaration, async () => 1)).rejects.toThrow(
      /PLATFORM_DATABASE_URL/,
    );
    await expect(
      inAuthorisedScope(pool, { kind: 'all' }, declaration, async () => 1),
    ).rejects.toThrow(/PLATFORM_DATABASE_URL/);
    expect(() => bindPlatformPool(pool, pool)).toThrow(/must be separate/);
    await pool.end();
  });

  it('refuses a reason that is not catalogued, before connecting', async () => {
    const pool = bindTenantContext(
      new pg.Pool({ connectionString: 'postgres://x:y@127.0.0.1:1/x' }),
      'issuer',
    );
    const platform = new pg.Pool({ connectionString: 'postgres://x:y@127.0.0.1:1/x' });
    bindPlatformPool(pool, platform);
    await expect(
      inPlatformScope(pool, { reason: 'made.up' as never, correlationId: 'c' }, async () => 1),
    ).rejects.toThrow(/Uncatalogued platform-scope reason/);
    await Promise.all([pool.end(), platform.end()]);
  });

  it('accepts only plain schema identifiers', () => {
    const pool = new pg.Pool();
    expect(() => bindTenantContext(pool, 'issuer; DROP TABLE x')).toThrow(/Invalid schema/);
    expect(bindTenantContext(pool, 'issuer')).toBe(pool);
    void pool.end();
  });
});
