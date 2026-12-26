# Lifecycle and audit-durability blocker register

This is the **single authoritative register** of the open lifecycle, audit-durability and recovery
issues found during the lifecycle design reviews (12–13 December 2026). It replaces the per-package
registers as the place where status is kept. The design text still lives in the review packages
outside the repository (see "History"); from now on, changes to it are recorded here and in the
documents this register links to, not in new package revisions.

Rules for this register:

- Each entry records its ID, description, severity, status, evidence, mitigation, the stage or
  activity it blocks, and whether it blocks **architecture**, **implementation** or **production
  activation**.
- Severity and status change only on new evidence or a specific new defect, and the change is
  recorded in the entry's history.
- "Evidence" lists only what exists. **No test listed here has been run.** Every test named is
  proposed in the review packages and has not been written. _(13 December 2026)_ The one exception is
  an evidence item explicitly marked **executed reproduction**: a disposable, synthetic run whose date,
  environment and observed result are recorded with it. A reproduction is not one of the proposed
  tests (`T-GW-*`, `T-FR-*`, `T-ISO-*`), and it passes no gate.
- **Nothing in this register is owner-approved.** Owner decisions are listed under "Decisions
  awaiting the owner" and stay open until the owner records them.
- This register changes no ADR status and no ROADMAP status. **None of its entries is a Stage 1B
  entry condition today.** The four entry conditions in
  [ROADMAP.md](../roadmap/ROADMAP.md#stage-1b--acs-protocol-foundation-and-simulated-visamastercard-ds-connectivity)
  are unchanged. Adding one is an owner decision (D-5 below). _(13 December 2026)_ The F-02 entry
  below is tracked here for evidence and next steps only. It **already is** entry condition 1 in
  ROADMAP; recording it here changes nothing.

## Classification

| Code | Meaning                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------ |
| A    | Blocks **architecture**: the design is incomplete or contradictory, so it cannot go forward for approval until the entry is resolved |
| I    | Blocks **implementation** of the named component or activity                                                                         |
| P    | Blocks **production activation** (platform qualification, evidence on the deployed platform, operational capability)                 |
| —    | Does not block that category                                                                                                         |

Requirement type, for each mitigation:

- **Mandatory (architecture/security):** must be part of the approved design whatever the platform.
- **Implementation-stage:** must be built and tested when the component is built.
- **Production-only:** evidence or capability needed on the deployed platform before activation.

## Summary

| ID            | Title                                                | Severity                                       | Status                                                                                                                                                                                                      | A   | I   | P   | Requirement type               |
| ------------- | ---------------------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --- | --- | ------------------------------ |
| FS-12         | Spool SEAL/MOVE durability across a host crash       | High                                           | Corrected in design; not closed                                                                                                                                                                             | —   | —   | P   | Production-only (FSE evidence) |
| AC-1          | Audit-chain restoration from a discarded timeline    | High                                           | Corrected in design; RR4b open                                                                                                                                                                              | —   | —   | P   | Mandatory                      |
| R-3i (FS-13)  | Database restore loses unrelayed and unstored events | High                                           | Open                                                                                                                                                                                                        | A   | —   | P   | Mandatory + production-only    |
| R-3n          | Removal of the chain tail is undetectable            | Not separately rated                           | Open                                                                                                                                                                                                        | A   | —   | P   | Mandatory                      |
| RR4b          | Audit records with no recoverable outbox copy        | Not separately rated (part of AC-1)            | Unapproved; candidate design below                                                                                                                                                                          | A   | —   | P   | Mandatory                      |
| VK-1          | Gateway audit events can be lost                     | High                                           | Open; reproduced 13 Dec 2026 (loss path 1)                                                                                                                                                                  | A   | I   | P   | Mandatory                      |
| VK-2 (= F-03) | Gateway processing list stranded after a recreate    | Medium                                         | Open; reproduced 13 Dec 2026                                                                                                                                                                                | —   | I   | P   | Implementation-stage           |
| VK-4          | Sign-out leaves a usable session on a write refusal  | Security defect; proposed Medium (owner, D-11) | False success corrected (14 Dec 2026); committed on the F-02 branch 21 Dec 2026 (it had existed only in `main`'s working tree); cross-instance and durability residuals still open (D-17, D-18); not closed | —   | I   | P   | Implementation-stage           |
| F-02 (tables) | Tenant-isolation gaps outside F02-S1 to F02-S7       | Stage 1B entry condition 1                     | Open; implemented and tested (ADR-042, ADR-043, ADR-039 slice A); not independently verified                                                                                                                | A   | I   | P   | Mandatory                      |
| VK-3          | Issue 8 premise about a Valkey process crash         | Part of VK-1 (High)                            | Corrected (analysis); feeds VK-1                                                                                                                                                                            | —   | —   | —   | —                              |
| N27 (AUD-1)   | Non-interactive platform audit access                | Medium                                         | Open (partly resolved in issue 7)                                                                                                                                                                           | —   | I   | P   | Mandatory                      |
| N28           | Gateway outbox architecture                          | Owner decision                                 | Open; options V and P below                                                                                                                                                                                 | A   | I   | P   | Mandatory                      |
| N29           | Missing-segment recovery authorisation               | Owner decision                                 | Open; procedure refined (issue 9)                                                                                                                                                                           | —   | I   | P   | Mandatory                      |
| MS-1          | MS5 overstated what `.drained` proves                | Medium                                         | Corrected in design (issue 9, this register)                                                                                                                                                                | —   | —   | —   | —                              |
| MS-2          | MS6/MS13 left the post-restore workflow ambiguous    | Medium                                         | Corrected in design (issue 9, this register)                                                                                                                                                                | —   | —   | —   | —                              |

"Corrected in design" means a design correction exists and is awaiting independent review and owner
approval. It does not mean implemented, tested or closed.

## Entries

### FS-12 — Spool SEAL/MOVE durability across a host crash

- **Description.** Sealing a spool segment and moving it to `quarantine/` relied on `rename()` leaving
  exactly one name after a host crash before the directory `fsync`. If neither name survives,
  acknowledged records in that segment are lost (up to 8 MiB per event).
- **Severity.** High (raised from Medium in issue 7; rationale rewritten in issue 8). Not Critical:
  loss needs a host crash inside a SEAL or MOVE window **and** a violation of a storage premise
  (FSE1, FSE2, FSE7 or FSE8); it affects only the fallback path; MOVE losses are detected.
- **Status.** Corrected in design (issue 7), **not closed**.
- **Evidence.** Design only: link-then-unlink protocols SL1–SL6 and QM1–QM6, recovery for one, two
  or no names, start checks FC1–FC3, premises FSE1–FSE9 with FSE6 retired (issue 8 package,
  `03` §6.3.13, §6.3.14). **No platform evidence for any premise.** T-FR-18 proposed, not run.
- **Mitigation.** Platforms without cited evidence for FSE1, FSE2, FSE4, FSE5 and FSE7–FSE9 are
  unsupported (production-only). Re-rate on closure.
- **Blocks.** Production activation of the spool on any platform (P). Owner decisions N15 and
  N25 (including N25(f), severity on the rewritten rationale).

### AC-1 — Audit-chain restoration from a discarded timeline

- **Description.** Issue 7's restore step RR4 re-inserted audit records "by id
  (`ON CONFLICT DO NOTHING`)". The audit store orders each chain by one global `sequence`, links each
  row to the chain head at append time and forbids UPDATE and DELETE, so a directly inserted old row
  would fail chain verification permanently. `ON CONFLICT` also hides content differences.
- **Severity.** High.
- **Status.** Corrected in design (issue 8): direct insertion prohibited; RR4-0 (evidence), RR4a
  (re-emit envelopes from old-timeline outbox rows through the normal append path, with a content
  check), RR4c (verify). **RR4b is open** (separate entry).
- **Evidence.** Code read at HEAD `b8f1a2d`: `services/audit-service/src/store.ts` (hash over
  canonical content plus `previousHash`; head read as highest `sequence` under a per-chain advisory
  lock; duplicate id dropped without a content comparison; `verifyChain` in `sequence` order) and the
  UPDATE/DELETE/TRUNCATE triggers. No test run.
- **Mitigation.** As corrected; RR4b resolution (mandatory).
- **Blocks.** Production activation of any restore runbook that includes RR4 (P).

### R-3i (FS-13) — Database restore loses unrelayed and unstored events

- **Description.** After a database restore, an event committed after the restore point exists in
  neither the outbox nor the audit store and cannot be recovered. An event published before and
  stored after the restore point cannot be recovered either, because no republish operation exists.
- **Severity.** High.
- **Status.** Open. Analysed in issue 7: classes E1–E4 and runbook RR1–RR9, each step labelled
  recovery or detection (issue 8 package, `03` §6.3.15).
- **Evidence.** The repository has no backup, WAL-archiving or point-in-time recovery capability
  (no configuration or tooling found; local `archive_mode` default assumed, not verified).
- **Mitigation.** A backup and recovery design with a bounded recovery point (owner decision N26;
  N17 operational procedures). Mandatory design; production-only capability.
- **Blocks.** Architecture of the recovery design (A); production activation (P).

### R-3n — Removal of the chain tail is undetectable

- **Description.** Chain verification recomputes hashes from the stored rows. A restore or a
  superuser that removes the newest records leaves a valid, shorter chain. SECURITY_MODEL already
  states this ("Known limitations"; "Audit anchoring", Stages 5–7).
- **Severity.** Not separately rated in the review history (residual of R-3i and AC-1).
- **Status.** Open. Options described below ("Anchoring options"); none selected.
- **Evidence.** Code read (`store.ts`): the head is not stored anywhere outside the chain.
- **Mitigation.** External anchoring (mandatory design); key custody and anchor store
  (production-only).
- **Blocks.** Architecture of anchoring (A, owner decision N26(i)); production activation (P).

### RR4b — Audit records with no recoverable outbox copy

- **Description.** Some audit records have no envelope in any outbox: audit-service's own
  access-denied events (appended directly, `services/audit-service/src/service.ts:48-65` at HEAD) and
  api-gateway events (the Valkey entry is deleted at broker confirm). RR4a cannot restore them.
- **Severity.** Not separately rated; part of AC-1 (High).
- **Status.** **Unapproved.** A candidate design (ACR, below) is recorded for review. Direct
  insertion stays prohibited.
- **Evidence.** Code read only. No test run.
- **Mitigation.** ACR or another owner-approved design (mandatory).
- **Blocks.** Architecture of audit-chain recovery (A, N26(j)); production activation (P).

### VK-1 — Gateway audit events can be lost

- **Description.** api-gateway records sign-in, sign-out, session-expiry, CSRF and access-denied
  events through a Valkey list. Two independent loss paths exist:
  1. `recordAudit` catches enqueue errors, logs `could not queue audit event` and lets the operation
     succeed (HEAD `b8f1a2d` `services/api-gateway/src/service.ts:150-166`; working tree lines
     155–170). Nothing counts or reconciles the loss.
  2. An acknowledged `LPUSH` (`valkey-outbox.ts:60`) is not durable under the deployed Valkey
     configuration (issue 9 evidence below).
- **Severity.** High (unchanged).
- **Status.** Open. Evidence strengthened in issue 9; no change to severity.
- **Evidence (issue 9, primary source, read only).** Valkey tag `9.1.3`, commit
  `29173b67508b2de4c0f0ed551f3b47cf19fc3ca8`. Compose runs `valkey/valkey:9.1.3-alpine` with only
  `--requirepass` and `--appendonly yes` (`compose.yaml:75-84`). From the source:
  - Defaults (`src/config.c`): `appendfsync` everysec (line 3366); `aof-load-truncated` yes (3291);
    `maxmemory` 0 (3467); `maxmemory-policy` noeviction (3365). `valkey.conf` agrees (1642, 1708,
    1346).
  - Reply ordering (`src/server.c` `beforeSleep`): `flushAppendOnlyFile(0)` (line ~1919) runs before
    `handleClientsWithPendingWrites()` (1940).
  - **Under everysec, while a background fsync is in progress, `flushAppendOnlyFile` postpones the
    `write()` for up to 2 s and returns** (`src/aof.c` 1213–1234). No hold on replies was found in
    the paths read, so a reply can be sent while the write exists only in process memory. A Valkey
    **process** crash in that window can therefore lose acknowledged writes, not only a host crash.
  - Under `appendfsync always`, the write and an `fdatasync` happen before replies, and a write or
    fsync error stops the server (`aof.c` ~1321, ~1373).
  - On restart, a truncated AOF tail is cut at the last valid command with a warning (`aof.c`
    1731–1733), so loss is silent to clients.
  - `WAITAOF numlocal numreplicas timeout` exists since 7.2.0
    (`src/commands/waitaof.json`); it acknowledges local durability when the fsynced offset reaches
    the connection's write offset (`src/replication.c` ~5017, ~5090–5105); it returns counts on
    timeout rather than an error, so the client must check `numlocal = 1`; it is blocking, so it
    needs a dedicated connection; it errors when `appendonly` is off.
  - Container files fetched from the `valkey-container` `9.1/alpine` mainline declare 9.1.5, so they
    are **not** proof of the 9.1.3 image; they add only `$VALKEY_EXTRA_FLAGS` and patch only the
    `protected-mode` default.
  - Not proven: that no IO-thread reply path holds replies; behaviour of the pulled image binary.
  - SHA-256 of the files read: `src/aof.c` `1e318cb71ed82dc407196c87752676286f72f2ea1df50052320e6a7ae937c7cc`;
    `src/config.c` `f912fc92d24aa4e24c2614479e5cdc63e8dddb7df21902c48482fd61abc55db2`;
    `src/server.c` `66c3be8e44f03052ec3b1e024ef2e29b4cd3128ba1a534bd9318ffff8a96d2d2`;
    `src/replication.c` `d97522f167e4f897c65db0a10c2be543ea0a866d8c52318b477e2b358fdd258c`;
    `src/networking.c` `e8b41838014d65959428cd6e3866f1c8f0f849e72fc8a74f8c16b0b738d5dc85`;
    `src/evict.c` `fd2563718bd5c56e44da24bcfd28e89005f6e0c7ec42be45b4296bcaa594f9a0`;
    `src/commands/waitaof.json` `81e419d112f37bbb53a9430b053c3b2262c14bd7ea87e4c4eda9ee8d4d2eb028`;
    `valkey.conf` `1ba052e02161277160a937e699eef0e7b17ae7f66a3cd6a01af9c84bb72514e1`.
  - **No runtime evidence.** No Valkey instance was queried or changed; no test run.
- **Evidence (13 December 2026, executed reproduction; loss path 1).** Environment: a disposable
  container `valkey/valkey@sha256:bf09d58e96d6b4524a15396b65b242bbe18beebbcc15a04d8ee75ddac62fae0b`
  (9.1.3), started with the compose flags (`--requirepass`, `--appendonly yes`) on its own port and
  with no compose network. It was removed afterwards. The real `api-gateway` service definition ran
  from the working tree. RabbitMQ and the IdP were unreachable on purpose. The session was a synthetic
  session written with the gateway's own `SessionStore`. The scenario was `POST /v1/auth/logout` with a
  valid cookie and CSRF token.
  - **Runtime configuration** (`CONFIG GET` on that image; this supersedes "No runtime evidence" for
    these values only): `appendfsync everysec`, `appendonly yes`, `maxmemory 0`,
    `maxmemory-policy noeviction`. This matches the source reading above. Loss path 2 (durability of
    an acknowledged `LPUSH` across a crash) was **not** exercised.
  - **Baseline (no fault):** HTTP 200; the session key was deleted; `LLEN atlas:api-gateway:outbox` was 1.
  - **Fault: only `LPUSH` refused** (`ACL SETUSER default -lpush`). HTTP **200**, the same body as the
    baseline. The session was deleted and the cookie cleared, so **the operation succeeded**.
    `LLEN outbox` was **0** and no Valkey key held the event. One log line was written:
    `{"level":"error",…,"correlationId":"6c11bc29-…","error":{"message":"NOPERM User default has no permissions to run the 'lpush' command","name":"ReplyError"},"action":"auth.signed-out","message":"could not queue audit event"}`.
    The line has no actor, user id or event id.
  - **Is the event permanently lost?** Yes. The envelope existed only in memory in `recordAudit`
    (`services/api-gateway/src/service.ts:155-171`). Nothing retries it, keeps a copy or reconciles
    it. The only trace is the log line above, which is not enough to rebuild the event.
  - **Metrics:** none records the loss. `/metrics` showed only
    `atlas_http_request_duration_seconds{route="/v1/auth/logout",status_code="200"}`. The gateway
    registry has no enqueue-failure series, and `atlas_outbox_relayed_total` counts relay outcomes
    only.
  - **Code path:** `POST /v1/auth/logout` (`service.ts:574`) → `sessions.destroy` → `recordAudit`
    (`:155`) → `ValkeyOutbox.enqueue` → `redis.lpush` (`valkey-outbox.ts:60`) throws → `catch` at
    `service.ts:167-170` logs and returns → the route returns 200. Every `recordAudit` call has the
    same shape (12 call sites). They include sign-in, where the session is saved (`:552`) and the
    cookie set **before** the audit event (`:560`), and the working-tree actions `auth.view-as.started`
    (`:681`) and `auth.control.started` (`:763`).
  - **The comment's premise does not hold.** The comment at `service.ts:168` says "Valkey is down:
    the session store is down too, so the request itself fails". The reproduction shows that `LPUSH`
    can fail while the reads and the `DEL` the request needs succeed. An OOM run (`maxmemory 1`) did
    not reach `recordAudit`; see VK-4.
  - Scripts and logs: the session scratchpad (`vk/vk1.mts`, `vk1-{none,acl,oom}.log`). These are
    not committed and are disposable. _(Later the same day)_ The log excerpts are kept in
    `tests/evidence/gateway/logs/`. An automated **characterisation** test (not a regression test),
    `tests/integration/gateway-audit-defects.test.ts`, also shows that **sign-in** succeeds with no
    `auth.signed-in` event when only `LPUSH` fails. It runs only against a dedicated Valkey.
  - **Proposed per-action failure policy:** see "Proposed VK-1 audit failure policy" below (not
    approved; part of D-1).
- **Mitigation.** Select a gateway outbox design (N28, options below); per-action failure policy;
  loss metric. Mandatory design; implementation-stage tests T-GW-01 to T-GW-04 (proposed).
- **Blocks.** Architecture of the gateway outbox (A); implementation of any change to it (I);
  production activation (P). Whether it should also gate Stage 1B is owner decision D-5.

### VK-2 (= F-03) — Gateway processing list stranded after a recreate

- **Description.** The relay's processing list is `outbox:processing:${hostname()}`
  (`valkey-outbox.ts:42`). After a crash between `LMOVE` and `LREM`, a gateway container with a
  different hostname never relays the item, and `pending()` counts only its own list. This is the
  same defect as ROADMAP final-review finding **F-03**.
- **Severity.** Medium (unchanged).
- **Status.** Open; **before production** (ROADMAP status unchanged).
- **Evidence.** Code read. No test run.
- **Evidence (13 December 2026, executed reproduction).** Environment: the same disposable Valkey
  as VK-1, with the gateway key prefix `atlas:api-gateway:`. The real `ValkeyOutbox`
  (`services/api-gateway/src/valkey-outbox.ts`) ran in separate processes, each in its own UTS
  namespace (`unshare -Ur --uts`), so that `os.hostname()` really differed. The broker side was a
  stub publisher; the events were synthetic.
  1. As `gw-a`: 3 events were queued. `drain()` moved `e1` to `outbox:processing:gw-a` with `LMOVE`;
     the publisher then blocked (no confirm) and the process was killed with SIGKILL. State after:
     `outbox` = [e3, e2], `outbox:processing:gw-a` = [e1].
  2. As `gw-b` (a recreate with a new hostname): `drain()` ran 3 times and published e2, e3 and its
     own new event. **e1 was never published.** `pending()` returned **0** and `setAside()` returned 0. At the end `outbox:processing:gw-a` = [e1].
  3. Control, as `gw-a` again: e1 was published first, then the new event, and the lists were empty.
     **Recovery depends only on the hostname being reused.**
  - **Discovery or reclamation:** none. The relay reads only its own list (`lindex` on
    `outbox:processing:${hostname()}`, `valkey-outbox.ts:42`, `:95`). No code scans
    `outbox:processing:*`. `requeueSetAside` handles only `outbox:set-aside`.
  - **Metrics:** none identifies the stranded entry. The gateway registry (`createServiceMetrics`)
    has `atlas_http_request_duration_seconds`, `atlas_access_denied_total`,
    `atlas_messages_consumed_total`, `atlas_outbox_relayed_total` and process metrics. There is no
    depth or age gauge. `ValkeyOutbox.pending()` is not called anywhere in production code, and it
    leaves other hosts' lists out of its count.
  - **Exposure in the current deployment:** the `api-gateway` service in `compose.yaml` has no
    `hostname:`, so Docker uses the container id. Every recreate (an image change,
    `docker compose up --force-recreate`, `down` then `up`) produces a new hostname.
  - **Side effect:** after a recreate that reuses the hostname, the recovered item is published after
    newer events (step 3 published e1 after e2 and e3). Ordering is already documented as best effort.
  - Scripts and logs: the session scratchpad (`vk/vk2.mts`, `vk2-*.log`). These are not committed.
    _(Later the same day)_ The excerpt is kept as `tests/evidence/gateway/logs/vk2-hostname-strand.txt`.
    An automated **characterisation** test (in-process; hostname mocked; the crash is modelled as an
    abandoned drain) is in `tests/integration/gateway-audit-defects.test.ts`. It is not a regression
    test: no correction exists until N28 is decided.
- **Mitigation.** Under option V: owner heartbeat keys and reclamation of orphaned lists, per-list
  depth and oldest-age metrics. Under option P: not applicable. Implementation-stage.
- **Blocks.** Implementation of the gateway outbox change (I); production activation (P).

### VK-4 — Sign-out leaves a usable session when Valkey refuses writes (new, 13 December 2026)

> **21 December 2026.** Until today everything below described work in the uncommitted working tree of
> `main`; the F-02 branch did not contain it, although this register (on the branch) said it was
> corrected. It is now committed on the F-02 branch
> ([recovery manifest](recovery/F02_RECOVERY_MANIFEST.md)) and its 29 real-Valkey tests pass there.
> "Working tree, uncommitted" in the entries below is historical.

- **Classification (13 December 2026, second pass).** **Security defect** (session revocation
  failure). Proposed severity **Medium**; the owner decides (D-11). The investigation below replaces
  the "not analysed" status of the first pass. The first-pass text is kept after it, unchanged.
- **Resolving the apparent contradiction with VK-1.** The two runs injected different faults:
  - In the VK-1 run, only `LPUSH` was refused (ACL). Sign-out deleted the session.
  - In the VK-4 run, every write was refused (`maxmemory`, `noeviction`). Sign-out deleted nothing.

  **Revocation does not depend on the audit enqueue.** It depends on whether `loadSession` can save.

- **Sign-out path, traced** (`services/api-gateway/src/service.ts`, working tree):
  1. `POST /v1/auth/logout` (`:574`) calls `loadSession(request, reply).catch(() => null)` (`:577`).
  2. `loadSession` (`:264`):
     - parses the cookie;
     - `sessions.load(id)` runs `GET` on `atlas:api-gateway:session:<sha256(id)>` (`sessions.ts:161`);
     - `refreshIfNeeded` follows;
     - when the slid idle expiry moves by more than 30 s, or the tokens changed,
       `sessions.save(id, touched)` runs `SET … PX` (`service.ts:~318`; `sessions.ts:154`).
  3. If the session loaded: `checkCsrf`, `sessions.destroy(id)` → `DEL` of that one key
     (`sessions.ts:196`), the cookie is cleared, refresh-token revocation at the IdP runs (best
     effort), then `recordAudit` (VK-1). The route returns `endSessionUrl` for the IdP.
  4. If `loadSession` **throws**, as it does when the `SET` is refused, `.catch(() => null)` treats
     the session as absent. The cookie is cleared, `{ endSessionUrl: null }` is returned with **200**,
     and none of these happen: `DEL`, IdP revocation, IdP end-session URL, audit, error log.
- **What is deleted.** Only the string key `atlas:api-gateway:session:<sha256(session id)>`, which
  holds the AES-256-GCM-encrypted `SessionRecord` (tokens, CSRF token, expiries, view-as and control
  modes). There is no other per-session structure: no per-user index or set. Login state
  (`login:<state>`) is consumed with `GETDEL` at the callback. The rate-limit counter
  `ratelimit:…:s:<HMAC>` is not a credential.
- **Independence from the audit outbox.** The session store and the audit outbox are separate
  structures: a string key with `GET`, `SET` and `DEL`, against a list `outbox` with `LPUSH`. They
  use separate commands with no `MULTI` or transaction joining them. They share the same Valkey
  instance, connection, ACL user and key prefix. A fault that refuses all writes therefore hits both,
  but neither operation depends on the other's result.
- **Evidence: automated characterisation test** (`tests/integration/gateway-audit-defects.test.ts`,
  which runs only against a dedicated Valkey). Run on 13 December 2026: 6 of 6 passed against
  disposable `valkey/valkey@sha256:bf09d58e…` (9.1.3). Real gateway, real sign-in flow; synthetic
  user; user idle for 61 s before sign-out.
  - **Control, no fault:** sign-out deletes the key, and the old id then gets **401**.
  - **Control, only `LPUSH` refused:** sign-out deletes the key, the old id gets **401**, and no
    `auth.signed-out` event is queued. So the audit failure does **not** affect revocation.
  - **Defect, `maxmemory 1`:**
    - Sign-out returns **200**, `endSessionUrl: null`, and an expired cookie.
    - The stored session is **byte-identical** afterwards, and no audit event is queued.
    - While the fault lasts, the old id gets **500** `INTERNAL_ERROR`.
    - After the fault clears, **a request with the old session id gets 200 and the full session,
      including the same CSRF token.**
  - **Conclusion:** the original session token stays valid. Clearing the cookie protects only the
    browser that obeys it. Anyone holding a copy of the id keeps access. Each use extends the
    session's idle expiry, up to the absolute expiry (8 h by default). The IdP session and the
    refresh token are not ended either, so the IdP can sign the user in again without credentials
    (not tested).
- **Trigger conditions.** Any refusal of `SET` while `DEL` would still succeed, at a sign-out made
  more than 30 s after the session was last persisted (the usual case).
  - Shown: `maxmemory` reached under `noeviction`.
  - Not tested, but the same error class: `MISCONF` (persistence failure with
    `stop-writes-on-bgsave-error`), `READONLY` after a failover to a replica, ACL `-set`.
  - Compose sets no `maxmemory`.
- **Proposed correction (not implemented, not approved):**
  1. Sign-out must not go through `loadSession`, because it may write. Take the id from the cookie
     and **always** issue `DEL` on its key; `DEL` is idempotent and allowed under `noeviction`.
  2. Read the record with a plain `GET` (no slide, no save) only to obtain the refresh token, the
     id token and the actor for IdP revocation, `endSessionUrl` and audit. A failure to read must
     not stop the `DEL`.
  3. If the `DEL` fails, do not report success: return 503 with a problem type for sign-out not
     completed, log at error level, and count it in a metric. Remove the `.catch(() => null)`
     masking.
  4. The audit event follows the sign-out failure policy below (fail-open with an alternative
     record). Revocation never waits for audit.
  5. Regression test: invert the `// FIX:` assertions in the characterisation test. The key is gone
     (or the route returns 503), and replaying the old id gets 401.
- **Blocks.** Production activation (P). Implementation of the correction needs authorisation (D-13).
  It does not depend on N28.
- **Implementation (13 December 2026; D-13 authorised by the owner for this fix and its tests).**
  It is in the working tree, uncommitted, and not independently reviewed. **D-11 (severity) is
  still the owner's decision.**
  - **Root cause.** Two defects combined:
    - Sign-out went through `loadSession`, which can write (the idle-expiry slide), and
      `.catch(() => null)` turned any store error into "no session". The route then reported
      success without deleting anything.
    - Every later write was a plain `SET`. A request that had read the session before a sign-out
      could therefore write it back after the `DEL`, recreating and extending it. This race was
      not in the first analysis; the review for this fix found it.
  - **Changes in `services/api-gateway/src/sessions.ts`:**
    - `read(id)`: a `GET` with no side effects.
    - `update(id, record)`: `SET … PX ttl XX`, which writes only if the key still exists and
      returns false otherwise.
    - `destroy(id)` now reports whether anything was deleted, and throws on a store error.
    - `save` is used only to create a session at sign-in.
  - **Changes in `services/api-gateway/src/service.ts`:**
    - Every update to an existing session goes through `persistSession`: the slide in
      `loadSession`, the end of view-as or control, the start of view-as, the start of control. If
      the session is gone, it answers 401 and never recreates it.
    - The new sign-out route:
      1. reads the record without loading it;
      2. checks CSRF against the record. If the read itself failed, it requires a permitted
         `Origin` (when present) and the CSRF header;
      3. expires the cookie in every outcome;
      4. deletes directly;
      5. answers **200 only on a confirmed delete or a confirmed absence**, and **503
         `SERVICE_UNAVAILABLE`** ("Sign-out could not be confirmed…") otherwise.
    - On a failed delete:
      - the id goes into an in-memory pending-revocation set, at most 10,000 entries. Requests with
        that id are refused at once, and the delete is retried every second until it succeeds or
        the session's absolute expiry passes;
      - the provider grant (refresh token) is revoked where the record could be read;
      - an error is logged;
      - `auth.signed-out` is recorded with outcome `failure`.
  - **Audit.** `recordAudit` is unchanged (VK-1 policy untouched). The audit metadata keeps local
    and provider effects apart:
    - `localSession`: `revoked`, `absent`, `revocation-pending` or `not-revoked`;
    - `provider.grantRevocation`: `succeeded`, `failed`, `not-applicable` or `not-attempted`;
    - `provider.logout`: `redirect-issued` or `not-issued`.

    `redirect-issued` means only that the end-session URL was returned. **The gateway does not end
    the provider SSO session itself; it ends only if the browser follows that URL.**

  - **Portal.**
    - `apps/portal/src/lib/session.tsx`: `signOut()` no longer treats an error as "the local
      session is gone either way". It goes to `/signed-out?signOut=incomplete`.
    - `apps/portal/src/features/SignedOutPage.tsx` shows "Sign-out not confirmed".
  - **Deviations from the proposed correction:**
    - No metric was added (proposal item 3). The failure is logged at error level and audited;
      the gateway registry has no suitable counter, and adding one was outside this fix.
    - The pending-revocation set was added. It is needed so that the old id cannot authenticate
      after the fault clears when the `DEL` itself was refused.
  - **Evidence (executed 13 December 2026; disposable
    `valkey/valkey@sha256:bf09d58e…`, 9.1.3; real gateway and real sign-in flow; synthetic users):**
    - `tests/integration/gateway-session-revocation.test.ts`: **12 of 12 passed**, and again
      3 more times (stable). It covers:
      - normal sign-out (key deleted, cookie expired, old id 401, grant revocation, audit
        metadata);
      - CSRF still enforced;
      - the original fault (`maxmemory`): now 200 **with** the key deleted, and the old id gets 401
        after the fault clears;
      - `DEL` refused: 503, cookie expired, old id 401 at once, the deferred delete removes the key
        once the fault clears, old id still 401;
      - `GET` and `DEL` refused: 403 without the CSRF header, 503 with it, then a deferred delete;
      - missing session (no cookie, malformed cookie, unknown id): 200;
      - repeated sign-out: 200 both times, one audit event;
      - **concurrency**: a request held between its read and its write, with a sign-out in
        between, gets 401 and does not recreate the key;
      - `LPUSH` refused: sign-out still revokes, and the audit event is still lost (VK-1, unchanged);
      - sign-in, idle expiry and the idle slide unchanged.
    - **Mutation check:** each of these broke at least one test, and the file was then restored
      byte-identical:
      - plain `SET` for updates (no `XX`): the concurrency and slide tests failed;
      - reporting a failed delete as success: both 503 tests failed;
      - ignoring the pending set: the refused-delete test failed.
    - The former VK-4 characterisation test (`DEFECT: … old session id works afterwards`) now
      **fails**, as expected. It was removed from `gateway-audit-defects.test.ts`; that file's VK-1
      and VK-2 tests still pass, 3 of 3.
    - `tests/integration/gateway-sessions.test.ts` (existing): 11 of 11 passed, run against the
      disposable Valkey, not the shared stack.
    - Unit tests: all 286 passed, including 4 new `SessionStore` revocation tests.
    - e2e (Playwright, mocked gateway):
      - the new `/signed-out?signOut=incomplete` page test passed on desktop and tablet;
      - the two new signed-in sign-out tests **could not pass**. Every signed-in mocked e2e test in
        `shell.spec.ts` fails before reaching them: the working-tree session contract (ADR-040
        `viewAs`, `control`) is ahead of `tests/e2e/specs/fixtures.ts`. That is a pre-existing
        mismatch, not changed here.
  - **Remaining limitations:**
    - The pending-revocation set is held in memory by the instance that took the sign-out. A
      restart before the retry succeeds loses it; a shutdown with entries pending is logged at
      error level. Other gateway instances do not see it. Compose runs one instance.
    - While `DEL` is refused, the key still exists, so another instance could accept the old id
      until the retry succeeds. After the grant revocation, that window is bounded by the access
      token's lifetime.
    - When even the read fails, the provider grant cannot be revoked, because the refresh token is
      unknown.
    - The CSRF fallback (read failed) relies on the custom header and `Origin`, not on the
      session token.
    - The audit event of a sign-out is still lost when `LPUSH` fails (VK-1, open).
  - **Status (13 December, superseded by the 14 December section below).** Corrected in the working tree; the regression, replay and concurrency tests pass.
    **Not closed** until the change is committed and independently reviewed. D-11 is still open.
- **Shared revocation marker (14 December 2026; D-13).** Replaces the per-instance limitation
  above. Working tree, uncommitted, not independently reviewed. D-11 (severity) is still open.
  - **Why.** The 13 December correction relied on `SET … XX` and an in-memory retry set. That
    stopped resurrection by a late write, but: reads did not reject a revoked id, so a record that
    reappeared by any route (restore, stray write) authenticated again; sign-in creation (`save`)
    was a plain `SET`; and a revocation known to one instance was invisible to the others.
  - **Mechanism** (`services/api-gateway/src/sessions.ts`). Every session read and write is a Valkey
    Lua script over two keys: the session `session:<sha256(id)>` and a revocation marker
    `session-revoked:<sha256(id)>` (both under the `atlas:api-gateway:` prefix):
    - **read** (`flags=no-writes`): nil if the marker exists, else `GET`. Used by `read`, `load` and
      `isActive`, so sign-out, every authenticated request and the rate-limit identity all reject a
      revoked id.
    - **create** (sign-in only): refused if the marker exists; else `SET … NX PX`. A sign-in never
      takes over an existing or revoked id; `save` returns false and the callback answers 503.
    - **update** (idle slide, token refresh, view-as and control changes): writes only if the
      session key exists **and** no marker exists.
    - **revoke** (`flags=allow-oom`; sign-out, expiry, refresh refused, inactive account, session
      fixation at sign-in): writes the marker **first**, then `DEL`s the session; returns whether a
      session existed.
  - **Linearisation.** Valkey runs a script to completion with no other command interleaved, on any
    connection, so each script is one linearisation point, shared by every gateway instance using
    the Valkey. Once a revoke script has returned, every later read script returns nothing and every
    later update or create script is refused. A request that read the session before the revocation
    and writes after it is therefore refused, whatever the interleaving. The `#!lua` header makes
    Valkey check a script's flags before running any of it: a writing script is refused as a whole on
    a read-only replica or under `MISCONF`, so none half-runs there. `allow-oom` lets revocation
    succeed under `maxmemory` + `noeviction` (the original VK-4 fault); the marker is a few dozen
    bytes. If anything fails after the marker is written (for example an ACL that refuses `DEL`), the
    id is already refused everywhere, and the caller still reports the sign-out as **not
    confirmed** (503).
  - **Marker lifetime.** The larger of: the configured absolute lifetime or the record's own
    absolute expiry (whichever is later), the session key's remaining TTL, and any existing marker's
    remaining TTL; plus 15 minutes for clock skew. A later configuration change that shortens
    lifetimes therefore cannot let a marker expire before the key it replaced, and a repeated
    revocation never shortens a marker. The resurrection guarantee does not depend on the marker
    TTL at all: an update needs the key to exist, and only a sign-in with a fresh random id creates
    one. Markers survive a gateway restart (they are in Valkey) and a clean Valkey restart (AOF;
    tested: TTL preserved).
  - **In-flight requests.** A request that has already passed its authorisation check when the
    revocation lands is **not** cancelled; it completes with the authority it was checked with. Its
    next session read or write is refused, and so is every new request.
  - **Failed revocation.** When Valkey refuses or cannot be reached, nothing shared can be written.
    Sign-out returns 503 and expires the cookie; the instance that took it refuses the id at once
    and retries the revocation every second (the 13 December in-memory set, kept for this case
    only). Other instances learn of it when the retry succeeds.
  - **Service changes** (`services/api-gateway/src/service.ts`): sign-in refuses a `save` that
    returns false; revocations pass the record so the marker covers its absolute expiry; comments
    updated. The sign-out route, `persistSession` and the audit metadata are unchanged from
    13 December.
  - **Evidence (executed 14 December 2026, disposable `valkey/valkey@sha256:bf09d58e…`, 9.1.3, AOF on;
    real gateway code and sign-in flow; two gateway instances sharing the Valkey and key; synthetic
    users).** `tests/integration/gateway-session-revocation.test.ts`: **20 of 20 passed**, and again
    3 more times. The 8 new tests:
    - a revoked id stays refused on both instances even after its stored record is written back
      (replay of the old session);
    - sign-out on instance B is honoured by instance A;
    - a request held on B between its read and its write, with a sign-out on A in between, gets
      401 and does not recreate the key;
    - a token refresh in flight at the IdP during sign-out: the refreshed tokens are not persisted
      (401; key absent);
    - 40 concurrent idle-slide requests across both instances racing a sign-out: each 200 or 401,
      the key never reappears, both instances refuse afterwards;
    - all writes refused (`-@write`): 503, cookie expired, no marker, key present (honest state);
      the instance that took the sign-out refuses the id, **the other instance still accepts it
      (documented limitation)**; after recovery the retry writes the marker and both refuse;
    - a restarted gateway instance refuses a revoked id;
    - against real Valkey: the marker outlives a 10-hour session revoked by a store configured for
      1 minute (record known, and record unknown), is never shortened, and the id can never be
      created again.
      The 12 earlier tests (normal sign-out, CSRF, `maxmemory` fault, refused `DEL`, unreadable store,
      missing session, repeated sign-out, held request, `LPUSH` refused, sign-in, idle expiry, slide)
      still pass; the refused-`DEL` test now also asserts that the marker exists and instance B
      refuses the id.
    - **Old-session replay:** after a successful sign-out the old id gets 401 on both instances,
      including after its record is restored by hand.
    - **Mutation checks**, each detected and the file restored byte-identical (checked by SHA-256):
      reads ignore the marker (2 tests fail); update as a plain `SET` (3 fail); revoke without
      `allow-oom` (1 fails: the original fault); revoke without a marker (7 fail); marker TTL ignores
      the key's remaining TTL (1 fails); sign-out reports a failed revocation as success (3 fail).
    - Valkey restart: a marker written by the production revoke script kept its 10 h 15 min TTL
      across a container restart with AOF.
    - `gateway-sessions.test.ts` 11/11 and `gateway-audit-defects.test.ts` 3/3 (VK-1 and VK-2
      characterisations unchanged), against the disposable Valkey.
    - Unit tests: `services/api-gateway` 55/55, including the updated in-memory fake and new tests
      for create-only, revoked-id reads and error propagation.
  - **Remaining limitations:**
    - **Total write refusal:** while Valkey refuses every write, other instances cannot learn of the
      sign-out (above). Bounded by the provider grant revocation where the record could be read.
    - **Valkey durability:** with `appendfsync everysec` (the default), an acknowledged revocation
      can be lost in a Valkey **crash** within about one second, restoring the session. Not tested.
      `WAITAOF` before reporting success would close this, at the cost of failing sign-out where AOF
      is off. Not implemented; owner decision.
    - **Eviction:** under an `allkeys-*` eviction policy a marker could be evicted. Resurrection
      still needs the session key to exist, which it does not after revocation, but reads would no
      longer reject a record that reappeared. Compose sets no `maxmemory`; production must use
      `noeviction` or a `volatile-*` policy with sufficient memory.
    - **Cluster mode:** the two keys are not hash-tagged to one slot; the scripts need a single
      Valkey (or replica set) as deployed today.
    - **ACLs:** a production Valkey ACL for the gateway must allow `EVALSHA` and `EVAL` (ioredis
      falls back to `EVAL` on `NOSCRIPT`).
    - Unchanged from 13 December: the CSRF fallback when the read fails; the provider grant cannot
      be revoked when the record cannot be read; the audit event is lost when `LPUSH` fails (VK-1).
  - **Status.** Corrected in the working tree. Every VK-4 security test passes, including replay,
    concurrency and multi-instance tests. **Not closed:** the change is uncommitted and has not been
    independently reviewed. D-11 is still open.
- **Independent review and remediation (14 December 2026, later the same day).** Working tree,
  uncommitted, not yet reviewed. **D-11 (severity) is still open.** Analysis and options:
  `VK4_REMEDIATION_REVIEW.md` (VK-4 work; not on this branch).
  - **Original defect and its correction.** A sign-out made while Valkey refused writes reported
    success (200) and left the session usable. Corrected: sign-out now reports success only on a
    confirmed revocation or a confirmed absence, and otherwise answers 503; the shared marker blocks
    the id on every instance once written. Tested (below).
  - **New finding, corrected (A1).** With the pending-revocation set full (10,000), a failed
    sign-out was recorded nowhere. The same instance accepted the id within 30 s of its last write
    while writes were refused, and every instance accepted it once writes resumed. Corrected by an
    overflow guard: that instance refuses every session at least as old as the unrecorded one until
    it would have expired. The capacity is now configurable (`SESSION_PENDING_REVOCATION_MAX`).
  - **Also changed (A3).** The revoke script no longer gives a finite TTL to an existing marker that
    has no expiry.
  - **Remaining limitations (open; not solved by the marker, which cannot be written during the
    fault):**
    - (a) during a write outage, another instance accepts the id for requests needing no write
      (within 30 s of its last write); later requests fail with 500;
    - (c) once writes resume, if the revoking instance restarted, crashed or overflowed first, the
      id works everywhere until a refresh fails: about 5 minutes when the provider grant was
      revoked, otherwise up to the absolute expiry (8 h);
    - (d) a Valkey crash within the `appendfsync everysec` window (the default, not a decision) can
      lose an acknowledged revocation;
    - an `allkeys-*` eviction policy could evict a marker;
    - cluster mode is unsupported.
  - **Tests run (14 December, disposable Valkey 9.1.3, AOF on):**
    - `gateway-session-revocation.test.ts`: **26 of 26** passed. There are 6 new tests: capacity
      reached; recovery after capacity; restart after capacity (residual asserted); another
      instance accepts only within the slide window; Valkey demoted to a read-only replica; revoke
      script edge cases.
    - Mutation checks, each detected and restored byte-identical: guard disabled (2 fail); cutoff
      not recorded (2 fail); persistent-marker branch removed (1 fails).
    - The new CI job's steps were run locally: 29 of 29 passed, and the job fails when the tests
      are skipped.
    - The exact commands and results are in the remediation report.
  - **Tests not run:**
    - a Valkey crash (SIGKILL) after an acknowledged revocation;
    - `MISCONF`;
    - Valkey unreachable during sign-out;
    - marker eviction;
    - cluster mode;
    - separate gateway processes and clock skew;
    - the signed-in browser sign-out tests (the e2e fixtures predate ADR-040);
    - the CI job on GitHub.
  - **Owner decisions still required:**
    - severity (D-11; proposed distinct identifier D-16);
    - D-17: residual-risk acceptance or mitigation choice;
    - D-18: production Valkey durability and configuration.

    Engineering recommends Medium, an explicit acceptance of (a) to (d) with operational controls,
    and authorisation of an operator "session not-before" control as the next increment.
- **First-pass record (13 December 2026, kept unchanged):** This was seen during the VK-1 reproduction with Valkey refusing writes
  (`maxmemory 1`, `noeviction`). `POST /v1/auth/logout` returned **200** with
  `endSessionUrl: null` and cleared the browser cookie, but the server-side session key **remained
  in Valkey**. No audit event and no error-level log were written; only the rate-limit warning
  `Valkey unavailable: rate limiting degraded to per-instance counters` appeared. The likely path,
  inferred from the code and not isolated, is this: `loadSession` saves the slid idle expiry
  (`service.ts`, `sessions.save` when the extension exceeds 30 s); the save was refused, and
  `loadSession(...).catch(() => null)` at `service.ts:577` turned the failure into "no session".
  - _(first pass)_ **Severity.** Not yet rated (owner). Compose sets no `maxmemory`, so this
    write-refusal condition depends on the deployment's configuration. A copied session id stays
    valid until its TTL.
  - _(first pass)_ **Status.** New. Observed once. Not analysed further, and no fix proposed (out of
    scope here). _Superseded by the second pass above._
  - _(first pass)_ **Evidence.** Executed reproduction, same environment as VK-1 (`vk1-oom.log`;
    now kept as `tests/evidence/gateway/logs/vk1-signout-oom.txt`).
  - _(first pass)_ **Blocks.** Implementation of the gateway failure policy (I, with N28/D-1);
    production activation (P).

### F-02 (tables) — Tenant-isolation gaps not covered by F02-S1 to F02-S7 (tracking only)

- **Description.** `issuer.outbox`, `identity.outbox` and `identity.user_account` hold
  tenant-attributable data with no database-enforced tenant control. This is ROADMAP Stage 1B entry
  condition 1; its wording and status are unchanged.
- **Status.** Open. A read-only baseline, **F02-TI-ASSESSMENT**, was made on 13 December 2026
  ([F02_TI_ASSESSMENT.md](F02_TI_ASSESSMENT.md)). It was first issued under the name "F-02-S0
  assessment"; that name collided with ROADMAP **F02-S0** (the RabbitMQ 4.4.1 digest, a separate
  activity) and was withdrawn the same day. None of F02-S1 to F02-S7 covers these gaps; the proposed
  workstream **F02-TI** below does (not approved, not started).
- **Implementation (14 December 2026, working tree, uncommitted).** At the user's instruction, TI-1
  to TI-4 and the cross-tenant tests were implemented with options O-A (both outboxes) and U-A plus
  a declared lookup (directory), and tested against disposable PostgreSQL. See
  [F02_TI_ASSESSMENT.md §9](F02_TI_ASSESSMENT.md#9-implementation-and-verification-14-december-2026).
  **Still open:** the mechanisms need owner ratification (D-9), the lookup's disclosure needs D-15,
  TI-5 (future schemas, G-6) is not done, and nothing is independently verified. The status above is
  unchanged.
- **Completion (15 December 2026).** Tenant isolation is _Implemented_ and _Tested_: D-9 (ADR-042),
  D-15 (ADR-043), G-6/TI-5 (context foundation in every service schema) and per-issuer offboarding
  (ADR-041). The evidence below is the 13 December baseline.
- **Owner decisions (15 December 2026).** D-9 _Approved with conditions_: issuer-service no longer holds
  the platform login. D-15: the minimum response time was _rejected_ and replaced by an asynchronous
  workflow. On 16 December the owner extended D-9 to identity- and audit-service (split in `5f1b37e`)
  and authorised ADR-039 slice A for dead letters (implemented in `5961b37`). _Outstanding:_
  independent verification, approval of the revised D-15 and of slice A's deviations
  ([F02_DEAD_LETTER_CUSTODY.md](F02_DEAD_LETTER_CUSTODY.md)). See
  [F02_COMPLETION_REPORT.md](F02_COMPLETION_REPORT.md).
- **Evidence.**
  - Code read: migrations, `database/src/roles.ts`, `service-kit/src/data/scope.ts`, and the
    identity and issuer repositories and services.
  - In a tenant context, `identity-service/src/repository.ts:211` and `:219` return users of any
    issuer.
  - Seven cross-tenant (`systemScope`) paths are undeclared.
  - The five future service schemas have no tenant context.
  - Executed: `database/src/migrations.test.ts`, 20 of 20 passed. Not run: the integration and
    system isolation tests, which need the shared stack.
- **Mitigation.** Workstream F02-TI (TI-1 to TI-7, below), with an owner-approved mechanism per
  table (D-9).
- **Blocks.** Stage 1B (entry condition 1, already in ROADMAP); production activation.

### VK-3 — Issue 8 premise about a Valkey process crash

- **Description.** Issue 8 (`03` §6.3.17, row VK-3) said an acknowledged entry survives a Valkey
  process crash "if write-before-reply holds [K]". The source shows that under everysec the write
  can be postponed by up to 2 s while replies are sent (VK-1 evidence). The premise does not hold in
  that case.
- **Severity.** Part of VK-1 (High); widens VK-1's loss conditions.
- **Status.** Corrected (analysis) by this register; VK-1 remains open.
- **Blocks.** Nothing on its own; tracked under VK-1.

### N27 (AUD-1) — Non-interactive platform audit access

- **Description.** The spool release tool (RS2, RS12, RT4) and the reconciliation job must read the
  platform audit chain, but audit routes accept only a user token forwarded by api-gateway after an
  interactive OIDC sign-in.
- **Severity.** Medium (the tools fail closed, so this affects availability, not safety).
- **Status.** Partly resolved (issue 7): platform-wide `audit.read` is necessary and sufficient for
  platform-chain reads. **Open:** the non-interactive access path, role assignment, deployed
  database state and topology.
- **Evidence.** Code read. No test run.
- **Mitigation.** An owner-approved service or operator access path (mandatory design).
- **Blocks.** Implementation of the release tool and reconciliation (I); production activation (P).

### N28 — Gateway outbox architecture

- **Description.** The decision that resolves VK-1 and VK-2: durable acknowledgement, failure policy,
  stranding, reconciliation and eviction.
- **Severity.** Owner decision.
- **Status.** Open. Options V and P are compared below. No option selected.
- **Blocks.** As VK-1.

### N29 — Missing-segment recovery authorisation

- **Description.** Who authorises the missing-segment procedure MS1–MS13, the recovery rule, the
  terminal state MISSING-RECORDED and the retention of its records.
- **Severity.** Owner decision.
- **Status.** Open. MS5 and MS6/MS13 refined in issue 9 (MS-1, MS-2).
- **Blocks.** Implementation of the missing-segment tool (I); production activation (P).

### MS-1 — MS5 overstated what `.drained` proves

- **Description.** Issue 8's MS5 class (A) said that when `seg-N.drained` exists "no acknowledged
  record beyond those already reported as damaged is lost". `.drained` proves only that, at drain
  time, every frame outside the damaged ranges was committed to the outbox of the database connected
  then, or that a row with the same id already existed there (no content comparison). It proves
  nothing about the audit store, does not survive a later database or audit-store restore, and is not
  attributable per record.
- **Severity.** Medium (could lead an operator to record "no loss" after a restore discarded the
  events).
- **Status.** Corrected in design (amendment MS5 below).

### MS-2 — MS6/MS13 left the post-restore workflow ambiguous

- **Description.** Issue 8's MS13 said the item "is now MISSING-RECORDED, or RETAINED after MS6" and
  that the tool "reports success". It did not define how an exact-match restore is made durable and
  auditable, and "success" could be read as the item being complete.
- **Severity.** Medium.
- **Status.** Corrected in design (amendment MS6 below).

## Issue 9 amendments to the lifecycle design

These amend the issue 8 package (`03` §6.3.14.8 and §6.3.17). They are proposals awaiting
independent review and owner approval (N29, N28, N26).

### MS5 (replaces issue 8 MS5 classification)

| Class | Condition                                                                                                        | What may be recorded                                                                                                                   |
| ----- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A1    | `seg-N.drained` present, and the restore register (RR8) shows no database or audit-store restore since the drain | "Outbox commit at drain time attested by `.drained`." Audit-store presence must still be checked by reconciliation; it is not inferred |
| A2    | `seg-N.drained` present, but a restore has occurred since the drain or the register is unavailable               | `.drained` is not relied on. Treated as B for loss reporting, with the `.drained` evidence recorded                                    |
| B     | `seg-N.drained` absent                                                                                           | Valid frames may not have been drained; loss is unbounded within the segment and is reported as such                                   |

### MS6 and MS13 (post-restore workflow)

- **MS6a.** Write `seg-N.restore-pending.json` (durably). The item is in state **RESTORING**, which
  fails readiness condition RD2.
- **MS6b.** Install the copy only on an exact size and SHA-256 match with `loss.json` (as issue 8).
- **MS6c.** Obtain the recorded approval (N29).
- **MS6d.** Commit and verify the audit event `spool.segment-restored` (id UUIDv5 of instance, boot,
  N and `"segment-restored"`).
- **MS6e.** Write the permanent `seg-N.restored.json` (evidence, kept through release), then unlink
  the pending file. The item is **RETAINED**.
- **MS13.** The tool's result `segment-restored` means only that the missing-file condition is
  resolved. **It does not mean the item is complete.** RETAINED items are handled by the normal
  release path; readiness follows RD2, RD4 and RD5; later drain or release failures follow crash rows
  Q7–Q9l. The result `missing-recorded` leaves the item in the terminal state MISSING-RECORDED.

### Gateway outbox options (N28; trace through the audit commit)

Current path: action → `LPUSH outbox` (acknowledged) → response to the client → relay `LMOVE` to
the processing list → publish with broker confirm → `LREM` at confirm → quorum queue → audit-service
consumer → audit append transaction commits → consumer acknowledges. The Valkey copy is deleted at
broker confirm, **before** the audit commit; after that point the broker holds the only copy
(quorum queues and at-least-once dead-lettering, ADR-038).

| Concern                 | Option V: hardened Valkey outbox                                                                                              | Option P: PostgreSQL outbox for the gateway                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Durable acknowledgement | `LPUSH` then `WAITAOF 1 0 <timeout>` on a dedicated connection; success only if `numlocal = 1`                                | Row commit in PostgreSQL                                                                                                    |
| Failure policy          | Per action. Sign-in fails closed: the session is saved only after a durable enqueue. Other actions decided per action (owner) | Same choice needed: there is no shared transaction with Valkey sessions, so the row is written first and the session second |
| Stranding (VK-2)        | Owner heartbeat keys; reclamation of orphaned `outbox:processing:*`; per-list metrics                                         | Uses the existing relay pattern; no hostname lists                                                                          |
| Deletion point          | After confirm, move to `outbox:published`; delete only after audit-store confirmation with a content-hash match               | Same rule for `published_at` retention, if adopted                                                                          |
| Eviction                | Separate Valkey instance for the outbox, `noeviction` stated explicitly                                                       | Not applicable                                                                                                              |
| Restore coupling        | Independent of PostgreSQL restore; own backup needed                                                                          | Couples gateway events to R-3i (lost with the database restore point)                                                       |
| New dependencies        | None beyond Valkey configuration                                                                                              | Gateway database role, schema and migrations; PostgreSQL availability on sign-in                                            |
| Latency                 | One AOF fsync wait per event                                                                                                  | One commit per event                                                                                                        |
| Audit-side              | Conflict detection (same id, different content)                                                                               | Same                                                                                                                        |

No option is selected. Proposed tests (not written): T-GW-01 and T-GW-02 amended; T-GW-03 (confirmer,
deletion ordering, conflicts); T-GW-04 (latency comparison).

### RR4b candidate: audit-chain recovery (ACR) — not approved

1. Reconstruct envelopes from old-timeline audit rows verified in RR4-0.
2. Prove same content by equality of the content digest (the hash input without `previousHash`).
3. Append inside audit-service's trust boundary through a recovery command equivalent to the normal
   append; never by direct insert.
4. Check id and digest before and after; any mismatch is CONFLICT and stops the batch.
5. A binding `audit.recovery.batch` event records old sequences, old hashes and both chain heads.

Open concern: producer identity. On main the broker credential is shared, so a recovered record's
producer cannot be authenticated (the F-02 branch authenticates senders, ADR-039 slice A) (related to the existing Stage 1B entry condition on per-service
broker credentials). Proposed test T-FR-23 (not written).

### Anchoring options (R-3n) — none selected

- Signed periodic checkpoints of every chain head.
- An independent WORM or append-only evidence store, in a separate failure domain with separate
  credentials.
- An anchor chain: each anchor carries a monotonic counter and the previous anchor's hash.
- Rejected: storing anchors on the same PostgreSQL server; relying on backups alone.
- Limits: anchors detect tail removal only up to the last checkpoint and do not recover anything; a
  rollback of the anchor store is detectable only by a party that saw a later anchor; key custody is
  unresolved. Proposed test T-FR-24 (not written).

## Proposed VK-1 audit failure policy (13 December 2026; not approved)

This is a proposal for D-1's "per-action failure policy". It selects **no** outbox architecture
(N28 stays open). It deals only with what a route does when `outbox.enqueue` **reports** an error.
Loss after an acknowledged enqueue (VK-1 loss path 2) still needs N28.

**Today:** all 12 call sites go through `recordAudit` (`service.ts:155-171`). It logs
`could not queue audit event` with the action and correlation id only, and the request carries on.

| #   | Line   | Action                                       | Effect already applied before the audit call | Security consequence of a missing record                                                 | Proposed policy                                                                                                                  |
| --- | ------ | -------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `:558` | `auth.signed-in`                             | Session saved (`:552`), cookie set           | A sign-in that cannot be attributed or investigated; credential misuse invisible         | **Fail closed.** Enqueue before saving the session. On failure: no session, no cookie, 503 or redirect to `/signed-out?reason=…` |
| 2   | `:678` | `auth.view-as.started`                       | Session saved with `viewAs`                  | A platform user previews an issuer's data with no record of it (cross-tenant visibility) | **Fail closed.** Enqueue before `sessions.save`; on failure, 503 and the mode is not entered                                     |
| 3   | `:760` | `auth.control.started`                       | Session saved with `control`                 | A platform user acts in an issuer with no record of entering it                          | **Fail closed** (as #2)                                                                                                          |
| 4   | `:598` | `auth.signed-out`                            | Session deleted (unless VK-4)                | Loss of the end-of-session marker only                                                   | **Fail open with an alternative record.** Revocation must never wait for audit (see VK-4)                                        |
| 5   | `:361` | `auth.view-as.ended`, `auth.control.ended`   | Mode removed and saved                       | Loss of the end marker; failing closed would leave the privileged mode active            | **Fail open with an alternative record**                                                                                         |
| 6   | `:281` | `auth.session.expired` (idle or absolute)    | Cookie cleared; request refused              | Loss of the expiry record only                                                           | **Fail open with an alternative record**                                                                                         |
| 7   | `:300` | `auth.session.expired` (refresh refused)     | Session deleted; request refused             | As #6                                                                                    | **Fail open with an alternative record**                                                                                         |
| 8   | `:493` | `auth.sign-in.failed`                        | Sign-in already refused                      | Brute-force or attack evidence lost; failing closed changes nothing                      | **Fail open with an alternative record** and a counter                                                                           |
| 9   | `:422` | `access.denied` (CSRF or origin)             | Request refused (403)                        | Attack evidence lost                                                                     | **Fail open with an alternative record**                                                                                         |
| 10  | `:643` | `access.denied` (view-as not permitted)      | Request refused                              | As #9                                                                                    | **Fail open with an alternative record**                                                                                         |
| 11  | `:727` | `access.denied` (control not permitted)      | Request refused                              | As #9                                                                                    | **Fail open with an alternative record**                                                                                         |
| 12  | `:832` | `access.denied` (write attempted in view-as) | Request refused                              | As #9                                                                                    | **Fail open with an alternative record**                                                                                         |

**Fail closed** means the effect that grants or widens access happens **after** a successful enqueue,
and is not applied otherwise. This needs reordering the route, not a new architecture. Rows 1 to 3
are the only actions that grant access.

**Alternative record**, for each fail-open row:

1. An error-level structured log with the complete envelope (event id, actor id, action,
   resource, outcome, correlation id, time), so that the event can be reconstructed from the log
   pipeline.
2. A counter `atlas_gateway_audit_enqueue_failed_total{action}` with an alert on any increase.

Whether display names and email addresses may appear in logs is a data-protection question for the
owner; otherwise log ids only. **The log is not the audit store.** Re-entering such events into the
chain would need an approved recovery path (compare RR4b/ACR); none is proposed here.

**Accepted risk, needed before rows 4 to 12 may fail open:** for each row, the owner records that
losing that event while the request completes is accepted, and gives the reason. This is part of D-1.
The table's "Security consequence" column is the input. No risk is accepted by this proposal.

**Proposed tests (not written):**

- Rows 1 to 3: with `LPUSH` refused, sign-in, view-as and control do not take effect.
- Rows 4 to 12: the request completes, one `audit enqueue failed` log carries the full envelope,
  and the counter increments.
- The characterisation test's VK-1 sign-in assertion is inverted.

## Proposed workstream F02-TI — tenant-isolation gaps not covered by F02-S1 to F02-S7

**Status: proposal. Not approved, not started.** It neither changes nor replaces F02-S0 to F02-S7.
Its basis is [F02_TI_ASSESSMENT.md](F02_TI_ASSESSMENT.md). Entry condition 1 can close only when
F02-S1 to F02-S7 **and** this workstream (or whatever the owner approves instead) are complete and
independently reviewed. The mechanism for each table is an owner decision (D-9). The options below
are described, not chosen.

### Scope

1. `issuer.outbox`
2. `identity.outbox`
3. `identity.user_account`
4. Tenant scoping in `findUser` (`identity-service/src/repository.ts:211`) and `findUserByEmail`
   (`:219`)
5. The seven cross-tenant code paths (below), including the offboarding job
6. Tenant-context foundations for the five future schemas: `acs`, `fraud`, `compliance`,
   `challenge`, `cardholder`

### Outbox assessment (both outboxes)

**Tenant ownership.** Rows are `activity-recorded` audit envelopes, and the tenant is
`envelope.tenantid`. A row's ownership is not uniform:

- **Tenant rows.**
  - issuer: `issuer.created`, `issuer.updated`, the status changes, `issuer.configuration.updated`,
    `issuer.offboarded`.
  - identity: tenant `user.invited`, `user.tenant-roles.changed`, tenant user changes.
- **Platform rows** (no tenant).
  - identity: `role.created`, `role.updated`, `user.platform-roles.changed`,
    `user.disabled`/`user.enabled`, platform `user.invited`, `auth.sign-in.failed` from the IdP
    sync, system-role catalogue sync (migrator).
  - both: cross-tenant `access.denied` written by `recordDetached`, which records it on the platform
    chain on purpose.
- Platform rows about users are personal data of users who may belong to several issuers.
  **They belong to no single tenant and must be visible only platform-wide.**
- There is no tenant column today. A plain `tenant_id` column written by the application could
  diverge from the envelope it describes.

**Relay requirements.** The relay (`service-kit/src/data/outbox.ts`) reads unpublished rows of
every tenant and the platform (`:162`). It updates `published_at`, `attempts` and `last_error`, and
deletes published rows after 7 days (`:242`). Readiness and diagnostics count `pending()` and
`setAside()` (`:250-260`).

**All of this runs on the pool with no tenant context.** Under any RLS policy keyed on the context,
these queries would silently see **0 rows**: the relay would stall, and `pending()` would report no
backlog. Any control therefore has to give the relay an explicit, declared cross-tenant operation,
and has to be tested against that failure mode.

**Isolation requirement.** Request handlers in a tenant-A transaction write rows through
`audit.record(client, …)` inside their own transaction. They must be able to insert rows for
tenant A. They must not be able to read, update or delete any row of tenant B or of the platform, in
any state: pending, retrying, set aside, or published and retained. **No request path needs to read
an outbox at all today.** Whether a tenant-scoped transaction ever writes a platform row must be
inventoried, not assumed.

**Controlled cross-tenant operations** to declare:

- the relay's read, update and delete;
- the retention cleanup;
- the `pending()` and `setAside()` counts;
- restore runbook step RR4a, which reads old-timeline outbox rows (AC-1).

**Options (for D-9; none chosen).** Each can be applied per outbox.

| Option | Shape                                                                                                                                                                                                                                                                     | Notes                                                                                                        |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| O-A    | RLS keyed on a tenant attribute **derived from the envelope** (for example a generated column), so it cannot diverge. Platform rows (null) are visible only with `all` scope. `WITH CHECK` limits inserts to the declared tenants. The relay declares platform-wide scope | Keeps the current access pattern. Needs a decision on how platform rows are written from tenant transactions |
| O-B    | Function-only access: the service role keeps `INSERT` (or a definer `enqueue`) and loses `SELECT`, `UPDATE` and `DELETE`. Relay, cleanup and counts go through definer functions that refuse unless the context is platform-wide                                          | Matches "no request path reads the outbox". Changes the relay's queries                                      |
| O-C    | Minimisation: no tenant-attributable content in the row (for example an encrypted or referenced payload)                                                                                                                                                                  | Audit envelopes need their content, so this reduces exposure rather than removing it                         |
| O-D    | Prompt purging of published rows                                                                                                                                                                                                                                          | **Not sufficient on its own** (ROADMAP); it does not cover pending, retrying or set-aside rows               |

### `identity.user_account`, `findUser`, `findUserByEmail`

Ownership is many-to-many: a user can belong to several issuers through
`identity.tenant_role_assignment`, and platform users belong to none. A `tenant_id` column does not
fit.

Today, in a tenant context, `findUser(id)` and `findUserByEmail(email)` return any user. The tenant
routes (`identity-service/src/service.ts:662`, `:728`, `:768`) rely on a later application
membership check.

Options:

- **U-A:** RLS visible when the user has a membership in a declared tenant, or the scope is `all`.
  Recursion and performance must be checked, because the membership table has RLS itself.
- **U-B:** tenant-scoped definer lookup functions, with direct `SELECT` removed for tenant paths.

Either way, the **invite** path (`:662`) legitimately needs "does a user with this email exist
anywhere?". That is a cross-tenant existence check, and it must be a declared operation that
returns the minimum (an id or a boolean). Whether issuers may learn that an email address exists on
the platform is an owner decision (D-15).

### The seven cross-tenant paths

| #   | Path                                      | Where                                                       | Why it is cross-tenant                                                                                     | Proposed treatment                                                                                                                               |
| --- | ----------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1  | PostgreSQL outbox relay, cleanup, counts  | `service-kit/src/data/outbox.ts:162`, `:242`, `:250-260`    | Publishes every tenant's events                                                                            | Declare (it currently uses **no** context at all); depends on the outbox option                                                                  |
| P2  | `recordDetached`                          | `service-kit/src/audit.ts:104`                              | Writes access-denied rows for any tenant or the platform                                                   | Declare; review whether a tenant-scoped write suffices when a tenant is known                                                                    |
| P3  | audit-service consumer and platform reads | `audit-service/src/service.ts:63`, `:85`, `:121`, `:170`    | Appends every chain; platform audit reads                                                                  | Declare                                                                                                                                          |
| P4  | Principal resolution and platform routes  | `identity-service/src/service.ts:75`, `:257` and others     | Resolves any user's memberships; platform administration                                                   | Declare per route                                                                                                                                |
| P5  | IdP event sync                            | `identity-service/src/idp-events.ts:26`                     | Maps IdP events to any user                                                                                | Declare                                                                                                                                          |
| P6  | **Offboarding grace-period job**          | `issuer-service/src/service.ts:109` (working tree, ADR-041) | Finds due offboardings across all issuers, updates them and writes audit, in one platform-wide transaction | Declare; consider narrowing: a platform-wide query returns only due ids, then one tenant-scoped transaction per issuer does the update and audit |
| P7  | Platform issuer administration            | `issuer-service/src/service.ts:161`, `:423`                 | Platform administrators manage every issuer                                                                | Declare per route                                                                                                                                |

### Future schemas

`acs`, `fraud`, `compliance`, `challenge` and `cardholder` are in `contracts/src/services.ts` but
have no migrations and no tenant context. Stage 1B transaction data will land here.

The foundation for each schema is:

- the `tenant_context` table, `begin_tenant_context` and the accessors (as the
  `*_tenant-context-hardening.sql` migrations);
- the service-role restriction (`restrictedTables['*']`);
- `bindTenantContext` in the owning service;
- catalogue entries;
- the `database-security.test.ts` context-property tests for each new role.

This is foundation work, not Stage 1B implementation, but it is a schema change and needs
authorisation.

### Proposed activities and acceptance criteria

For every activity: each needs owner authorisation before it starts. Its tests must run in CI
against PostgreSQL `postgres:18.6-alpine` at a recorded commit. Each test must include a negative
fixture that fails it, and an independent reviewer checks the evidence.

| Activity                                                                         | Depends on                            | Acceptance                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **TI-1** Catalogue and declarations (no schema change)                           | Authorisation                         | T-ISO-01 (every table in every service schema catalogued; a new table fails the test); T-ISO-02 (the recorded control exists in the database); T-ISO-06 (every `systemScope` or context-free query site is on a reviewed allow-list with a reason; an unlisted site fails); T-ISO-07 (definer functions listed). Known gaps are listed as explicit open exceptions, not passed. Coordinated with F02-S1/AM-15, so that one catalogue serves both |
| **TI-2** User directory (`user_account`, `findUser`, `findUserByEmail`)          | TI-1; D-9; D-15                       | T-ISO-05 passes: in a tenant-A context, lookup by id or email of a tenant-B-only user returns nothing, enforced by the database; T-ISO-03 for `user_account` (read, update, delete); the invite existence check only through the declared operation, returning only what D-15 allows; platform paths and the existing identity tests unchanged                                                                                                   |
| **TI-3** `issuer.outbox`                                                         | TI-1; D-9                             | T-ISO-04: tenant-A context cannot read, update or delete tenant-B or platform rows in each state (pending, retrying, set aside, published and retained); cannot insert a tenant-B row; if O-A, the control attribute cannot diverge from `envelope.tenantid`; relay, cleanup, `pending()` and `setAside()` still see every row (a backlog is reported, never 0); `outbox-resilience` and `outbox-ordering` tests pass                            |
| **TI-4** `identity.outbox`                                                       | TI-1; D-9                             | As TI-3, including platform rows about users and the migrator's catalogue-sync writes                                                                                                                                                                                                                                                                                                                                                            |
| **TI-5** Cross-tenant paths P1 to P7                                             | TI-1                                  | Each path declared, with a justification; tenant routes cannot reach platform-wide scope (static test plus a negative route test); P6 narrowed, or the decision not to narrow recorded                                                                                                                                                                                                                                                           |
| **TI-6** Foundations for `acs`, `fraud`, `compliance`, `challenge`, `cardholder` | TI-1; authorisation of the migrations | Per schema: the context table is unreachable by the service role; one declaration per transaction; savepoint and pooling properties as `database-security.test.ts:160-505`; catalogue entries present. Must be complete before the first table in that schema                                                                                                                                                                                    |
| **TI-7** Closing review                                                          | TI-1 to TI-6                          | All T-ISO tests re-run on one commit; SECURITY_MODEL table extended into the catalogue; independent review. Together with F02-S7, a precondition for closing entry condition 1                                                                                                                                                                                                                                                                   |

## ROADMAP F02-S0 progress (RabbitMQ 4.4.1 digest)

Authorised on 13 December 2026. Digest resolved and verified (7 methods agree): index
`sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a`, linux/amd64
`sha256:97c0cbb2…`, linux/arm64/v8 `sha256:f5bcba42…`. The full evidence is in
`F02_S0_RABBITMQ_DIGEST.md` (not on this branch).

**14 December 2026 (D-12 approved and executed):** digest re-resolved unchanged (index bytes
identical to the stored evidence); `compose.yaml` pinned (working tree, uncommitted); image and
broker checked; preliminary baseline 26/26 on 4.4.1 in 3 of 3 runs on a quiet host (4.4.0 control
2 of 2); supplementary 4.4.0 → 4.4.1 upgrade of a consistent disposable volume passed (topology,
users, permissions, policies, message counts and contents identical; quorum queues healthy). Details:
`F02_S0_RABBITMQ_DIGEST.md` section 7 (not on this branch).

**F02-S0 is not complete.** Still to do:

- the upgrade test on a copy of the existing development 4.4.0 volume. Not done: the live broker
  was writing, so no consistent copy could be made without stopping it (needs the owner's
  agreement);
- commit and review of the pin.

**Open observation:** on an overloaded host (load ~29) the 4.4.1 broker once lost its quorum-queue
DLX supervisor (`rabbit_fifo_dlx_sup`, maximum restart intensity) and kept reporting healthy while
refusing at-least-once quorum-queue declarations. Not seen on 4.4.0 in that window, not reproduced
on a quiet host, and not attributed to the version. The healthcheck does not detect it.

AM-17 stays open (its criteria pass no earlier than F02-S5).

## Decisions awaiting the owner

None of these is approved.

| ID   | Decision                                                                                                                                                                                                                               | Related     |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| D-1  | Gateway outbox: option V, option P or another design, and the per-action failure policy (N28)                                                                                                                                          | VK-1, VK-2  |
| D-2  | Audit-chain recovery for records without envelopes: ACR or another design (N26(j))                                                                                                                                                     | RR4b, AC-1  |
| D-3  | Anchoring design, anchor store and key custody (N26(i))                                                                                                                                                                                | R-3n        |
| D-4  | Backup and recovery design and recovery point (N26, N17)                                                                                                                                                                               | R-3i        |
| D-5  | Whether any entry here (in particular VK-1) becomes a Stage 1B entry condition                                                                                                                                                         | VK-1, R-3i  |
| D-6  | Missing-segment authorisation and the amended MS5/MS6 (N29)                                                                                                                                                                            | MS-1, MS-2  |
| D-7  | Non-interactive platform audit access path (N27)                                                                                                                                                                                       | AUD-1       |
| D-8  | Platform evidence and FS-12 re-rating (N15, N25)                                                                                                                                                                                       | FS-12       |
| D-9  | Mechanism for each F02-TI item. **Approved with conditions 15 Dec 2026** (ADR-042). Condition implemented for issuer, identity and audit by process split (`5f1b37e`, 17 Dec); owner confirmation after independent review outstanding | F-02        |
| D-10 | ~~Authorise ROADMAP F02-S0~~ **Authorised 13 Dec 2026** (kept for history; resolution done)                                                                                                                                            | F-02        |
| D-11 | Severity of VK-4: **decided under D-16, 22 Dec 2026 (Medium)**                                                                                                                                                                         | VK-4        |
| D-12 | ~~Approve the RabbitMQ 4.4.1 pin~~ **Approved 13 Dec 2026; executed 14 Dec (working tree), committed on the F-02 branch 21 Dec (`203f485`); volume-copy upgrade outstanding; not a production deployment approval**                    | F-02, AM-17 |
| D-13 | ~~Authorise the VK-4 correction~~ **Authorised 13 Dec 2026; implemented 13–14 Dec in the working tree (see VK-4)**                                                                                                                     | VK-4        |
| D-14 | Per-action VK-1 failure policy (fail closed: rows 1–3) and accepted risk for each fail-open row (part of D-1)                                                                                                                          | VK-1        |
| D-15 | Whether issuers may learn that an email address exists on the platform. **They may not** (ADR-043). **ADR-043 approved 22 Dec 2026** (C2)                                                                                              | F-02, TI-2  |
| D-16 | **Decided 22 Dec 2026: VK-4 severity Medium** (owner C6; consistent with the 14 Dec reviewer's provisional view and the bounded residuals (a)-(d))                                                                                     | VK-4        |
| D-17 | **Decided 22 Dec 2026:** residuals (a)-(d) accepted individually for development only, with O4 controls before production; O3 authorised as the next increment (owner C7; `F02_OWNER_APPROVAL.md` risk register)                       | VK-4        |
| D-18 | _Proposed:_ production Valkey persistence (`WAITAOF`), eviction, replication and gateway ACL                                                                                                                                           | VK-4, VK-1  |
| D-19 | **Approved 22 Dec 2026:** ADR-039 deviation 3, with production controls on the broker administrator credential                                                                                                                         | F-02        |
| D-20 | **Approved 22 Dec 2026:** ADR-039 deviation 7                                                                                                                                                                                          | F-02        |
| D-21 | **Approved 22 Dec 2026:** slice A is the F-02 dead-letter baseline; slice B completed in the same programme, mandatory for production                                                                                                  | F-02, AM-17 |

The review packages list further owner decisions (N1–N26) that are not repeated here; their status
is unchanged and none is approved.

## History

The full design and review trail is outside the repository, in `/workspaces/atlas-reviews/`
(local to this Codespace, not committed):

- `2026-12-12-issuer-lifecycle-recovery-activation-dependencies.md` and `2026-12-12-follow-up-review.md`.
- `2026-12-12-lifecycle-design-package`, revisions 1 to 3, and revision 3 corrected issues 2 to 8,
  each in its own directory with `SHA256SUMS`. Issue 8 (`…-rev3-corrected-issue-8/`) is the last
  package; its `09-owner-decisions.md` Part A holds the per-issue history up to issue 8.
- Issue 9 (13 December 2026) was applied here, not as a package: VK-3, MS-1 and MS-2 added; VK-1
  evidence strengthened; N28, RR4b and R-3n options recorded; VK-2 identified with F-03.
- 13 December 2026, transition to engineering delivery:
  - VK-1 (loss path 1) and VK-2 reproduced in a disposable environment, and the evidence added.
  - VK-4 added (new, unrated).
  - F-02 (tables) added for tracking, and the [F-02-S0 assessment](F02_TI_ASSESSMENT.md) (link updated after the rename to F02-TI-ASSESSMENT) written.
  - D-9 to D-11 listed.
  - No severity changed, no option selected, and no ADR or ROADMAP status changed. Nothing was
    committed.
- 13 December 2026, second pass:
  - The tenant baseline was renamed **F02-TI-ASSESSMENT** (the name "F-02-S0" collided with ROADMAP
    F02-S0), and the proposed workstream **F02-TI** was added.
  - VK-4 investigated and classified as a security defect (proposed Medium); a correction proposed.
  - Proposed VK-1 per-action failure policy.
  - VK-1, VK-2 and VK-4 automated as characterisation tests (dedicated Valkey only), and the evidence
    moved to `tests/evidence/`.
  - ROADMAP F02-S0 authorised; digest resolved and verified; awaiting D-12.
  - D-12 to D-15 listed.
  - No severity changed except VK-4's first proposal; no option selected; ROADMAP changed only to
    record F02-S0 progress. Nothing was committed.
- 13 December 2026, VK-4 correction: implemented under D-13 (working tree, uncommitted). Regression
  tests added. The VK-4 characterisation test was retired because it now fails, as expected. Not
  closed; D-11 unchanged.
- 14 December 2026, D-12 and D-13 executed (working tree, uncommitted):
  - VK-4: shared revocation marker and atomic Lua scripts for every session read and write; 8 new
    security tests (20 in all) including multi-instance, refresh-race and replay tests; mutation
    checks. Not closed (uncommitted, unreviewed); D-11 unchanged.
  - F02-S0: digest re-resolved unchanged; `compose.yaml` pinned; baseline and supplementary upgrade
    passed; the upgrade on a copy of the development volume is outstanding. AM-17 open.
  - No other entry changed status.
- 14 December 2026, independent review of VK-4 and D-12, remediation (working tree, uncommitted):
  - VK-4: overflow guard for a full pending-revocation set; persistent markers left without an
    expiry; 6 new tests (26 in all); a CI job for the dedicated-Valkey tests; residual exposures
    and options recorded. Not closed. D-11 unchanged; D-16 to D-18 proposed.
  - D-12: ROADMAP, DECISIONS and ARCHITECTURE updated for the pin; the `rabbit_fifo_dlx_sup`
    observation analysed and the volume-copy runbook written (F02_S0_RABBITMQ_DIGEST.md, sections 8
    and 9). The volume-copy upgrade is still outstanding; F02-S0 and AM-17 stay open.
  - No other entry changed status. No owner decision was made.

- 14 December 2026, F-02 tenant isolation (working tree, uncommitted): RLS on both outboxes, the
  user directory and the platform-only identity tables; relay declares platform-wide scope;
  identity-service invitations use a declared lookup; catalogue, allow-list and cross-tenant tests
  added (F02_TI_ASSESSMENT.md §9). No status, severity or decision changed; D-9 and D-15 still open.
- 15 December 2026, F-02 tenant isolation completed: D-9 and D-15 implemented, G-6 foundation, ADR-041
  completion narrowed to one issuer at a time, and the previously skipped broker-restart, VK-4 and
  system suites run on isolated infrastructure.
- 15 December 2026, owner decisions on F-02: D-9 approved with conditions, D-15 timing approach rejected.
  Privileged issuer work moved to `issuer-platform-service`; invitations made asynchronous; dead letters
  found to have no tenant isolation. The entry stays open.
- 16–17 December 2026, owner instructions A to G: PR #35, #32, #33 and #34 merged; identity- and
  audit-service split (`5f1b37e`); ADR-039 slice A built (`5961b37`) on RabbitMQ 4.4.1. The entry stays
  open until independent verification.

## Next steps (exact, each awaiting the authorisation named)

_The first list (13 December 2026, first pass) is superseded. Its item 1 is done (F02-S0
authorised and resolved), and its item 5 is done (characterisation tests)._

1. **D-12:** _(approved 13 December; executed 14 December)_ next: the owner agrees to a brief,
   clean stop of the shared broker so that a consistent copy of `atlas-acs_rabbitmq-data` can be
   upgraded on disposable resources (procedure in F02_S0_RABBITMQ_DIGEST.md 7.5); then commit and
   review the pin. F02-S0 completes only then.
2. **VK-4:** _(implemented 13–14 December 2026; independently reviewed and remediated 14 December)_
   next: a review of the remediation, then commit; the owner's decisions on severity (D-11, proposed
   identifier D-16), the residual risk (D-17) and the production Valkey configuration, including
   `WAITAOF` (D-18). Optionally authorise the operator "session not-before" control. Separately, align `tests/e2e/specs/fixtures.ts` with the
   ADR-040 session contract, so that the signed-in e2e tests, including the two new sign-out tests,
   can run.
3. **D-14 / D-1 (owner):** decide the per-action policy (rows 1 to 3 fail closed) and record the
   accepted risk for each fail-open row. The fail-closed reordering does not depend on N28.
4. **F-02 (owner):** commission the independent review; approve or change the revised ADR-043; decide on
   the split of identity- and audit-service (ADR-042); authorise the dead-letter isolation slice.
5. _(done)_ TI-1 to TI-5.
