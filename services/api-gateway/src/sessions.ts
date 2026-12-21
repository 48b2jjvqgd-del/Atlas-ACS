import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { ViewAs } from '@atlas/contracts';
import type { Redis } from 'ioredis';

/**
 * Server-side portal sessions (backend-for-frontend).
 *
 * The browser holds only an opaque, random session id in an HttpOnly cookie. Everything else —
 * including the identity provider's access, refresh and ID tokens — stays here, in Valkey:
 *
 *   key    atlas:api-gateway:session:<sha256(session id)>   (the raw id is never stored)
 *   value  AES-256-GCM encrypted JSON, keyed by SESSION_ENCRYPTION_KEY
 *   TTL    until the idle or absolute expiry, whichever is sooner
 *
 * Idle expiry slides with activity but never passes the absolute expiry. Expired sessions cannot
 * be used even if Valkey has not yet evicted them.
 *
 * Revocation (VK-4). Revoking a session writes a revocation marker
 *
 *   key    atlas:api-gateway:session-revoked:<sha256(session id)>
 *   TTL    at least the longest the session could still have lived (see REVOKE_SCRIPT)
 *
 * and deletes the session key, in ONE Lua script. Every other read and write of a session is also a
 * Lua script that checks the marker. Valkey runs each script atomically: no other command runs
 * between its first and last step, on any connection. Each script is therefore a single
 * linearisation point, and these hold for every gateway instance sharing the Valkey:
 *   - after a revocation is acknowledged, no read returns the session (reads reject a marked id);
 *   - no write can recreate or extend it (updates need the key to exist AND no marker; creation
 *     needs neither the key nor a marker), so a request that loaded the session before the
 *     revocation and writes afterwards is refused, whatever the interleaving;
 *   - a revocation that Valkey did not acknowledge is reported as a failure, never as success.
 * A request already past its authorisation check when the revocation lands is NOT cancelled: it
 * completes with the authority it was checked with. Its next session read or write is refused.
 * Cluster mode is not supported as written: the two keys are not hash-tagged to one slot.
 */
export interface SessionRecord {
  subject: string;
  /** ATLAS user id and name, for audit records. */
  userId: string;
  displayName: string;
  idpSessionId: string | null;
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string | null;
  idToken: string | null;
  csrfToken: string;
  amr: string[];
  authenticatedAt: number;
  absoluteExpiresAt: number;
  idleExpiresAt: number;
  /** View as issuer (ADR-040): the issuer and role the user is previewing, read-only. */
  viewAs?: { tenantId: string; role: ViewAs['role']; startedAt: number };
  /** Take control (ADR-040): the issuer the user is working in with their own access. */
  control?: { tenantId: string; startedAt: number };
}

export interface LoginState {
  codeVerifier: string;
  nonce: string;
  returnTo: string;
  createdAt: number;
}

/**
 * HKDF-SHA-256 context for the rate-limit identity key. Unique to this purpose, so the derived key
 * is cryptographically independent of the session encryption key and of any other key that may
 * later be derived from it. Changing it rotates every rate-limit identity (harmless: buckets are
 * short-lived counters).
 */
export const RATE_LIMIT_KEY_INFO = 'atlas/api-gateway/rate-limit-identity/hmac-sha256/v1';

/**
 * Derives the rate-limit HMAC key from the session encryption key with HKDF-SHA-256 (RFC 5869).
 * Deterministic for a given input key; no extra secret to configure. The input key is already
 * uniformly random (32 bytes), so a zero-length salt is appropriate (RFC 5869 section 3.1).
 */
export function deriveRateLimitKey(sessionEncryptionKey: Buffer): Buffer {
  return Buffer.from(
    hkdfSync('sha256', sessionEncryptionKey, Buffer.alloc(0), RATE_LIMIT_KEY_INFO, 32),
  );
}

/**
 * Lua scripts for every session read and write (VK-4). KEYS[1] is the session key and KEYS[2] its
 * revocation marker; ioredis adds the key prefix to both. The `#!lua` line makes Valkey check the
 * script's flags before running any of it: a script without `no-writes` is refused as a whole,
 * before its first step, on a read-only replica or under MISCONF, so none of them half-runs there.
 */

/** Value of the session, or nil when absent or revoked. Read-only: works under OOM and on replicas. */
const READ_SCRIPT = `#!lua flags=no-writes
if redis.call('EXISTS', KEYS[2]) == 1 then return false end
return redis.call('GET', KEYS[1])`;

