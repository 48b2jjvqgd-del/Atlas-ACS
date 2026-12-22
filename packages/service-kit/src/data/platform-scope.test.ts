import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { serviceCatalog } from '@atlas/contracts';
import { describe, expect, it } from 'vitest';
import { platformReasons } from './scope.js';

/**
 * F-02 (G-5, T-ISO-06; D-9): platform-wide (cross-tenant) database scope is a privileged
 * capability. Every place that can declare it, and every reason it can be declared for, is listed
 * in four places that this test keeps identical:
 *
 *   1. `declared` below: each source file, how often it names the privileged API, and the reason
 *      literals it passes;
 *   2. `platformReasons` in scope.ts, which types the reason (PlatformReason);
 *   3. each schema's `platform_access_reason` catalogue, seeded by migration (the database refuses
 *      any other reason);
 *   4. the privileged-access register in docs/security/SECURITY_MODEL.md: ID, reason, schemas,
 *      routine flag and call sites.
 *
 * A new entry in one of them alone fails the test, so a privileged path cannot be added without
 * the register (the documented review) changing too. Counts include imports and doc comments.
 */
const declared: Record<
  string,
  { tokens: Partial<Record<Token, number>>; reasons: string[]; register: string[]; why: string }
> = {
  'packages/service-kit/src/data/scope.ts': {
    tokens: {
      inPlatformScope: 6,
      inAuthorisedScope: 1,
      declarePlatformContext: 2,
      platformPoolFor: 2,
      beginPlatform: 3,
    },
    reasons: [],
    register: [],
    why: 'definition of the platform-scope API (refuses kind "all" in inScope)',
  },
  'packages/service-kit/src/connectors/postgres.ts': {
    tokens: { inPlatformScope: 1 },
    reasons: [],
    register: [],
    why: 'doc comment: the platform pool is opened from PLATFORM_DATABASE_URL and only bound',
  },
  'packages/service-kit/src/auth/access.ts': {
    tokens: { kindAll: 2 },
    reasons: [],
    register: [],
    why: 'scopeFor(): platform-wide scope only for a permission held platform-wide (access policy)',
  },
  'packages/service-kit/src/data/outbox.ts': {
    tokens: { declarePlatformContext: 2, platformPoolFor: 3 },
    reasons: ['outbox.relay'],
    register: ['P1'],
    why: 'outbox relay: claim, mark, set aside, retention clean-up, pending()/setAside() counts',
  },
  'packages/service-kit/src/audit.ts': {
    tokens: { inPlatformScope: 2 },
    reasons: ['denial.platform-chain'],
    register: ['P2'],
    why: 'recordDetached: access-denied events that belong to no tenant (platform chain)',
  },
  // audit-service, identity-service and issuer-service are absent: the processes that answer issuer
  // requests hold no platform login (D-9, ADR-042).
  'services/audit-platform-service/src/service.ts': {
    tokens: { inPlatformScope: 5 },
    reasons: ['audit.append', 'audit.platform-read'],
    register: ['P3a', 'P3b'],
    why: 'audit consumer appends every chain; platform audit reads and verification',
  },
  'services/identity-platform-service/src/service.ts': {
    tokens: { inPlatformScope: 10 },
    reasons: ['identity.account-status', 'identity.platform-administration', 'principal.resolve'],
    register: ['P4a', 'P4b', 'P4c'],
    why: 'principal resolution, platform user/role administration, account status',
  },
  'services/identity-platform-service/src/idp-events.ts': {
    tokens: { inPlatformScope: 2 },
    reasons: ['idp.event-sync'],
    register: ['P5'],
    why: 'IdP event sync maps events to any user',
  },
  'services/identity-platform-service/src/invitation-worker.ts': {
    tokens: { inPlatformScope: 2 },
    reasons: ['invitation.due-scan'],
    register: ['P8'],
    why: 'invitation worker finds due invitation ids; each runs in its issuer’s scope (ADR-043)',
  },
  'services/issuer-platform-service/src/service.ts': {
    tokens: { inPlatformScope: 3 },
    reasons: ['issuer.platform-read', 'offboarding.due-scan'],
    register: ['P6', 'P7'],
    why: 'offboarding due-scan (ids only, ADR-041); platform issuer listing',
  },
  'services/custody-service/src/ingest.ts': {
    tokens: { inPlatformScope: 2 },
    reasons: ['dead-letter.ingest'],
    register: ['P9'],
    why: 'takes dead letters of any issuer into custody (ADR-039)',
  },
  'services/custody-service/src/service.ts': {
    tokens: { inPlatformScope: 3 },
    reasons: ['dead-letter.platform-read'],
    register: ['P10'],
    why: 'counts per owner, and the list of dead letters of no issuer; an issuer’s use inScope',
  },
  'services/custody-service/src/replay.ts': {
    tokens: { inPlatformScope: 2 },
    reasons: ['dead-letter.platform-replay'],
    register: ['P11'],
    why: 'replay of dead letters of no issuer; an issuer’s are replayed in its own scope',
  },
  'services/custody-service/src/requests.ts': {
    tokens: { inPlatformScope: 3 },
    reasons: ['dead-letter.platform-request', 'dead-letter.request-sweep', 'dead-letter.retention'],
    register: ['P12', 'P13', 'P14'],
    why: 'slice B: expiry sweep ids, retention, and requests on dead letters that belong to no issuer',
  },
  'database/src/roles.ts': {
    tokens: { beginPlatform: 3 },
    reasons: [],
    register: [],
    why: 'grants EXECUTE on begin_platform_context to the platform logins only',
  },
};

