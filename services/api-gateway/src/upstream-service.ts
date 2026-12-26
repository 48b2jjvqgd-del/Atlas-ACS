import type { Permission, ServiceName } from '@atlas/contracts';

/**
 * Which process answers a portal API request (D-9, ADR-042).
 *
 * Three domains run as two processes each: one for issuer requests, on a database login that cannot
 * see across issuers, and a privileged one with the platform login. Whatever needs platform-wide
 * scope goes to the privileged one. This is routing, not authorisation: each process checks the
 * caller again and serves only its own routes, and a request sent to the wrong one is refused.
 *
 * Order matters: the first match wins.
 */
interface Route {
  pattern: RegExp;
  /** Only these methods; all when absent. */
  methods?: readonly string[];
  service: ServiceName;
  /** Goes to this process instead when the caller holds the permission platform-wide. */
  platformWide?: { permission: Permission; service: ServiceName };
}

const routes: readonly Route[] = [
  { pattern: /^\/v1\/tenants\/[^/]+\/users(\/|$)/, service: 'identity-service' },
  { pattern: /^\/v1\/tenants\/[^/]+\/audit(\/|$)/, service: 'audit-service' },
  {
    pattern: /^\/v1\/tenants$/,
    methods: ['GET'],
    service: 'issuer-service',
    platformWide: { permission: 'issuer.read', service: 'issuer-platform-service' },
  },
  { pattern: /^\/v1\/tenants(\/|$)/, service: 'issuer-service' },

  // Reading roles is reference data; changing them, platform users and account status are not.
  { pattern: /^\/v1\/identity\/roles$/, methods: ['GET'], service: 'identity-service' },
  {
    pattern: /^\/v1\/identity\/(roles|platform-users|users)(\/|$)/,
    service: 'identity-platform-service',
  },
  { pattern: /^\/v1\/identity\//, service: 'identity-service' },

  { pattern: /^\/v1\/dead-letters(\/|$)/, service: 'custody-service' },

  { pattern: /^\/v1\/audit\/events$/, service: 'audit-platform-service' },
  {
    pattern: /^\/v1\/audit\/events\//,
    service: 'audit-service',
    platformWide: { permission: 'audit.read', service: 'audit-platform-service' },
  },
  { pattern: /^\/v1\/audit\/chains\/platform(\/|$)/, service: 'audit-platform-service' },
  { pattern: /^\/v1\/audit\//, service: 'audit-service' },
];

/** `pathname` is canonical and without a query (upstream-path.ts). */
export async function upstreamFor(
  method: string,
  pathname: string,
  holdsPlatformWide: (permission: Permission) => boolean | Promise<boolean>,
): Promise<ServiceName | undefined> {
  const verb = method === 'HEAD' ? 'GET' : method;
  const route = routes.find(
    (entry) => entry.pattern.test(pathname) && (!entry.methods || entry.methods.includes(verb)),
  );
  if (!route) return undefined;
  if (route.platformWide && (await holdsPlatformWide(route.platformWide.permission)))
    return route.platformWide.service;
  return route.service;
}
