# VK-4 remediation after the independent review (14 December 2026)

> **Status note (21 December 2026).** This document was written on 14 December in the uncommitted
> working tree of `main` and is committed to the F-02 branch unchanged below this note
> ([recovery manifest](recovery/F02_RECOVERY_MANIFEST.md)). The code it describes is now on the F-02
> branch, and its 29 real-Valkey tests pass there (21 December 2026). The findings it answers are
> recorded verbatim in [the findings record](reviews/2026-12-14-VK4-D12-INDEPENDENT-REVIEW-FINDINGS.md);
> the evidence-based verification of A1 to A5 against the code is in
> [F02_REVIEW_PACKAGE.md](F02_REVIEW_PACKAGE.md), "VK-4 findings matrix". "Uncommitted" below is
> historical. The remediation itself has **not** been independently reviewed.

Scope: the independent review of the VK-4 and D-12 handover (`2026-12-14-vk4-d12-independent-review`)
raised items A1 to A5. This document records the analysis and the changes made under the existing
D-13 authorisation. **VK-4 is not closed.** Its severity decision (register D-11) and the decisions
listed in section 6 are the owner's.

All changes are uncommitted working-tree changes and have not been independently reviewed.

## 1. A1: pending-revocation capacity

**Finding (confirmed).** `pendingRevocations` holds at most 10,000 ids. When it was full, a failed
sign-out was not recorded anywhere: no marker in Valkey (the write had failed) and no local entry.
The paths that authenticate a session id (`loadSession`, used by `/v1/session`, the proxied
`/v1/tenants|identity|audit` routes, platform health and the view-as and control routes; and its
`refreshIfNeeded` fallback) then behaved as follows on the same gateway:

| Valkey state               | Before this change                                                                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reads work, writes refused | **Accepted (200)** for any request made within 30 s of the session's last write (no slide is due, so nothing is written). Later requests fail with 500, because the slide's write is refused |
| Writes resume              | **Accepted everywhere** until a refresh fails (only if the provider grant was revoked) or the absolute expiry (8 h), because no marker exists                                                |
| Valkey unreachable         | Every session read fails (500); nothing is accepted                                                                                                                                          |

The 503 returned to the signing-out browser does not protect a copied id.

**Correction (implemented, `services/api-gateway/src/service.ts`).**

- The capacity is configurable as `SESSION_PENDING_REVOCATION_MAX` (default 10,000, unchanged).
- A repeated sign-out of an id already pending no longer counts as overflow.
- **Overflow guard.** When a failed sign-out cannot be recorded, the instance records two numbers.
  `cutoff` is the unrecorded session's `authenticatedAt`, or the current time if the record could
  not be read. `until` is its absolute expiry, or now plus the configured absolute lifetime. Until
  `until`, the instance refuses (401, cookie expired) every session with
  `authenticatedAt <= cutoff`, in `loadSession` and in `persistSession`. Memory stays constant.
- Audit metadata `localSession` becomes `refused-locally` (was `not-revoked`). An error-level log
  names the time until which sessions are refused.
- At shutdown, an active guard is logged at error level, as pending entries already were.

**Cost and recovery.** On that instance, every user signed in at or before the unrecorded session
must sign in again. Sessions created after it are unaffected. The guard ends by itself once every
session it could cover has passed its absolute expiry. Nothing needs to be reset, and a restart is
**not** a recovery action, because it discards the guard (below).

**Limits.**

- The guard is in memory on one instance: other instances and a restarted instance accept the
  unrecorded id (A2).
- When the record could not be read, the cutoff is that instance's clock. A session created on
  another instance whose clock runs ahead, in the moments before the sign-out, would not be covered.
- Not addressed: the retry loop can overlap itself (a `setInterval` with an async body). This is
  harmless, because revocation is idempotent.

**Tests** (`tests/integration/gateway-session-revocation.test.ts`, dedicated Valkey, an instance
with capacity 1):

- capacity reached: the unrecorded id, the queued id and an older session are refused on that
  instance, also when a slide is due;
- writes resume: the queued id is revoked on all three instances; the unrecorded id is still refused
  on its instance, is accepted on another (residual, asserted), and a new session works;
- restart: the restarted instance accepts both ids, because the in-memory state was lost
  (residual, asserted).

