import { z } from '@atlas/schemas';

/**
 * Service catalogue: the single source of truth for service identity.
 *
 * A service's name is how it identifies itself (logs, metrics, the x-atlas-caller header,
 * event "source"), and the name of the database schema and Valkey key prefix it owns.
 * Default ports are for local development only; deployments inject PORT explicitly.
 *
 * `postgresPlatformScope`: the service declares platform-wide (cross-tenant) database scope, so it
 * gets a second, separate platform login (PLATFORM_DATABASE_URL) besides its ordinary one (D-9,
 * ADR-042). Every reason it may do so for is catalogued in its schema's platform_access_reason.
 * For a service in `platformProcesses` that login is held by a separate process, not the service.
 */
export const serviceCatalog = {
  'api-gateway': {
    port: 4000,
    domain: 'edge',
    summary:
      'Single entry point for the portal and external callers; routing, rate limiting, CORS.',
    dataStores: {
      postgresSchema: null,
      postgresPlatformScope: false,
      valkeyPrefix: 'atlas:api-gateway:',
    },
  },
  'acs-core': {
    port: 4001,
    domain: 'authentication',
    summary: 'Orchestrates the 3DS authentication lifecycle; scheme-agnostic.',
    dataStores: {
      postgresSchema: 'acs',
      postgresPlatformScope: false,
      valkeyPrefix: 'atlas:acs-core:',
    },
  },
  protocol: {
    port: 4002,
    domain: 'authentication',
    summary: 'EMV 3DS message parsing, validation and version negotiation. Stateless.',
    dataStores: { postgresSchema: null, postgresPlatformScope: false, valkeyPrefix: null },
  },
  'visa-adapter': {
    port: 4003,
    domain: 'scheme',
    summary: 'Visa Secure specific behaviour and directory server connectivity.',
    dataStores: { postgresSchema: null, postgresPlatformScope: false, valkeyPrefix: null },
  },
  'mastercard-adapter': {
    port: 4004,
    domain: 'scheme',
    summary: 'Mastercard Identity Check specific behaviour and directory server connectivity.',
    dataStores: { postgresSchema: null, postgresPlatformScope: false, valkeyPrefix: null },
  },
  'fraud-engine': {
    port: 4005,
    domain: 'risk',
    summary: 'Issuer-configurable risk rules and risk assessment.',
    dataStores: { postgresSchema: 'fraud', postgresPlatformScope: false, valkeyPrefix: null },
  },
  'compliance-engine': {
    port: 4006,
    domain: 'risk',
    summary: 'Regulatory and scheme compliance evaluation (e.g. SCA exemptions).',
    dataStores: { postgresSchema: 'compliance', postgresPlatformScope: false, valkeyPrefix: null },
  },
  'challenge-engine': {
    port: 4007,
    domain: 'authentication',
    summary: 'Cardholder challenge sessions and authentication-method orchestration.',
    dataStores: {
      postgresSchema: 'challenge',
      postgresPlatformScope: false,
      valkeyPrefix: 'atlas:challenge-engine:',
    },
  },
  'issuer-service': {
    port: 4008,
    domain: 'platform',
    summary: 'Issuer (tenant) registry and issuer configuration.',
    dataStores: { postgresSchema: 'issuer', postgresPlatformScope: true, valkeyPrefix: null },
  },
  'cardholder-service': {
    port: 4009,
    domain: 'platform',
    summary: 'Cardholder enrolment and authentication-method registration.',
    dataStores: { postgresSchema: 'cardholder', postgresPlatformScope: false, valkeyPrefix: null },
  },
  'identity-service': {
    port: 4010,
    domain: 'platform',
    summary: 'Portal identity, roles and permissions; integrates with an external IdP.',
    dataStores: { postgresSchema: 'identity', postgresPlatformScope: true, valkeyPrefix: null },
  },
  'reporting-service': {
    port: 4011,
    domain: 'insight',
    summary: 'Read-optimised projections and reports built from platform events.',
    dataStores: { postgresSchema: 'reporting', postgresPlatformScope: false, valkeyPrefix: null },
  },
  'audit-service': {
    port: 4012,
    domain: 'insight',
    summary: 'Tamper-evident audit trail of configuration changes and decisions.',
    dataStores: { postgresSchema: 'audit', postgresPlatformScope: true, valkeyPrefix: null },
  },
  // Holds issuer-service's platform login (see platformProcesses). Owns no schema of its own.
  'issuer-platform-service': {
    port: 4013,
    domain: 'platform',
    summary: 'Platform-wide issuer work: outbox relay, offboarding completion, issuer listing.',
    dataStores: { postgresSchema: null, postgresPlatformScope: false, valkeyPrefix: null },
  },
  // Holds identity-service's platform login and the identity provider's administration role.
  'identity-platform-service': {
    port: 4014,
    domain: 'platform',
    summary: 'Platform-wide identity work: principals, platform users, invitations, outbox relay.',
    dataStores: { postgresSchema: null, postgresPlatformScope: false, valkeyPrefix: null },
  },
  // Holds audit-service's platform login.
  'audit-platform-service': {
    port: 4015,
    domain: 'insight',
    summary: 'Writes the audit trail from platform events; platform-wide audit queries.',
    dataStores: { postgresSchema: null, postgresPlatformScope: false, valkeyPrefix: null },
  },
  // Answers no issuer request, so it holds both of its own logins (ADR-039).
  'custody-service': {
    port: 4016,
    domain: 'platform',
    summary: 'Custody of dead letters: one issuer at a time, replay by a named operator only.',
    dataStores: { postgresSchema: 'ops', postgresPlatformScope: true, valkeyPrefix: null },
  },
} as const;

export type ServiceName = keyof typeof serviceCatalog;

/**
 * Privileged processes (D-9, ADR-042): process → the service whose schema and platform database
 * login it uses. The service itself then has its ordinary login only, and refuses to start when it
 * is given the platform one, so a compromised request handler has no privileged credential to
 * steal. Each process has its own service identity. The identity provider lets only api-gateway
 * obtain a token for the issuer and audit ones; identity-platform-service resolves principals, so
 * every service that checks a user may call that route of it, and only the gateway the others.
 *
 * Every service that answers issuer requests and needs platform-wide scope has one (owner
 * instruction, 16 December 2026), so no process that answers them holds a platform login.
 * custody-service serves platform staff only and is itself such a dedicated process.
 */
export const platformProcesses = {
  'issuer-platform-service': 'issuer-service',
  'identity-platform-service': 'identity-service',
  'audit-platform-service': 'audit-service',
} as const satisfies Partial<Record<ServiceName, ServiceName>>;

/** The service a privileged process works for, or undefined for an ordinary service. */
export function platformProcessOwner(service: ServiceName): ServiceName | undefined {
  return (platformProcesses as Partial<Record<ServiceName, ServiceName>>)[service];
}

/** True when the service's platform login is held by a separate process. */
export function hasPlatformProcess(service: ServiceName): boolean {
  return (Object.values(platformProcesses) as ServiceName[]).includes(service);
}

export const serviceNames = Object.keys(serviceCatalog) as [ServiceName, ...ServiceName[]];

export const serviceNameSchema = z.enum(serviceNames);

export function isServiceName(value: string): value is ServiceName {
  return Object.hasOwn(serviceCatalog, value);
}
