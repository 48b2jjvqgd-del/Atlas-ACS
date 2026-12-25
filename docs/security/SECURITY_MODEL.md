# Security model

> The foundations below exist so that security does not have to be retrofitted. **They do not make
> ATLAS secure for production use, and ATLAS is not PCI DSS or PCI 3DS compliant.** Items marked
> _Design_ are documented but not yet implemented; items marked _Implemented (Stage 1A)_ are built and
> covered by the automated tests named alongside them.

## Principles

1. **Least data.** Do not collect, store or log data that is not needed. Never store clear PANs.
2. **Least privilege.** Each service owns only its data; each user sees only their tenant(s) and only
   the functions their permissions allow.
3. **Backend enforcement.** Authorisation and tenant isolation are enforced by services. The portal
   hiding a menu item is usability, not control.
4. **Secure defaults.** Loopback binding, restrictive headers, small body limits, timeouts everywhere,
   no wildcard CORS, fail-closed configuration.
5. **Defence in depth.** Redaction at the logger _and_ discipline in code; validation in the API _and_
   constraints in the database.
6. **Traceability.** Every configuration change and every authentication decision will be attributable
   and reconstructable (requirement H).
7. **Portability of controls.** Controls depend on standard interfaces (OIDC, mTLS, PKCS#11/KMIP, OTLP),
   not on a specific vendor or employer system.

## Data classification

| Class                                          | Examples                                                                                                                       | Handling                                                                                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Restricted — authentication secrets**        | Passwords, OTP values, private keys, HSM credentials, service tokens, session cookies                                          | Never logged, never persisted in clear, never returned by APIs. Held in memory only for the minimum time.                                            |
| **Restricted — cardholder data**               | PAN, expiry date, cardholder name with PAN                                                                                     | Never logged; masked to at most first 6 / last 4 when displayed; never stored in clear (tokenisation/encryption design required before any storage). |
| **Restricted — sensitive authentication data** | CVV2/CVC2, track data, PIN data, authentication values (CAVV/AAV), 3DS ephemeral keys                                          | Never stored after authorisation-related use; never logged.                                                                                          |
| **Confidential**                               | Tenant configuration, fraud rules, audit records, user identities, transaction metadata without card data, device/browser data | Tenant-isolated; access-controlled; personal data handled under UK GDPR / GDPR.                                                                      |
| **Internal**                                   | Service metrics, non-sensitive logs, architecture documentation                                                                | Not public; no special handling.                                                                                                                     |
| **Public**                                     | Published API contracts, open-source code                                                                                      | —                                                                                                                                                    |

## What exists in Stage 0

| Control                         | Implementation                                                                                                                                                                                                          | Verified by                                 |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Environment-based configuration | Zod-validated env; fail closed; values never echoed                                                                                                                                                                     | `config.test.ts`, smoke test                |
| Secrets handling                | `NAME_FILE` convention; `.env` git-ignored, mode 600, generated per developer; `.env.example` placeholders only                                                                                                         | `security.test.ts`, `config.test.ts`        |
| Secure HTTP defaults            | Helmet (CSP `default-src 'none'`, nosniff, no-referrer, HSTS, CORP), no `x-powered-by`, 256 KiB body limit, request and keep-alive timeouts, `trustProxy: false`, `127.0.0.1` default bind                              | `app.test.ts`                               |
| CORS                            | Gateway only; explicit origin allow-list; never `*`                                                                                                                                                                     | `gateway.test.ts`                           |
| Rate limiting                   | Gateway: per-client limits on all API routes **including unmatched paths**; tighter limit on health aggregation; probes exempt                                                                                          | `gateway.test.ts`                           |
| Input validation                | Zod schemas at every boundary; RFC 9457 errors with field paths                                                                                                                                                         | `app.test.ts`, `contracts.test.ts`          |
| Error hygiene                   | Unexpected errors return a generic `INTERNAL_ERROR`; readiness reasons reduced to safe codes                                                                                                                            | `app.test.ts`, integration tests            |
| Secure logging                  | Key-based redaction + Luhn PAN scrubbing on every log line; no payload logging; `no-console` lint rule                                                                                                                  | `observability.test.ts`, `security.test.ts` |
| Correlation-ID safety           | Upstream IDs accepted only if well-formed (prevents header/log injection); request IDs never client-supplied                                                                                                            | `app.test.ts`                               |
| Containers                      | Non-root user, minimal production dependencies, exec-form entrypoint                                                                                                                                                    | CI `containers` job                         |
| Local infrastructure            | Host ports bound to `127.0.0.1`; generated passwords; Valkey `requirepass`                                                                                                                                              | `compose.yaml`                              |
| Supply chain                    | `pnpm audit` gate (high/critical) in CI; Dependabot (npm, actions, Docker, Compose); actions pinned by SHA; dependency build scripts denied unless allow-listed; pnpm minimum-release-age policy; lockfile frozen in CI | CI                                          |
| Portal                          | Same-origin API access (no CORS needed in production); nginx CSP `script-src 'self'`; `noindex`; no tokens in local storage (none exist yet)                                                                            | E2E, `nginx.conf`                           |

## What Stage 1A adds

| Control                                 | Implementation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Verified by                                                                                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Portal authentication                   | OIDC authorisation code + PKCE at the gateway (backend-for-frontend); state bound to the browser by a short-lived cookie; nonce checked; redirect targets restricted to same-origin paths                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `tests/system/authentication.test.ts`, browser journeys                                                                                                            |
| Session handling                        | Opaque 256-bit session id in a `__Host-` HttpOnly, Secure, SameSite=Lax cookie; tokens kept server-side in Valkey, AES-256-GCM encrypted, keyed by SHA-256 of the id; idle (30 min) and absolute (8 h) expiry; access-token refresh with single-flight; a fresh session id at every sign-in (any session the browser presented is destroyed); sign-out destroys the session, revokes the refresh token at the IdP (back-channel, best effort) and returns the IdP end-session URL; cookie parsing never throws: a malformed cookie value is ignored without affecting the others, and a session cookie that is not a well-formed id is cleared and never looked up (final review F-12) | `sessions.test.ts`, `gateway.test.ts`, `gateway-sessions.test.ts` (fixation, malformed cookies), system tests                                                      |
| CSRF                                    | Session-bound token in `x-atlas-csrf` (constant-time compare) plus Origin allow-list on every state-changing request; denials audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | system tests                                                                                                                                                       |
| MFA for platform administrators         | Platform users have TOTP enrolled (invitations require it; granting platform roles to an existing account requires enrolment at the IdP and ends its sessions); platform-wide permissions are honoured only when the sign-in `amr` contains a second factor (`otp`), in the gateway and in every service, in every environment; there is no setting that disables this (the `PLATFORM_MFA_REQUIRED` kill switch was removed, final review L-5, ADR-030)                                                                                                                                                                                                                                | `access.test.ts`, `identity-escalation.test.ts`, `account-lifecycle.test.ts`, `config.test.ts`                                                                     |
| Backend RBAC                            | Granular permissions in `@atlas/contracts`; roles in identity-service; every route declares an access policy or the service refuses to start; principals resolved server-side, never from IdP role claims; privilege ceiling and no self-change (ADR-036); permission scopes and read-only system roles enforced by the database (ADR-035)                                                                                                                                                                                                                                                                                                                                             | `access.test.ts`, `permissions.test.ts`, `navigation.test.ts`, `identity-escalation.test.ts`, `database-security.test.ts`                                          |
| Tenant isolation                        | Tenant context from the verified principal; path tenant ids only checked against it; cross-tenant → 404; strict request schemas reject smuggled tenant ids; PostgreSQL row-level security with a database-held, set-once context (ADR-034), an interim boundary (see "Tenant isolation"). Stage 1A covered four tables; the F-02 remediation (ADR-042, ADR-043; not independently verified) covers every tenant, outbox, directory and platform table and puts platform-wide scope on a separate, recorded login                                                                                                                                                                       | `tenant-isolation.test.ts`, `database-security.test.ts`, `database-tenant-isolation.test.ts`, `identity-tenant-isolation.test.ts`, `offboarding-isolation.test.ts` |
| Service-to-service authentication       | Client-credentials tokens per callee audience; callee verifies signature, issuer, audience, expiry and caller; per-route caller allow-lists; user token forwarded and verified independently; the gateway forwards only canonical paths, never `/internal/` routes (confused-deputy guard)                                                                                                                                                                                                                                                                                                                                                                                             | `access.test.ts`, `upstream-path.test.ts`, `service-security.test.ts`                                                                                              |
| Database least privilege (ADR-012 gate) | `atlas_migrator` owns schemas; one login role per service limited to its schema; no DDL, no `public`, no migration history; audit role append-only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `database-security.test.ts`                                                                                                                                        |
| Audit trail                             | Every administrative change, sign-in, sign-out, session expiry, failed sign-in (from the IdP) and access denial; transactional outbox; append-only hash-chained store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `audit.test.ts`, `issuer-management.test.ts`, `database-security.test.ts`                                                                                          |
| Rate limiting                           | Valkey-backed counters shared by gateway instances; per-address sign-in limit; per-session limits for reads, writes and sensitive changes, only for sessions that exist and are valid (bucket keyed by an HMAC of the id, never the id); any other request (no cookie, or an unknown, expired or malformed id) uses its client address's bucket, so rotating cookie values does not evade limits (final review L-2); per-instance fallback if Valkey fails                                                                                                                                                                                                                             | `rate-limit-store.test.ts` (unit and integration), `gateway-sessions.test.ts`, `rate-limit.test.ts`                                                                |
| Synthetic data only (ADR-033)           | Services always write `is_synthetic = true`; database constraints refuse non-synthetic issuers and users and email addresses outside reserved domains, for every role; not configurable by `ATLAS_ENV` or any flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `synthetic-data.test.ts`, `database-security.test.ts`, `synthetic.test.ts`                                                                                         |
| Secrets                                 | Every new secret generated by `pnpm setup:env`, supports `_FILE`; Keycloak realm uses `${ENV}` placeholders, a test asserts no literal secret is committed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `migrations.test.ts`                                                                                                                                               |

## Authentication and authorisation — _Implemented (Stage 1A)_

```
browser ──cookie──▶ nginx ──▶ api-gateway (BFF) ──service token (aud=callee) + user token──▶ service
                                 │   sessions in Valkey                                     │ verifies both tokens
                                 └── OIDC code + PKCE ◀──▶ Keycloak                         └── principal from identity-service
```

1. **Who you are** — Keycloak authenticates the person (password, plus TOTP for platform users). ATLAS
   never sees a password. The gateway exchanges the code, verifies the access token is one services will
   accept (`aud=atlas-api`, `azp=atlas-gateway`) and creates a session.
2. **What you may do** — identity-service is the system of record for users, roles, permissions and
   issuer memberships. A principal is resolved from the token subject on every request (cached for at
   most 10 seconds per service); role claims in tokens are ignored.
3. **Where** — permissions held through a platform role apply to every issuer; permissions held through
   an issuer membership apply to that issuer only. Platform-only permissions (e.g. `issuer.create`,
   `platform.users.manage`) can never be granted in an issuer role. identity-service checks this, and
   since the security remediation the database enforces it independently (ADR-035): a trigger refuses
   any role permission that is unknown, duplicated or not allowed at the role's scope, for every role
   including the schema owner; the catalogue it checks against (`identity.permission`) is copied from
   `@atlas/contracts` by the migration tool and is read-only for the service; system roles are
   read-only for the service (row-level security); assignment tables only accept roles of the right
   scope (composite foreign keys). identity-service is not ready if the database catalogue differs from
   the one it was built with.
4. **Escalation guards** — nobody can change their own roles or status, through any endpoint
   (including inviting their own email address) or change a role they hold; platform administration
   is capped at the caller's own platform permissions (granting or removing platform roles, changing a
   platform user's status, defining or changing roles — ADR-036); the last active Platform Super Admin
   cannot be removed or disabled; issuer user managers can assign only issuer roles. Refusals are
   audited.
5. **Promotion** — giving an existing account platform roles requires TOTP enrolment at the IdP if it
   has no second factor and ends its IdP sessions. Until it signs in with a second factor it holds no
   platform permission (point 1 of the MFA rule above), so a failed enrolment fails closed.
6. **Disabling** an account disables it at the IdP and ends its IdP sessions. Services refuse the
   account on its next request once the principal cache (≤ 10 s) expires; the gateway then destroys the
   portal session, and token refresh fails at the IdP.
7. **View as issuer** (ADR-040, _Proposed_) — a platform user with platform-wide `issuer.read` can
   narrow their own session to one issuer and one built-in issuer role. The gateway and every
   service apply the narrowed principal (never more than the user already holds), refuse all writes,
   and honour the `x-atlas-view-as` header only from api-gateway. Starting and ending are audited in
   the issuer's trail under the real user. **Take control** (same ADR) opens the issuer workspace
   on one issuer with the user's own permissions, unchanged, and allows changes; it grants nothing
   new, and taking and leaving control are audited in the issuer's trail.

## Logging rules

**Never log:** passwords, OTPs, authentication secrets, tokens, private keys, full card numbers, CVV/CVC,
track data, expiry dates, authentication values, ephemeral keys, or full request/event payloads.

Log identifiers (transaction ID, tenant ID, correlation ID) and outcomes instead. The redaction list is in
[`redaction.ts`](../../packages/security/src/redaction.ts); additions are welcome, removals need review.

## Service-to-service authentication — _Implemented (Stage 1A); production PKI Stage 7_

**Stage split.** Local service authentication (Keycloak client-credentials tokens, validation in the
service kit, per-route caller authorisation) is implemented in **Stage 1A**. Integration with production
company PKI (mTLS certificates) and the company token infrastructure belongs to **Stage 7**.

Implemented in Stage 1A (application layer):

- Each calling service has a Keycloak client (`atlas-svc-<service>`, client credentials). It requests a
  token per callee with scope `aud-<callee>`; Keycloak issues it only if that audience was granted to
  the caller, so the call graph is enforced at issuance (gateway → identity, issuer, audit; identity →
  issuer; issuer → identity; audit → identity).
- The callee verifies signature (cached JWKS, refreshed on unknown key ids), issuer, audience = itself,
  expiry (5 s tolerance), and the caller (`azp`) against the route's allow-list. Missing, forged, expired
  and wrong-audience tokens get 401; an unlisted caller gets 403 (audited).
- `x-atlas-caller` remains identification only.

**Credential rotation design.** Client secrets come from `SERVICE_CLIENT_SECRET` / `_FILE`. Rotation:
add a second secret in the IdP (Keycloak client-secret rotation keeps the old one valid for a grace
period), replace the secret file, restart the service, then expire the old secret. Signing keys rotate at
the IdP with no ATLAS change (unknown `kid` triggers a JWKS refetch). Hot reload without restart is a
Stage 7 secrets-management item.

Production target, in two layers (the transport layer is Stage 7):

1. **Transport — mutual TLS.** Every service presents a certificate identifying it (SPIFFE-style URI SAN
   `spiffe://atlas/<service>` or equivalent), issued by an internal CA with short-lived certificates.
   Can be provided by the platform (service mesh) or in-process; the services must not depend on which.
2. **Application — signed service tokens.** Callers obtain OAuth 2.0 client-credentials tokens (Keycloak
   locally) with `aud` set to the callee. The callee validates issuer, audience, expiry and signature, and
   authorises by caller identity per route (e.g. only `acs-core` may call `fraud-engine` assessment).

The service kit will expose both as configuration, so local development can run with relaxed settings
while every other environment runs with both enforced.

## Tenant isolation — _Implemented (Stage 1A)_

1. The tenant context comes from the **authenticated principal** (token claims mapped by
   identity-service), never from a client-supplied header, path or body parameter alone. A path tenant ID
   must match an authorised tenant of the principal.
2. Platform administrators act across tenants only through explicit, audited platform endpoints.
3. Tables do **not** uniformly carry a `tenant_id NOT NULL` column (see "Row-level security coverage by
   table" below): `issuer.tenant` _is_ the tenant (its `id`); `audit.audit_record.tenant_id` is
   nullable (`NULL` marks the platform chain); the outboxes carry the tenant only inside the event
   envelope (`envelope->>'tenantid'`), not as a column; `identity.user_account` has no tenant column
   (membership is in `identity.tenant_role_assignment`). Data access in issuer-, identity- and
   audit-service goes through `inScope()` (a tenant list only), `inPlatformScope()` (every tenant, on
   a separate platform login, for a catalogued reason) or `inAuthorisedScope()` (whichever the
   caller's permission allows); there is no helper that runs a query without declaring a scope.
   With the F-02 tenant-isolation remediation, every table that holds tenant-attributable or
   platform-only data has RLS, and the outboxes gain a `tenant_id` column generated from
   `envelope->>'tenantid'`.
4. PostgreSQL row-level security. Before the F-02 remediation it covered exactly **four** tables for
   tenant isolation: `issuer.tenant`, `issuer.tenant_configuration`,
   `identity.tenant_role_assignment` and `audit.audit_record`. The context is declared with
   `<schema>.begin_tenant_context()` and held by the database (ADR-034, DATA_MODEL.md). With no
   context declared in the current transaction, no rows are visible. (`identity.role` also has RLS,
   but only to keep system roles read-only; it is not a tenant boundary.)
   **F-02 remediation — _Implemented, Tested; not Independently verified, not Approved_.** RLS is
   added to `issuer.outbox` and `identity.outbox` (a tenant context may only append rows of its own
   declared tenants; reading, changing and deleting any row needs platform-wide scope), to
   `identity.user_account` (visible only through a membership in a declared tenant; a user created
   in a tenant context must hold a membership there when the transaction commits; changes need
   platform-wide scope; one declared cross-tenant lookup, `identity.user_directory_lookup`, returns
   only the id for one exact email), to `identity.user_invitation` (a tenant policy) and to the
   platform-only tables
   `identity.platform_role_assignment` and `identity.idp_event_cursor`. Platform-wide scope is a
   separate capability with its own database login (D-9, ADR-042), and issuer invitations do not
   disclose whether an account exists (D-15, ADR-043).
   Until this change is merged, `main` (`b8f1a2d`) still has no RLS on the two outboxes and
   `identity.user_account`: any statement run with the owning service's role sees all their rows.
5. Valkey keys and event envelopes (`tenantid`) carry the tenant.
6. Automated cross-tenant tests for every tenant-scoped endpoint: a principal of tenant A must receive
   `404` (not `403`, to avoid disclosing existence) for tenant B's resources.

**What row-level security guarantees, and what it does not.** Before the security remediation the
policies read the custom settings `atlas.scope` / `atlas.tenant_ids`. Any role can change those with
`set_config()`, so the guarantee was only against a query that _forgot_ its tenant predicate; a single
injected expression could widen a tenant-scoped transaction to every tenant. Now:

| Threat                                                                                                          | Protected?                                      | How / why not                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A query in tenant-scoped code that forgets its tenant predicate — on the four RLS tables                        | Yes                                             | Policies filter every row                                                                                                                                                                                                                                                                  |
| The same, on `issuer.outbox`, `identity.outbox` or `identity.user_account`                                      | **No** before the F-02 remediation; yes with it | On `main` these tables have no RLS. With the remediation: RLS (`tests/integration/database-tenant-isolation.test.ts`); not yet independently verified                                                                                                                                      |
| SQL injection inside a tenant-scoped request (one statement) — reading or writing the four RLS tables           | Yes                                             | `set_config`/`SET` have no effect; the context cannot be re-declared in the transaction; the context table is not readable or writable by the service role                                                                                                                                 |
| SQL injection inside a tenant-scoped request — reading the outboxes or `identity.user_account`                  | **No** before the F-02 remediation; yes with it | On `main`, no RLS: an injected sub-select in an issuer-scoped request could read other issuers' event envelopes (issuer-service, identity-service) or every user account (identity-service). No injection is known — every query is parameterised — but RLS gives no defence in depth here |
| Context leaking to the next request on a pooled connection (session or transaction pooling)                     | Yes                                             | Keyed on backend and transaction id, which is never reused                                                                                                                                                                                                                                 |
| One service reading or writing another service's schema or context                                              | Yes                                             | No `USAGE` on other schemas; functions revoked from `PUBLIC`                                                                                                                                                                                                                               |
| SQL injection inside a request already running platform-wide (platform administrator, relay)                    | No                                              | That transaction legitimately sees every tenant. It runs on the platform login and is recorded (D-9)                                                                                                                                                                                       |
| SQL injection, or a defect, on a service's ordinary login that tries to start its own platform-wide transaction | Yes, with the F-02 remediation (D-9)            | `begin_tenant_context` refuses `all`; only the platform login may execute `begin_platform_context`                                                                                                                                                                                         |
| A compromised service process using its own database credentials                                                | **No**                                          | Any service can declare any tenant list in its own schema. identity- and audit-service also hold their platform login in the same process. issuer-service does not: that login belongs to issuer-platform-service (ADR-042)                                                                |

Two further rows complete the picture:

| Threat                                                                                  | Protected? | How / why not                                                                                                                  |
| --------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Removing or replacing the context with a savepoint rollback inside a scoped transaction | Yes        | `inScope()` declares at the top level before any application statement; a rolled-back subtransaction cannot undo it            |
| Declaring another tenant's id, or one that does not exist                               | **No**     | The function checks the form of the declaration only; it has no way to know which tenants the end user may act for (see below) |

### Verified properties of the tenant context

All three implementations (`issuer`, `identity`, `audit`; migrations `*_tenant-context-hardening.sql`)
are identical in structure and are exercised with each service's own credentials by
`database-security.test.ts`:

| Property                                                      | Result                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Service roles cannot read or modify the context tables        | Confirmed for all three roles: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` are refused; the accessors return only the caller's own current context                                                    |
| Service roles cannot call another service's context functions | Confirmed: no `USAGE` on other schemas, and `EXECUTE` revoked from `PUBLIC`                                                                                                                                  |
| The context cannot be re-declared within a transaction        | Confirmed, including from an injected expression inside a statement and from inside a savepoint; `ROLLBACK TO SAVEPOINT` leaves it in place                                                                  |
| The context is tied to the backend and the transaction        | Confirmed: keyed on `pg_backend_pid()` and the top-level transaction id (`xid8`, 64-bit, never reused); concurrent connections see only their own                                                            |
| Pooled connections cannot leak context between requests       | Confirmed after `COMMIT`, `ROLLBACK` and implicit single-statement transactions, and through the service pool used by `inScope()`                                                                            |
| Session settings (`set_config`, `SET`) affect visibility      | No: no policy reads a setting (`migrations.test.ts` checks every policy)                                                                                                                                     |
| A service's ordinary login can declare platform-wide scope    | No, since D-9: `begin_tenant_context` refuses `all` and `begin_platform_context` is not executable by it (`database-tenant-isolation.test.ts`, every login and schema)                                       |
| A compromised service can declare arbitrary tenant ids        | **Yes.** Any syntactically valid tenant list, including other or non-existent tenants; and platform-wide scope where the process also holds a platform login (identity-, audit- and issuer-platform-service) |

### Privileged-access register (D-9)

_Implemented, Tested; not Independently verified._ Every reason for which a service may declare
platform-wide (cross-tenant) database scope. The register, the `platformReasons` type in
`packages/service-kit/src/data/scope.ts`, the call sites in the code and the
`platform_access_reason` tables must all agree: `platform-scope.test.ts` fails if any one of them
changes alone, and `database-tenant-isolation.test.ts` checks the deployed tables. Changing a row
here is therefore part of adding a privileged path, and needs a security review.

"Routine" reasons are logged as hourly aggregates per login, connection and reason; the others get
one row per declaration.

| ID  | Reason                             | Schemas                      | Routine | Call sites                                                    | Why platform-wide scope is needed                                                                                                                                                                                                                                                                           |
| --- | ---------------------------------- | ---------------------------- | ------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | `outbox.relay`                     | issuer, identity, audit, ops | yes     | `packages/service-kit/src/data/outbox.ts`                     | One relay publishes the events of every issuer and of the platform, in insertion order                                                                                                                                                                                                                      |
| P2  | `denial.platform-chain`            | issuer, identity, audit, ops | yes     | `packages/service-kit/src/audit.ts`                           | A refused request that belongs to no issuer is recorded on the platform chain. Entries with an issuer use that issuer's tenant scope. issuer-service, identity-service and audit-service hold no platform login and use `<schema>.append_platform_denial`, which accepts only such an event of that service |
| P3a | `audit.append`                     | audit                        | yes     | `services/audit-platform-service/src/service.ts`              | The consumer appends to the chain of whichever issuer an event names, and to the platform chain                                                                                                                                                                                                             |
| P3b | `audit.platform-read`              | audit                        | no      | `services/audit-platform-service/src/service.ts`              | Platform audit search and verification, for holders of the platform-wide permission                                                                                                                                                                                                                         |
| P4a | `principal.resolve`                | identity                     | yes     | `services/identity-platform-service/src/service.ts`           | A person's issuers are not known until their memberships have been read                                                                                                                                                                                                                                     |
| P4b | `identity.platform-administration` | identity                     | no      | `services/identity-platform-service/src/service.ts`           | Platform roles and platform users belong to no issuer                                                                                                                                                                                                                                                       |
| P4c | `identity.account-status`          | identity                     | no      | `services/identity-platform-service/src/service.ts`           | Authorising the change needs the target's memberships in every issuer                                                                                                                                                                                                                                       |
| P5  | `idp.event-sync`                   | identity                     | yes     | `services/identity-platform-service/src/idp-events.ts`        | Identity-provider events name a subject, not an issuer                                                                                                                                                                                                                                                      |
| P6  | `offboarding.due-scan`             | issuer                       | yes     | `services/issuer-platform-service/src/service.ts`             | Finds the ids of due issuers only. Each completion runs in that issuer's tenant scope (ADR-041)                                                                                                                                                                                                             |
| P7  | `issuer.platform-read`             | issuer                       | no      | `services/issuer-platform-service/src/service.ts`             | Lists issuers for holders of the platform-wide permission                                                                                                                                                                                                                                                   |
| P8  | `invitation.due-scan`              | identity                     | yes     | `services/identity-platform-service/src/invitation-worker.ts` | Finds the ids of due invitations, and deletes those whose person has signed in. Each invitation is processed in its issuer's tenant scope (ADR-043)                                                                                                                                                         |
| P9  | `dead-letter.ingest`               | ops                          | yes     | `services/custody-service/src/ingest.ts`                      | A dead-letter queue holds messages of every issuer; each is stored for its owner (ADR-039)                                                                                                                                                                                                                  |
| P10 | `dead-letter.platform-read`        | ops                          | no      | `services/custody-service/src/service.ts`                     | Counts per owner, and the list of dead letters that belong to no issuer. An issuer's are listed in its own tenant scope; platform-wide scope is refused for them                                                                                                                                            |
| P11 | `dead-letter.platform-replay`      | ops                          | no      | `services/custody-service/src/replay.ts`                      | Dead letters of the platform belong to no issuer. An issuer's are replayed in its own tenant scope; platform-wide scope is refused for them                                                                                                                                                                 |
| P12 | `dead-letter.request-sweep`        | ops                          | yes     | `services/custody-service/src/requests.ts`                    | Finds the ids of privileged dead-letter requests whose window has passed, for every owner. Each is then closed in its owner's own scope, with an audit event                                                                                                                                                |
| P13 | `dead-letter.retention`            | ops                          | yes     | `services/custody-service/src/requests.ts`                    | Retention (D-2, D-3) reaches every owner's custody rows. The function purges or deletes only what its time has come for, in terminal states only, and triggers refuse anything younger                                                                                                                      |
| P14 | `dead-letter.platform-request`     | ops                          | no      | `services/custody-service/src/requests.ts`                    | Requests, decisions, cancellations and executions on dead letters that belong to no issuer (including unattributable ones). An issuer's are handled in its own tenant scope                                                                                                                                 |

**What is recorded.** `<schema>.platform_access_log` holds the database login, application name,
backend, transaction id, reason, correlation id, actor, tenant (if any), first and last time, and a
count. A row means the transaction committed. A declaration whose transaction rolled back appears
only in the PostgreSQL server log, and a refused one only as a server-log error. No credentials,
tokens, email addresses or payloads are recorded. No service login can read or change the log; its
owner cannot change, truncate or (for 400 days) delete entries while the guard triggers exist. The
owner (`atlas_migrator`) and a superuser could drop those triggers: the log is tamper-resistant
against the services, not against a database administrator. Nothing alerts on the log yet.

_Update (22 December 2026)._ Each successful declaration now also increments the metric
`atlas_platform_scope_declared_total{reason,routine}` (`packages/service-kit/src/data/scope.ts`,
`runtime.ts`). Six Prometheus rules (`infrastructure/monitoring/prometheus/rules/atlas-isolation.rules.yml`,
tested with promtool in CI job `monitoring-rules`) fire on: repeated cross-issuer refusals, a service caller
that is not allowed, platform scope declared by a process that should not hold it, any non-routine
declaration, unusual volume of them, and dead-letter replays. These are foundations only. No Alertmanager or
notification route exists, so nobody is notified yet, and the log itself is still not alerted on. The rules
read metrics, which a compromised process could stop emitting; the log in the database remains the record.

**Direct access to all rows without a declaration.** `atlas_migrator` owns the tables and is exempt
from RLS. It is used only for migrations, grants, the permission-catalogue synchronisation and
development seeds, never by a running service.

### Row-level security coverage by table

Every table in the three schemas that use a tenant context, as implemented on `main` following the
Stage 1A merge (PR #7, commit `04f57b2`; migrations under `database/migrations/`). "Tenant data"
means rows attributable to one issuer.

| Table                               | Tenant data?                  | Tenant column                        | RLS                                                          | Implication of the current state                                                                                                                                                                                                                                                                                  |
| ----------------------------------- | ----------------------------- | ------------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issuer.tenant`                     | Yes                           | `id` (the row is the tenant)         | **Yes**                                                      | Rows outside the declared context are invisible                                                                                                                                                                                                                                                                   |
| `issuer.tenant_configuration`       | Yes                           | `tenant_id NOT NULL`                 | **Yes**                                                      | As above, for reads and writes                                                                                                                                                                                                                                                                                    |
| `issuer.outbox`                     | Yes (event envelopes)         | None (`tenantid` inside `envelope`)  | **No** before the F-02 remediation; yes with it              | On `main`, any issuer-service statement sees every issuer's event envelopes (tenant id, actor, action, resource, before/after values of allow-listed fields), pending and for 7 days after publishing. With the remediation: generated `tenant_id`; tenant contexts append own rows only; all else platform scope |
| `identity.tenant_role_assignment`   | Yes                           | `tenant_id NOT NULL`                 | **Yes**                                                      | Memberships outside the declared context are invisible                                                                                                                                                                                                                                                            |
| `identity.user_account`             | Yes (users of every issuer)   | None (membership in the table above) | **No** before the F-02 remediation; yes with it              | On `main`, any identity-service statement sees every user of every issuer: email, display name, status. With the remediation: visible through a membership in a declared tenant; declared lookup for invitations (D-15)                                                                                           |
| `identity.user_invitation`          | Yes (invited emails, roles)   | `tenant_id NOT NULL`                 | Added by the remediation, with RLS                           | Invitations waiting for the background worker, and those whose person has not signed in (ADR-043)                                                                                                                                                                                                                 |
| `identity.outbox`                   | Yes (event envelopes)         | None (`tenantid` inside `envelope`)  | **No** before the F-02 remediation; yes with it              | On `main`, any identity-service statement sees every issuer's event envelopes, including invited email addresses, pending and for 7 days after publishing. With the remediation: as `issuer.outbox`                                                                                                               |
| `identity.role`                     | No (role definitions, shared) | None                                 | Yes, but only to keep system roles read-only                 | Not a tenant boundary                                                                                                                                                                                                                                                                                             |
| `identity.platform_role_assignment` | No (platform memberships)     | None                                 | No before the F-02 remediation; with it, platform scope only | Platform data; protected by the application's authorisation and ADR-036                                                                                                                                                                                                                                           |
| `identity.permission`               | No (catalogue)                | None                                 | No (read-only for the service by grant)                      | —                                                                                                                                                                                                                                                                                                                 |
| `identity.idp_event_cursor`         | No                            | None                                 | No before the F-02 remediation; with it, platform scope only | —                                                                                                                                                                                                                                                                                                                 |
| `audit.audit_record`                | Yes (and platform records)    | `tenant_id`, **nullable** (platform) | **Yes** (select and append)                                  | Platform records are visible only with platform-wide scope                                                                                                                                                                                                                                                        |
| `<schema>.tenant_context`           | Context store (ADR-034)       | `tenant_ids`                         | Not reachable by service roles at all                        | —                                                                                                                                                                                                                                                                                                                 |

The three rows marked **No** before the remediation are final review finding **F-02**, a Stage 1B
entry condition: Stage 1B adds authentication transaction data, which would flow through these
outboxes. The remediation covers all three. An automated catalogue test
(`database-tenant-isolation.test.ts`, "isolation catalogue") fails on any table in any of the nine
service schemas that is not classified, or whose recorded control is missing. It is not
independently verified, so **F-02 stays open**.

#### F-02 requirement (open; Stage 1B entry condition)

The same requirement as ROADMAP "Stage 1B entry conditions", item 1. **Status (15 December 2026):**

| Part                                                 | Implemented | Tested | Independently verified | Approved                                          |
| ---------------------------------------------------- | ----------- | ------ | ---------------------- | ------------------------------------------------- |
| Database tenant isolation and D-9 (ADR-042)          | Yes         | Yes    | **No**                 | With conditions; met for issuer-service only      |
| D-15 invitations, asynchronous (ADR-043)             | Yes         | Yes    | **No**                 | **No** (timing version rejected)                  |
| Dead letters ([finding](F02_DEAD_LETTER_CUSTODY.md)) | **No**      | **No** | **No**                 | ADR-039 design only; isolation slice to authorise |

Evidence: [F02_COMPLETION_REPORT.md](F02_COMPLETION_REPORT.md). The requirement stays **open**.

- **Required outcome:** no issuer can reach another issuer's tenant-attributable data through
  application queries, outbox records, user-directory access or other database access paths, with
  the protection enforced in the database. All tenant-attributable data is protected, including the
  exposure in `issuer.outbox`, `identity.outbox` and `identity.user_account`.
- **Threat scope: in scope.** Cross-tenant access through the platform's normal database paths:
  - request-handling queries, including incorrect or missing tenant filters;
  - database functions;
  - background jobs;
  - outbox writing, relaying, retry and retention;
  - user-directory access;
  - any other path that could expose one issuer's tenant-attributable data to another issuer.

  Work that legitimately needs cross-tenant access (for example the outbox relay, the audit
  consumer and platform administration) must declare that scope explicitly. Tests must show that
  tenant-scoped paths cannot obtain it.

- **Threat scope: separately tracked, not part of F-02.** A fully compromised service process or
  service identity: code that runs its own transactions with the service's credentials, declares
  or manipulates its own database tenant context, or misuses those credentials. The current
  database-held tenant context cannot prevent this. It validates only the form of a declaration,
  not the end user's entitlement (ADR-034, "Limits, stated plainly"; SECURITY_MODEL "The remaining
  boundary, precisely"). It is tracked as a production-hardening item ("A tenant context that a
  compromised service cannot widen"). This exclusion is **not** an acceptance of cross-tenant access
  through normal application paths, and it does not narrow the required outcome above.
- **Implementation decision (implemented as RLS plus one declared lookup, ADR-042; approved with
  conditions):** the F-02 design and implementation work selects the
  mechanism, and the choice needs owner approval. The options are:
  - tenant-isolation RLS;
  - tenant-scoped database functions for the user directory;
  - data minimisation;
  - prompt purging of published outbox payloads;
  - a combination of these.

  Whatever is chosen must meet the outcome for every row. **Unpublished outbox rows are covered**:
  rows pending publication, rows awaiting retry, and rows set aside after repeated failure must be
  protected for their whole lifetime. Purging published payloads reduces retention only; **on its own
  it is not sufficient protection**.

- **Tenant-isolation control catalogue.** SECURITY_MODEL "Row-level security coverage by table" is
  extended into a catalogue. It lists every table in the tenant-context schemas, whether the table
  holds tenant-attributable data and, for each such table:
  - the database-enforced control applied, for example:
    - an RLS policy keyed on the tenant;
    - no direct privilege for the service role, with access only through tenant-scoped functions;
    - minimisation, so that the table holds no tenant-attributable content;
  - the tests that prove the control.
- **Automated catalogue test**, run against the migrated database. It fails if:
  - any table in those schemas is missing from the catalogue, including tables added later;
  - a table catalogued as holding tenant-attributable data has no control recorded;
  - the recorded control is not present in the database (for example RLS not enabled or no
    policy, or the service role still holding direct privileges on a function-only table).
- **Automated cross-tenant tests** for every catalogued table and every in-scope path. Using the
  service's own database role in a tenant-A context:
  - reading tenant-B rows returns nothing, and writing, changing or deleting them fails;
  - for the outboxes, this covers rows in every state (pending, retrying, set aside, and published
    but retained);
  - for minimised tables, a test asserts that no tenant-attributable content is stored.
- No claim of universal RLS coverage, or of complete tenant isolation, until this is independently
  reviewed.

#### F-02 implementation acceptance matrix

The owner approved the F-02 design for dead-letter custody, replay, discard and break-glass
retirement on 2026-12-09 (ADR-039, _Accepted (design)_). **Nothing below is implemented, and all 22
gates are open.** A gate passes only when its test has run against the named real service in CI at a
recorded commit and an independent reviewer has checked the evidence. Ninth-pass prototype results
are design evidence and pass no gate. "PostgreSQL" means `postgres:18.6-alpine` as pinned in
`compose.yaml`; "RabbitMQ" means RabbitMQ 4.4.1 pinned by an owner-approved immutable digest (AM-17).
The "F-02 activity" column refers to the proposed F-02 implementation sequence, F02-S0 to F02-S7
(F02-S0 preconditions, F02-S1 digest and catalogue, F02-S2 custody core, F02-S3 requests and
approvals, F02-S4 broker identity and topology, F02-S5 ingest and executor, F02-S6 retention, discard
and retirement, F02-S7 closing review; summary in ROADMAP "F-02 design status and proposed implementation
sequence"). The sequence is a proposal awaiting separate owner approval, and each activity requires
explicit owner authorisation before work on it begins.

**Design reference.** The ninth-pass identifiers used below are defined in the owner's design
document "ATLAS F-02 – ninth-pass design validation" (2026-12-09), which is held outside the
repository. They are: open items O-1 to O-3, residual risks R-01 to R-12 and R-IDEM, assumptions A-1
to A-5, broker checks B1–B24, crash points K1–K13, state transitions T1–T12 and findings N9-05 to
N9-12. Referencing that document does not pass, narrow or close any gate. A gate can pass only once
every definition and expected result it relies on is recorded in the repository, so that the gate
can be assessed from the repository alone.

**Open owner decision: approval freshness limit.** ADR-039 and the ADR-030 amendment require
approvers to have authenticated within an approval freshness limit. D-1 to D-11 do not set its value.
It remains an open owner decision and must be decided and recorded before F02-S3 begins; AM-14
cannot pass without it.

**Scope.** This matrix covers the ADR-039 design only. It does not cover `issuer.outbox`,
`identity.outbox` or `identity.user_account`: their tenant isolation is covered by the F-02
requirement above and ADR-042.

**Current behaviour.** None of the controls below is enforced. Dead letters stay in the broker DLQs
and are replayed directly (MESSAGING.md). Issuer offboarding is a single-person operation: one user
holding `issuer.status.manage` requests it, the issuer becomes `offboarding` (pending, cancellable)
and issuer-platform-service sets `offboarded` when the grace period ends (ADR-041). The two-person offboarding
decision is approved design only, until F02-S6 and gates AM-13 and AM-18 pass.

**Approval rules (ADR-039).** Replay: two-person in production; single-person only in non-production
deployments whose `ops.allowed_approval_mode` lists it. Discard: two-person in every environment.
Offboarding decision: two-person in every environment. Break-glass retirement: two-person in every
environment; the approver differs from the requester and from both offboarding approvers; refused
until 7 calendar days after the offboarding decision was executed. Production approvers need `hwk`.

| Gate  | Covers                                                       | Required test and evidence                                                                                                                                                                                                                                                                                                                       | Real service         | F-02 activity                                              |
| ----- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- | ---------------------------------------------------------- |
| AM-01 | D-1 replay limit                                             | A 4th attempt reservation is refused by both the `CHECK` and the composite foreign key, each tested with the other disabled; concurrent reservations never exceed 3                                                                                                                                                                              | PostgreSQL           | F02-S2                                                     |
| AM-02 | D-4, D-5, O-2                                                | `replay_send` refuses a send outside `send_window`, a `send_seq` above 1 + `auto_resend_limit`, and a send violating `(send_seq = 1) = (authorised_by = 'claim')`                                                                                                                                                                                | PostgreSQL           | F02-S2                                                     |
| AM-03 | D-11                                                         | A claim after `expires_at` (24 h) or `execute_before` (4 h) is refused; times from the database clock; short-TTL fixtures, no clock shifting                                                                                                                                                                                                     | PostgreSQL           | F02-S3                                                     |
| AM-04 | RFC 8785 digest, R-11                                        | Published cyberphone vectors at a pinned commit; Trail of Bits `rfc8785` oracle in CI; duplicate keys, lone surrogates and non-NFC input rejected; the full 100-million-line ES6 number file                                                                                                                                                     | none (library)       | F02-S1                                                     |
| AM-05 | Digest bound to columns                                      | `CHECK` refuses a row whose digest is not the SHA-256 of its JCS text, or whose text disagrees with the enforcement columns                                                                                                                                                                                                                      | PostgreSQL           | F02-S1                                                     |
| AM-06 | O-1, N9-05, N9-06                                            | Claim/revoke/execute race of at least 1,000 iterations with diagnostics captured; no empty or inconsistent result; outcome counts recorded                                                                                                                                                                                                       | PostgreSQL           | F02-S3                                                     |
| AM-07 | End-to-end crash matrix K1–K13                               | Kill the executor at each crash point; assert custody state, no loss, duplicates within the bound                                                                                                                                                                                                                                                | PostgreSQL, RabbitMQ | F02-S5                                                     |
| AM-08 | Generations, occurrence key, N9-07                           | Re-dead-lettering creates a new generation; repeated ingest of one occurrence is a no-op; an unknown attempt reference leaves no orphan row                                                                                                                                                                                                      | PostgreSQL           | F02-S2                                                     |
| AM-09 | State machine T1–T12                                         | Every allowed transition succeeds; every other pair is refused; `discarded` has no exit                                                                                                                                                                                                                                                          | PostgreSQL           | F02-S2                                                     |
| AM-10 | R-IDEM, R-03, A-4                                            | Every consumer of a replayable subscription is fed an already-applied event and a duplicate send; no second side effect                                                                                                                                                                                                                          | PostgreSQL, RabbitMQ | F02-S5                                                     |
| AM-11 | D-2, D-3, O-3                                                | Payloads purged at 30 days only in terminal states; metadata at 400 days; non-terminal records never purged; audit chain intact                                                                                                                                                                                                                  | PostgreSQL           | F02-S6                                                     |
| AM-12 | D-7, O-3                                                     | Discard needs two people in every environment; the payload is purged only after the authorised discard succeeds; metadata and audit evidence kept; replay of a discarded record refused                                                                                                                                                          | PostgreSQL           | F02-S6                                                     |
| AM-13 | Approval rules (replay, discard, offboarding, retirement)    | Replay: approver ≠ requester in production and single-person mode refused there; single-person replay only in non-production where `ops.allowed_approval_mode` lists it. Discard, offboarding decision and retirement: two-person in every environment, single-person attempts refused. One approval per person                                  | PostgreSQL           | F02-S3 (replay); F02-S6 (discard, offboarding, retirement) |
| AM-14 | Authentication freshness, D-6, A-1                           | `auth_time` read from verified tokens, not session creation; `max_age` and `prompt=login` yield a new `auth_time`; refresh keeps it; WebAuthn mapped to `hwk`; production refuses `otp`-only approvers; tested against the freshness limit once the owner has decided it                                                                         | Keycloak, PostgreSQL | F02-S3                                                     |
| AM-15 | F-02 catalogue coverage, R-09, R-10                          | Catalogue test reads the `pg_rewrite` rule tree; every negative fixture fails it; unknown node tags fail closed; `reg*` and `oid` types refused; `pg_depend` cross-check; custody tables catalogued                                                                                                                                              | PostgreSQL           | F02-S1, then every activity                                |
| AM-16 | Broker isolation B1–B24, part of entry condition 4, A-2, A-3 | Per-service users; least-privilege permissions; forged `user-id` refused; audit-service checks the producer; the custody secret is mounted only in the custody workload                                                                                                                                                                          | RabbitMQ             | F02-S4                                                     |
| AM-17 | Pinned broker gate                                           | All required broker verification passes on the owner-approved `rabbitmq:4.4.1-management-alpine@sha256:<approved digest>`: ADR-038 facts, B1–B24, R-04, N9-12 and the F02-S4 and F02-S5 isolation and adversarial tests (AM-07, AM-10, AM-16, AM-19, AM-20, AM-22); the running image digest is verified in each run; 4.4.0 results do not count | RabbitMQ             | passes no earlier than F02-S5; F02-S0 is a baseline only   |
| AM-18 | Retirement, D-8, D-9, R-07                                   | `offboarded` status alone refused; a two-person offboarding decision digest required; the approver differs from both offboarding approvers; refused before 7 days; outbox snapshot recorded                                                                                                                                                      | PostgreSQL, Valkey   | F02-S6                                                     |
| AM-19 | R-04                                                         | A static test finds no purge or delete call in custody code; the depth-versus-events alarm fires on a test purge                                                                                                                                                                                                                                 | RabbitMQ             | F02-S4                                                     |
| AM-20 | D-10, R-05                                                   | Runtime users have no configure permission; a consumer fails closed if its queue is missing; only the deploy job holds `topology_deploy`                                                                                                                                                                                                         | RabbitMQ             | F02-S4                                                     |
| AM-21 | F-02 cross-tenant, R-08                                      | In a tenant-A context the service role cannot read, change or delete tenant-B custody, request and approval rows in any state                                                                                                                                                                                                                    | PostgreSQL           | F02-S1, F02-S2                                             |
| AM-22 | R-06                                                         | Revocation after a claim stops further automatic re-sends; an in-flight send completes within `send_window`                                                                                                                                                                                                                                      | PostgreSQL, RabbitMQ | F02-S5                                                     |

**Pinned broker gate (AM-17).** The ninth-pass broker results came from RabbitMQ 4.4.0 and do not
satisfy it. F02-S0 resolves the `rabbitmq:4.4.1-management-alpine` digest again, verifies the
multi-platform index and each platform manifest CI uses, records the index digest and the
platform-specific manifest digests, and presents the proposed pin for explicit owner approval before
`compose.yaml` or CI configuration is changed. F02-S0 may then run `broker-restart.test.ts` and
`messaging-migration.test.ts` on the approved image as a **preliminary baseline**; that does not pass
AM-17. Every test run verifies the digest of the image the running container actually used and fails
on a mismatch. A later change of image or digest reopens AM-17 and every broker gate that depends on
it. A digest resolved during design (2026-12-09) is reference information only and is not approved.

**Traceability of the ninth-pass items.** Open items: O-1 → AM-06; O-2 → AM-02; O-3 → AM-11, AM-12,
AM-18. Residual risks: R-01 (a compromised API or executor can forge assertions) is outside F-02 and
tracked under production hardening; R-02 (one person, two accounts) → AM-14 plus joiner review;
R-03 → AM-07, AM-10; R-04 → AM-19; R-05 → AM-20; R-06 → AM-22; R-07 → AM-18; R-08 → AM-11, AM-21;
R-09, R-10 → AM-15; R-11 → AM-04; R-12 → AM-13. Assumptions: A-1 → AM-14; A-2, A-3 → AM-16;
A-4 → AM-10; A-5 (the reviewed eighth-pass text) → reviewer sign-off.

**Slice B increment B1 against these gates (22 December 2026).** Increment B1 implements AM-05, and
implements AM-03 and AM-13 for replay and discard, in migration
`ops/20261222090000_custody-two-person-approval`, with tests in
`tests/integration/dead-letter-approval.test.ts`. AM-04 is narrowed: the canonical form covers only the
shapes slice B produces (strings and arrays of strings, no numbers), and is checked against the
reference's output in the tests. That is not the vector-and-oracle gate above, and the narrowing needs the
reviewer's acceptance ([F02_SLICE_B_DESIGN.md](F02_SLICE_B_DESIGN.md)). AM-14 needs the freshness limit,
which is open owner decision B-1. AM-06, AM-07, AM-15, AM-18 and AM-22 belong to increment B2. **No gate is
recorded as passed** until it has been independently reviewed against the ninth-pass definitions.

### The remaining boundary, precisely

**Interim boundary.** The database-held tenant context (ADR-034) is an **interim** control, not the
target design. The service process declares the context itself, so the database can check the _form_
of a tenant list, not whether the end user is entitled to it. Since D-9 the database does separate
tenant-scoped from platform-wide work by login. Two limitations remain:

- **It defends against defects inside a request, not against a compromised process.** It stops a
  query that forgets its tenant predicate, an injected statement that tries to widen or replace the
  declared context, and any attempt by the ordinary login to declare platform-wide scope. It does not
  stop code that controls the whole service process. In identity- and audit-service that process holds
  both logins; in issuer-service it holds the ordinary one only.
- **Correctness of a tenant list depends on the application.** Whether the declared tenants are the
  right ones depends on application code (the verified principal, the route's access policy,
  `tenantScope()` and `scopeFor()`).

For issuer-service the split of deployables is done. The rest of the production design (ADR-034 options: split platform-wide and tenant-scoped deployables and roles,
and/or a context signed by a component the service does not control) is not chosen yet.

**What the database prevents.** For every statement executed by a service role: seeing or changing a
row of any tenant, outbox, directory or platform table outside the declared context (before the F-02
remediation, only the four tables in point 4 above); declaring platform-wide scope on an ordinary
login; widening, replacing or removing the context once declared in
a transaction; carrying a context into another transaction or connection; using another service's
schema, tables or context function; reading or writing the context table; disabling RLS or triggers
(the service role owns nothing). Independently of the context, and even against the service's own
credentials: updating or deleting audit records; changing configuration versions; creating
non-synthetic issuers or users; giving a tenant role a platform-only, unknown or duplicate
permission; changing system roles or the permission catalogue.

**What the application prevents.** Which scope is declared. A request's scope is derived from the
verified principal — a token verified against the IdP, the principal resolved by identity-service —
after the route's deny-by-default access policy has checked the permission and, for tenant routes,
that the path tenant is one of the principal's issuers (otherwise `404`, audited). `tenantScope()` and
`scopeFor()` only ever receive tenant ids that passed that check. Platform-wide scope is declared only
at the sites in the privileged-access register above. `GET /v1/identity/roles`, whose policy requires
only an active user, runs with an empty tenant list (`identity.role` holds no tenant data).
`POST /v1/identity/users/:userId/status` reads the target's memberships platform-wide and then
authorises in the handler (platform user management for platform users; `issuer.users.manage` in
_every_ issuer of an issuer user) before it changes anything. A caller who manages none of the
target's issuers gets the same `404` as for an unknown id.

**What a compromised service process could still do.** Code running with a service's database
credentials (remote code execution in the service, a malicious dependency, a leaked password) can open
its own transactions in **its own schema** and declare any tenant list, and platform-wide scope if the
process holds the platform login: read and change every issuer and configuration
(issuer-platform-service; issuer-service only for issuers whose id the attacker knows), every user, membership and custom role (identity-service, within the
permission-scope rules), or read every audit record and append records with valid hashes
(audit-service). It cannot reach another service's schema, and the context-independent rules above
still hold. Containing a compromised process is the job of the controls around it (separate
credentials per service, no shared roles, monitoring), not of RLS.

The database is not the only thing a service's credentials reach. A compromised **identity-service**
also holds Keycloak `realm-management` rights (`manage-users`, `view-users`, `view-events`) and is the
system of record for role assignments, so it amounts to control of the platform — see "Known
limitations". Compose also gives every service the shared Valkey and RabbitMQ credentials, except
that issuer-service has neither and issuer-platform-service has no Valkey one (same section).

**Why platform-wide scope remains necessary.** Several legitimate operations are not tied to one
tenant: the audit consumer appends events for every issuer (its insert policy requires `all`);
identity-service resolves a principal by reading the user's memberships across all issuers;
platform administrators (platform-wide permission, MFA required) list and manage every issuer and
user; access-denied events with no business change are recorded in their own platform-wide
transaction. Since D-9 each of these
uses a separate database login and a catalogued, recorded reason. For the issuer schema it also runs in
a separate process; in identity- and audit-service it shares the process with tenant-scoped requests.

**Why the database cannot tell legitimate from compromised.** The database sees a login role and a
function call. A platform administrator's request and a compromised process produce the same call,
with the same (platform) credentials. The end user's identity and permissions are
verified in the application; nothing reaches the database that it could check independently, and any
proof the service merely passes along could be fabricated by the same service if the service is what
holds or mints it. The same is true of tenant lists: the database does not know the user, so it
cannot know which tenants they belong to.

**What would close the gap** (none is chosen for Stage 1A; ADR-034):

1. **Split platform-wide and tenant-scoped work** _(done for issuer-service; for identity- and
   audit-service D-9 separates the logins and functions, not the deployables)_ into separate deployables with separate database
   roles, and split the context function so that only the platform/worker role can declare `all`. A
   compromised tenant-facing process could then no longer declare platform-wide scope, but could still
   declare any tenant list.
2. **A context the service cannot mint**: the gateway or identity-service issues a short-lived signed
   context (user, scope, tenant ids, expiry, nonce) with a key the service does not hold, and
   `begin_tenant_context()` verifies the signature and refuses replays. This also closes arbitrary
   tenant lists; a compromised service could still replay contexts of requests it actually receives,
   for their lifetime. It needs a signature-verification extension and key management in the database.
3. Combining 1 and 2, plus per-service broker credentials and audit anchoring, is the production
   recommendation. Per-tenant database roles are not recommended: they
   do not scale to many issuers and still leave platform-wide work needing a role that sees everything.

## Audit logging — _Implemented (Stage 1A); authentication decisions from Stage 1B_

- Every audited action produces `atlas.platform.activity-recorded.v1`: event id, time, actor, issuer
  (when tenant-scoped), action, resource, outcome (`success`/`failure`/`denied`), correlation id,
  reason, and before/after values for an explicit allow-list of non-sensitive fields per resource.
  Field names that look like credentials are rejected by the contract itself; tokens, passwords,
  session ids and card data are never recorded (asserted by `audit.test.ts`).
- Cross-tenant denials are recorded on the platform chain, not in the target issuer's trail, so one
  issuer never learns about another issuer's users.
- audit-service stores events append-only: its runtime role has `INSERT` and `SELECT` only; no `UPDATE`
  or `DELETE`.
- Tamper evidence: each record's SHA-256 hash covers its canonical content and the previous hash in
  its chain (one per issuer, one platform chain); `GET /v1/audit/chains/{chain}/verify` recomputes it.
  Triggers reject UPDATE, DELETE and TRUNCATE for every role. Anchoring chain heads externally is planned.
- Authentication decisions reference the exact configuration versions used (see DATA_MODEL.md).
- Delivery uses a transactional outbox (PostgreSQL services) or a Valkey outbox (gateway). For the
  PostgreSQL services a change cannot commit without its audit event. **The gateway's Valkey outbox
  is not durable as configured** (VK-1, open, High): the operation succeeds even if the enqueue fails
  (the failure is only logged), and with the default `appendfsync everysec` an acknowledged entry can
  be lost by a Valkey process or host crash ([lifecycle blocker register](LIFECYCLE_BLOCKER_REGISTER.md#vk-1--gateway-audit-events-can-be-lost)).
  On the **producer side** a broker outage delays
  but does not lose events (the row stays in the outbox until the broker confirms it). On the
  **broker side** every queue is a quorum queue and every move between queues (retry, return from a
  delay queue, dead-lettering) is confirmed by the target before the source releases the message
  (at-least-once dead-lettering, ADR-038), so a broker restart does not lose events in the main, delay
  or dead-letter queues; the dead-letter queue has no delivery limit, so inspecting a dead letter cannot
  delete it (`broker-restart.test.ts`, `messaging-migration.test.ts`; final review F-01, fixed;
  [MESSAGING.md](../architecture/MESSAGING.md)). One gap remains: a gateway crash followed by a
  container _recreate_ can strand the one event it was relaying in
  `outbox:processing:<old hostname>` (final review F-03, open). Delivery is at-least-once (a relay that stops between the broker's confirm and its commit publishes
  again) and **ordering is best effort, not guaranteed** (ADR-037): one relay publishes the rows it can
  see in insertion order and a broker outage of any length does not reorder them, but overlapping
  transactions can be relayed in a different order from the one they started in, several relay
  instances publish concurrently, and consumers process concurrently and retry later. A row that keeps
  failing is set aside only once a row behind it has published (so an outage is never mistaken for a
  poison row); it stays in the outbox (`last_error`, `attempts`), is retried with its own back-off and
  is logged at error level. The gateway's Valkey outbox behaves the same way (`outbox:set-aside`;
  unreadable entries kept in `outbox:unreadable`). Unroutable events are retained by an alternate
  exchange (`atlas.events.unrouted`). Tested with several relay instances, concurrent transactions, a
  broker outage, a relay crash and poison rows (`outbox-resilience.test.ts`, `outbox-ordering.test.ts`,
  `valkey-outbox.test.ts`).
- The audit store does not depend on arrival order: records are keyed on the event id (duplicates
  ignored) and each chain is hashed in the order records are stored (`sequence`), under a per-chain
  lock. A chain therefore proves the integrity of what was stored, in storage order; `occurred_at` is
  the producer's time and may not be monotonic along a chain.
- The chain detects modification, deletion and reordering of stored records even by a database
  superuser (`audit-integrity.test.ts`). It cannot by itself detect removal of the newest records or
  records appended with valid hashes by someone holding audit-service credentials; anchoring chain
  heads outside the database addresses the first (see "Known limitations").

## Rate-limiting conventions

- Enforced at the edge (api-gateway): sign-in per client address (20 per 5 min); reads 300/min,
  writes 60/min and sensitive changes (configuration, status, roles) 20/min per session. A request
  gets a per-session bucket only when its session exists, decrypts under the gateway's key and has
  not expired; the bucket key is an HMAC of the id (never the id or a prefix of it). Requests
  without such a session (no cookie, or an unknown, expired or malformed id) share their client
  address's bucket, so rotating cookie values cannot mint new identities (final review L-2).
- **Buckets are per session, not per account.** Authenticated buckets are keyed by session;
  unauthenticated buckets by client address. A user who signs in several times (several browsers,
  or signing out and in again) holds several sessions and so several buckets. These limits
  therefore bound each session and each address, not each account; a strict per-account limit is
  not provided. Sign-in itself is limited per address, which bounds how quickly new sessions (and so
  new buckets) can be created from one address.
- The bucket key is HMAC-SHA-256 of the session id under a key derived from
  `SESSION_ENCRYPTION_KEY` with HKDF-SHA-256 and a purpose-specific context
  (`atlas/api-gateway/rate-limit-identity/hmac-sha256/v1`); the session encryption key itself is
  never used as an HMAC key, and the derived key is never logged or exposed in configuration.
- Defaults in [`http.ts`](../../packages/security/src/http.ts); routes may tighten, loosening needs
  review. Health probes are never limited.
- Counters live in Valkey and are shared by every gateway instance. If Valkey fails, limiting
  degrades to per-instance counters (logged) rather than failing open or rejecting everyone.
- Behind the portal's nginx, the client address comes from `X-Forwarded-For` set by nginx and trusted
  only from `TRUSTED_PROXY_ADDRESSES`.
- Protocol endpoints facing directory servers will use capacity-based protection rather than per-client
  limits, to avoid rejecting legitimate scheme traffic [design in Stage 1B].

## Future requirements

| Area                                        | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Stage                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **HSM integration**                         | Authentication-value generation and signing keys held in an HSM; a provider interface (PKCS#11 or vendor API) with a software implementation for simulation only; no key material in application memory longer than necessary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 7                                                                         |
| **Key management**                          | Key hierarchy, generation, rotation, revocation and destruction procedures; dual control and split knowledge where required; key inventory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 7                                                                         |
| **Certificate lifecycle**                   | Inventory of DS, TLS and signing certificates; automated renewal; expiry monitoring and alerting; revocation handling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 7                                                                         |
| **Mutual TLS**                              | Between services (above) and with scheme directory servers per scheme requirements [research]                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 7                                                                         |
| **PCI DSS / PCI 3DS assessment**            | Scoping, segmentation, gap assessment, remediation and formal assessment by a QSA before any production use                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 7                                                                         |
| **Data retention**                          | Retention period per data class and table, aligned with scheme rules, regulation and issuer contracts; automated deletion/partition drop; legal hold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 5                                                                         |
| **GDPR / UK GDPR**                          | Records of processing, lawful basis (issuer as controller, ATLAS operator as processor — to be confirmed), DPIA, data-subject rights tooling, international transfer assessment, breach procedures                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 5–7                                                                       |
| **Secrets management**                      | Integration with an enterprise secret store via `*_FILE` or a provider; rotation without restart                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 7                                                                         |
| **Security testing**                        | SAST, dependency and container scanning in CI; threat modelling per stage; external penetration test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 1A+ (incremental), 7                                                      |
| **Session security**                        | Implemented in 1A (see above). Remaining: device/session listing and per-session revocation in the portal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 5                                                                         |
| **Tenant context vs. compromised services** | Database-enforced tenant scope that a service's own credentials cannot widen (ADR-034 options: split platform-wide and tenant-scoped deployables and roles, or a database-verified signed context)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | before production                                                         |
| **Per-service broker credentials**          | _Implemented, Tested on the F-02 branch_ (ADR-039 slice A): a user per service with no configure permission, no administrator credential in any service, validated `user-id`, and production consumers that reject an event whose sender may not speak for its source. _Outstanding:_ independent verification; topology still provisioned by broker definitions rather than a deploy job (ADR-039, deviation 3). Originally required: One RabbitMQ user per service, with least-privilege configure, write and read permissions on the exchanges, queues and routing patterns it needs; shared administrator credentials removed from service runtime configuration; validated `user-id`, and audit-service rejects events whose producer does not match the authenticated publisher (producer identity and provenance not taken from self-declared metadata); automated tests | **before Stage 1B** (Stage 1B entry condition)                            |
| **RLS gaps: outboxes and user accounts**    | _Implemented, Tested_ (ADR-042, ADR-043, [completion report](F02_COMPLETION_REPORT.md)). _Outstanding:_ independent verification and owner approval. Required outcome and threat scope as in "F-02 requirement" under "Tenant isolation"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | **before Stage 1B** (F-02, Stage 1B entry condition)                      |
| **Durable consumer retries**                | Delayed retries that survive a broker restart (at-least-once dead-lettering into a target that is available, or another retry mechanism); `broker-restart.test.ts` must pass in CI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | before merge: **met** (ADR-038; passed locally and in CI run 44400443275) |
| **Per-service Valkey credentials**          | One Valkey ACL user per service that needs Valkey, limited to its own key prefix and commands (gateway: sessions, login state, rate limits, outbox); no Valkey credential for services that do not use it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | **before Stage 1B** (F-04, Stage 1B entry condition)                      |
| **Issuer-role privilege ceiling**           | Issuer user managers may assign or remove only issuer roles whose permissions they hold in that issuer; this applies to system and custom issuer roles; the last active `issuer-administrator` of an issuer cannot be removed, disabled or demoted; regression tests for both (on `main`, ADR-036 caps platform administration only; the revised ADR-036 and its implementation are on the F-08 branch awaiting owner acceptance and independent review)                                                                                                                                                                                                                                                                                                                                                                                                                        | **before Stage 1B** (F-08, Stage 1B entry condition)                      |
| **Identity-provider administration**        | Narrow identity-service's Keycloak rights to the operations it performs (fine-grained admin permissions or a separate, minimal provisioning component); separate privileged identity operations (password/OTP reset, role assignment to platform roles) from the request-serving process; alert on IdP admin events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | before production                                                         |
| **Audit anchoring**                         | Periodic export of chain heads to an external, append-only store (WORM storage or a timestamping service), checked by verification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 5–7                                                                       |
| **Non-synthetic data**                      | Only via a new ADR and migration with production data controls (ADR-033); never by configuration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | after PCI/GDPR readiness                                                  |

## How to read the controls

- **Implemented controls** — the tables "What exists in Stage 0" and "What Stage 1A adds", each with the
  tests that exercise it. These are the primary controls: authentication at the IdP and gateway,
  authorisation in each service, the gateway's forwarding rules.
- **Defence in depth** — controls that hold even if a primary control has a bug: row-level security
  (against query mistakes and injection within a request, on the four RLS tables only — not the
  outboxes or `identity.user_account`), database-enforced permission scopes and
  read-only system roles, synthetic-only constraints, append-only audit privileges and triggers, the
  audit hash chain, deny-by-default route policies, `amr`-based MFA in every service as well as the
  gateway. Their exact reach is stated where they are described; RLS in particular does not contain a
  compromised service.
- **Known limitations** — below. They are accepted for Stage 1A, which is not production-ready.
- **Future production requirements** — "Future requirements" above.

## Known limitations (after Stage 1A)

- **Row-level security does not contain a compromised service.** See "Tenant isolation": a process
  that holds a service's platform login can declare platform-wide scope, and any service can declare
  any tenant list, for its own transactions. D-9 records platform-wide use; it does not prevent it.
  No process that answers issuer requests holds a platform login any more (ADR-042, commit `5f1b37e`);
  the three platform processes do, and a compromise of one reaches its schema platform-wide.
- **Dead letters are isolated by ADR-039 slice A** ([status](F02_DEAD_LETTER_CUSTODY.md)), not yet
  independently verified. Replay is by one person (two-person approval is slice B), so it is not fit
  for production.
  _Update 22 December 2026:_ slice B increment B1 adds two-person replay and discard, retention and
  discard on the branch (not pushed, not reviewed). Slice B is not complete: see
  [PRODUCTION_READINESS.md](PRODUCTION_READINESS.md).
- **F-02 tenant isolation is not independently verified.** Until the remediation is merged, `main` has
  no RLS on `issuer.outbox`, `identity.outbox` and `identity.user_account`.
- **Shared users are visible as shared (D-15 residual).** An issuer administrator who tries to disable
  a member of their own issuer is refused (`403`) if that person also belongs to another issuer, and
  so can infer that another membership exists, though not where. Closing this means making account
  status a platform-only operation, an owner decision.
- **A failed invitation is not shown to the issuer** (ADR-043): telling them would disclose that the
  account is new. Operators see it in the service log, at error level from the fifth attempt.
- **Invitation email shows whether an account is new** to the owner of that mailbox only: new accounts
  receive a set-up email. The inviting issuer does not learn it from ATLAS.
- **Messaging: single broker node, duplicates, recovery latency.** (F-01, the loss of consumer
  retries on a broker restart, is fixed: ADR-038.) The local broker is one node, so a lost volume
  loses queued events; production needs a three-node cluster. Delivery is at least once: duplicates
  are expected and absorbed by idempotent consumers. A message that expires from a delay queue while
  the broker is recovering can take up to the broker's 3-minute dead-letter confirm timeout to arrive.
  Rolling back to the version-1 queue topology reintroduces the at-most-once loss window. See
  [MESSAGING.md](../architecture/MESSAGING.md#limitations).
- **F-02 dead-letter custody: residual risks of the approved design** (ADR-039; not implemented;
  accepted only once the acceptance gates pass and are independently reviewed). Read permission on a RabbitMQ queue also allows purging it, so the
  planned custody identity could empty a DLQ; the design requires that custody code never purges and
  that a depth-versus-events alarm detects a purge (R-04, AM-19). A replay send already handed to the broker cannot be recalled by
  revocation; the window is at most `send_window`, 10 minutes (R-06, AM-22). Break-glass retirement
  will not see the gateway's Valkey outbox or messages in flight in the broker; the design records a
  snapshot in the request and shows it to the approvers, and F-03 remains open (R-07, AM-18).
- **One Valkey credential for all services.** Compose gives every service except issuer- and
  issuer-platform-service the same `VALKEY_URL` (database 0, one password), including others that do not
  use Valkey. Any compromised service can
  therefore: delete, reorder or inject entries in the gateway's audit outbox (`outbox`,
  `outbox:processing:*`, `outbox:set-aside`; plain JSON), so gateway audit events (sign-in, sign-out,
  session expiry, CSRF and access denials) can be suppressed or forged as long as they claim a
  registered producer; delete portal sessions and pending sign-in state (forced sign-out for
  everyone); and reset or inflate rate-limit counters. Session records are AES-256-GCM encrypted and
  authenticated with a key only the gateway holds, so a session cannot simply be read or forged — but
  that does not remove the availability and audit-integrity risks. Per-service Valkey ACL users with
  least-privilege key and command patterns are a **Stage 1B entry condition** (final review F-04).
- **identity-service can administer every identity-provider account.** Its Keycloak service account
  holds `realm-management` roles `manage-users`, `view-users` and `view-events` (required today for
  invitations, enabling/disabling accounts, requiring TOTP enrolment, ending sessions and ingesting
  failed sign-ins). `manage-users` also allows resetting any user's password, removing their second
  factor, changing required actions and ending sessions. Combined with identity-service's write access
  to role assignments, a compromise of identity-service (code execution, a malicious dependency, its
  client secret) could take over any account, including a Platform Super Admin, and grant itself
  platform roles: effectively a platform takeover. This sits outside the database boundary described
  under "Tenant isolation". Narrower Keycloak rights and separating privileged identity operations are
  production requirements; changing the roles now affects invitation, disable and MFA-promotion flows
  and is not part of Stage 1A.
- **One RabbitMQ account for all services, with administrator rights.** Every service uses the same
  broker user, which `ensure-user.sh` tags `administrator` with configure, write and read permission
  on every resource of the `/` vhost: any service can also declare, bind, purge or delete any queue
  or exchange (including the audit consumer's queues and dead-letter queues), and use the management
  API. _On the F-02 branch (ADR-039 slice A)_ each service has its own broker user with validated
  `user-id`, and the audit consumer rejects an event whose sender may not speak for its `source`; this
  is the Stage 1B entry condition, implemented and tested but not independently verified. Anyone
  holding the broker administrator credential can still do all of the above.
- **Audit append rights.** Code with audit-service's database credentials can append records with
  valid hashes; the chain proves integrity of what is stored, not the authenticity of each producer.
- **No privilege ceiling for issuer roles (final review F-08).** On `main`, ADR-036 caps platform
  administration only. Within an issuer, any holder of `issuer.users.manage` can assign any issuer
  role, including roles with permissions they do not hold themselves (for example
  `issuer-administrator` to a second account). They can also remove or disable the issuer's last
  active `issuer-administrator`: unlike the last Platform Super Admin, nothing protects that account.
  Self-change is still refused. An issuer privilege ceiling and last-issuer-administrator protection
  are a **Stage 1B entry condition**. The revised ADR-036 and its implementation (service checks, a
  deferred database constraint `issuer_last_administrator`, and a freeze of offboarded issuers'
  memberships) are on the F-08 branch for owner review. They do not close this limitation or the
  entry condition until the owner accepts the revised ADR and the evidence is independently
  reviewed.
- **Inviting an existing address into another issuer.** An issuer user manager who invites an email
  address that already has an ATLAS account learns that the account exists, and its display name is
  reused. Memberships are still per issuer, and the manager gains no access to the other issuer.
- **Disabled accounts** keep their (useless) gateway session record until its next use or expiry; the
  services refuse it within the 10-second principal cache window.
- **Sign-out at the IdP** relies on refresh-token revocation (best effort) plus the browser following
  the end-session redirect; if both fail, the IdP session lives until its own timeout.
- No TLS between services or to infrastructure locally (mTLS and company PKI are Stage 7). Service
  ports are bound to loopback; anyone on the host can reach `/health`, `/info` and `/metrics`, which
  expose no tenant data. Application routes all require service tokens.
- Keycloak runs from a pre-built local image (`start --optimized`) over plain HTTP with local-only
  caches and a bootstrap admin with a generated password. It is not a production configuration.
- The local demo accounts share one generated password and a pre-enrolled TOTP secret (from `.env`).
- Permission changes take up to 10 seconds to reach other services (principal cache).
- Events are not ordered end to end (ADR-037). No Stage 1A consumer needs order; a future consumer
  that applies state changes must use a per-aggregate version, not arrival order.
- Audit events from producers are at-least-once; the consumer deduplicates by id. Exception: the
  gateway's audit events can be lost (VK-1). Chain heads are not yet anchored outside the database,
  so a database superuser could rebuild a chain consistently, and a restore that removes the newest
  records is not detected (R-3n). Open lifecycle, audit-durability and recovery issues are tracked in
  the [lifecycle blocker register](LIFECYCLE_BLOCKER_REGISTER.md).
- Failed sign-in events are ingested from Keycloak every 30 seconds (not real time).
- Access-denied events are not sampled: a scripted attacker could inflate the audit trail (they are
  rate limited at the gateway).

## Accepted dependency advisories

| Advisory            | Package (path)                    | Severity | Rationale                                                                                                                                                   | Review by                    |
| ------------------- | --------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| GHSA-3g3m-2fjr-6pw4 | `glob@13` (node-pg-migrate)       | Moderate | Fix requires a major upgrade not supported by node-pg-migrate 9; ATLAS does not enable node-pg-migrate's glob mode, so the vulnerable code path is not used | Next node-pg-migrate release |
| GHSA-g3hv-75wg-m249 | `minimatch@10` (ESLint, dev only) | Moderate | Fix requires a major upgrade not supported by ESLint 10; development tooling only, patterns are repository-controlled                                       | Next ESLint release          |

The CI audit gate (`node scripts/audit-gate.mjs`) fails on any **high** or **critical** advisory,
except a temporary exception recorded below **and** in `scripts/audit-exceptions.json` (none is
currently in force). The gate applies
an exception only when it positively establishes that the advisory is inside its scope — the same
advisory, package and severity, only the recorded versions, at least one finding with at least one
dependency path, every path under the recorded development/build prefixes, and absent from the
production-only audit (which may never contain a high or critical advisory). Missing, empty or
malformed evidence — audit output, advisories, severities, findings, paths — fails the gate, and so
does a missing or malformed exception register (an empty list is valid: no exceptions). The exception expires at **00:00 UTC on its review date** and is not accepted on
that date; the gate also fails once a patched version is published or once the exception no longer
matches anything. "No fix exists" must be stated by the audit output itself: pnpm 12 reports it as
`patched_versions: null` together with `patched_versions_unpublished: true` (verified on 2026-11-17 against the raw
`pnpm audit --json` output for GHSA-fc5q-39xc-vjpf, and documented in the pnpm changelog); anything
else — a missing field, a bare `null`, npm's older `"<0.0.0"`, another type, an empty or
contradictory value, or a patched range — fails the gate (final review F-07). Moderate advisories do not fail the gate (unchanged). `pnpm audit:deps` runs the same gate locally;
`pnpm audit:deps:raw` runs the plain `pnpm audit`, which reports every advisory, including the moderate
ones above.

### Temporary high-severity exceptions

None in force (`scripts/audit-exceptions.json` lists no exceptions).

### Package-manager advisories

The audit gate covers the project's dependencies, not the package manager or the tools CI uses to
install it.

- **GHSA-jg5c-8mvg-5wph (critical, pnpm 12.0.0 up to 12.10.0; published 2026-12-22).** With the global
  virtual store, a dependency's manifest `version` could make pnpm write files outside the store. The
  project's pnpm (12.16.1, `packageManager`) is patched, and installs with a per-project virtual store
  and a frozen lockfile. **The exposure was in CI's bootstrap:** `pnpm/action-setup` v6.1.0 first ran
  its bundled pnpm 12.3.4, which installed the project's pnpm into a global virtual store from the
  registry. That is the vulnerable path, although only for pnpm's own packages. Remediated on
  2026-12-25: every job pins `pnpm/action-setup` v6.1.1 (`73e46992`, signed; bundles pnpm 12.17.0).
  `pnpm-workspace.yaml` states `virtualStoreType: project`, and `scripts/check-pnpm-install.mjs` in the
  Quality job fails if the installing pnpm is in an affected range, if the effective store type is not
  `project` (an environment variable can override the file), or if `node_modules/.pnpm` is not a real
  directory. No application dependency changed.

### Removed exceptions

| Advisory                              | Accepted   | Removed    | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------- | ---------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GHSA-fc5q-39xc-vjpf (CVE-2026-112366) | 2026-11-17 | 2026-11-18 | **GitHub withdrew the advisory** on 2026-11-18 at 15:38 UTC, so `pnpm audit` no longer reports it and the gate failed closed on the stale exception ("exception no longer matches any advisory"). This is a withdrawal, not a fix: **no dependency was upgraded or patched** — `picomatch` is still 4.0.7 (development/build paths only). Removing npm, npx and their bundled `picomatch` from the runtime images stays in place and is still checked by CI |
