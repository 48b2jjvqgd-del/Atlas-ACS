import { syntheticDataEnvironments, type AtlasEnvironment } from '@atlas/shared';
import pg from 'pg';

/**
 * Which approval modes a deployment permits for dead-letter replay (ADR-039).
 *
 * The approved design allows single-person replay only in non-production deployments whose
 * `ops.allowed_approval_mode` lists it, and the database refuses it otherwise
 * (ops.request_dead_letter_replay, SQLSTATE DL403). Two-person approval is slice B and does not
 * exist yet, so in a deployment that does not list single-person mode nobody can replay.
 *
 * Fail closed:
 *   - the table starts empty;
 *   - it is listed only when ATLAS_ENV is set **explicitly** to development, test or simulation (the
 *     default of 'development' used elsewhere when ATLAS_ENV is unset does not count);
 *   - it is removed on every run with ATLAS_ENV staging or production, so a database promoted from
 *     a test environment does not keep it;
 *   - with ATLAS_ENV unset nothing changes.
 * Runs as the migrator, the only role with any privilege on the table.
 */
export type ApprovalModeChange = 'listed' | 'delisted' | 'unchanged' | 'not-applicable';

export function approvalModeAction(
  environment: AtlasEnvironment,
  explicit: boolean,
): 'list' | 'delist' | 'none' {
  if (!explicit) return 'none';
  return syntheticDataEnvironments.includes(environment) ? 'list' : 'delist';
}

export async function recordApprovalMode(options: {
  databaseUrl: string;
  environment: AtlasEnvironment;
  explicit: boolean;
}): Promise<ApprovalModeChange> {
  const action = approvalModeAction(options.environment, options.explicit);
  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    const present = await client.query("SELECT to_regclass('ops.allowed_approval_mode') AS t");
    if (!present.rows[0]?.t) return 'not-applicable';
    if (action === 'list') {
      const result = await client.query(
        `INSERT INTO ops.allowed_approval_mode (mode, recorded_by) VALUES ('single-person', $1)
         ON CONFLICT (mode) DO NOTHING`,
        [`migrate (ATLAS_ENV=${options.environment})`],
      );
      return result.rowCount === 1 ? 'listed' : 'unchanged';
    }
    if (action === 'delist') {
      const result = await client.query('DELETE FROM ops.allowed_approval_mode');
      return (result.rowCount ?? 0) > 0 ? 'delisted' : 'unchanged';
    }
    return 'unchanged';
  } finally {
    await client.end();
  }
}
