import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { migrate, runSeeds, serviceRoles } from '@atlas/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';

/**
 * F-02 migration verification on a clean, disposable database: migrate, seed, repeat (no-op),
 * roll back each F-02 / ADR-041 migration on its own and in sequence, roll each owner back
 * completely, re-apply, and compare the database catalogue — tables, columns, constraints,
 * indexes, RLS flags, policies, triggers, functions (owner, SECURITY DEFINER, search_path, ACL),
 * table grants and the platform-scope reason catalogues — with the state after the first migrate.
 */
let db: TestDatabase;
const schemas = serviceRoles().map((role) => role.schema);
const migrationsRoot = join(import.meta.dirname, '..', '..', 'database', 'migrations');
/** The migrations this remediation and ADR-041 add (or change), per owner, oldest first. */
const remediation = (schema: string) =>
  readdirSync(join(migrationsRoot, schema))
    .filter((file) => file.endsWith('.sql') && file >= '20261211')
    .sort();
const allMigrations = (schema: string) =>
  readdirSync(join(migrationsRoot, schema)).filter((file) => file.endsWith('.sql'));

async function snapshot(): Promise<Record<string, unknown[]>> {
  return withClient(db.adminUrl, async (client) => {
    const q = async (sql: string) => (await client.query(sql, [schemas])).rows;
    return {
      tables: await q(`
        SELECT n.nspname, c.relname, c.relkind, c.relpersistence, c.relrowsecurity,
               c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner, c.relacl::text AS acl
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'S')
         ORDER BY 1, 2`),
      columns: await q(`
        SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default,
               is_generated, generation_expression
          FROM information_schema.columns WHERE table_schema = ANY($1) ORDER BY 1, 2, 3`),
      constraints: await q(`
        SELECT n.nspname, c.conrelid::regclass::text AS rel, c.conname, pg_get_constraintdef(c.oid) AS def
          FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = ANY($1) ORDER BY 1, 2, 3`),
      indexes: await q(`SELECT schemaname, indexname, indexdef FROM pg_indexes
                         WHERE schemaname = ANY($1) ORDER BY 1, 2`),
      policies: await q(`
        SELECT schemaname, tablename, policyname, permissive, roles::text, cmd, qual, with_check
          FROM pg_policies WHERE schemaname = ANY($1) ORDER BY 1, 2, 3`),
      triggers: await q(`
        SELECT n.nspname, c.relname, t.tgname, pg_get_triggerdef(t.oid) AS def
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = ANY($1) AND NOT t.tgisinternal ORDER BY 1, 2, 3`),
      functions: await q(`
        SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args,
               p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl,
               md5(p.prosrc) AS body
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = ANY($1) ORDER BY 1, 2, 3`),
      schemaAcl: await q(
        `SELECT nspname, nspacl::text FROM pg_namespace WHERE nspname = ANY($1) ORDER BY 1`,
      ),
      reasons: (
        await Promise.all(
          schemas.map(
            async (schema) =>
              (
                await client.query(
                  `SELECT '${schema}' AS schema, reason, routine, description
                   FROM ${schema}.platform_access_reason ORDER BY reason`,
                )
              ).rows,
          ),
        )
      ).flat(),
    };
  });
}

const applied = async (schema: string) =>
  withClient(db.adminUrl, async (client) =>
    (
      await client.query<{ name: string }>(
        `SELECT name FROM ${schema}.pgmigrations ORDER BY run_on, id`,
      )
    ).rows.map((row) => row.name),
  );

let baseline: Record<string, unknown[]>;

beforeAll(async () => {
  db = await createTestDatabase('migverify');
  baseline = await snapshot();
}, 180_000);

afterAll(async () => {
  await db?.drop();
});

describe('F-02 migration verification', () => {
  it('migrates a clean database: every owner applied, the foundation present in every schema', async () => {
    for (const schema of schemas) {
      expect(await applied(schema), schema).toEqual(
        allMigrations(schema)
          .map((file) => file.replace(/\.sql$/, ''))
          .sort(),
      );
    }
    const functions = baseline.functions as { nspname: string; proname: string }[];
    for (const schema of schemas)
      for (const name of [
        'begin_tenant_context',
        'begin_platform_context',
        'tenant_context_all',
        'tenant_context_ids',
      ])
        expect(
          functions.some((f) => f.nspname === schema && f.proname === name),
          `${schema}.${name}`,
        ).toBe(true);
  });

  it('seeds synthetic data, twice, and re-running migrations is a no-op', async () => {
    await runSeeds({ databaseUrl: db.migratorUrl, environment: 'development' });
    await runSeeds({ databaseUrl: db.migratorUrl, environment: 'development' });
    const again = await migrate({ databaseUrl: db.migratorUrl, direction: 'up' });
    for (const schema of schemas) expect(again[schema], schema).toEqual([]);
    expect(await snapshot()).toEqual(baseline);
  });

  it('rolls back each remediation migration in turn, newest first, and re-applies to the same state', async () => {
    for (const schema of schemas) {
      const files = remediation(schema);
      for (let count = 1; count <= files.length; count += 1) {
        const down = await migrate({
          databaseUrl: db.migratorUrl,
          direction: 'down',
          owner: schema,
          count,
        });
        expect(
          down[schema]?.map((m) => m.name),
          `${schema} down ${count}`,
        ).toEqual(
          files
            .slice(-count)
            .reverse()
            .map((file) => file.replace(/\.sql$/, '')),
        );
        await migrate({ databaseUrl: db.migratorUrl, direction: 'up', owner: schema });
        expect(await snapshot(), `${schema} after down ${count} and up`).toEqual(baseline);
      }
    }
  }, 300_000);

  it('restores the pre-D-9 context function when only the D-9 migrations are rolled back', async () => {
    // Documented consequence (MIGRATION_STRATEGY): rolling back D-9 alone re-opens platform scope
    // to the ordinary login, so the application must be rolled back with it. The newer of the two
    // is the denial function that the split request process uses.
    await migrate({ databaseUrl: db.migratorUrl, direction: 'down', owner: 'issuer', count: 2 });
    const functions = await withClient(db.adminUrl, async (client) =>
      (
        await client.query<{ proname: string }>(
          `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'issuer' AND p.proname LIKE 'begin_%'`,
        )
      ).rows.map((row) => row.proname),
    );
    expect(functions).toEqual(['begin_tenant_context']);
    await migrate({ databaseUrl: db.migratorUrl, direction: 'up', owner: 'issuer' });
    expect(await snapshot()).toEqual(baseline);
  });

  it('rolls every owner back completely, leaving only its history table, and re-applies', async () => {
    for (const schema of schemas) {
      await migrate({
        databaseUrl: db.migratorUrl,
        direction: 'down',
        owner: schema,
        count: allMigrations(schema).length,
      });
      const left = await withClient(db.adminUrl, async (client) => ({
        tables: (
          await client.query<{ relname: string }>(
            `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v') ORDER BY 1`,
            [schema],
          )
        ).rows.map((row) => row.relname),
        functions: (
          await client.query(
            `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1`,
            [schema],
          )
        ).rowCount,
      }));
      expect(left, schema).toEqual({ tables: ['pgmigrations'], functions: 0 });
      expect(await applied(schema), schema).toEqual([]);
    }
    await migrate({ databaseUrl: db.migratorUrl, direction: 'up' });
    expect(await snapshot()).toEqual(baseline);
    await runSeeds({ databaseUrl: db.migratorUrl, environment: 'development' });
  }, 300_000);
});
