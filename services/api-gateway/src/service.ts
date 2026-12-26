import {
  activityRecordedV1,
  authorizer,
  canViewAs,
  csrfHeader,
  formatViewAsHeader,
  headers,
  narrowPrincipal,
  startViewAsRequestSchema,
  takeControlRequestSchema,
  type ActivityRecorded,
  type PlatformServices,
  type Principal,
  type Session,
  type SuccessEnvelope,
} from '@atlas/contracts';
import { booleanStringSchema, commaListSchema, positiveIntSchema, z } from '@atlas/schemas';
import { rateLimitDefaults } from '@atlas/security';
import {
  applyMfaPolicy,
  buildEnvelope,
  createRemotePrincipalResolver,
  defineService,
  EventPublisher,
  readPackageVersion,
} from '@atlas/service-kit';
import { AtlasError } from '@atlas/shared';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createOidcClient } from './oidc.js';
import { collectPlatformHealth } from './platform-health.js';
import { createResilientRateLimitStore } from './rate-limit-store.js';
import {
  cookieNames,
  parseCookies,
  serialiseCookie,
  sessionCookieFrom,
  SessionStore,
  tokensMatch,
  type SessionRecord,
} from './sessions.js';
import { forwardablePath } from './upstream-path.js';
import { upstreamFor } from './upstream-service.js';
import { ValkeyOutbox } from './valkey-outbox.js';

/**
 * API Gateway — Stage 1A: the portal's backend-for-frontend and the only public entry point.
 *
 *  - Signs portal users in with OpenID Connect (authorisation code + PKCE) and keeps their tokens
 *    server-side; the browser holds one HttpOnly session cookie.
 *  - Enforces session idle/absolute expiry, refreshes access tokens, checks CSRF on writes.
 *  - Forwards portal API calls to the owning service with a service token for that service and
 *    the user's access token. Authorisation is decided by the services, not here.
 *  - Rate-limits per client with shared counters in Valkey.
 *  - Records sign-in, sign-out, session expiry and denied requests in the audit trail.
 */
const SESSION_PATHS = /^\/v1\/(tenants|identity|audit|dead-letters)(\/|$)/;

const policies = {
  session: { max: 120, timeWindow: 60_000 },
  read: { max: rateLimitDefaults.portal.max, timeWindow: rateLimitDefaults.portal.timeWindowMs },
  /** Administrative writes: per session. */
  write: { max: 60, timeWindow: 60_000 },
  /** Sensitive configuration and access changes: per session. */
  sensitive: { max: 20, timeWindow: 60_000 },
} as const;

const sensitiveRoutes: { method: 'POST' | 'PUT'; url: string }[] = [
  { method: 'PUT', url: '/v1/tenants/:tenantId/configuration' },
  { method: 'POST', url: '/v1/tenants/:tenantId/status' },
  { method: 'PUT', url: '/v1/tenants/:tenantId/users/:userId/roles' },
  { method: 'POST', url: '/v1/identity/users/:userId/status' },
  { method: 'PUT', url: '/v1/identity/platform-users/:userId/roles' },
  { method: 'POST', url: '/v1/identity/roles' },
  { method: 'PUT', url: '/v1/identity/roles/:roleKey' },
  { method: 'POST', url: '/v1/dead-letters/replays' },
];

declare module 'fastify' {
  interface FastifyRequest {
    session: { id: string; record: SessionRecord } | null;
  }
}

