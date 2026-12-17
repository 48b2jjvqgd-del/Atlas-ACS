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
      'audit-platform-service',
      'identity-platform-service',
      'issuer-platform-service',
      'migrate',
    ]);
  });

  it.each(['issuer', 'identity', 'audit'])(
    'gives %s-service its ordinary database login only, and no broker or cache credential',
    (domain) => {
      const text = services[`${domain}-service`];
      expect(text).not.toMatch(/PLATFORM/);
      expect([...text.matchAll(/DB_PASSWORD_[A-Z_]+/g)].map((m) => m[0])).toEqual([
        `DB_PASSWORD_${domain.toUpperCase()}_SERVICE`,
      ]);
      // Both would otherwise come from the settings every service shares.
      expect(text).toMatch(/RABBITMQ_URL: ''/);
      expect(text).toMatch(/VALKEY_URL: ''/);
    },
  );

  it.each(['issuer', 'identity', 'audit'])(
    'gives %s-platform-service its platform login only, and no cache credential',
    (domain) => {
      const text = services[`${domain}-platform-service`];
      expect([...text.matchAll(/DB_PASSWORD_[A-Z_]+/g)].map((m) => m[0])).toEqual([
        `DB_PASSWORD_${domain.toUpperCase()}_SERVICE_PLATFORM`,
      ]);
      expect(text).toMatch(/VALKEY_URL: ''/);
      expect(text).not.toMatch(/^\s+DATABASE_URL:/m);
    },
  );

  const realm = JSON.parse(
    readFileSync(
      join(import.meta.dirname, '..', 'infrastructure', 'docker', 'keycloak', 'atlas-realm.json'),
      'utf8',
    ),
  );

  it('gives identity-provider administration to identity-platform-service only', () => {
    expect(
      realm.users
        .filter((user) => user.serviceAccountClientId && user.clientRoles)
        .map((user) => user.serviceAccountClientId),
    ).toEqual(['atlas-svc-identity-platform-service']);
  });

  it('lets only the gateway obtain a token for the issuer and audit platform processes', () => {
    const holders = (audience) =>
      realm.clients
        .filter((client) => client.optionalClientScopes?.includes(`aud-${audience}`))
        .map((client) => client.clientId);
    for (const process of ['issuer-platform-service', 'audit-platform-service'])
      expect(holders(process), process).toEqual(['atlas-svc-api-gateway']);
  });
});
