import type { Logger } from '@atlas/observability';
import pg from 'pg';
import { bindPlatformPool, bindTenantContext } from '../data/scope.js';

/**
 * PostgreSQL connector.
 *
 * Each service connects with its own application_name and (in controlled environments) its own
 * database role whose privileges are limited to the schema that service owns. The pool is lazy:
 * no connection is made until first use, so startup never blocks on the database.
 */
export interface PostgresConnector {
  /** The ordinary login: tenant-scoped work (inScope). */
  readonly pool: pg.Pool;
  check(): Promise<void>;
  close(): Promise<void>;
}

/**
 * With `platformUrl`, a second pool on the service's platform login (D-9, ADR-042) is bound to the
 * ordinary pool; `inPlatformScope(pool, …)` uses it. It is never exposed for direct queries.
 */
export function createPostgresConnector(options: {
  url: string;
  platformUrl?: string;
  applicationName: string;
  logger: Logger;
  maxConnections?: number;
  /** Schema owning the service's row-level-security context function (see data/scope.ts). */
  tenantContextSchema?: string;
}): PostgresConnector {
  const open = (url: string, applicationName: string, max: number) => {
    const created = new pg.Pool({
      connectionString: url,
      application_name: applicationName,
      max,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 10_000,
    });
    // Idle-client errors (e.g. database restart) must not crash the process.
    created.on('error', (error) => options.logger.warn({ error }, 'PostgreSQL idle client error'));
    return created;
  };
  const pool = open(options.url, options.applicationName, options.maxConnections ?? 10);
  if (options.tenantContextSchema) bindTenantContext(pool, options.tenantContextSchema);
  let platform: pg.Pool | undefined;
  if (options.platformUrl) {
    if (!options.tenantContextSchema) {
      throw new Error('A platform database login needs the service schema (tenantContextSchema)');
    }
    // application_name is at most 63 bytes; the suffix marks platform connections in pg_stat_activity.
    platform = open(options.platformUrl, `${options.applicationName.slice(0, 50)}#platform`, 5);
    bindPlatformPool(pool, platform);
  }

  return {
    pool,
    async check() {
      await pool.query('SELECT 1');
      if (platform) await platform.query('SELECT 1');
    },
    async close() {
      await Promise.all([pool.end(), platform?.end()]);
    },
  };
}
