import * as repo from '@atlas/identity-service/repository';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, withClient, type TestDatabase } from './database.js';

/**
 * The identity-provider event cursor (failed sign-ins into the audit trail) with several
 * identity-platform-service replicas: one ingests at a time, and the cursor never moves backwards.
 */
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase('idpcursor');
}, 120_000);
afterAll(async () => db?.drop());

const begin = async (client: pg.Client) => {
  await client.query('BEGIN');
  await client.query("SELECT identity.begin_platform_context('idp.event-sync', 'it', 'it', NULL)");
};

describe('identity-provider event cursor', () => {
  it('lets one replica at a time take it; the other skips its cycle', async () => {
    // The first cycle ever creates it.
    await withClient(db.platformRoleUrl('identity-service'), async (client) => {
      await begin(client);
      expect(await repo.lockEventCursor(client)).toBe(0);
      await client.query('COMMIT');
    });
    await withClient(db.platformRoleUrl('identity-service'), async (first) => {
      await withClient(db.platformRoleUrl('identity-service'), async (second) => {
        await begin(first);
        await begin(second);
        expect(await repo.lockEventCursor(first)).toBe(0);
        expect(await repo.lockEventCursor(second)).toBeNull();
        await repo.writeEventCursor(first, 1_000);
        await first.query('COMMIT');
        expect(await repo.lockEventCursor(second)).toBe(1_000);
        await second.query('ROLLBACK');
      });
    });
  });

  it('never moves backwards', async () => {
    await withClient(db.platformRoleUrl('identity-service'), async (client) => {
      await begin(client);
      await repo.writeEventCursor(client, 5_000);
      await repo.writeEventCursor(client, 2_000);
      expect(await repo.lockEventCursor(client)).toBe(5_000);
      await client.query('COMMIT');
    });
  });
});