/** Sign-in only: creates the session unless the id exists or was ever revoked. 1 created, 0 not. */
const CREATE_SCRIPT = `#!lua
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2], 'NX') then return 1 end
return 0`;

/** Rewrites an EXISTING, unrevoked session. 1 written, 0 refused (absent, expired or revoked). */
const UPDATE_SCRIPT = `#!lua
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1`;

/**
 * Revokes a session: records the marker, then deletes the session. Returns 1 if a session was
 * deleted, 0 if there was none (already revoked, expired or never existed: idempotent).
 *
 *  - `allow-oom`: revocation must succeed when Valkey refuses ordinary writes for lack of memory
 *    (`maxmemory` with `noeviction`, the original VK-4 fault). The marker is a few dozen bytes.
 *  - The marker is written FIRST. If anything after it fails, the session is already unusable;
 *    the caller still receives the error and reports the sign-out as not confirmed.
 *  - Marker TTL = the largest of: ARGV[1] (the caller's bound: the configured absolute lifetime,
 *    or the record's own absolute expiry if later), the session key's remaining TTL plus ARGV[2]
 *    (so a configuration change that shortens lifetimes can never let the marker expire before the
 *    key it replaced), and any existing marker's remaining TTL (never shortened). A marker that
 *    already exists without an expiry (PTTL -1; never written by this code) is left as it is.
 *    A session key without an expiry (PTTL -1) contributes nothing; it is deleted all the same.
 */
const REVOKE_SCRIPT = `#!lua flags=allow-oom
local ttl = tonumber(ARGV[1])
local remaining = redis.call('PTTL', KEYS[1])
if remaining > 0 and remaining + tonumber(ARGV[2]) > ttl then ttl = remaining + tonumber(ARGV[2]) end
local marked = redis.call('PTTL', KEYS[2])
if marked == -1 then return redis.call('DEL', KEYS[1]) end
if marked > ttl then ttl = marked end
redis.call('SET', KEYS[2], '1', 'PX', ttl)
return redis.call('DEL', KEYS[1])`;

/** Extra marker lifetime beyond any computed bound, covering clock skew between instances. */
export const REVOCATION_MARGIN_MS = 15 * 60_000;

interface SessionCommands {
  atlasSessionRead(key: string, marker: string): Promise<string | null>;
  atlasSessionCreate(key: string, marker: string, value: string, ttl: number): Promise<number>;
  atlasSessionUpdate(key: string, marker: string, value: string, ttl: number): Promise<number>;
  atlasSessionRevoke(key: string, marker: string, ttl: number, margin: number): Promise<number>;
}

export class SessionStore {
  readonly #key: Buffer;
  readonly #commands: SessionCommands;
  /** Purpose-separated from #key (HKDF); used only for rate-limit identities, never logged. */
  readonly #rateLimitKey: Buffer;