export const definition = defineService({
  name: 'api-gateway',
  version: readPackageVersion(import.meta.url),
  dependencies: ['valkey', 'rabbitmq'],
  security: { calls: ['identity-platform-service'] },
  configShape: {
    /** Browser origins permitted to call the gateway. Never "*". */
    CORS_ALLOWED_ORIGINS: commaListSchema
      .pipe(z.array(z.url()))
      .default(['http://localhost:5173', 'http://127.0.0.1:5173']),
    HEALTH_PROBE_TIMEOUT_MS: positiveIntSchema.default(1_500),
    RATE_LIMIT_MAX: positiveIntSchema.default(rateLimitDefaults.portal.max),
    /** Public base URL of the portal (redirect target after sign-in and sign-out). */
    PORTAL_PUBLIC_URL: z.url().default('http://localhost:8080'),
    OIDC_CLIENT_ID: z.string().min(1).default('atlas-gateway'),
    OIDC_CLIENT_SECRET: z.string().min(16),
    /** 32-byte key (64 hex characters) encrypting server-side session data. */
    SESSION_ENCRYPTION_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters'),
    SESSION_IDLE_TIMEOUT_MS: positiveIntSchema.default(30 * 60_000),
    SESSION_ABSOLUTE_TIMEOUT_MS: positiveIntSchema.default(8 * 3600_000),
    /**
     * Failed sign-outs remembered in memory for refusal and retry (VK-4). Beyond this, the
     * instance refuses every session as old as the one it could not remember (overflow guard).
     */
    SESSION_PENDING_REVOCATION_MAX: positiveIntSchema.default(10_000),
    /** Secure cookies (HTTPS, or http://localhost which browsers treat as secure). */
    COOKIE_SECURE: booleanStringSchema.default(true),
    UPSTREAM_TIMEOUT_MS: positiveIntSchema.default(10_000),
    /** Sign-in starts and callbacks per client address per 5 minutes. */
    RATE_LIMIT_SIGN_IN_MAX: positiveIntSchema.default(20),
  },
  async register(app, context) {
    const { config, logger, metadata, metrics } = context;
    const redis = context.infrastructure.valkey!.client;
    const tokens = context.security!.tokens!;
    const verifier = context.security!.verifier;
    const portal = config.PORTAL_PUBLIC_URL.replace(/\/$/, '');
    const cookies = cookieNames(config.COOKIE_SECURE);
    const allowedOrigins = new Set([...config.CORS_ALLOWED_ORIGINS, new URL(portal).origin]);

    const authentication = { max: config.RATE_LIMIT_SIGN_IN_MAX, timeWindow: 5 * 60_000 };
    const sessions = new SessionStore(redis, config.SESSION_ENCRYPTION_KEY, {
      idleMs: config.SESSION_IDLE_TIMEOUT_MS,
      absoluteMs: config.SESSION_ABSOLUTE_TIMEOUT_MS,
    });
    const oidc = createOidcClient({
      publicIssuer: config.OIDC_ISSUER_URL!,
      internalIssuer: config.OIDC_INTERNAL_URL ?? config.OIDC_ISSUER_URL!,
      clientId: config.OIDC_CLIENT_ID,
      clientSecret: config.OIDC_CLIENT_SECRET,
      redirectUri: `${portal}/api/v1/auth/callback`,
      postLogoutRedirectUri: `${portal}/signed-out`,
      allowHttp: config.ATLAS_ENV !== 'production',
    });
    const principals = createRemotePrincipalResolver({
      principalService: context.clients['identity-platform-service']!,
    });

    // ---- Audit events go through a durable Valkey outbox to RabbitMQ.
    const publisher = new EventPublisher(context.infrastructure.rabbitmq!, 'api-gateway', {
      logger,
    });
    const outbox = new ValkeyOutbox(redis, publisher, logger, metrics);
    outbox.start();
    context.onShutdown(() => outbox.stop());

    const recordAudit = async (
      request: FastifyRequest,
      entry: Omit<ActivityRecorded, 'occurredAt'>,
    ) => {
      try {
        await outbox.enqueue(
          buildEnvelope(
            activityRecordedV1,
            { ...entry, occurredAt: new Date().toISOString() },
            {
              service: 'api-gateway',
              correlationId: request.correlationId,
              ...(entry.tenantId ? { tenantId: entry.tenantId } : {}),
            },
          ),
        );
      } catch (error) {
        // Valkey is down: the session store is down too, so the request itself fails. Log loudly.
        request.log.error({ error, action: entry.action }, 'could not queue audit event');
      }
    };

    // ---- Edge protections
    await app.register(cors, {
      origin: config.CORS_ALLOWED_ORIGINS,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['content-type', 'accept', headers.correlationId, csrfHeader],
      exposedHeaders: ['x-correlation-id', 'x-request-id'],
      maxAge: 600,
    });

    /**
     * Rate-limit identity (final review L-2). A per-session bucket is used only for a session
     * that exists, decrypts under this gateway's key and has not expired; its key is a keyed hash,
     * never the id itself. Everything else — no cookie, a malformed or unknown id, an expired
     * session, or Valkey being unavailable — shares the client address's bucket, so rotating
     * arbitrary cookie values cannot mint fresh identities. Costs one Valkey read per request
     * that presents a well-formed session cookie.
     */
    const sessionKey = async (request: FastifyRequest) => {
      const cookie = sessionCookieFrom(request.headers.cookie, cookies.session);
      if (cookie && 'id' in cookie) {
        try {
          if (await sessions.isActive(cookie.id))
            return `s:${sessions.rateLimitIdentity(cookie.id)}`;
        } catch {
          // Valkey unavailable: fall back to the address; the request itself then fails closed.
        }
      }
      return `ip:${request.ip}`;
    };
    // Registered after the infrastructure endpoints, so orchestrator probes are never limited.
    await app.register(rateLimit, {
      max: config.RATE_LIMIT_MAX,
      timeWindow: rateLimitDefaults.portal.timeWindowMs,
      store: createResilientRateLimitStore(redis, logger),
      keyGenerator: sessionKey,
      errorResponseBuilder: (_request, limit) =>
        new AtlasError('RATE_LIMITED', { detail: `Retry after ${Math.ceil(limit.ttl / 1000)}s` }),
    });
    // The plugin only covers registered routes; limit unmatched paths too, so path scanning
    // against the edge is throttled like any other traffic.
    const limitUnmatched = app.rateLimit();
    app.addHook('onRequest', async function (request, reply) {
      if (request.is404) await limitUnmatched.call(this, request, reply);
    });

    // ---- Sessions
    app.decorateRequest('session', null);
    const clearSessionCookie = (reply: FastifyReply) =>
      reply.header(
        'set-cookie',
        serialiseCookie(cookies.session, '', { secure: config.COOKIE_SECURE, maxAgeSeconds: 0 }),
      );

    /**
     * Sign-outs whose revocation Valkey did not acknowledge (VK-4). Normally a revocation is a
     * shared marker in Valkey that every gateway instance honours (SessionStore.destroy); this set
     * covers only the case where Valkey refused or could not be reached, so nothing shared could be
     * written. The id is refused on this instance at once, and the revocation is retried every
     * second until it succeeds or the session would have expired anyway. Held in memory only: a
     * restart before the retry succeeds loses the entry (logged at shutdown); other gateway
     * instances do not see it until the retry succeeds. Bounded (SESSION_PENDING_REVOCATION_MAX)
     * so that sign-out calls during an outage cannot exhaust memory; see the overflow guard below.
     */
    const pendingRevocations = new Map<string, number>(); // session id -> give up after (ms)

    /**
     * Overflow guard (VK-4). When a failed sign-out cannot be remembered because the pending set is
     * full, its id is not kept, so this instance refuses EVERY session authenticated at or before
     * that session (its `authenticatedAt` when the record was read; the current time when it could
     * not be read) until that session would have reached its absolute expiry anyway. Without this,
     * the id would be accepted here while Valkey reads work and writes fail (within 30 s of its last
     * write, when no slide is needed) and everywhere once writes resume, because no marker exists.
     * Two numbers, so memory stays bounded. Cost: users signed in before the overflow must sign in
     * again on this instance; sessions created after it are unaffected. Not shared with other
     * instances and lost on restart (logged at shutdown). The guard ends by itself at `until`.
     */
    const overflow = { cutoff: Number.NEGATIVE_INFINITY, until: 0 };
    const refusedByOverflow = (record: SessionRecord) =>
      Date.now() < overflow.until && record.authenticatedAt <= overflow.cutoff;
    const retryPendingRevocations = async () => {
      for (const [id, giveUpAt] of pendingRevocations) {
        if (Date.now() >= giveUpAt) {
          pendingRevocations.delete(id); // past its absolute expiry: unusable, and Valkey's TTL removes it
          continue;
        }
        try {
          await sessions.destroy(id);
        } catch {
          return; // the store still refuses; try again on the next tick
        }
        pendingRevocations.delete(id);
        logger.info(
          { pending: pendingRevocations.size },
          'deferred sign-out completed: the session has been deleted',
        );
      }
    };
    const revocationTimer = setInterval(() => void retryPendingRevocations(), 1_000);
    revocationTimer.unref();
    context.onShutdown(async () => {
      clearInterval(revocationTimer);
      await retryPendingRevocations();
      if (pendingRevocations.size > 0) {
        logger.error(
          { pending: pendingRevocations.size },
          'gateway stopping with signed-out sessions it could not delete; they stay usable until they expire',
        );
      }
      if (Date.now() < overflow.until) {
        logger.error(
          { refusingUntil: new Date(overflow.until).toISOString() },
          'gateway stopping while refusing sessions older than a sign-out it could not record; after a restart they are accepted again until revoked or expired',
        );
      }
    });

    /**
     * Persists a change to an EXISTING session. If the session is gone (signed out by a
     * concurrent request, or expired), it is not recreated or extended and this request is
     * refused (VK-4).
     */
    const persistSession = async (
      id: string,
      record: SessionRecord,
      reply?: FastifyReply,
    ): Promise<void> => {
      if (
        !pendingRevocations.has(id) &&
        !refusedByOverflow(record) &&
        (await sessions.update(id, record))
      )
        return;
      if (reply) clearSessionCookie(reply);
      throw new AtlasError('UNAUTHENTICATED', {
        detail: 'Your session has ended. Please sign in again.',
      });
    };

    /**
     * Asks the identity provider to revoke this session's refresh token (best effort). That
     * revokes the provider grant for this client only; it does not end the provider's SSO session
     * (only the end-session redirect does that, if the browser follows it).
     */
    const revokeProviderGrant = async (
      request: FastifyRequest,
      record: SessionRecord,
    ): Promise<'succeeded' | 'failed' | 'not-applicable'> => {
      if (!record.refreshToken) return 'not-applicable';
      try {
        await oidc.revoke(record.refreshToken);
        return 'succeeded';
      } catch (error) {
        request.log.warn(
          { error: { name: (error as Error).name } },
          'refresh-token revocation at sign-out failed',
        );
        return 'failed';
      }
    };

    const refreshing = new Map<string, Promise<SessionRecord | null>>();
    const refreshIfNeeded = async (
      id: string,
      record: SessionRecord,
    ): Promise<SessionRecord | null> => {
      if (record.accessExpiresAt - Date.now() > 60_000) return record;
      if (!record.refreshToken) return null;
      let pending = refreshing.get(id);
      if (!pending) {
        pending = (async () => {
          try {
            const next = await oidc.refresh(record.refreshToken!);
            return {
              ...record,
              accessToken: next.accessToken,
              accessExpiresAt: next.expiresAt,
              refreshToken: next.refreshToken,
              idToken: next.idToken ?? record.idToken,
            };
          } catch {
            // Another gateway instance may have rotated the refresh token first.
            const latest = await sessions.load(id);
            if (
              latest &&
              'session' in latest &&
              latest.session.accessExpiresAt - Date.now() > 60_000
            ) {
              return latest.session;
            }
            return null; // the provider ended the session (expired, signed out or disabled)
          }
        })().finally(() => refreshing.delete(id));
        refreshing.set(id, pending);
      }
      return pending;
    };

    /** Loads, validates, refreshes and slides the caller's session; null when there is none. */
    const loadSession = async (request: FastifyRequest, reply: FastifyReply) => {
      const cookie = sessionCookieFrom(request.headers.cookie, cookies.session);
      if (!cookie) return null;
      if ('malformed' in cookie) {
        // Never looked up: no stored session can have this id (F-12).
        clearSessionCookie(reply);
        return null;
      }
      const { id } = cookie;
      if (pendingRevocations.has(id)) {
        // Signed out, but the delete has not succeeded yet (VK-4): never usable again.
        clearSessionCookie(reply);
        return null;
      }
      const loaded = await sessions.load(id);
      if (!loaded) {
        clearSessionCookie(reply);
        return null;
      }
      if ('expired' in loaded) {
        clearSessionCookie(reply);
        await recordAudit(request, {
          actor: {
            type: 'user',
            id: loaded.previous.userId,
            displayName: loaded.previous.displayName,
          },
          action: 'auth.session.expired',
          resource: { type: 'session', id: 'portal' },
          outcome: 'failure',
          metadata: { reason: 'idle-or-absolute-timeout' },
        });
        throw new AtlasError('UNAUTHENTICATED', {
          detail: 'Your session has expired. Please sign in again.',
        });
      }
      if (refusedByOverflow(loaded.session)) {
        // As old as a signed-out session this instance could not record (VK-4 overflow guard).
        clearSessionCookie(reply);
        return null;
      }
      const refreshed = await refreshIfNeeded(id, loaded.session);
      if (!refreshed) {
        await sessions.destroy(id, loaded.session);
        clearSessionCookie(reply);
        await recordAudit(request, {
          actor: {
            type: 'user',
            id: loaded.session.userId,
            displayName: loaded.session.displayName,
          },
          action: 'auth.session.expired',
          resource: { type: 'session', id: 'portal' },
          outcome: 'failure',
          metadata: { reason: 'refresh-refused' },
        });
        throw new AtlasError('UNAUTHENTICATED', {
          detail: 'Your session has expired. Please sign in again.',
        });
      }
      const touched = sessions.touch(refreshed);
      // Persist when tokens changed or the idle window moved meaningfully (limits writes).
      if (
        refreshed !== loaded.session ||
        touched.idleExpiresAt - loaded.session.idleExpiresAt > 30_000
      ) {
        await persistSession(id, touched, reply);
      }
      request.session = { id, record: touched };
      return request.session;
    };

    const requireSession = async (request: FastifyRequest, reply: FastifyReply) => {
      const session = await loadSession(request, reply);
      if (!session) throw new AtlasError('UNAUTHENTICATED', { detail: 'Sign in to continue' });
      return session;
    };

    /** The user's own principal, with the MFA rule applied; view-as is ignored. */
    const realPrincipalOf = async (
      request: FastifyRequest,
      record: SessionRecord,
    ): Promise<Principal> => {
      const principal = await principals.resolve(record.subject, {
        correlationId: request.correlationId,
      });
      if (!principal || principal.status !== 'active') {
        await sessions.destroy(request.session!.id, record);
        throw new AtlasError('UNAUTHENTICATED', { detail: 'Your ATLAS account is not active' });
      }
      return applyMfaPolicy(principal, record.amr);
    };

    /** Ends view-as or take control (ADR-040), saving the session and auditing the end. */
    const endIssuerMode = async (
      request: FastifyRequest,
      session: { id: string; record: SessionRecord },
      mode: 'viewAs' | 'control',
      reason: 'exited' | 'no-longer-permitted' | 'switched',
    ) => {
      const current = session.record[mode];
      if (!current) return;
      const record: SessionRecord = { ...session.record };
      delete record[mode];
      await persistSession(session.id, record);
      session.record = record;
      await recordAudit(request, {
        actor: { type: 'user', id: record.userId, displayName: record.displayName },
        tenantId: current.tenantId,
        action: mode === 'viewAs' ? 'auth.view-as.ended' : 'auth.control.ended',
        resource: { type: 'session', id: 'portal' },
        outcome: 'success',
        metadata: { ...('role' in current ? { role: current.role } : {}), reason },
      });
    };

    /**
     * The principal every request is authorised against: narrowed to the issuer role while view-as
     * is on (ADR-040). If the user has since lost the right to view as, view-as ends here.
     */
    const principalOf = async (
      request: FastifyRequest,
      session: { id: string; record: SessionRecord },
    ): Promise<Principal> => {
      const real = await realPrincipalOf(request, session.record);
      if (!canViewAs(real)) {
        await endIssuerMode(request, session, 'viewAs', 'no-longer-permitted');
        await endIssuerMode(request, session, 'control', 'no-longer-permitted');
        return real;
      }
      const viewAs = session.record.viewAs;
      return viewAs ? narrowPrincipal(real, viewAs) : real;
    };

    const sessionView = (record: SessionRecord, principal: Principal): Session => ({
      principal,
      csrfToken: record.csrfToken,
      authenticatedAt: new Date(record.authenticatedAt).toISOString(),
      expiresAt: new Date(record.absoluteExpiresAt).toISOString(),
      idleExpiresAt: new Date(record.idleExpiresAt).toISOString(),
      mfa: record.amr.includes('otp'),
      accountUrl: oidc.accountUrl,
      viewAs: record.viewAs
        ? {
            tenantId: record.viewAs.tenantId,
            role: record.viewAs.role,
            startedAt: new Date(record.viewAs.startedAt).toISOString(),
          }
        : null,
      control: record.control
        ? {
            tenantId: record.control.tenantId,
            startedAt: new Date(record.control.startedAt).toISOString(),
          }
        : null,
    });

    /** CSRF: state-changing requests must carry the session's token and a permitted Origin. */
    const checkCsrf = async (request: FastifyRequest, record: SessionRecord) => {
      if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
      const origin = request.headers.origin;
      const supplied = request.headers[csrfHeader];
      if (
        (origin && !allowedOrigins.has(origin)) ||
        !tokensMatch(typeof supplied === 'string' ? supplied : undefined, record.csrfToken)
      ) {
        metrics.accessDenied.inc({ reason: 'csrf' });
        await recordAudit(request, {
          actor: { type: 'user', id: record.userId, displayName: record.displayName },
          action: 'access.denied',
          resource: {
            type: 'api-route',
            id: `${request.method} ${request.routeOptions.url ?? 'unmatched'}`.slice(0, 128),
          },
          outcome: 'denied',
          metadata: { reason: 'csrf', method: request.method },
        });
        throw new AtlasError('FORBIDDEN', {
          detail: 'Request could not be verified. Reload the page and try again.',
        });
      }
    };

    const safeReturnTo = (value: unknown) =>
      typeof value === 'string' && /^\/(?![/\\])[\w\-./?=&%#]*$/.test(value) && value.length <= 512
        ? value
        : '/';

    // ---------------------------------------------------------------- authentication
    app.get(
      '/v1/auth/login',
      {
        config: {
          rateLimit: {
            ...authentication,
            keyGenerator: (r: FastifyRequest) => `ip:${r.ip}`,
          },
        },
      },
      async (request, reply) => {
        const returnTo = safeReturnTo((request.query as Record<string, unknown>).returnTo);
        const start = await oidc.startSignIn();
        await sessions.saveLoginState(start.state, {
          codeVerifier: start.codeVerifier,
          nonce: start.nonce,
          returnTo,
          createdAt: Date.now(),
        });
        // Binds the sign-in to this browser: the callback must present the same state.
        reply.header(
          'set-cookie',
          serialiseCookie(cookies.login, start.state, {
            secure: config.COOKIE_SECURE,
            maxAgeSeconds: 600,
          }),
        );
        return reply.redirect(start.url, 302);
      },
    );

    app.get(
      '/v1/auth/callback',
      {
        config: {
          rateLimit: {
            ...authentication,
            keyGenerator: (r: FastifyRequest) => `ip:${r.ip}`,
          },
        },
      },
      async (request, reply) => {
        const query = request.query as Record<string, string | undefined>;
        const browserState = parseCookies(request.headers.cookie)[cookies.login];
        reply.header(
          'set-cookie',
          serialiseCookie(cookies.login, '', { secure: config.COOKIE_SECURE, maxAgeSeconds: 0 }),
        );
        const fail = async (reason: string) => {
          await recordAudit(request, {
            actor: { type: 'anonymous', id: 'anonymous' },
            action: 'auth.sign-in.failed',
            resource: { type: 'session', id: 'portal' },
            outcome: 'failure',
            metadata: { reason },
          });
          return reply.redirect(`${portal}/signed-out?reason=${encodeURIComponent(reason)}`, 302);
        };
        if (query.error)
          return fail(/^[a-z_]{1,40}$/.test(query.error) ? query.error : 'provider-error');
        if (!query.state || !browserState || query.state !== browserState)
          return fail('state-mismatch');
        const login = await sessions.takeLoginState(query.state);
        if (!login) return fail('sign-in-expired');

        let signedIn;
        try {
          const raw = request.url.slice(request.url.indexOf('?'));
          signedIn = await oidc.completeSignIn(raw, {
            state: query.state,
            nonce: login.nonce,
            codeVerifier: login.codeVerifier,
          });
          // The access token must be one the services will accept.
          await verifier.verifyUserToken(signedIn.accessToken);
        } catch (error) {
          request.log.warn(
            { error: { name: (error as Error).name } },
            'sign-in code exchange failed',
          );
          return fail('token-exchange-failed');
        }

        const response = await context.clients['identity-platform-service']!.post<{
          data: Principal;
        }>(`/v1/internal/principals/${encodeURIComponent(signedIn.subject)}/sign-ins`, {
          correlationId: request.correlationId,
          acceptStatus: (s) => s === 200 || s === 404,
        });
        if (response.status === 404) return fail('no-account');
        if (response.body.data.status !== 'active') return fail('account-disabled');
        principals.invalidate(signedIn.subject);

        const principal = response.body.data;
        // Session fixation: a session id the browser already held is never reused or kept alive;
        // every sign-in gets a fresh id and the old record is destroyed.
        const previous = parseCookies(request.headers.cookie)[cookies.session];
        if (previous) await sessions.destroy(previous);
        const id = SessionStore.newId();
        const record = sessions.create({
          subject: signedIn.subject,
          userId: principal.userId,
          displayName: principal.displayName,
          idpSessionId: signedIn.idpSessionId,
          accessToken: signedIn.accessToken,
          accessExpiresAt: signedIn.expiresAt,
          refreshToken: signedIn.refreshToken,
          idToken: signedIn.idToken,
          amr: signedIn.amr,
        });
        if (!(await sessions.save(id, record))) {
          // A fresh 256-bit id that already exists or was revoked: never take it over (VK-4).
          throw new AtlasError('SERVICE_UNAVAILABLE', {
            detail: 'Sign-in could not be completed. Please try again.',
          });
        }
        reply.header('set-cookie', [
          serialiseCookie(cookies.login, '', { secure: config.COOKIE_SECURE, maxAgeSeconds: 0 }),
          serialiseCookie(cookies.session, id, { secure: config.COOKIE_SECURE }),
        ]);
        const mfa = signedIn.amr.includes('otp');
        await recordAudit(request, {
          actor: { type: 'user', id: principal.userId, displayName: principal.displayName },
          action: 'auth.signed-in',
          resource: { type: 'session', id: 'portal' },
          outcome: 'success',
          metadata: {
            mfa,
            // What the session will actually be granted: the same rule every request applies.
            platformAccess: applyMfaPolicy(principal, signedIn.amr).platformPermissions.length > 0,
          },
        });
        return reply.redirect(`${portal}${login.returnTo}`, 302);
      },
    );

    app.post(
      '/v1/auth/logout',
      { config: { rateLimit: policies.session } },
      async (request, reply) => {
        /*
         * Sign-out (VK-4). It never loads, slides, refreshes or writes the session: it reads what
         * is stored (for the CSRF check, provider revocation and audit) and then revokes the id
         * directly: one atomic Valkey script records a revocation marker that every gateway
         * instance honours and deletes the session (SessionStore.destroy). Only an acknowledged
         * revocation (or a confirmed absence) is reported as success. The browser cookie is
         * expired in every outcome. A request on another connection that passed its authorisation
         * check before the revocation is not cancelled; its next session read or write is refused.
         *
         * Two separate things end here, and the response keeps them apart:
         *   - the LOCAL ATLAS session (the Valkey key), confirmed by the delete;
         *   - the identity provider's grant and SSO session, which this route does not end itself.
         *     It asks the provider to revoke the refresh token (best effort), and returns the
         *     provider's end-session URL for the browser to follow. The provider SSO session ends
         *     only if the browser follows it.
         */
        const cookie = sessionCookieFrom(request.headers.cookie, cookies.session);
        if (!cookie || 'malformed' in cookie) {
          // No usable session id: nothing can be revoked, and repeating this is harmless.
          clearSessionCookie(reply);
          return { data: { endSessionUrl: null }, meta: meta(request) };
        }
        const { id } = cookie;

        let record: SessionRecord | undefined;
        let readFailed = false;
        try {
          record = await sessions.read(id);
        } catch (error) {
          readFailed = true;
          request.log.warn(
            { error: { name: (error as Error).name } },
            'sign-out could not read the session; deleting it anyway',
          );
        }

        // A forged cross-site request must not be able to sign the user out either.
        if (record) {
          await checkCsrf(request, record);
        } else if (readFailed) {
          // The session token cannot be compared, so require what a cross-site page cannot send:
          // a permitted Origin (when present) and the custom CSRF header, which needs a CORS
          // preflight that only permitted origins pass. SameSite=Lax already keeps the cookie
          // off cross-site POSTs.
          const origin = request.headers.origin;
          const supplied = request.headers[csrfHeader];
          if (
            (origin && !allowedOrigins.has(origin)) ||
            typeof supplied !== 'string' ||
            !supplied
          ) {
            metrics.accessDenied.inc({ reason: 'csrf' });
            throw new AtlasError('FORBIDDEN', {
              detail: 'Request could not be verified. Reload the page and try again.',
            });
          }
        }

        clearSessionCookie(reply);
        let deleted: boolean;
        try {
          deleted = await sessions.destroy(id, record);
        } catch (error) {
          if (!record && !readFailed) {
            // The store answered that there is no session; nothing to revoke.
            return { data: { endSessionUrl: null }, meta: meta(request) };
          }
          // Not revoked: never report success. Block the id on this instance and keep retrying
          // the delete (pendingRevocations). Also revoke the provider grant where possible: then the
          // stored session cannot be refreshed beyond its current access token.
          const deferred =
            pendingRevocations.has(id) ||
            pendingRevocations.size < config.SESSION_PENDING_REVOCATION_MAX;
          if (deferred) {
            pendingRevocations.set(
              id,
              record?.absoluteExpiresAt ?? Date.now() + config.SESSION_ABSOLUTE_TIMEOUT_MS,
            );
          } else {
            // Cannot remember this id: refuse every session at least as old (overflow guard).
            overflow.cutoff = Math.max(overflow.cutoff, record?.authenticatedAt ?? Date.now());
            overflow.until = Math.max(
              overflow.until,
              record?.absoluteExpiresAt ?? Date.now() + config.SESSION_ABSOLUTE_TIMEOUT_MS,
            );
          }
          const grantRevocation = record
            ? await revokeProviderGrant(request, record)
            : 'not-attempted';
          request.log.error(
            {
              error: { name: (error as Error).name, message: (error as Error).message },
              deferredRevocation: deferred ? 'scheduled' : 'capacity-exceeded',
              ...(deferred
                ? {}
                : { refusingSessionsUntil: new Date(overflow.until).toISOString() }),
              providerGrantRevocation: grantRevocation,
            },
            deferred
              ? 'sign-out failed: the local session could NOT be deleted; it is refused on this instance and the delete is retried'
              : 'sign-out failed and the pending-revocation set is full: this instance now refuses every session as old as this one until it would have expired; the session is NOT revoked on other instances',
          );
          await recordAudit(request, {
            actor: record
              ? { type: 'user', id: record.userId, displayName: record.displayName }
              : { type: 'anonymous', id: 'anonymous' },
            action: 'auth.signed-out',
            resource: { type: 'session', id: 'portal' },
            outcome: 'failure',
            metadata: {
              reason: 'session-store-error',
              localSession: deferred ? 'revocation-pending' : 'refused-locally',
              'provider.grantRevocation': grantRevocation,
              'provider.logout': 'not-issued',
            },
          });
          throw new AtlasError('SERVICE_UNAVAILABLE', {
            detail:
              'Sign-out could not be confirmed. ATLAS will keep trying to end your session; until ' +
              'then it may still be active. If this device is shared, close the browser.',
          });
        }

        if (!record) {
          // Nothing readable was stored (absent, or unreadable under this key), or the read
          // failed but the delete succeeded: the local session is gone either way.
          if (readFailed) {
            await recordAudit(request, {
              actor: { type: 'anonymous', id: 'anonymous' },
              action: 'auth.signed-out',
              resource: { type: 'session', id: 'portal' },
              outcome: 'success',
              metadata: {
                localSession: deleted ? 'revoked' : 'absent',
                'provider.grantRevocation': 'not-attempted',
                'provider.logout': 'redirect-issued',
              },
            });
            return { data: { endSessionUrl: oidc.endSessionUrl(null) }, meta: meta(request) };
          }
          return { data: { endSessionUrl: null }, meta: meta(request) };
        }

        const grantRevocation = await revokeProviderGrant(request, record);
        await recordAudit(request, {
          actor: { type: 'user', id: record.userId, displayName: record.displayName },
          action: 'auth.signed-out',
          resource: { type: 'session', id: 'portal' },
          outcome: 'success',
          metadata: {
            localSession: deleted ? 'revoked' : 'absent',
            'provider.grantRevocation': grantRevocation,
            'provider.logout': 'redirect-issued',
          },
        });
        return {
          data: { endSessionUrl: oidc.endSessionUrl(record.idToken) },
          meta: meta(request),
        };
      },
    );

    app.get(
      '/v1/session',
      { config: { rateLimit: policies.session } },
      async (request, reply): Promise<SuccessEnvelope<Session>> => {
        reply.header('cache-control', 'no-store');
        const session = await requireSession(request, reply);
        const principal = await principalOf(request, session);
        return { data: sessionView(session.record, principal), meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- view as issuer (ADR-040)
    app.put(
      '/v1/session/view-as',
      { config: { rateLimit: { ...policies.write, keyGenerator: sessionKey } } },
      async (request, reply): Promise<SuccessEnvelope<Session>> => {
        reply.header('cache-control', 'no-store');
        const session = await requireSession(request, reply);
        await checkCsrf(request, session.record);
        const body = startViewAsRequestSchema.safeParse(request.body);
        if (!body.success) {
          throw new AtlasError('VALIDATION_FAILED', {
            detail: 'Choose an issuer and an issuer role',
          });
        }
        const real = await realPrincipalOf(request, session.record);
        if (!canViewAs(real)) {
          metrics.accessDenied.inc({ reason: 'view-as-refused' });
          await recordAudit(request, {
            actor: {
              type: 'user',
              id: session.record.userId,
              displayName: session.record.displayName,
            },
            action: 'access.denied',
            resource: { type: 'api-route', id: 'PUT /v1/session/view-as' },
            outcome: 'denied',
            metadata: { reason: 'view-as-refused', method: request.method },
          });
          throw new AtlasError('FORBIDDEN', {
            detail: 'Only platform users who can read every issuer can view as an issuer',
          });
        }
        // The issuer must exist: asked of issuer-service as the user's own (real) access.
        const found = await context.clients['issuer-service']!.get<{
          data: { id: string; displayName: string };
        }>(`/v1/tenants/${encodeURIComponent(body.data.tenantId)}`, {
          correlationId: request.correlationId,
          userToken: session.record.accessToken,
          acceptStatus: (status) => status === 200 || status === 404,
        });
        if (found.status === 404) throw new AtlasError('NOT_FOUND', { detail: 'Issuer not found' });

        await endIssuerMode(request, session, 'control', 'switched');
        const previous = session.record.viewAs;
        if (previous && previous.tenantId !== body.data.tenantId) {
          await endIssuerMode(request, session, 'viewAs', 'switched');
        }
        const record: SessionRecord = {
          ...session.record,
          viewAs: { ...body.data, startedAt: Date.now() },
        };
        await persistSession(session.id, record, reply);
        await recordAudit(request, {
          actor: { type: 'user', id: record.userId, displayName: record.displayName },
          tenantId: body.data.tenantId,
          action: 'auth.view-as.started',
          resource: {
            type: 'session',
            id: 'portal',
          },
          outcome: 'success',
          metadata: {
            role: body.data.role,
            issuerName: found.body.data.displayName.slice(0, 200),
            previousRole: previous?.tenantId === body.data.tenantId ? previous.role : null,
          },
        });
        return { data: sessionView(record, narrowPrincipal(real, body.data)), meta: meta(request) };
      },
    );

    app.delete(
      '/v1/session/view-as',
      { config: { rateLimit: { ...policies.write, keyGenerator: sessionKey } } },
      async (request, reply): Promise<SuccessEnvelope<Session>> => {
        reply.header('cache-control', 'no-store');
        const session = await requireSession(request, reply);
        await checkCsrf(request, session.record);
        await endIssuerMode(request, session, 'viewAs', 'exited');
        const real = await realPrincipalOf(request, session.record);
        return { data: sessionView(session.record, real), meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- take control (ADR-040)
    // Opens the issuer workspace on one issuer with the user's own, unchanged permissions. It grants
    // nothing: platform permissions already apply to every issuer, and the services authorise each
    // request as before. It records when the user starts and stops working inside an issuer.
    app.put(
      '/v1/session/control',
      { config: { rateLimit: { ...policies.write, keyGenerator: sessionKey } } },
      async (request, reply): Promise<SuccessEnvelope<Session>> => {
        reply.header('cache-control', 'no-store');
        const session = await requireSession(request, reply);
        await checkCsrf(request, session.record);
        const body = takeControlRequestSchema.safeParse(request.body);
        if (!body.success)
          throw new AtlasError('VALIDATION_FAILED', { detail: 'Choose an issuer' });
        const real = await realPrincipalOf(request, session.record);
        if (!canViewAs(real)) {
          metrics.accessDenied.inc({ reason: 'control-refused' });
          await recordAudit(request, {
            actor: {
              type: 'user',
              id: session.record.userId,
              displayName: session.record.displayName,
            },
            action: 'access.denied',
            resource: { type: 'api-route', id: 'PUT /v1/session/control' },
            outcome: 'denied',
            metadata: { reason: 'control-refused', method: request.method },
          });
          throw new AtlasError('FORBIDDEN', {
            detail: 'Only platform users who can read every issuer can take control of one',
          });
        }
        const found = await context.clients['issuer-service']!.get<{
          data: { id: string; displayName: string };
        }>(`/v1/tenants/${encodeURIComponent(body.data.tenantId)}`, {
          correlationId: request.correlationId,
          userToken: session.record.accessToken,
          acceptStatus: (status) => status === 200 || status === 404,
        });
        if (found.status === 404) throw new AtlasError('NOT_FOUND', { detail: 'Issuer not found' });

        await endIssuerMode(request, session, 'viewAs', 'switched');
        if (session.record.control?.tenantId !== body.data.tenantId) {
          await endIssuerMode(request, session, 'control', 'switched');
          const record: SessionRecord = {
            ...session.record,
            control: { tenantId: body.data.tenantId, startedAt: Date.now() },
          };
          await persistSession(session.id, record, reply);
          session.record = record;
          await recordAudit(request, {
            actor: { type: 'user', id: record.userId, displayName: record.displayName },
            tenantId: body.data.tenantId,
            action: 'auth.control.started',
            resource: { type: 'session', id: 'portal' },
            outcome: 'success',
            metadata: {
              issuerName: found.body.data.displayName.slice(0, 200),
              platformRoles: real.platformRoles.join(',').slice(0, 500),
            },
          });
        }
        return { data: sessionView(session.record, real), meta: meta(request) };
      },
    );

    app.delete(
      '/v1/session/control',
      { config: { rateLimit: { ...policies.write, keyGenerator: sessionKey } } },
      async (request, reply): Promise<SuccessEnvelope<Session>> => {
        reply.header('cache-control', 'no-store');
        const session = await requireSession(request, reply);
        await checkCsrf(request, session.record);
        await endIssuerMode(request, session, 'control', 'exited');
        const real = await realPrincipalOf(request, session.record);
        return { data: sessionView(session.record, real), meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- platform health
    app.get(
      '/v1/platform/services',
      {
        config: {
          rateLimit: {
            max: rateLimitDefaults.healthAggregation.max,
            timeWindow: rateLimitDefaults.healthAggregation.timeWindowMs,
          },
        },
      },
      async (request, reply): Promise<SuccessEnvelope<PlatformServices>> => {
        const session = await requireSession(request, reply);
        const principal = await principalOf(request, session);
        if (!authorizer(principal).can('platform.health.read')) {
          throw new AtlasError('FORBIDDEN', { detail: 'Requires platform.health.read' });
        }
        const data = await collectPlatformHealth({
          urls: config.ATLAS_SERVICE_URLS,
          self: metadata.name,
          timeoutMs: config.HEALTH_PROBE_TIMEOUT_MS,
          correlationId: request.correlationId,
        });
        return { data, meta: meta(request) };
      },
    );

    // ---------------------------------------------------------------- API forwarding
    const forward = async (request: FastifyRequest, reply: FastifyReply) => {
      // Only canonical paths are forwarded with the gateway's service identity (upstream-path.ts).
      const forwardable = forwardablePath(request.url);
      if (!forwardable) throw new AtlasError('NOT_FOUND');
      const { pathname } = forwardable;
      const path = `${pathname}${forwardable.search}`;
      if (!SESSION_PATHS.test(pathname)) throw new AtlasError('NOT_FOUND');
      const session = await requireSession(request, reply);
      await checkCsrf(request, session.record);

      const target = await upstreamFor(request.method, pathname, async (permission) => {
        const principal = await principalOf(request, session);
        return authorizer(principal).tenantIds(permission) === 'all';
      });
      if (!target) throw new AtlasError('NOT_FOUND');

      // View as issuer is read-only (ADR-040). The services refuse writes too; this is the edge.
      const { viewAs } = session.record;
      if (viewAs && !['GET', 'HEAD'].includes(request.method)) {
        metrics.accessDenied.inc({ reason: 'view-as-read-only' });
        await recordAudit(request, {
          actor: {
            type: 'user',
            id: session.record.userId,
            displayName: session.record.displayName,
          },
          tenantId: viewAs.tenantId,
          action: 'access.denied',
          resource: {
            type: 'api-route',
            id: `${request.method} ${request.routeOptions.url ?? 'unmatched'}`.slice(0, 128),
          },
          outcome: 'denied',
          metadata: {
            reason: 'view-as-read-only',
            method: request.method,
            viewAsRole: viewAs.role,
          },
        });
        throw new AtlasError('FORBIDDEN', {
          detail: 'Read-only while viewing as an issuer. Exit view-as to make changes.',
        });
      }

      const outbound: Record<string, string> = {
        accept: 'application/json',
        [headers.correlationId]: request.correlationId,
        [headers.caller]: 'api-gateway',
        [headers.authorization]: `Bearer ${await tokens.token(target)}`,
        [headers.userToken]: session.record.accessToken,
        ...(viewAs ? { [headers.viewAs]: formatViewAsHeader(viewAs) } : {}),
      };
      const hasBody =
        request.body !== undefined && !['GET', 'HEAD', 'DELETE'].includes(request.method);
      if (hasBody) outbound['content-type'] = 'application/json';

      const send = async (): Promise<Response> => {
        try {
          return await fetch(`${config.ATLAS_SERVICE_URLS[target]}${path}`, {
            method: request.method,
            headers: outbound,
            ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
            signal: AbortSignal.timeout(config.UPSTREAM_TIMEOUT_MS),
          });
        } catch (error) {
          throw new AtlasError(
            (error as Error).name === 'TimeoutError'
              ? 'UPSTREAM_TIMEOUT'
              : 'DEPENDENCY_UNAVAILABLE',
            { cause: error },
          );
        }
      };
      let upstream = await send();
      // A cached service token can outlive a provider signing-key change: renew it once.
      if (upstream.status === 401 && tokens.invalidate) {
        tokens.invalidate(target);
        outbound[headers.authorization] = `Bearer ${await tokens.token(target)}`;
        upstream = await send();
      }
      reply.status(upstream.status);
      reply.header('cache-control', 'no-store');
      const type = upstream.headers.get('content-type');
      if (type) reply.type(type);
      if (upstream.status === 204) return reply.send();
      return reply.send(await upstream.text());
    };

    const proxied = [
      '/v1/tenants',
      '/v1/tenants/*',
      '/v1/identity/*',
      '/v1/audit/*',
      '/v1/dead-letters',
      '/v1/dead-letters/*',
    ];
    for (const url of proxied) {
      app.route({ method: ['GET'], url, config: { rateLimit: policies.read }, handler: forward });
      app.route({
        method: ['POST', 'PUT', 'PATCH', 'DELETE'],
        url,
        config: { rateLimit: { ...policies.write, keyGenerator: sessionKey } },
        handler: forward,
      });
    }
    for (const route of sensitiveRoutes) {
      app.route({
        method: route.method,
        url: route.url,
        config: { rateLimit: { ...policies.sensitive, keyGenerator: sessionKey } },
        handler: forward,
      });
    }
  },
});

function meta(request: FastifyRequest) {
  return { correlationId: request.correlationId, apiVersion: 'v1' };
}