Mutation checks: disabling the guard and removing the cutoff update each fail the first two tests.

## 2. A2: cross-instance failure policy

The shared marker cannot be written while Valkey refuses writes. That is not solved here. The
exposure, as measured and tested:

| Exposure                                                                                   | Bound                                                                                                                                                                                                                                                | Evidence                                                                                                               |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| (a) Another instance during a write outage                                                 | Only requests that need no write: within **30 s** of the session's last persisted write (the slide threshold) and while the access token is more than 60 s from expiry. Later requests fail with 500                                                 | Test "all writes refused: another instance accepts the id only while no write is needed, then fails"; existing test 15 |
| (b) After writes resume, normal case                                                       | The instance that took the sign-out retries every second, so the marker follows within about 1 s                                                                                                                                                     | Tests 4, 15 and the read-only-replica test                                                                             |
| (c) After writes resume, when the revoking instance restarted, crashed or overflowed first | The session is usable on every instance until a token refresh fails. With the grant revoked (record readable), that is about the access-token lifetime: 300 s in the realm, refreshed 60 s early. Otherwise it lasts until the absolute expiry (8 h) | Restart and overflow tests (asserted residual)                                                                         |
| (d) Valkey crash after an acknowledged revocation                                          | Up to about 1 s of AOF writes lost under `appendfsync everysec`; the session returns as in (c)                                                                                                                                                       | **Not tested** (section 3)                                                                                             |

Options:

| Option                                                                                                                                                                         | Closes                                             | Cost / risk                                                                                                                                                                                                   | Assessment                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| O1 Readiness fails while the Valkey write path is refused (all gateways leave the load balancer)                                                                               | (a) only                                           | A Valkey write fault becomes a complete portal outage. (a) is already capped at 30 s per session, because the slide write fails. No effect on (c) or (d). Compose runs one instance with no load balancer     | Not recommended on its own                                         |
| O2 Second, independent revocation store (for example a PostgreSQL table the gateway writes on sign-out and reads per request)                                                  | (a), (c), and (d) when written before the response | A new datastore dependency on the gateway hot path, which today has no database. Needs a schema, role, migration, tenant-catalogue entry (F02-TI rules) and latency budget. Major architecture change         | Owner decision; not implemented                                    |
| O3 Operator "session not-before" control: a timestamp key in Valkey, set after an incident; every instance refuses sessions authenticated before it (checked after decryption) | (c) and (d), once an operator acts                 | Small change within the existing Valkey and scripts. A mass re-authentication of the affected users. Needs detection: the error log and the `auth.signed-out` failure audit, which VK-1 can lose              | **Recommended next increment**; needs authorisation (extends D-13) |
| O4 Accept the residual risk explicitly, with operational controls                                                                                                              | —                                                  | Alert on `sign-out failed` error logs and on Valkey write errors (`NOPERM`, `READONLY`, `MISCONF`, `OOM`); a runbook (O3 when available, otherwise rotate `SESSION_ENCRYPTION_KEY`, which ends every session) | Needed in any case                                                 |

**Recommendation.** O4 now, with an **explicit owner risk acceptance** of exposures (a) to (d) at the
proposed Medium severity, and O3 as the next authorised increment. O2 only if the owner wants
revocation to survive any Valkey failure without operator action. O1 is not recommended. **The
residual risk needs owner acceptance; VK-4 cannot be closed without it.**

## 3. A3: Lua scripts, TTLs and durability

Verified against real Valkey 9.1.3. The listed tests are in `gateway-session-revocation.test.ts`.

