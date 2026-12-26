# F02-S0: RabbitMQ 4.4.1 digest resolution and verification

> **Status note (21 December 2026).** Written on 13 and 14 December in the uncommitted working tree
> of `main`; committed to the F-02 branch unchanged below this note
> ([recovery manifest](recovery/F02_RECOVERY_MANIFEST.md)). "Working tree, uncommitted" below is
> historical: the pin is committed on the F-02 branch. The owner re-confirmed on 21 December 2026 that
> **D-12** approved exactly `sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a`
> on 13 December 2026, covering the version, digest verification, controlled pinning and upgrade, and
> the associated testing. **D-12 is not a production deployment approval.** On 21 December the raw
> evidence in `tests/evidence/rabbitmq/4.4.1-management-alpine/` was re-verified offline: `sha256sum -c`
> passes, the index bytes hash to the pinned digest, and the index → manifest → config chain for
> linux/amd64 and linux/arm64/v8 resolves to configs with `RABBITMQ_VERSION=4.4.1`. AM-17 remains open.

**Activity:** ROADMAP **F02-S0 Preconditions**, authorised on 13 December 2026.
**Status (14 December 2026):** the owner approved the pin (**D-12**, 13 December 2026). The digest
was re-resolved unchanged, `compose.yaml` is pinned to it (working tree, uncommitted), and the
preliminary baseline and a controlled upgrade test were run on disposable resources. See
[section 7](#7-d-12-execution-14-december-2026). **One item is outstanding:** the upgrade of a copy of
the existing development 4.4.0 `rabbitmq-data` volume (no consistent copy could be made without
stopping the shared broker).

**AM-17 stays open.** Its own criteria pass no earlier than F02-S5. The broker configuration,
plugins and definitions were not changed, and the shared running stack was not modified.

_The analysis below (sections 1 to 6) is the 13 December record, kept as written._

## 1. RabbitMQ image references in ATLAS

| Where                             | Reference                                   | Pinned by                     | Used by                                                                       |
| --------------------------------- | ------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------- |
| `compose.yaml:98`                 | `rabbitmq:4.4.0-management-alpine`          | tag only                      | local stack; CI integration job (`ci.yml:67`, `docker compose up … rabbitmq`) |
| SECURITY_MODEL AM-17, F02-S0 text | `rabbitmq:4.4.1-management-alpine` (target) | none (to be pinned by digest) | documentation only                                                            |

There are no other RabbitMQ images:

- no Dockerfile builds `FROM rabbitmq`;
- no test container references one;
- `ARCHITECTURE.md:211`, `DECISIONS.md:648` and `MESSAGING.md` name the 4.4.0 tag as
  documentation.

The target uses the same variant as the image in use: `management-alpine`, which includes the
management plugin and is Alpine-based. Only the patch version changes.

**Tags are not digests.** On 13 December 2026, `rabbitmq:4.4.0-management-alpine` resolved in the
registry to the index `sha256:5a0b568efe25b2f0f3bf22a63151aa78a74daea6bf821432010f776bc3050978`. The
image the local stack runs under that tag is `sha256:4841f6384ef8313c3594cd3f2e9f40c10805f8a61c45f08a9a5d9ddea8199267`
(`docker image inspect`). The tag has therefore been re-pushed since it was pulled. The
existing 4.4.0 broker evidence (ADR-038) is not tied to a digest (see "New risk" below).

## 2. Resolved digests: `docker.io/library/rabbitmq:4.4.1-management-alpine`

**Retrieved:** 2026-12-13T22:36Z, from `registry-1.docker.io` (Docker Hub registry v2 API, anonymous
pull token from `auth.docker.io`).

| Object                                       | Media type                                   | Digest                                                                    |
| -------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------- |
| **Multi-platform image index** (the tag)     | `application/vnd.oci.image.index.v1+json`    | `sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a` |
| linux/amd64 image manifest                   | `application/vnd.oci.image.manifest.v1+json` | `sha256:97c0cbb265e7994050df156435d99b45b44be10c50de34ea94831bea16bafe72` |
| linux/amd64 config (image ID, classic store) | config blob                                  | `sha256:240d51451a21b3688dc7e3b11b53c94093c293130b23666b30f2929d360db746` |
| linux/arm64/v8 image manifest                | `application/vnd.oci.image.manifest.v1+json` | `sha256:f5bcba422467271778d3f8633451e1d0cb690a06137826a152e3f13663603d5f` |
| linux/arm64/v8 config                        | config blob                                  | `sha256:7187784b61c61773396878dac515766d052ef883e62f12c6d570a2d60700bfe0` |

The index lists 8 platforms, each with an attestation manifest (`unknown/unknown`, provenance and SBOM):

| Platform       | Manifest digest                                                           |
| -------------- | ------------------------------------------------------------------------- |
| linux/amd64    | `sha256:97c0cbb265e7994050df156435d99b45b44be10c50de34ea94831bea16bafe72` |
| linux/arm/v6   | `sha256:092a08f2f3ece90bd393d52f53c39b9d4c9c83c3df1cf76b736adc9796b3913e` |
| linux/arm/v7   | `sha256:2fa11ccb0e55d185d0d71fc74e94b251621e2b761a62636aedb76ee4a2b07b4e` |
| linux/arm64/v8 | `sha256:f5bcba422467271778d3f8633451e1d0cb690a06137826a152e3f13663603d5f` |
| linux/386      | `sha256:0989810b7d590e21e4e0c4f67131690fc2b34db9a2f9fd3d17c5081381a03df1` |
| linux/ppc64le  | `sha256:b3e2e6e162bee238ee147f4f4855d1aca940e5019c1ee213cff8fe68a60f2393` |
| linux/riscv64  | `sha256:c62ee09a8f0e01689a95c4eb231967eb6fe5a91f394102eac407035f0d2b3335` |
| linux/s390x    | `sha256:d27472603b96940ebd5317e2520c8399f79aa79f4760c84bc16d2782e5ad4edd` |

**Image facts** (from the verified config blobs):

| Fact                                                       | Value                                                                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `RABBITMQ_VERSION`                                         | `4.4.1` on both amd64 and arm64                                                               |
| Created                                                    | amd64 `2026-12-09T21:35:13Z`; arm64 `2026-12-09T21:49:33Z`                                    |
| Tag last pushed (Docker Hub)                               | `2026-12-09T23:55:38Z`                                                                        |
| Base image (index annotation)                              | `rabbitmq:4.4-alpine@sha256:c91e18144fd99c35d9e44d3aff253458b9da746ac7c2fcb1523e3698cd89eb36` |
| Source (docker-library/official-images `library/rabbitmq`) | `GitCommit 4ad287295317ea1d9a577396fa28466a1bbf3430`, directory `4.4/alpine/management`       |
| Floating aliases (same entry)                              | `4.4-management-alpine`, `4-management-alpine`, `management-alpine`                           |

The floating aliases will move, so they must not be used.

## 3. Verification

Each method below is independent of the others. All agreed.

| #   | Method                                                                                                            | Result                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| V1  | Registry `GET /v2/library/rabbitmq/manifests/4.4.1-management-alpine`, reading the `Docker-Content-Digest` header | `e9c134e8…`                                                   |
| V2  | SHA-256 computed locally over the exact index bytes returned by V1 (10,493 bytes)                                 | `e9c134e8…`, which matches V1                                 |
| V3  | For amd64 and arm64: fetch each manifest by digest and hash the bytes; fetch each config blob and hash it         | All 4 hashes match their digests                              |
| V4  | `docker buildx imagetools inspect rabbitmq:4.4.1-management-alpine` (Docker client 29.9.2)                        | Index `e9c134e8…`, amd64 `97c0cbb2…`                          |
| V5  | Docker Hub API `hub.docker.com/v2/namespaces/library/repositories/rabbitmq/tags/4.4.1-management-alpine`          | Index `e9c134e8…`, and all 8 platform digests identical to V1 |
| V6  | `docker-library/repo-info` `repos/rabbitmq/remote/4.4.1-management-alpine.md` (GitHub, master)                    | Index `e9c134e8…`, amd64 `97c0cbb2…`, 16 manifests in total   |
| V7  | `docker pull rabbitmq@sha256:e9c134e8…`, then `docker image inspect`                                              | `RepoDigests` = `e9c134e8…`, architecture amd64               |

V1 to V5 and V7 all use Docker Hub infrastructure. V6 is a separate publisher (docker-library),
but it also derives its data from the registry. No source outside Docker Hub's control could be
consulted for the digest itself, because no other authoritative source exists for an official image.

One discrepancy, recorded and judged harmless: repo-info lists the amd64 manifest's MIME type as
`application/vnd.docker.distribution.manifest.v2+json`, whereas the registry served
`application/vnd.oci.image.manifest.v1+json` for the same digest. The digest is computed over the
bytes, and the bytes hashed to the stated digest (V3).

**Reproduce:** see `tests/evidence/rabbitmq/README.md`.

## 4. Compatibility

**Checked:**

| Check                           | Result                                                                                                                                                                                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codespaces host                 | `x86_64`; Docker 29.9.2; the platform selected was linux/amd64. The amd64 manifest is in the index                                                                                                                                                                                           |
| CI                              | `ubuntu-latest` (x86_64) selects linux/amd64                                                                                                                                                                                                                                                 |
| Apple Silicon developers        | linux/arm64/v8 is present, so pinning the **index** keeps them working; pinning a platform manifest would not                                                                                                                                                                                |
| Image store in this environment | containerd snapshotter: the local image ID equals the **index** digest (V7). With the classic store, the image ID is the config digest (`240d5145…` for amd64). AM-17's "running image digest verified in each run" must therefore accept the store-specific value, or compare `RepoDigests` |
| Compose mounts                  | `enabled_plugins` = `[rabbitmq_management,rabbitmq_prometheus]`; both `rabbitmq_management-4.4.1` and `rabbitmq_prometheus-4.4.1` are present in `/opt/rabbitmq/plugins`                                                                                                                     |
| Healthcheck dependencies        | `infrastructure/docker/rabbitmq/ensure-user.sh` uses `sh`, `rabbitmqctl` and `rabbitmq-diagnostics`; all three are present                                                                                                                                                                   |
| Base                            | Alpine 3.25.0, Erlang/OTP 29                                                                                                                                                                                                                                                                 |

These checks ran in a disposable container with `--network none` and no broker started.

**Not checked on 13 December** (each needed the approved image, or an authorisation that activity
did not hold; see section 7 for what was done after D-12):

- the broker starting with ATLAS `rabbitmq.conf` and `definitions.json`;
- the preliminary baseline tests;
- an in-place upgrade of an existing 4.4.0 `rabbitmq-data` volume. RabbitMQ supports patch
  upgrades, but this was not tested. CI starts from fresh volumes; developers' existing local
  volumes would be upgraded in place.

## 5. Recommendation for the owner (not approved)

Pin the **multi-platform index**:

```
rabbitmq:4.4.1-management-alpine@sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a
```

Record the amd64 manifest `sha256:97c0cbb2…` (the platform CI uses) and the arm64 manifest
`sha256:f5bcba42…` as the platform digests that AM-17 evidence must name.

**Why the index and not a platform manifest:** pinning the index keeps one reference for every
developer architecture. The index digest fixes every platform manifest beneath it, because the
index bytes name them, so nothing can change underneath it.

**Before approval, re-check that the tag still resolves to `e9c134e8…`.** Official images are
rebuilt under the same tag, as happened to 4.4.0. If the tag has moved, this evidence still
identifies `e9c134e8…` exactly, and the owner chooses between that digest and the newer one.

## 6. New risk

The 4.4.0 tag now resolves to a different digest from the locally running image. The ADR-038
broker facts, which were recorded against 4.4.0 by tag, cannot be tied to a specific image build. This
does not affect AM-17, which requires 4.4.1 evidence anyway. It does mean that the 4.4.0 evidence
cannot be reproduced exactly.

## 7. D-12 execution (14 December 2026)

Authorised by the owner as D-12: the digest pin, and controlled upgrade and baseline testing. All
tests ran on disposable Compose projects with their own volumes and alternate host ports. The
shared `atlas-acs` stack and its `atlas-acs_rabbitmq-data` volume were not modified.

### 7.1 Re-resolution (2026-12-13T23:25:47Z, procedure in `tests/evidence/rabbitmq/README.md`)

| Check                                                 | Result                                                                                    |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `Docker-Content-Digest` for `4.4.1-management-alpine` | `sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a` (**unchanged**) |
| SHA-256 of the served index bytes                     | same value; bytes **identical** to `index.oci.json.raw`                                   |
| Media type                                            | `application/vnd.oci.image.index.v1+json` (multi-platform index)                          |
| linux/amd64 manifest `97c0cbb2…`                      | fetched; hash equals digest; bytes identical to the stored evidence                       |
| linux/arm64/v8 manifest `f5bcba42…`                   | fetched; hash equals digest; bytes identical to the stored evidence                       |
| `sha256sum -c SHA256SUMS` (offline evidence)          | 5 of 5 OK                                                                                 |
| `docker buildx imagetools inspect`                    | index `e9c134e8…`; amd64 `97c0cbb2…`                                                      |

### 7.2 Pin

`compose.yaml:98` (the only RabbitMQ image reference; CI starts the broker through it):

```
rabbitmq:4.4.1-management-alpine@sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a
```

No other line of the RabbitMQ service, and no other image, was changed.

### 7.3 Image and broker checks (disposable project `atlas-d12-base`)

- Pulled by digest. The containerd image store reports image ID `sha256:e9c134e8…` (the index; see
  section 4), and the running container's `Config.Image` is the full pinned reference.
- `rabbitmqctl version`: **4.4.1**. Healthcheck (`ensure-user.sh`): **healthy**.
- Plugins explicitly enabled: `rabbitmq_management` and `rabbitmq_prometheus` 4.4.1, exactly what
  `infrastructure/docker/rabbitmq/enabled_plugins` lists. Quorum queues are a core feature, not a
  plugin: feature flags `quorum_queue`, `quorum_queue_non_voters`, `khepri_db` and `stream_queue` are
  enabled.
- `definitions.json` imported at boot: quorum queue `atlas.events.unrouted` and the
  `atlas-events-alternate-exchange` policy present; user `atlas` created by the healthcheck.

### 7.4 Preliminary baseline

Files: `rabbitmq.test.ts`, `messaging-resilience.test.ts`, `messaging-migration.test.ts`,
`outbox-ordering.test.ts`, `outbox-resilience.test.ts`, `broker-restart.test.ts` (26 tests; the
restart test restarts the **disposable** broker: `COMPOSE_PROJECT_NAME` and `COMPOSE_FILE` were set
to the disposable project). Control: the same files on an identical disposable project running
4.4.0 (`atlas-d12-ctl`).

| Conditions                                         | 4.4.1 (pinned)                      | 4.4.0 control          |
| -------------------------------------------------- | ----------------------------------- | ---------------------- |
| Quiet host (load 2.9–3.8), 14 Dec 20:52–21:00 UTC  | **26/26, 3 of 3 runs**              | **26/26, 2 of 2 runs** |
| Overloaded host (load ~29), 13 Dec 23:29–23:50 UTC | 24/26; 26/26 ×2 (2 files); 11/26 ×2 | 26/26; 25/26           |

Broker logs on the quiet runs: no dead-letter (DLX) worker timeouts or crashes, no
`cluster_not_formed`, on either version.

**Unresolved observation (overloaded host; not attributed).** During the overloaded window the
shared stack's Keycloak was crash-looping (484 restarts) and the 4-core host was at load ~29. On the
4.4.1 broker only:

1. a quorum-queue DLX worker timed out applying a Ra command (`ra_command_failed`) and crashed;
2. its restarts failed with `{badmatch,{error,not_found}}` because the test had already deleted that
   queue;
3. `rabbit_fifo_dlx_sup` reached its maximum restart intensity and **stopped for good**. The node
   still reported healthy, but every later declaration of an at-least-once quorum queue failed with
   `cluster_not_formed` (32 times) until the broker restarted.

Counts in that window: 4.4.1 had 8 DLX timeouts, 101 worker crashes and 1 supervisor shutdown;
4.4.0 had none. The trigger (Ra timeouts) is a load effect and hit only the 4.4.1 broker in that
window, so the evidence does **not** show whether 4.4.0 would fail the same way. It was not
reproduced on a quiet host. Two points stand regardless of version:

- the ATLAS healthcheck does not detect a stopped `rabbit_fifo_dlx_sup`, so a broker can be "healthy"
  while unable to declare the queues ATLAS depends on;
- AM-17 runs should check the broker log for `rabbit_fifo_dlx_sup` / `reached_max_restart_intensity`.

### 7.5 Controlled upgrade

**Existing development volume: outstanding.** `atlas-acs_rabbitmq-data` was mounted **read-only**
and hashed twice 15 seconds apart. The Khepri coordination WAL and `meta.dets` changed between
the two, so the live broker was writing. A file-by-file copy would not be a consistent point-in-time
image, and a consistent one needs the shared broker stopped, which was not authorised. No copy was
made and nothing was written to the original volume. **Remaining action:** with the owner's
agreement, stop `atlas-acs-rabbitmq-1` cleanly, copy the volume read-only into a new disposable
volume, restart the shared broker, then repeat 7.5's supplementary procedure on the copy. The
operator runbook is [section 9](#9-runbook-upgrade-test-on-a-copy-of-the-development-volume).

**Supplementary upgrade on a consistent disposable 4.4.0 volume: passed.** Project `atlas-d12-upg`,
volume `atlas-d12-upg_rabbitmq-data`, created by 4.4.0 with the ATLAS configuration:

1. Seeded with the live broker's definitions (read-only `export_definitions`: 1 vhost, 1 user,
   1 permission, 1 policy, 104 queues, 4 exchanges, 4 bindings), plus persistent messages: 50 in a
   new quorum queue, 50 in a new classic queue, 20 in `atlas.events.unrouted`.
2. Inventoried under 4.4.0, stopped cleanly (message stores closed), and restarted on the **same
   volume** with the pinned 4.4.1 digest.
3. Under 4.4.1:
   - inventory identical: vhosts, users, permissions, policies, exchanges, 110 bindings, 106 queues
     with their arguments and **message counts**. The only difference is the broker-internal
     `amq.rabbitmq.log` exchange, which also exists on the live 4.4.0 broker; the new fixture had not
     created it on its first boot;
   - feature flags identical (34, all enabled);
   - all 11 quorum queues `running` with a leader; `quorum_status` normal; no alarms; **no
     error-level log lines** after the 4.4.1 boot;
   - all 100 fixture messages consumed: every expected message id present, persistent, payload
     intact;
   - `rabbitmq.test.ts`, `messaging-resilience.test.ts` and `messaging-migration.test.ts` against
     the upgraded node: **16/16**; no DLX faults in its log.

This shows that the on-disk format of a 4.4.0 node with ATLAS topology upgrades to 4.4.1. It does
**not** replace the test on a copy of the real development volume.

### 7.6 Clean-up

Removed after the tests: the containers and volumes of `atlas-d12-base`, `atlas-d12-ctl` and
`atlas-d12-upg`, and the disposable Valkey `atlas-vk4-d13`. The pulled 4.4.1 image is kept (the pin
uses it). The shared stack still runs 4.4.0 on its existing volume; it moves to 4.4.1 the next time
`compose up` recreates it, which is the in-place upgrade still outstanding above.

## 8. The `rabbit_fifo_dlx_sup` observation (analysis, 14 December 2026)

Sources: the summary in 7.4 (the broker logs of that window were **not retained**; the disposable
projects were removed in 7.6); the two images as pinned and as run; and the RabbitMQ source at tags
`v4.4.0` and `v4.4.1` (`deps/rabbit/src/`). No broker was started for this analysis.

**Established from source and images:**

- `rabbit_fifo_dlx_sup` is a `simple_one_for_one` supervisor with `intensity => 100, period => 1`.
  Its workers (`rabbit_fifo_dlx_worker`) are `transient`, so a worker that exits abnormally is
  restarted at once.
- The worker looks its queue up after start (`handle_continue`: `{ok, Q} = rabbit_amqqueue:lookup(QRef)`).
  If the queue has been deleted, this fails with `{badmatch,{error,not_found}}`, the error recorded
  in 7.4. Every restart repeats it.
- More than 100 restarts within one second make the supervisor exit with reason `shutdown`.
  `rabbit_sup` started it as a `transient` child (`rabbit_sup:start_supervisor_child/1`), and a
  `transient` child that exits with `shutdown` is **not** restarted. The supervisor therefore stays
  down until the node restarts, which matches "stopped for good".
- Every later at-least-once quorum queue calls `rabbit_fifo_dlx:start_worker/1`
  (`{ok, Pid} = supervisor:start_child(rabbit_fifo_dlx_sup, …)`). With the supervisor gone, this
  fails, and the source comment says the Ra server process is then deliberately left to crash. That
  is consistent with the recorded `cluster_not_formed` on those declarations.
- `rabbit_fifo_dlx_sup.erl`, `rabbit_fifo_dlx_worker.erl` and `rabbit_fifo_dlx.erl` are
  **byte-identical** in `v4.4.0` and `v4.4.1`. Both images bundle Ra 3.2.0, Khepri 0.19.3,
  seshat 1.0.1 and gen_batch_server 0.10.0. They differ in Erlang/OTP (29.1.2 in the 4.4.0 image
  used, 29.2 in the pinned 4.4.1 image) and in RabbitMQ changes outside the DLX modules
  (`rabbit_fifo` timer capping, credit guards, machine-version negotiation, leader health check).
  None of those changes is in the DLX worker path.
- The recorded counts (101 worker crashes, 1 supervisor shutdown) are consistent with the
  100-restart intensity.
- The ATLAS healthcheck (`ensure-user.sh`: port connectivity and authentication) cannot see a
  stopped `rabbit_fifo_dlx_sup`.

**Plausible but not established:** the first worker exit was the recorded `ra_command_failed`
timeout. Under the recorded host load (~29 on 4 cores, Keycloak crash-looping), Ra commands timing
out is plausible. The test that had just deleted the queue then turned each restart into the
`not_found` loop. The same mechanism exists in 4.4.0.

**Cannot be established** without the raw logs: the exact sequence and timing; whether the 4.4.0
broker in the same window was ever exposed to the trigger (a timed-out DLX worker for a queue being
deleted); whether OTP 29.2 changed timing; and whether this needs a high load at all.

**Conclusion.** The mechanism is a deterministic property of code that is identical in both
versions, so the evidence does **not** support attributing the event to 4.4.1. Nor does it support
dismissing it as host overload, because once triggered, the broker stays unable to declare
at-least-once quorum queues while reporting healthy. Confidence: high in the mechanism (source and
recorded error terms agree); low on the trigger and on any version effect.

**Proposed follow-up (smallest safe change; not made):**

1. AM-17 and F02-S0 test runs keep the broker log and fail on `rabbit_fifo_dlx_sup` with
   `reached_max_restart_intensity`, or on `noproc` from `rabbit_fifo_dlx`.
2. Extend the healthcheck with a liveness check of the supervisor, for example
   `rabbitmqctl -q eval 'is_pid(whereis(rabbit_fifo_dlx_sup)).'` (expect `true`). Not made:
   `ensure-user.sh` is bind-mounted into the running shared broker, so editing it changes that
   broker's healthcheck immediately. It needs authorisation, and a test on a disposable broker first.
3. Reproduce on disposable brokers of both versions: an at-least-once quorum queue with dead
   letters in flight, a DLX worker crash induced while the queue is deleted, and the supervisor
   state checked afterwards. If confirmed, report upstream.

## 9. Runbook: upgrade test on a copy of the development volume

Purpose: the outstanding F02-S0 item. A consistent copy of the existing development data is
upgraded from 4.4.0 to the pinned 4.4.1. **Only the copy is upgraded.** The shared broker returns to
its original 4.4.0 container. Not yet executed.

**Targets (14 December 2026):** container `atlas-acs-rabbitmq-1` (project `atlas-acs`, service
`rabbitmq`, hostname `atlas-rabbitmq`, image `rabbitmq:4.4.0-management-alpine`, image id
`sha256:4841f638…`); volume `atlas-acs_rabbitmq-data` (local driver, about 15 MB) mounted at
`/var/lib/rabbitmq`. No stop timeout is configured (Docker default 10 s), so a plain stop can
end in SIGKILL. Do not rely on it.

**Interruption:** the broker is down from step 3 to step 6, typically 1 to 3 minutes. Services lose
their AMQP connections. Outbox rows and the gateway audit list accumulate and are relayed after
reconnection (at-least-once). Health endpoints report RabbitMQ unavailable. Nothing is lost by
design, but consumers may see duplicates.

**Never run `docker compose up` (or `stack:up` / `infra:up`) for RabbitMQ during this procedure.**
`compose.yaml` now pins 4.4.1, so Compose would recreate the shared container on 4.4.1 and upgrade
the shared volume in place. Use `docker stop` and `docker start` on the existing container only.

```sh
SB=atlas-acs-rabbitmq-1; SV=atlas-acs_rabbitmq-data
OLD=rabbitmq:4.4.0-management-alpine
NEW=rabbitmq:4.4.1-management-alpine@sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a
OUT=/workspaces/atlas-review-output/f02-s0-volume-copy; mkdir -p "$OUT"   # outside the repository
```

1. **Record the original state** (read-only):
   - `docker inspect $SB > $OUT/shared-before.json`;
   - `docker exec $SB rabbitmqctl -q version` (expect 4.4.0);
   - `docker exec $SB rabbitmqctl -q list_queues name type messages > $OUT/shared-queues-before.txt`;
   - `docker exec $SB rabbitmqctl -q export_definitions - > $OUT/shared-definitions-before.json`
     (holds password hashes; keep it outside the repository and delete it at clean-up);
   - `docker images --digests | grep rabbitmq`, so that both images are present locally.
2. **STOP: explicit owner approval is required before step 3.** It stops the shared broker.
3. **Stop cleanly:**
   - `docker exec $SB rabbitmqctl stop_app` (closes the message stores, Khepri and Ra cleanly);
   - then `docker stop --time 120 $SB`;
   - verify `docker inspect -f '{{.State.ExitCode}}' $SB` is `0`, not `137` (killed). On 137, go to
     step 6, then repeat later.
   - Save `docker logs --since 10m $SB > $OUT/shared-stop.log`.
4. **Copy into two new volumes:** `atlas-d12vc-pristine` (backup, never started) and
   `atlas-d12vc-test`. The source is mounted read-only:

   ```sh
   for V in atlas-d12vc-pristine atlas-d12vc-test; do
     docker volume create --label atlas.purpose=f02-s0-volume-copy "$V"
     docker run --rm --network none --entrypoint sh -v "$SV":/from:ro -v "$V":/to "$OLD" \
       -c 'cp -a /from/. /to/ && cd /from && find . -type f | sort | xargs sha256sum' > "$OUT/$V.src.sha256"
     docker run --rm --network none --entrypoint sh -v "$V":/to:ro "$OLD" \
       -c 'cd /to && find . -type f | sort | xargs sha256sum' > "$OUT/$V.dst.sha256"
     cmp "$OUT/$V.src.sha256" "$OUT/$V.dst.sha256"   # must be identical
   done
   ```

5. **Restart the shared broker promptly:** `docker start $SB`. Do not wait for the copy test.
6. **Verify the shared broker returned to its original state:**
   - `docker inspect -f '{{.Config.Image}} {{.Image}}' $SB` is unchanged (4.4.0, `sha256:4841f638…`);
   - `docker exec $SB rabbitmqctl -q version` is 4.4.0;
   - the health is `healthy`;
   - `docker logs --since 5m $SB` has no `not properly closed`;
   - the queue list matches step 1, allowing message counts to move with traffic;
   - the services are healthy again (`docker ps`).
7. **Test the copy on 4.4.0, then on 4.4.1** (disposable; no host ports; its own network):
   - Create the network: `docker network create atlas-d12vc-net`.
   - Run both stages with the same options:
     `--name atlas-d12vc --hostname atlas-rabbitmq --network atlas-d12vc-net`,
     `-e ATLAS_RABBITMQ_USER=atlas -e ATLAS_RABBITMQ_PASSWORD=$(openssl rand -hex 16)`,
     `-v atlas-d12vc-test:/var/lib/rabbitmq`, and the four read-only configuration mounts from
     `compose.yaml` (`enabled_plugins`, `rabbitmq.conf` as `/etc/rabbitmq/conf.d/20-atlas.conf`,
     `definitions.json`, `ensure-user.sh` as `/usr/local/bin/atlas-ensure-user`).
   - **Stage A (`$OLD`):** start and wait until `sh /usr/local/bin/atlas-ensure-user` succeeds. The
     boot log must **not** contain `not properly closed`: that is the proof the copy is consistent.
     Inventory: `list_vhosts`, `list_users`, `list_permissions`, `list_policies`,
     `list_exchanges name type`, `list_bindings`, `list_queues name type durable arguments messages`,
     `list_feature_flags`, `export_definitions -`. Then `rabbitmqctl stop_app` and
     `docker stop --time 120` (exit code 0), and `docker rm atlas-d12vc`.
   - **Stage B (`$NEW`, same volume):** repeat the start and the inventory. Expected: version 4.4.1.
     The inventories are identical, except broker-internal objects (7.5) and moving message counts.
     Every quorum queue has a leader (`rabbitmq-queues quorum_status <queue>`), there are no alarms,
     the log has no `[error]` lines, and none of `reached_max_restart_intensity` or
     `rabbit_fifo_dlx_sup` (section 8).
   - Optional: run `rabbitmq.test.ts`, `messaging-resilience.test.ts` and
     `messaging-migration.test.ts` against the copy, with a temporary loopback port mapping and
     `RABBITMQ_URL` set explicitly, as in 7.5.
8. **Clean up** (only these resources):
   - `docker rm -f atlas-d12vc`, `docker network rm atlas-d12vc-net`,
     `docker volume rm atlas-d12vc-test`;
   - once step 6 has passed and the owner agrees, `docker volume rm atlas-d12vc-pristine`;
   - delete `$OUT/shared-definitions-before.json`.

**Recovery.**

- If the shared broker does not become healthy at step 6: read `docker logs $SB` and try
  `docker start $SB` again. Never use Compose (above).
- If its data turns out to be damaged, the pristine copy is the backup. Restoring it overwrites the
  shared volume and needs the owner's approval: stop the container, then `cp -a` from
  `atlas-d12vc-pristine` into an emptied `atlas-acs_rabbitmq-data`, then `docker start $SB`.
- If the copy fails stage A, the copy is suspect, not the upgrade: repeat steps 3 to 6 later.
- If it fails stage B, F02-S0 records a failed upgrade, and the shared broker must not be moved to
  4.4.1 until the cause is understood.
