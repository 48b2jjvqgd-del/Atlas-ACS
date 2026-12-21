import { readdirSync, readFileSync } from 'node:fs';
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

  it('gives each service a connection for every data store it declares, and no other', () => {
    // A store missing here fails only at startup in the full stack; an extra one is a needless credential.
    const root = join(import.meta.dirname, '..', 'services');
    for (const name of readdirSync(root)) {
      const source = readFileSync(join(root, name, 'src', 'service.ts'), 'utf8');
      const declared =
        (source.match(/dependencies: \[([^\]]*)\]/)?.[1] ?? '').match(/[a-z]+/g) ?? [];
      const text = services[name] ?? '';
      expect({ name, valkey: /^\s+VALKEY_URL:/m.test(text) }).toEqual({
        name,
        valkey: declared.includes('valkey'),
      });
      expect({ name, rabbitmq: /^\s+RABBITMQ_URL:/m.test(text) }).toEqual({
        name,
        rabbitmq: declared.includes('rabbitmq'),
      });
      expect({ name, postgres: /^\s+(PLATFORM_)?DATABASE_URL:/m.test(text) }).toEqual({
        name,
        postgres: declared.includes('postgres'),
      });
    }
  });

  it('gives each platform database login to one process, and to the migration job', () => {
    const holders = Object.entries(services)
      .filter(([, text]) => /DB_PASSWORD_[A-Z_]+_PLATFORM\b/.test(text))
      .map(([name]) => name);
    expect(holders.sort()).toEqual([
      'audit-platform-service',
      'custody-service',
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
      expect(text).not.toMatch(/RABBITMQ|VALKEY/);
    },
  );

  it.each(['issuer', 'identity', 'audit'])(
    'gives %s-platform-service its platform login only, and no cache credential',
    (domain) => {
      const text = services[`${domain}-platform-service`];
      expect([...text.matchAll(/DB_PASSWORD_[A-Z_]+/g)].map((m) => m[0])).toEqual([
        `DB_PASSWORD_${domain.toUpperCase()}_SERVICE_PLATFORM`,
      ]);
      expect(text).not.toMatch(/VALKEY/);
      expect(text).not.toMatch(/^\s+DATABASE_URL:/m);
    },
  );

  it('shares no credential between services', () => {
    const shared = compose.slice(
      compose.indexOf('\nx-service-env:'),
      compose.indexOf('\nservices:'),
    );
    expect(shared).not.toMatch(/PASSWORD|SECRET|RABBITMQ_URL|VALKEY_URL|DATABASE_URL/);
  });

  // ---------------------------------------------------------------- broker users (ADR-039)
  const rabbitmq = (file) =>
    readFileSync(
      join(import.meta.dirname, '..', 'infrastructure', 'docker', 'rabbitmq', file),
      'utf8',
    );
  const users = rabbitmq('service-users.txt')
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [service, configure, write, read] = line.split(';');
      return { service, configure, write: new RegExp(write), read: new RegExp(read) };
    });
  const names = (kind) => JSON.parse(rabbitmq('definitions.json'))[kind].map((x) => x.name);

  it('gives each service its own broker user, and the administrator to none', () => {
    for (const [name, text] of Object.entries(services)) {
      if (['rabbitmq', 'migrate'].includes(name)) continue;
      const url = /^\s+RABBITMQ_URL: amqp:\/\/([^:]+):\$\{([A-Z_]+):/m.exec(text);
      expect(text.includes('RABBITMQ'), name).toBe(url !== null);
      if (!url) continue;
      expect(url[1], name).toBe(`atlas_${name.replaceAll('-', '_')}`);
      expect(url[2], name).toBe(`RABBITMQ_PASSWORD_${name.replaceAll('-', '_').toUpperCase()}`);
    }
    expect(users.map((user) => user.service).sort()).toEqual(
      Object.keys(services)
        .filter((name) => name !== 'rabbitmq' && services[name].includes('RABBITMQ_URL'))
        .sort(),
    );
  });

  it('lets no service change topology, reach a queue directly, or read dead letters but custody', () => {
    const readers = {};
    for (const { service, configure, write, read } of users) {
      expect(configure, service).toBe('^$');
      // The default exchange reaches every queue by name; the dead-letter exchange is the broker's.
      for (const exchange of ['amq.default', 'atlas.events.dlx', 'atlas.events.unrouted'])
        expect(write.test(exchange), `${service} writes ${exchange}`).toBe(false);
      for (const queue of names('queues')) {
        expect(write.test(queue), `${service} writes ${queue}`).toBe(false);
        if (read.test(queue)) (readers[queue] ??= []).push(service);
      }
    }
    expect(readers).toEqual({
      'audit-service.activity-recorded.v2': ['audit-platform-service'],
      'audit-service.activity-recorded.v2.dlq': ['custody-service'],
    });
    const writers = (exchange) =>
      users.filter((user) => user.write.test(exchange)).map((user) => user.service);
    expect(writers('audit-service.activity-recorded.transfer')).toEqual(['audit-platform-service']);
    expect(writers('audit-service.activity-recorded.replay')).toEqual(['custody-service']);
  });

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

  it('lets only the gateway obtain a token for the issuer, audit and custody processes', () => {
    const holders = (audience) =>
      realm.clients
        .filter((client) => client.optionalClientScopes?.includes(`aud-${audience}`))
        .map((client) => client.clientId);
    for (const process of ['issuer-platform-service', 'audit-platform-service', 'custody-service'])
      expect(holders(process), process).toEqual(['atlas-svc-api-gateway']);
  });
});