  constructor(
    private readonly redis: Redis,
    encryptionKeyHex: string,
    private readonly timeouts: { idleMs: number; absoluteMs: number },
  ) {
    this.#key = Buffer.from(encryptionKeyHex, 'hex');
    if (this.#key.length !== 32)
      throw new Error('SESSION_ENCRYPTION_KEY must be 32 bytes (64 hex characters)');
    this.#rateLimitKey = deriveRateLimitKey(this.#key);
    // EVALSHA with a fallback to EVAL; idempotent if another store on this client defined them.
    for (const [name, lua] of [
      ['atlasSessionRead', READ_SCRIPT],
      ['atlasSessionCreate', CREATE_SCRIPT],
      ['atlasSessionUpdate', UPDATE_SCRIPT],
      ['atlasSessionRevoke', REVOKE_SCRIPT],
    ] as const) {
      redis.defineCommand(name, { numberOfKeys: 2, lua });
    }
    this.#commands = redis as unknown as SessionCommands;
  }

  static newId(): string {
    return randomBytes(32).toString('base64url');
  }

  static newCsrfToken(): string {
    return randomBytes(32).toString('base64url');
  }

  private storageKey(id: string): string {
    return `session:${createHash('sha256').update(id).digest('hex')}`;
  }

  private revocationKey(id: string): string {
    return `session-revoked:${createHash('sha256').update(id).digest('hex')}`;
  }

  /** The stored value, or null when absent or revoked. Throws when the store cannot be read. */
  private async fetch(id: string): Promise<string | null> {
    return this.#commands.atlasSessionRead(this.storageKey(id), this.revocationKey(id));
  }

  /**
   * A stable, non-reversible rate-limit identity for a session: HMAC-SHA-256 of the id under a
   * key derived from the session key with HKDF (deriveRateLimitKey), truncated to 128 bits. The
   * raw session encryption key is never used as an HMAC key. It reveals neither the session id
   * nor the session's storage key, so a reader of Valkey or the logs cannot use it to find or
   * replay a session.
   */
  rateLimitIdentity(id: string): string {
    return createHmac('sha256', this.#rateLimitKey).update(id).digest('hex').slice(0, 32);
  }

  private encrypt(value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  private decrypt<T>(stored: string): T | undefined {
    try {
      const raw = Buffer.from(stored, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.#key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
      return JSON.parse(plain.toString('utf8')) as T;
    } catch {
      return undefined; // tampered with, or encrypted under a previous key
    }
  }

  /** A new session starting now, with both expiries computed. */
  create(
    fields: Omit<
      SessionRecord,
      'csrfToken' | 'authenticatedAt' | 'absoluteExpiresAt' | 'idleExpiresAt'
    >,
  ): SessionRecord {
    const now = Date.now();
    return {
      ...fields,
      csrfToken: SessionStore.newCsrfToken(),
      authenticatedAt: now,
      absoluteExpiresAt: now + this.timeouts.absoluteMs,
      idleExpiresAt: Math.min(now + this.timeouts.idleMs, now + this.timeouts.absoluteMs),
    };
  }

  /**
   * Stores a NEW session (sign-in only). Returns false, writing nothing, if the id already exists
   * or was ever revoked: a sign-in never takes over an existing or revoked id. Every later change
   * goes through `update`.
   */
  async save(id: string, session: SessionRecord): Promise<boolean> {
    const ttl = Math.min(session.idleExpiresAt, session.absoluteExpiresAt) - Date.now();
    if (ttl <= 0) return false;
    const created = await this.#commands.atlasSessionCreate(
      this.storageKey(id),
      this.revocationKey(id),
      this.encrypt(session),
      ttl,
    );
    return created === 1;
  }

  /**
   * Rewrites an EXISTING session (slid expiry, refreshed tokens, view-as or control changes).
   * Atomically writes only if the key still exists and the id is not revoked, so a request that
   * loaded the session before a sign-out cannot bring it back or extend it afterwards (VK-4).
   * Returns false when the session no longer exists (revoked or expired): the caller must treat
   * the request as unauthenticated.
   */
  async update(id: string, session: SessionRecord): Promise<boolean> {
    const ttl = Math.min(session.idleExpiresAt, session.absoluteExpiresAt) - Date.now();
    if (ttl <= 0) {
      await this.destroy(id, session);
      return false;
    }
    const written = await this.#commands.atlasSessionUpdate(
      this.storageKey(id),
      this.revocationKey(id),
      this.encrypt(session),
      ttl,
    );
    return written === 1;
  }

  /**
   * Reads a session with no side effects: no expiry check, no deletion, no write. Used by sign-out,
   * which must revoke whatever is stored without loading, sliding or refreshing it (VK-4).
   * Undefined when absent, revoked or undecryptable. Throws when the store cannot be read.
   */
  async read(id: string): Promise<SessionRecord | undefined> {
    const stored = await this.fetch(id);
    return stored ? this.decrypt<SessionRecord>(stored) : undefined;
  }

  /** Loads a session; returns `expired` for one past its idle or absolute expiry. */
  async load(
    id: string,
  ): Promise<{ session: SessionRecord } | { expired: true; previous: SessionRecord } | undefined> {
    const stored = await this.fetch(id);
    if (!stored) return undefined;
    const session = this.decrypt<SessionRecord>(stored);
    if (!session) return undefined;
    const now = Date.now();
    if (now >= session.idleExpiresAt || now >= session.absoluteExpiresAt) {
      await this.destroy(id, session);
      return { expired: true, previous: session };
    }
    return { session };
  }

  /**
   * True only when a session with this id exists, is not revoked, decrypts and authenticates under
   * this gateway's key, and is within both expiries. No side effects (nothing is destroyed, slid or
   * audited): used to decide whether a request may have a per-session rate-limit identity.
   */
  async isActive(id: string): Promise<boolean> {
    const stored = await this.fetch(id);
    if (!stored) return false;
    const session = this.decrypt<SessionRecord>(stored);
    if (!session) return false;
    const now = Date.now();
    return now < session.idleExpiresAt && now < session.absoluteExpiresAt;
  }

  /** Slides the idle expiry (never beyond the absolute expiry). */
  touch(session: SessionRecord): SessionRecord {
    return {
      ...session,
      idleExpiresAt: Math.min(Date.now() + this.timeouts.idleMs, session.absoluteExpiresAt),
    };
  }

  /**
   * Revokes a session: records the revocation marker and deletes the session, atomically (see
   * REVOKE_SCRIPT). Idempotent: true if a session was deleted, false if there was none. Throws when
   * the store refuses or cannot be reached, so callers never mistake a failed revocation for a
   * revoked session. `record`, when known, extends the marker to that session's own absolute expiry.
   */
  async destroy(id: string, record?: SessionRecord): Promise<boolean> {
    const bound = Math.max(
      this.timeouts.absoluteMs,
      record ? record.absoluteExpiresAt - Date.now() : 0,
    );
    const deleted = await this.#commands.atlasSessionRevoke(
      this.storageKey(id),
      this.revocationKey(id),
      bound + REVOCATION_MARGIN_MS,
      REVOCATION_MARGIN_MS,
    );
    return deleted > 0;
  }

  async saveLoginState(state: string, value: LoginState): Promise<void> {
    await this.redis.set(`login:${state}`, this.encrypt(value), 'PX', 10 * 60_000);
  }

  /** Single use: the state is deleted as it is read. */
  async takeLoginState(state: string): Promise<LoginState | undefined> {
    const key = `login:${state}`;
    const stored = await this.redis.getdel(key);
    return stored ? this.decrypt<LoginState>(stored) : undefined;
  }
}

/** Constant-time comparison of two tokens. */
export function tokensMatch(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// ---------------------------------------------------------------- cookies

/**
 * Parses a Cookie header. Never throws: the header is client-controlled.
 *
 *  - A value whose percent-encoding is invalid is dropped; other cookies are unaffected
 *    (final review F-12: one malformed cookie used to make every route answer 500).
 *  - The first occurrence of a name wins, even when it is malformed: a later duplicate cannot
 *    take its place, so injecting a broken cookie never changes which value is used.
 *  - The result has no prototype, so names such as `__proto__` or `constructor` are plain keys.
 */
export function parseCookies(header: string | undefined): Record<string, string> {
  return parseCookieHeader(header).values;
}

/** As parseCookies, and also names the cookies whose (first) value was malformed. */
export function parseCookieHeader(header: string | undefined): {
  values: Record<string, string>;
  malformed: ReadonlySet<string>;
} {
  const values = Object.create(null) as Record<string, string>;
  const malformed = new Set<string>();
  const seen = new Set<string>();
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const value = decodeCookieValue(part.slice(index + 1).trim());
    if (value === undefined) malformed.add(name);
    else values[name] = value;
  }
  return { values, malformed };
}

function decodeCookieValue(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined; // malformed percent-encoding (URIError)
  }
}

