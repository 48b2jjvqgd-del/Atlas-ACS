# ADR-039 slice B: technical design

Written for: the owner, the developer and the independent reviewer.

**Date:** 22 December 2026. **Authority:** the owner's authorisation of 22 December 2026 ("Slice B — fully
authorised"), within the approved ADR-039 design and owner decisions D-1 to D-11 of 9 December 2026.
**Status:** increment B1 is implemented (see "Increments"); nothing here is independently verified.

## 1. What slice B adds to slice A

Slice A holds dead letters in `ops.dead_letter`, under forced row-level security, and lets one platform
operator replay them where the deployment lists single-person mode (non-production only since `03bdc37`).
Slice B adds:

| Control                       | ADR-039 source                       | Increment                |
| ----------------------------- | ------------------------------------ | ------------------------ |
| Two-person approval, replay   | Approval rules; AM-13                | B1                       |
| Two-person discard            | D-7; AM-12                           | B1                       |
| Request bound to a digest     | RFC 8785; AM-05                      | B1                       |
| Request and execution windows | D-11 (24 h; 4 h); AM-03              | B1                       |
| Approver authentication       | D-6 (`hwk` in production); AM-14     | B1, freshness value open |
| Retention                     | D-2 (30 days), D-3 (400 days); AM-11 | B1                       |
| Monitoring and alert routing  | Owner brief, 22 December             | B1, destinations open    |
| Offboarding decision record   | Approval rules; D-8, D-9; AM-18      | B2                       |
| Break-glass retirement        | Approval rules; D-8, D-9; AM-18      | B2                       |
| Crash matrix, race tests      | AM-06, AM-07, AM-22                  | B2 (partly B1)           |

## 2. Threat model

Assets: dead-letter payloads, which today are audit events of every issuer, and the integrity of the
audit trail. Actors and what slice B must stop:

| Threat                                                       | Control                                                                                                                                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One operator replays or discards alone                       | The database executes only a request approved by a different person (composite key and `CHECK`)                                                                                                |
| An operator approves something other than what they reviewed | The approval stores the digest it was given, and a foreign key binds it to the request's digest                                                                                                |
| The request is changed after approval                        | Bound columns are immutable (trigger), the digest is a `CHECK` over them, and execution recomputes it                                                                                          |
| An old or replayed approval is reused                        | One decision per person per request; windows of 24 h and 4 h from the database clock; executed has no exit                                                                                     |
| A stolen session approves                                    | `auth_time` from the verified token within the freshness limit; `hwk` required in production                                                                                                   |
| Two executions race, or a retry repeats one                  | The request row is locked; `approved → executed` happens once; a second execution is refused                                                                                                   |
| Service code, or a service login, skips approval             | Only `SECURITY DEFINER` functions change custody rows; no login has table privileges; replay without an approved request exists only where single-person mode is listed (non-production)       |
| An issuer context reaches another issuer's requests          | The same forced RLS policy and owner checks as slice A                                                                                                                                         |
| Evidence is removed                                          | Metadata and decisions are deleted only by the retention function, only after 400 days and only in terminal states; the audit trail lives in the audit service's hash chain and is not touched |
| Bulk discard                                                 | At most 50 dead letters per request, each request approved separately, every discard alerted on                                                                                                |

