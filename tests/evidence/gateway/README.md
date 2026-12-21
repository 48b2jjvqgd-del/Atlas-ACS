# Gateway evidence: VK-1, VK-2, VK-4

Register entries: [LIFECYCLE_BLOCKER_REGISTER.md](../../../docs/security/LIFECYCLE_BLOCKER_REGISTER.md).
All data is synthetic. No defect here is fixed.

## Status by item

| Item                                                          | Executed reproduction (13 Dec 2026)                                                                                       | Automated characterisation test                                                                                                                                        | Needs a dedicated environment     | Proposed (not written)                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------- |
| VK-1: audit enqueue failure swallowed (sign-out, sign-in)     | Yes: [logs/vk1-signout-acl.txt](logs/vk1-signout-acl.txt); control [logs/vk1-signout-none.txt](logs/vk1-signout-none.txt) | Yes: `gateway-audit-defects.test.ts` › VK-1 (sign-in) and VK-4 control 2 (sign-out)                                                                                    | Yes: ACL faults                   | T-GW-01 to T-GW-04 (register); a regression test per action once the failure policy is decided |
| VK-1 loss path 2: acknowledged `LPUSH` lost in a Valkey crash | **No**                                                                                                                    | No                                                                                                                                                                     | Yes: kill Valkey under `everysec` | Yes                                                                                            |
| VK-2: processing list stranded after a hostname change        | Yes: [logs/vk2-hostname-strand.txt](logs/vk2-hostname-strand.txt) (real separate processes, UTS namespaces, SIGKILL)      | Yes: `gateway-audit-defects.test.ts` › VK-2 (in-process; hostname mocked; the "crash" is an abandoned drain, not a process kill)                                       | Yes                               | A regression test for reclamation and metrics, once N28 is decided                             |
| VK-4: sign-out under a Valkey write refusal                   | Yes: [logs/vk1-signout-oom.txt](logs/vk1-signout-oom.txt) (first observation, before the fix)                             | Retired 13 Dec 2026 (it fails after the fix, as intended). **Now a regression test**: `gateway-session-revocation.test.ts`, 26 tests asserting the corrected behaviour | Yes: ACL and `maxmemory` faults   | —                                                                                              |

The scripts behind the executed reproductions were scratch files and are **superseded** by the
automated characterisation test; their method is described in the register entries. The log
excerpts are unedited apart from omitted lines. Correlation ids, timestamps and session-key hashes
come from synthetic sessions that no longer exist.

## Running the characterisation tests

The tests change ACLs and `maxmemory`, and flush the database, so they run **only** against an
empty, disposable Valkey. They are skipped when `ATLAS_DEFECT_VALKEY_URL` is unset (as in CI). They
refuse to run when the URL has the same host and port as `VALKEY_URL`, or when the instance holds
any key.

```sh
PW=$(openssl rand -hex 16)
docker run -d --rm --name atlas-vk-defects -p 127.0.0.1:16399:6379 \
  valkey/valkey@sha256:bf09d58e96d6b4524a15396b65b242bbe18beebbcc15a04d8ee75ddac62fae0b \
  valkey-server --requirepass "$PW" --appendonly yes
ATLAS_DEFECT_VALKEY_URL="redis://:$PW@127.0.0.1:16399/0" \
  pnpm vitest run --project integration tests/integration/gateway-audit-defects.test.ts \
    tests/integration/gateway-session-revocation.test.ts
docker rm -f atlas-vk-defects
```

**Expected result:** 29 passed. CI runs the same files in the `session-revocation` job, against its
own disposable Valkey, and fails if any test was skipped.

- `gateway-audit-defects.test.ts`: **3** tests (VK-1 and VK-2), 2 of them `DEFECT:` and 1
  `control:`. They are characterisation tests: a pass means the defect is still present.
  - If a `DEFECT:` test fails, the behaviour has changed. Investigate the change, and if it is a
    fix, replace the test with a regression test. Each `// FIX:` comment names the assertion to
    invert.
  - A failing `control:` test means the harness is broken.
- `gateway-session-revocation.test.ts`: **26** VK-4 regression tests asserting the **corrected**
  behaviour, run against two gateway instances sharing the Valkey (14 December 2026: shared
  revocation marker). A failure there is a regression.

**Runs on 13 December 2026, against the image above (Valkey 9.1.3, amd64):**

- First pass: 6 of 6 characterisation tests passed, so the defects were present.
- After the VK-4 correction:
  - the VK-4 `DEFECT:` test failed, as intended, and was retired;
  - the remaining VK-1 and VK-2 tests passed, 3 of 3;
  - the VK-4 regression tests passed, 12 of 12, and again 3 more times;
  - 14 December, after the shared revocation marker: 20 of 20, and again 3 more times.
  - 14 December, after the independent-review remediation (overflow guard, revoke-script edge
    cases, read-only replica): 26 of 26 (see `docs/security/VK4_REMEDIATION_REVIEW.md`).

## What each test establishes

- **VK-4 (retired characterisation, as run before the fix):**
  - Normal sign-out and sign-out with only `LPUSH` refused both deleted the session.
  - With `maxmemory 1`, sign-out returned 200, the stored session was unchanged, and after the
    fault cleared the old id authenticated (200).
  - The regression tests are in `gateway-session-revocation.test.ts` and are described in the VK-4
    register entry.
- **VK-1, defect:** with only `LPUSH` refused, sign-in returns 302 and a working session, and no
  `auth.signed-in` event is queued.
- **VK-2, defect:**
  - `gw-a` LMOVEs `e1` and never confirms.
  - `gw-b` relays the other items, but never `e1`. `pending()` returns 0, and `e1` stays in
    `outbox:processing:gw-a`.
  - Control: `gw-a` returning relays `e1`.