/** Session ids are exactly what newId() produces: 32 random bytes, base64url, no padding. */
const SESSION_ID_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export type SessionCookie = { id: string } | { malformed: true } | undefined;

/**
 * The browser's session id from a Cookie header: `{ id }` for a well-formed id, `{ malformed }`
 * when the cookie is present but undecodable or not of the form newId() produces, undefined when
 * absent. A malformed value is never looked up, never used as a rate-limit identity and never
 * authenticates anything.
 */
export function sessionCookieFrom(header: string | undefined, cookieName: string): SessionCookie {
  const { values, malformed } = parseCookieHeader(header);
  if (malformed.has(cookieName)) return { malformed: true };
  if (!Object.hasOwn(values, cookieName)) return undefined;
  return SESSION_ID_FORMAT.test(values[cookieName]!)
    ? { id: values[cookieName]! }
    : { malformed: true };
}

export interface CookieOptions {
  secure: boolean;
  maxAgeSeconds?: number;
  path?: string;
}

export function serialiseCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? '/'}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (options.secure) parts.push('Secure');
  if (options.maxAgeSeconds !== undefined)
    parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return parts.join('; ');
}

/** `__Host-` cookies require Secure, Path=/ and no Domain: the browser then pins them to this host. */
export function cookieNames(secure: boolean) {
  return {
    session: secure ? '__Host-atlas_session' : 'atlas_session',
    login: secure ? '__Host-atlas_login' : 'atlas_login',
  };
}