type Token =
  | 'inPlatformScope'
  | 'inAuthorisedScope'
  | 'declarePlatformContext'
  | 'platformPoolFor'
  | 'beginPlatform'
  | 'kindAll'
  | 'beginAll';
const patterns: Record<Token, RegExp> = {
  inPlatformScope: /\binPlatformScope\b/g,
  inAuthorisedScope: /\binAuthorisedScope\b/g,
  declarePlatformContext: /\bdeclarePlatformContext\b/g,
  platformPoolFor: /\bplatformPoolFor\b/g,
  beginPlatform: /\bbegin_platform_context\b/g,
  kindAll: /kind:\s*'all'/g,
  // The context function refuses 'all' since D-9; naming it anywhere is a defect.
  beginAll: /begin_tenant_context\(\s*'all'/g,
};
const reasonLiteral =
  /(?:reason\s*[:=]\s*|platform\(request,\s*|reason: PlatformReason = )'([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+)'/g;

const root = join(import.meta.dirname, '..', '..', '..', '..');
const sourceRoots = ['packages', 'services', 'apps', 'database/src', 'scripts'];

function sources(directory: string): string[] {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory())
      return ['node_modules', 'dist', 'coverage'].includes(entry.name) ? [] : sources(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : [];
  });
}

/** Reasons each schema's migrations seed, with their routine flag. */
function seededReasons(): Map<string, Map<string, boolean>> {
  const seeded = new Map<string, Map<string, boolean>>();
  const migrations = join(root, 'database', 'migrations');
  for (const schema of readdirSync(migrations)) {
    const reasons = new Map<string, boolean>();
    for (const file of readdirSync(join(migrations, schema)).filter((f) => f.endsWith('.sql'))) {
      const up = readFileSync(join(migrations, schema, file), 'utf8').split(
        '-- Down Migration',
      )[0]!;
      for (const insert of up.matchAll(
        /INSERT INTO \w+\.platform_access_reason[^;]*?VALUES([\s\S]*?);\n/g,
      ))
        for (const row of insert[1]!.matchAll(/\(\s*'([^']+)',\s*(true|false),/g))
          reasons.set(row[1]!, row[2] === 'true');
    }
    seeded.set(schema, reasons);
  }
  return seeded;
}

interface RegisterRow {
  id: string;
  reason: string;
  schemas: string[];
  routine: boolean;
  sites: string[];
}

/** Rows of the privileged-access register (the table under its heading in SECURITY_MODEL.md). */
function register(): RegisterRow[] {
  const text = readFileSync(join(root, 'docs', 'security', 'SECURITY_MODEL.md'), 'utf8');
  const section = text.split('### Privileged-access register (D-9)')[1]?.split(/\n#{2,3} /)[0];
  if (!section) throw new Error('SECURITY_MODEL.md has no "Privileged-access register (D-9)"');
  return section
    .split('\n')
    .filter((line) => /^\|\s*P\d+[a-z]?\s*\|/.test(line))
    .map((line) => {
      const cells = line.split('|').map((cell) => cell.trim());
      return {
        id: cells[1]!,
        reason: cells[2]!.replace(/`/g, ''),
        schemas: cells[3]!.split(',').map((s) => s.trim()),
        routine: cells[4] === 'yes',
        sites: [...cells[5]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!),
      };
    });
}

describe('declared platform-wide (cross-tenant) scope', () => {
  const found = new Map<string, { tokens: Partial<Record<Token, number>>; reasons: string[] }>();
  for (const file of sourceRoots.flatMap((dir) => sources(join(root, dir)))) {
    const text = readFileSync(file, 'utf8');
    const tokens: Partial<Record<Token, number>> = {};
    for (const [token, pattern] of Object.entries(patterns) as [Token, RegExp][]) {
      const n = text.match(pattern)?.length ?? 0;
      if (n > 0) tokens[token] = n;
    }
    if (Object.keys(tokens).length > 0)
      found.set(relative(root, file), {
        tokens,
        reasons: [...new Set([...text.matchAll(reasonLiteral)].map((m) => m[1]!))].sort(),
      });
  }
  const rows = register();
  const seeded = seededReasons();

  it('is used only where declared, as often as declared, for the declared reasons', () => {
    const actual = Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)));
    const expected = Object.fromEntries(
      Object.entries(declared)
        .map(([file, { tokens, reasons }]) => [file, { tokens, reasons }] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    expect(actual).toEqual(expected);
  });

  it('gives every declared site a reason', () => {
    for (const [file, { why }] of Object.entries(declared))
      expect(why.length, file).toBeGreaterThan(15);
  });

  it('uses every catalogued reason somewhere, and no other', () => {
    const used = [...new Set(Object.values(declared).flatMap(({ reasons }) => reasons))].sort();
    expect(used).toEqual([...platformReasons].sort());
  });

  it('documents every reason in the privileged-access register, once, with its call sites', () => {
    expect(rows.map((row) => row.reason).sort()).toEqual([...platformReasons].sort());
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    for (const [file, entry] of Object.entries(declared)) {
      for (const id of entry.register) {
        const row = rows.find((r) => r.id === id);
        expect(row, `${file}: register entry ${id}`).toBeDefined();
        expect(row!.sites, `${id} lists ${file}`).toContain(file);
        expect(entry.reasons, `${file} uses ${row!.reason}`).toContain(row!.reason);
      }
    }
    for (const row of rows)
      for (const site of row.sites)
        expect(declared[site]?.register ?? [], `${row.id} call site ${site}`).toContain(row.id);
  });

  it('seeds each reason in exactly the schemas the register names, with the same routine flag', () => {
    for (const row of rows) {
      const schemas = [...seeded].filter(([, reasons]) => reasons.has(row.reason)).map(([s]) => s);
      expect(schemas.sort(), row.reason).toEqual([...row.schemas].sort());
      for (const schema of schemas)
        expect(seeded.get(schema)!.get(row.reason), `${schema}: ${row.reason} routine`).toBe(
          row.routine,
        );
    }
    // No schema seeds a reason the register does not know.
    for (const [schema, reasons] of seeded)
      for (const reason of reasons.keys())
        expect(platformReasons as readonly string[], `${schema}: ${reason}`).toContain(reason);
  });

  it('catalogues reasons only for schemas whose owner is entitled to platform scope', () => {
    const entitled = new Set<string | null>(
      Object.values(serviceCatalog)
        .filter((s) => s.dataStores.postgresPlatformScope)
        .map((s) => s.dataStores.postgresSchema),
    );
    for (const [schema, reasons] of seeded)
      if (!entitled.has(schema)) expect([...reasons.keys()], schema).toEqual([]);
  });
});
