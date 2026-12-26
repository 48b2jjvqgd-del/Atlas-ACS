# Independent review of the VK-4 and D-12 handover, 14 December 2026: findings as received

Written for: the independent reviewer of F-02 and the owner.

## Provenance (read first)

- **What was reviewed.** The read-only handover `2026-12-14-vk4-d12-independent-review.zip`, prepared on
  14 December 2026 from `main` at `b8f1a2d` plus uncommitted VK-4 and D-12 work. It is kept, with its
  `MANIFEST.sha256`, in `/workspaces/atlas-review-output/2026-12-14-vk4-d12-independent-review/`.
- **Where the findings come from.** The owner passed them on at 2026-12-14T21:43:52.436Z UTC with the words "We have
  completed an independent review of `2026-12-14-vk4-d12-independent-review.zip`". The text below is
  copied **verbatim** from that instruction (Part A, and B1 of Part B).
- **What is not in the repository.** The reviewer's own report, name and signature were not stored here
  or in the review-output directories. This record is therefore **owner-attested**: it is the findings as
  the owner relayed them, not the reviewer's original document. If the original report exists, please
  add it next to this file. Nothing here was written by the reviewer.
- **What it covers.** Only the VK-4 sign-out revocation change and the D-12 RabbitMQ pin as they stood on
  14 December 2026. It does **not** cover the A1 to A5 remediation made afterwards (that was never
  reviewed), any F-02 tenant-isolation commit (`8a1a997` onwards), or the integration of VK-4 into the
  F-02 branch on 21 December 2026.

## Findings (verbatim)

The independent review confirms that the shared Lua revocation marker is a substantial improvement. However, it identified the following unresolved issues.

### A1. Pending-revocation capacity edge case

The current code caps `pendingRevocations` at 10,000 entries. When full, a failed sign-out is not added to the map. Review every subsequent session read and update path to determine whether that ID can still be accepted by the same gateway while Valkey reads work but writes fail.

Do not assume the current 503 response alone protects the session.

Implement a safe correction within the existing D-13 authorisation if possible. At minimum, the gateway that receives a failed sign-out must not subsequently accept that session ID merely because its pending-revocation map is full.

If a safe bounded design requires a gateway-wide fail-closed mode, propose and implement it only if it is narrowly scoped, testable and does not create an unbounded memory or availability problem. Explain the recovery behaviour.

Add regression tests for:

- pending-revocation capacity reached;
- a session ID whose revocation could not be queued locally;
- subsequent authenticated requests on the same gateway;
- recovery when Valkey writes resume;
- gateway shutdown/restart behaviour.

### A2. Cross-instance failure policy

The current local pending map cannot protect other gateway instances when Valkey refuses all writes. The handover's test 15 demonstrates that another instance can still accept the session during this period.

Do not claim that this is solved by the shared marker: the marker cannot be written during the failure.

Investigate realistic options, including:

- load-balancer/readiness behaviour that removes all gateways when session revocation storage is not safely writable;
- a shared durable revocation mechanism independent of the failing Valkey write path;
- a documented, explicitly accepted residual risk with operational controls.

Do not introduce a new datastore or make a major architecture change without presenting its trade-offs first.

Give me a clear recommendation and identify whether the remaining risk needs an explicit owner acceptance. Do not mark VK-4 closed.

### A3. Durability and configuration

Verify the actual Lua scripts and their TTL handling. Check edge cases including:

- existing marker TTLs;
- missing session keys;
- expired sessions;
- configured lifetime changes;
- persistent or unexpected session keys;
- Valkey command errors during the revoke script.

Do not claim crash durability from the clean-restart test. The observed `appendfsync everysec` default is not an explicit production durability decision.

Recommend the minimum additional crash test and configuration decisions needed. Do not change shared Valkey configuration.

### A4. CI coverage

Determine whether the real-Valkey VK-4 integration tests can be run in CI using a disposable Valkey service. If practical, add a dedicated CI job that executes the real Lua scripts and the regression tests.

Requirements:

- no production or shared credentials;
- no dependency on the developer's `.env`;
- deterministic startup and cleanup;
- clear failure output;
- no weakening or skipping of existing CI checks.

If it cannot safely be added within the current CI design, explain precisely why and provide the smallest required change.

### A5. Severity and register

The independent review recommends Medium provisionally for the VK-4 residual security/control failure. The original false-success behaviour is corrected in the tested path, but a session can remain usable elsewhere during a Valkey write outage.

The register currently has a naming collision: D-11 is also used by ADR-039 for an unrelated owner decision.

Propose a distinct identifier for the VK-4 severity decision. Do not silently rename or decide it. Update the register only to distinguish:

- the original defect and its correction;
- the remaining cross-instance and durability limitations;
- tests actually run;
- tests not run;
- owner decisions still required.

Do not mark VK-4 closed.

### Part B observation (verbatim)

### B1. RabbitMQ health observation

Investigate the recorded `rabbit_fifo_dlx_sup` restart-intensity event on 4.4.1.

Use only retained evidence, the exact image/version configuration and relevant source/documentation. Distinguish:

- established facts;
- plausible hypotheses;
- facts that cannot be established because raw logs were not retained.

Do not attribute the event to 4.4.1 or dismiss it as host overload without evidence. Determine whether a better health/readiness check is warranted and propose the smallest safe follow-up. Do not modify the shared broker.
