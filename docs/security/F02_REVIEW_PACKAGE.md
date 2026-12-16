# F-02 independent review package

Written for: the independent reviewer, who did not write this change.

**Status: the independent review has not taken place.** Everything here comes from the author of the
change. Please treat the author's tests and statements as claims to check.

## What to review

| Commit    | Content                                                                           | Please                                                |
| --------- | --------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `8a1a997` | Database tenant isolation, the platform login, the first versions of D-9 and D-15 | Review in full. **It is unchanged**                   |
| `8a541c0` | Changes after the owner's decisions of 15 December                                | Review the difference; it replaces parts of `8a1a997` |
| Later     | Documents and test evidence only                                                  | No code; confirm with the second command below        |

```bash
git diff 97d4eb2 8a1a997          # the commit prepared for review
git diff 8a1a997 8a541c0          # every later code change
git diff --stat 8a541c0 HEAD      # documents and evidence only
```

A verdict on `8a1a997` alone does not cover the code that would be merged.

### What `8a541c0` replaces

- D-9: in `8a1a997` issuer-service holds both database logins. Now `issuer-platform-service` holds the
  platform one.
- D-15: in `8a1a997` invitations wait for a minimum time. The owner rejected that; they are now processed in
  the background.

## Getting it

The branch is local and not pushed. The author can hand over a git bundle:
`git clone -b security/f02-tenant-isolation f02-review.bundle atlas-f02`. To run the checks, follow
`.github/workflows/ci.yml`; a machine with Docker and Node 24 is enough.

## Files

| Asked for                              | Where                                                                                                                                                                                                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Completion report                      | [F02_COMPLETION_REPORT.md](F02_COMPLETION_REPORT.md)                                                                                                                                                                                  |
| ADR-042, ADR-043                       | [DECISIONS.md](../decisions/DECISIONS.md), "F-02 tenant-isolation decisions"                                                                                                                                                          |
| Assessment                             | [F02_TI_ASSESSMENT.md](F02_TI_ASSESSMENT.md)                                                                                                                                                                                          |
| Security model, RLS coverage, register | [SECURITY_MODEL.md](SECURITY_MODEL.md)                                                                                                                                                                                                |
| Migrations                             | `database/migrations/*/202612140*` to `202612151*`                                                                                                                                                                                    |
| RLS policies as deployed               | [rls-policies.txt](../../tests/evidence/f02/rls-policies.txt), read from a migrated database                                                                                                                                          |
| Platform-wide scope                    | `packages/service-kit/src/data/scope.ts`, `config.ts`, `database/src/roles.ts`, `services/issuer-platform-service/`                                                                                                                   |
| Invitations                            | `services/identity-service/src/invitations.ts`, `service.ts`                                                                                                                                                                          |
| Adversarial tests                      | `tests/integration/database-tenant-isolation.test.ts`, `identity-tenant-isolation.test.ts`, `invitations.test.ts`, `offboarding-isolation.test.ts`, `database-security.test.ts`; `platform-scope.test.ts`; `compose-secrets.test.mjs` |
| Test evidence                          | [tests/evidence/f02/](../../tests/evidence/f02/README.md)                                                                                                                                                                             |

## Questions worth most of the time

1. Can code in issuer-service get or use the platform login by a route the tests do not cover? Consider the
   network, the identity provider, the gateway and the denial function.
2. Can an issuer tell a new account from an existing one by any sequence of calls, not only by one
   invitation? Consider roles, withdrawal, the status route, repeated invitations and the audit trail.
3. Can a tenant context read or change another issuer's row in any table? Consider views, foreign keys,
   error messages and the two `SECURITY DEFINER` functions that write or look up data.
4. Is it acceptable that identity-service and audit-service still hold both logins?
5. Is the dead-letter finding complete ([F02_DEAD_LETTER_CUSTODY.md](F02_DEAD_LETTER_CUSTODY.md))?

## Recording the result

Please record your name, the date, the commits reviewed, findings with severity, and a verdict per part:
database isolation, D-9, D-15. Add them as a new document; do not edit this one or the reviewed commits.
