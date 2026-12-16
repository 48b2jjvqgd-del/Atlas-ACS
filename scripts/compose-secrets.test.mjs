import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Which containers are given a platform database login (D-9, ADR-042). A credential that reaches a
 * container is available to whoever controls the process in it, so this is the boundary itself.
 */
const compose = readFileSync(join(import.meta.dirname, '..', 'compose.yaml'), 'utf8');
const services = Object.fromEntries(
  [
    ...compose
      .slice(compose.indexOf('\nservices:'), compose.indexOf('\nvolumes:'))
      .matchAll(/^ {2}([a-z][a-z-]*):\n((?: {4}.*\n|\n| {2}#.*\n)*)/gm),
  ].map((match) => [match[1], match[2].replace(/#.*$/gm, '')]),
);

describe('credentials given to containers', () => {
  it('finds the services', () => {
    expect(Object.keys(services).length).toBeGreaterThan(20);
    expect(services['issuer-service']).toContain('DB_PASSWORD_ISSUER_SERVICE');
  });

  it('gives each platform database login to one process, and to the migration job', () => {
    const holders = Object.entries(services)
      .filter(([, text]) => /DB_PASSWORD_[A-Z_]+_PLATFORM\b/.test(text))
      .map(([name]) => name);
    expect(holders.sort()).toEqual([
      'audit-service',
      'identity-service',
      'issuer-platform-service',
      'migrate',
    ]);
  });

  it('gives issuer-service its ordinary database login only, and no broker or cache credential', () => {
    const text = services['issuer-service'];
    expect(text).not.toMatch(/PLATFORM/);
    expect([...text.matchAll(/DB_PASSWORD_[A-Z_]+/g)].map((m) => m[0])).toEqual([
      'DB_PASSWORD_ISSUER_SERVICE',
    ]);
    // Both would otherwise come from the settings every service shares.
    expect(text).toMatch(/RABBITMQ_URL: ''/);
    expect(text).toMatch(/VALKEY_URL: ''/);
  });

  it('gives the privileged issuer process no ordinary login and no cache credential', () => {
    expect(services['issuer-platform-service']).toMatch(/VALKEY_URL: ''/);
    expect(services['issuer-platform-service']).not.toMatch(/^\s+DATABASE_URL:/m);
  });
});
