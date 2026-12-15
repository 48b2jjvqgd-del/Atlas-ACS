# F-02 tenant-isolation completion report

**Date:** 15 December 2026. **Branch:** `security/f02-tenant-isolation`, based on `97d4eb2` (pull
request #33). **Readers:** the owner, and whoever carries out the independent verification.

**Position.** Tenant isolation in the database is _Implemented_ and _Tested_. It is not _Independently
verified_ and not _Approved_. Stage 1B entry condition 1 also contains the dead-letter custody design
(ADR-039), which is _Not implemented_. **F-02 remains open.**

## Status by item

| Item                                              | Status              | Outstanding                                  | Where                                                                              |
| ------------------------------------------------- | ------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------- |
| RLS on both outboxes and the user directory       | Implemented, Tested | Independent verification                     | migrations `*_outbox-tenant-isolation.sql`, `*_user-directory-isolation.sql`       |
| D-9: platform-wide scope as an audited capability | Implemented, Tested | Independent verification, owner ratification | [ADR-042](../decisions/DECISIONS.md), migrations `*_platform-scope-capability.sql` |
| D-15: invitations do not disclose accounts        | Implemented, Tested | Independent verification, owner ratification | [ADR-043](../decisions/DECISIONS.md)                                               |
| Privileged-access review                          | Implemented, Tested | Independent verification                     | [register](SECURITY_MODEL.md#privileged-access-register-d-9)                       |
| G-6: tenant context in the six other schemas      | Implemented, Tested | Independent verification                     | [developer guide](TENANT_ISOLATION_GUIDE.md)                                       |
| ADR-041: offboarding completes issuer by issuer   | Implemented, Tested | Independent verification                     | `completeDueOffboardings` in `services/issuer-service/src/service.ts`              |
| ADR-039: dead-letter custody (G-8), 22 gates      | Not implemented     | Everything                                   | [acceptance matrix](SECURITY_MODEL.md#f-02-implementation-acceptance-matrix)       |

## What changed

- **Platform-wide scope (D-9).** The ordinary service login can declare tenant scope only. Platform-wide
  scope needs a separate login (issuer, identity and audit have one), a reason from a catalogue that
  only a migration can change, and a correlation id. It lasts for one transaction. The database
  records each committed use; the services cannot read or change that record.
- **Invitations (D-15).** The status, body, audit entries and minimum response time are the same
  whether the address is new, belongs to another issuer or the platform, or is disabled. Until a
  person signs in after joining, the issuer sees the email as their name and the status `invited`.
- **Privileged access.** Ten reasons remain. The code, the type, the database catalogue and the
  register must agree, or a test fails.
- **Future schemas (G-6).** The schemas of acs, fraud, compliance, challenge, cardholder and reporting
  have the tenant-context functions before they have tables. A table that is not classified, or lacks
  its recorded control, fails the integration tests.
- **Offboarding (ADR-041).** The only cross-tenant step reads the ids of due issuers. Each completion
  runs in that issuer's own scope and transaction, with its own audit event. Users and memberships,
  including users shared with other issuers, are not touched.

## Test evidence

All runs used isolated PostgreSQL 18.6, RabbitMQ 4.4.1 and Valkey 9.1.3 containers, with synthetic
data and random credentials. Results are from the branch content unless stated.

| Check                           | Result                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------- |
| Format, lint, type check, build | Pass                                                                            |
| Unit                            | 331 of 331                                                                      |
| Integration                     | 180 of 180, none skipped, including the broker restart suite                    |
| Smoke (all services)            | 14 of 14                                                                        |
| System                          | 44 of 44, on a fresh database, with images built from the branch                |
| Migration verification          | 5 of 5: clean, repeated, seeded twice, rolled back singly and fully, re-applied |
| Dependency audit                | **Fails**: three `cross-spawn` advisories (below)                               |
| Gateway session suites (VK-4)   | 40 of 40, **on the development tree**: they are not part of this branch         |

**System suite coverage.** The gateway, identity, issuer, audit and portal containers ran, with Keycloak,
Jaeger and Mailpit. The containers of the placeholder services were not started, for lack of disk
space; the smoke suite covers those services.

**An unstable test.** In an earlier run `tests/system/tracing.test.ts` failed once and then passed on
rerun. It does not wait for the issuer service's spans. It was left unchanged, and passed in the final
run.

**Dependency audit.** GHSA-ghv9-86vm-4v8m (critical), GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f
(high) are inherited from `main`. Pull request #35 fixes them separately. The audit job on this
branch stays red until that fix is merged.

### Weakening tests

Each control was deliberately weakened, one at a time, to check that a test notices. All 23 were
detected, and the suites passed again afterwards.

- **Database (16 of 16).** Platform function granted to the ordinary login or to everyone; an
  unreviewed reason; either log guard removed; platform scope accepted by the tenant function; no
  fixed `search_path`; log readable or writable by a service; RLS off on an outbox or the user
  directory; an unclassified table; a tenant table without RLS; ordinary login made a member of the
  platform login; outbox policy widened; `BYPASSRLS` on a service login.
- **Code (7 of 7).** Real account status or name in the invitation response; invitation audited only
  for new accounts; no minimum response time; completion without `SKIP LOCKED` or without the
  due check; audit event without its tenant.

## Adversarial self-review

The author of the change carried out this review. **It is not an independent verification.**

**Found and corrected**

- Replacing all of a member's roles reset their start date, so an active member showed as invited.
  Memberships now keep `member_since`.
- The offboarding worker reported a completion before its transaction had committed. It now reports
  afterwards. The database and audit trail were always correct.
- Two weakenings (an unreviewed reason, the truncate guard) were not detected at first. Tests were
  added.
- A role membership granted by hand survived provisioning. Provisioning now removes memberships that
  involve a service or platform login.

**Remaining risks**

1. A compromised service process holds both logins. It can declare platform-wide scope for a
   catalogued reason, or tenant scope for any issuer. The first leaves a record, the second does not.
   ROADMAP tracks this separately from F-02.
2. SQL injected into an identity-service tenant transaction could call `user_directory_lookup` to
   test an email address, or add a membership and so read that account. The API does not expose either.
3. A database administrator or `atlas_migrator` could remove the log's guards. Nothing alerts on the
   log, and routine reasons are kept as hourly totals with only the latest correlation id.
4. If the identity provider takes longer than `INVITATION_MIN_RESPONSE_MS` (1500 ms), invitation timing
   differs again.
5. An issuer administrator can infer that a member of their own issuer also belongs elsewhere,
   because disabling that account is refused.

## Deployment

- Set the three new `DB_PASSWORD_*_PLATFORM` values and `PLATFORM_DATABASE_URL` for issuer, identity
  and audit before deploying. Deploy and roll back the migrations together with the services; the
  order is in [MIGRATION_STRATEGY.md](../MIGRATION_STRATEGY.md).
- The tests used RabbitMQ 4.4.1. `compose.yaml` on this branch still names 4.4.0; that change belongs
  to activity F02-S0.
- The [blocker register](LIFECYCLE_BLOCKER_REGISTER.md) is included whole and refers to some VK-4 and
  F02-S0 documents that are not on this branch.

## Needed to close F-02

1. Independent verification of this change by someone who did not write it.
2. Owner ratification of D-9 (ADR-042) and D-15 (ADR-043).
3. Implementation and verification of the ADR-039 custody gates, or an owner decision to track them
   separately from F-02.