**Not stopped (residual, recorded in F02_OWNER_APPROVAL.md section E):** a compromised custody-service process
holds the logins and can assert any user identity to the database (ninth-pass R-01, "a compromised API or
executor can forge assertions"). The database checks that two different identities were asserted, not that
two people were present. Closing this needs approvals signed by the approver's own key and verified in the
database, which is beyond ADR-039. The migrator and a superuser can disable any trigger.

## 3. Data model (migration `ops/20261222090000_custody-two-person-approval`)

`ops.privileged_request`: one request to replay or discard 1 to 50 dead letters of one owner.

- Bound columns: `id`, `action` (`replay` or `discard`), `tenant_id` (null: the platform), `dead_letter_ids`
  (sorted, distinct), `payload_digests` (the SHA-256 of each payload at request time, same order), `reason`,
  `requested_by`.
- `canonical`: the RFC 8785 text of those columns, built by the immutable function
  `ops.privileged_request_canonical`. `digest = sha256(canonical)`. Both are `CHECK`ed, so a row whose text
  or digest disagrees with its columns cannot exist (AM-05).
- Windows from the database clock: `expires_at = requested_at + 24 h`; on approval,
  `execute_before = least(approved_at + 4 h, expires_at)` (D-11).
- `state`: `pending → approved | rejected | cancelled | expired`; `approved → executed | cancelled | expired`.
  The terminal states have no exit. A trigger enforces the graph and the immutability of bound columns.

`ops.privileged_decision`: one row per person per request, `approve` or `reject`. Its foreign key
`(request_id, requested_by, digest)` references the request, so a decision can exist only for the exact
digest, and `CHECK (decided_by <> requested_by)` makes self-approval impossible declaratively. It records
`auth_time` and `amr`.

`ops.approval_policy`: one row, written only by the migration runner: `require_hwk` and
`freshness_seconds`. Without the row, every approval is refused. Staging and production get
`require_hwk = true` and the freshness value recorded by the owner; until the owner decides it, the value is
null and approvals there are refused. Explicit development, test and simulation runs record a test value
(300 s), which is not a policy.

`ops.dead_letter` gains the terminal state `discarded`, with `discard_request`, `discarded_at` and
`payload_purged_at`. A purged payload is empty; `payload_digest` and every metadata column stay.

Both new tables have the slice A policy (`custody_isolation`), forced RLS and no privilege for any login.

## 4. Canonical form

The canonical text is the RFC 8785 serialisation of:

```json
{
  "action": "replay",
  "items": [{ "deadLetter": "<uuid>", "payloadDigest": "<hex>" }],
  "owner": "<uuid>|platform",
  "reason": "<text>",
  "request": "<uuid>",
  "requestedBy": "<operator id>"
}
```

Every value is a string, every key is ASCII, and `items` is sorted by `deadLetter`. For that shape RFC 8785
reduces to: keys in code-unit order, no whitespace, and string escaping as ECMAScript `JSON.stringify`. The
reason cannot contain control characters (contract and database), and operator ids and uuids are
restricted character sets, so only `"` and `\` need escaping. No numbers, which are the hard part of RFC
8785, occur. The integration test compares the database's text with an independent JCS serialisation for
reasons containing quotes, backslashes, non-ASCII and astral characters. **AM-04 (the general library with
published vectors and the 100-million-line number file) is therefore not needed for this shape**; this is a
narrowing of AM-04 that the independent reviewer must accept or reject.

> **Correction, 25 December 2026.** When this section was written on 22 December, the integration test
> covered only one plain ASCII reason. The quotes, backslashes, non-ASCII and astral reasons described
> above were not tested. The test "serialises any accepted reason as RFC 8785 does, and refuses control
> characters (AM-04 narrowing)" was added on 25 December. It also covers escape-like text, U+00A0, U+2028
> and U+2029, which RFC 8785 leaves unescaped. It checks that tab, newline, BEL, DEL and U+0085 are refused
> before any row exists. Two weakening tests detect a lost backslash escape and a lost contract check
> (`tests/evidence/f02/2026-12-25/am04-mutations.txt`). The other string fields cannot carry anything that
> needs escaping: `action` is one of two words, `owner` and `request` are UUIDs or `platform`, and
> `requestedBy` must match `^[A-Za-z0-9._:-]{1,128}$` (a `CHECK`).

## 5. Functions

All `SECURITY DEFINER`, owned by `atlas_ops_definer`, `search_path` fixed, executed by no login but
custody-service's two logins, and each checking the owner context as slice A does. Each change commits
together with its audit event in the owner's trail, or not at all.

| Function                                               | Who (service route)                                               | Checks                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `create_privileged_request`                            | requester (`replay` or `discard` permission)                      | 1–50 distinct ids, reason, operator; each dead letter exists for that owner and is currently eligible                      |
| `decide_privileged_request`                            | approver (`approve` permission)                                   | pending, not expired; decided by someone else; digest equal; policy row; `auth_time` fresh; `hwk` where required           |
| `cancel_privileged_request`                            | the requester or the approver                                     | pending or approved                                                                                                        |
| `execute_replay_request`                               | the requester or the approver                                     | approved, within both windows; digest recomputed; approver differs; every dead letter unchanged and still eligible (D-1)   |
| `execute_discard_request`                              | the requester or the approver                                     | as above; every dead letter `held`; payload purged, metadata kept; a discarded dead letter can never be replayed           |
| `due_privileged_requests`, `expire_privileged_request` | the expiry sweep (platform-wide ids only, then the owner's scope) | past `expires_at` or `execute_before`                                                                                      |
| `apply_custody_retention`                              | the retention sweep (platform-wide)                               | payload purged 30 days after `replayed`; terminal rows and their decisions deleted after 400 days; non-terminal rows never |

The single-person route (`POST /v1/dead-letters/replays`) remains, refused (`DL403`) unless the deployment
lists single-person mode.

## 6. Retention assessment

D-2 (payloads 30 days) and D-3 (metadata 400 days) are owner decisions of 9 December 2026. They are
implemented, not re-decided. Assessment against requirements known to the author, which is not legal
advice:

- **Payment card data.** PCI DSS forbids keeping sensitive authentication data after authorisation and
  requires audit-log history of at least 12 months, 3 months immediately available. Dead letters today hold
  only audit events, which carry no card data by design (`activityRecordedV1`). 400 days of metadata exceeds
  12 months. Payload purge at 30 days reduces exposure of any personal data in the events.
- **Personal data.** Audit events carry user ids and display names. 30 days for payloads and 400 days for
  metadata without payloads are consistent with storage limitation, given the stated purpose.
- **The audit trail itself** is not governed by D-2 or D-3. Its retention is a separate decision (register
  D-2 in the lifecycle register, audit-chain recovery; and anchoring D-3).
- **Contractual (card schemes, EMVCo 3-D Secure, issuer contracts):** unknown to the author.

Owner action: confirm D-2 and D-3 with legal or compliance advice before production. Until then they apply
in development and test as decided.

## 7. Monitoring and alert routing

Metrics (custody-service): `atlas_custody_request_events_total{action,event}` (requested, approved,
rejected, cancelled, expired, executed), `atlas_custody_refusals_total{action,reason}` (self-approval,
digest-mismatch, stale-authentication, second-factor, policy-unset, not-eligible, single-person),
`atlas_custody_replay_outcomes_total{outcome}` (replayed, returned, unknown) and
`atlas_custody_retention_total{kind}`. Audit failures use the existing outbox metric
`atlas_outbox_relayed_total{outcome}`.

Rules in `atlas-custody.rules.yml`: unusual replay volume, repeated replay failures, rejected, expired or
cancelled approvals, approval bypass attempts, any discard, and audit relay failures. Privileged access is
covered by the slice A rules.

Routing in `infrastructure/monitoring/alertmanager/alertmanager.yml`: security alerts route to receiver
`security-on-call`, everything else to `platform-on-call`. **Neither receiver has a destination**, because
the destinations and the escalation owner are the owner's decision. Alertmanager is not part of the
Compose stack. Production alerting is therefore **not operational**.

## 8. Owner decisions slice B still needs

| Ref | Decision                                                                                             | Blocks                                      |
| --- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| B-1 | Approval freshness limit (open since 9 December; AM-14)                                              | Any approval in staging or production       |
| B-2 | Alert destinations and escalation owner                                                              | Production alerting                         |
| B-3 | Confirm D-2 and D-3 with legal or compliance advice                                                  | Production                                  |
| B-4 | Put the ninth-pass design document in the repository (T1–T12, K1–K13, B1–B24 are defined only there) | Assessing AM-06, AM-07, AM-09, AM-16, AM-17 |

## 9. Increments

**B1 (this increment):** sections 3 to 7.

**B2 (next):** the offboarding decision record and break-glass retirement (D-8, D-9; AM-18), which change
issuer-service's offboarding (ADR-041); the crash matrix and 1,000-iteration race (AM-06, AM-07, AM-22);
the `pg_rewrite` catalogue test (AM-15); the WebAuthn `hwk` mapping in a production realm.
