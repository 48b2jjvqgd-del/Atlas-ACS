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

/**
 * Approver authentication policy for privileged dead-letter requests (ADR-039 slice B, D-6, AM-14).
 *
 *   - development, test, simulation (explicit ATLAS_ENV only): a second factor of any kind and a
 *     **test value** of 300 s. This is configuration for testing, not a policy.
 *   - staging, production: a hardware key (`hwk`) is required, and the freshness limit is the value the
 *     owner decided, supplied as ATLAS_APPROVAL_FRESHNESS_SECONDS. Until it is supplied the value is
 *     null and the database refuses every approval (fail closed; owner decision B-1).
 *   - ATLAS_ENV unset: nothing changes.
 */
export const NON_PRODUCTION_FRESHNESS_TEST_SECONDS = 300;

export interface ApprovalPolicy {
  requireHwk: boolean;
  freshnessSeconds: number | null;
}

export function approvalPolicyFor(
  environment: AtlasEnvironment,
  explicit: boolean,
  ownerFreshness: string | undefined,
): ApprovalPolicy | null {
  if (!explicit) return null;
  if (syntheticDataEnvironments.includes(environment)) {
    return { requireHwk: false, freshnessSeconds: NON_PRODUCTION_FRESHNESS_TEST_SECONDS };
  }
  if (ownerFreshness === undefined || ownerFreshness === '') {
    return { requireHwk: true, freshnessSeconds: null };
  }
  const seconds = Number(ownerFreshness);
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86_400) {
    throw new Error(
      'ATLAS_APPROVAL_FRESHNESS_SECONDS must be a whole number of seconds from 30 to 86400',
    );
  }
  return { requireHwk: true, freshnessSeconds: seconds };
}

export async function recordApprovalPolicy(options: {
  databaseUrl: string;
  environment: AtlasEnvironment;
  explicit: boolean;
  ownerFreshness: string | undefined;
}): Promise<string> {
  const policy = approvalPolicyFor(options.environment, options.explicit, options.ownerFreshness);
  if (!policy) return 'unchanged';
  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    const present = await client.query("SELECT to_regclass('ops.approval_policy') AS t");
    if (!present.rows[0]?.t) return 'not-applicable';
    const testValue = syntheticDataEnvironments.includes(options.environment);
    await client.query(
      `INSERT INTO ops.approval_policy (singleton, require_hwk, freshness_seconds, environment, recorded_by)
       VALUES (true, $1, $2, $3, $4)
       ON CONFLICT (singleton) DO UPDATE
         SET require_hwk = EXCLUDED.require_hwk, freshness_seconds = EXCLUDED.freshness_seconds,
             environment = EXCLUDED.environment, recorded_by = EXCLUDED.recorded_by, recorded_at = now()`,
      [
        policy.requireHwk,
        policy.freshnessSeconds,
        options.environment,
        testValue
          ? `migrate (ATLAS_ENV=${options.environment}; non-production test value, not a policy)`
          : `migrate (ATLAS_ENV=${options.environment}; owner freshness ${policy.freshnessSeconds ?? 'not decided'})`,
      ],
    );
    return policy.freshnessSeconds === null
      ? 'hardware key required; freshness not decided, approvals refused'
      : `${policy.requireHwk ? 'hardware key' : 'any second factor'}, sign-in within ${policy.freshnessSeconds}s${testValue ? ' (test value)' : ''}`;
  } finally {
    await client.end();
  }
}