| Case                                                         | Behaviour                                                                                                              | Test                                                                                                                                                    |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing marker with a longer TTL                            | Kept (never shortened)                                                                                                 | test 17                                                                                                                                                 |
| Existing marker **without** a TTL (not written by this code) | **Changed in this task.** It used to be given a finite TTL; it is now left without an expiry                           | revoke edge cases (mutation-checked)                                                                                                                    |
| Missing session key                                          | Returns 0; a marker bounded by the configured lifetime plus 15 min still blocks the id; the id cannot be created again | revoke edge cases                                                                                                                                       |
| Session key without a TTL                                    | Deleted; the marker uses the configured bound                                                                          | revoke edge cases                                                                                                                                       |
| Record already past its absolute expiry                      | The configured bound applies                                                                                           | revoke edge cases                                                                                                                                       |
| Configured lifetime shortened after creation                 | The marker covers the key's remaining TTL, or the record's absolute expiry                                             | test 17                                                                                                                                                 |
| `DEL` refused inside the script                              | The marker (written first) stays, the error reaches the caller, sign-out returns 503                                   | revoke edge cases; test 4                                                                                                                               |
| `SET` refused inside the script                              | Nothing is written and the error reaches the caller                                                                    | revoke edge cases                                                                                                                                       |
| Valkey a read-only replica (`READONLY`)                      | The script is refused as a whole; 503; revoked by the retry once writable                                              | read-only replica test (**new**)                                                                                                                        |
| `maxmemory` with `noeviction`                                | Revocation succeeds (`allow-oom`)                                                                                      | test 3                                                                                                                                                  |
| `MISCONF` (persistence failure)                              | Expected to be refused as a whole, like `READONLY` (shebang flags)                                                     | **Not tested**: it needs a fault outside the Valkey connection (for example an unwritable data directory), and the harness has only a Valkey connection |

Lua scripts are not transactional on error: effects before a failing command persist. The marker is
written first, so a partial run can only make an id more revoked, never less.

**Durability: not established.** The clean-restart check shows only that AOF replays the marker
after a clean shutdown. `appendfsync everysec` is the server default, not a recorded decision.

Minimum crash test (proposed, not run): on a disposable Valkey with the intended production
persistence settings, repeat N = 200 times:

1. create a session;
2. revoke it with the production script;
3. as soon as the script returns, `docker kill -s KILL` the server;
4. restart it on the same volume;
5. record whether the marker exists and the session key is absent.

Run it once with `appendfsync everysec` and once with `appendfsync always` (or with `WAITAOF 1 0 <t>`
after the revoke). Expected: possible losses under `everysec`, none in the other configuration.

Configuration decisions needed (owner, production; the shared development Valkey is unchanged):

1. `appendfsync always`, or `everysec` plus `WAITAOF` before a sign-out is reported as successful.
   The latter fails sign-out where AOF is off.
2. `maxmemory` sized for the load, `maxmemory-policy noeviction` stated explicitly, and alerting on
   memory use (an evicted marker re-enables a reappearing record).
3. Replication and failover: none today. With replicas, `WAITAOF` with `numreplicas` greater than
   zero, or `min-replicas-to-write`; a failover to a lagging replica can lose revocations.
4. A gateway ACL user allowing `EVALSHA` and `EVAL` and the commands used inside the scripts
   (`EXISTS`, `GET`, `SET`, `DEL`, `PTTL`), instead of `default`.
5. No cluster mode unless the session and marker keys are hash-tagged to one slot.

## 4. A4: CI

Added job `session-revocation` to `.github/workflows/ci.yml`:

- a disposable `valkey/valkey@sha256:bf09d58e…` container (the digest the tests were run against),
  with a random masked password, bound to loopback, with AOF on;
- the VK-4 regression and VK-1/VK-2 characterisation files;
- a JSON-report check that fails the job if any test was skipped. Without the Valkey URL, vitest
  exits 0 with every test skipped; this was verified.

The job does not use the repository `.env`, Compose, or any shared credential. On failure it prints
the container's logs, and it always removes the container. Existing jobs are unchanged; the
`integration` job still skips these files. Validated by running the job's own steps locally,
including the negative case (`ci-job-local-simulation.log` in the remediation output).
Not yet run on GitHub.

## 5. Evidence

Remediation output directory, outside the repository:
`/workspaces/atlas-review-output/2026-12-14-vk4-d12-remediation/` (test logs, mutation checks,
CI simulation, before/after repository state).

## 6. Owner decisions still required

See the register's "Decisions awaiting the owner". Proposed, none decided:

- **VK-4 severity** (register D-11; proposed distinct identifier **D-16**, because ADR-039 also has a
  D-11). Engineering proposal: Medium.
- **D-17 (proposed):** accept residual exposures (a) to (d) with operational controls (O4), or
  choose O2. Authorise O3.
- **D-18 (proposed):** production Valkey persistence, eviction, replication and ACL settings
  (section 3), including the earlier `WAITAOF` question.
