# F-02 branch and worktree integration plan

Written for: the owner, and whoever merges the F-02, F-08 and dependency branches.

**Date:** 16 December 2026. Nothing has been merged, pushed, stashed, reset or cleaned. Every trial merge was
made in a disposable clone.

## Recommended order

1. **#35** (dependency fix) into `main`. It is independent, small and green, and it is what turns the
   dependency audit green everywhere else.
2. **#32**, then **#33**, brought up to date with `main`.
3. **#34 (F-08)**.
4. **F-02**. Do not rebase it: merge the new base _into_ `security/f02-tenant-isolation`, so that the
   reviewed commits keep their hashes. Resolve the conflicts below there, then review that merge.

F-08 goes before F-02 because of the migration order (below) and because F-02 still waits for an
independent review and the dead-letter work.

## Where things are

| Place                                                                | Content                                                           | State                                 |
| -------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------- |
| `security/f02-tenant-isolation`, `/workspaces/atlas-f02-worktree`    | `8a1a997` (for review), `8a541c0` (later changes), then documents | **Local only, not pushed**            |
| #33 `feat/portal-view-as-offboarding-grace`, `/workspaces/atlas-prb` | `97d4eb2`, the base of both F-02 and F-08                         | Open, into #32; audit red             |
| #34 F-08, `/workspaces/atlas-split`                                  | `6e7097b`                                                         | Open, into #33; audit red             |
| #35, `/workspaces/atlas-deps`                                        | `bc3570c`                                                         | Open, into `main`; all six jobs green |
| `/workspaces/Atlas-ACS`                                              | `main` with 95 changed or new entries                             | **Uncommitted**; see below            |

## Conflicts

**F-02 with #35: none.** The merge is clean, and the audit gate passes on the result.

**F-02 with F-08:** git reports six files.

| File                                               | What to do                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `services/identity-service/src/service.ts`         | Both rewrote the issuer-user routes. Keep the F-02 invitation flow and add the F-08 checks to it           |
| `services/identity-service/src/repository.ts`      | Keep both; F-08's counting query must run in a scope that can see the issuer's members                     |
| `tests/system/issuer-management.test.ts`           | F-08's tests read the new user's id from the answer to an invitation. It is no longer there: read the list |
| `DATA_MODEL.md`, `ROADMAP.md`, `SECURITY_MODEL.md` | Keep both sets of statements                                                                               |

Three problems that git does **not** report:

1. **Migration order.** F-08's `identity/20261211100000_issuer-last-administrator.sql` is older than F-02's
   `identity/202612140…`. The migration tool refuses an older migration on a database that already has a
   newer one. If F-08 is merged first, nothing needs renaming. If F-02 goes first, F-08's file must be given
   a later timestamp before it is applied anywhere. No two files have the same name.
2. **F-08 would reopen D-15.** F-08's trigger refuses to remove an issuer's only active administrator, but
   exempts accounts that have never signed in. Suppose an issuer without another administrator invites
   somebody as administrator and then withdraws the invitation. For a new account this succeeds; for an
   existing one it is refused. The issuer learns that the account exists. The exemption must depend on the
   open invitation, not on the account's status, and needs a test for both kinds of account.
3. **The F-08 ceiling must cover invitations.** Its checks have to run when an invitation is made, when its
   roles are changed and when it is withdrawn, over the roles on the invitation.

F-08's functions also have to be added to the reviewed `SECURITY DEFINER` list, or the F-02 catalogue test
fails. That is intended.

## Main working tree

Most of its changed files are identical to `8a1a997`, so they are already committed there. The rest:

| Group                                    | Files                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Not in F-02: gateway sign-out fix (VK-4) | `services/api-gateway/src/service.ts`, `sessions.ts`, `sessions.test.ts`; `SignedOutPage.tsx`, `session.tsx`; `shell.spec.ts`; `ci.yml` (its own job); `gateway-audit-defects.test.ts`, `gateway-session-revocation.test.ts`; `VK4_REMEDIATION_REVIEW.md`; `tests/evidence/gateway/` |
| Not in F-02: RabbitMQ 4.4.1 (F02-S0)     | `compose.yaml` (image line), `F02_S0_RABBITMQ_DIGEST.md`, `tests/evidence/rabbitmq/`                                                                                                                                                                                                 |
| Not in F-02: Codespaces sign-in          | `compose.yaml` (`CORS_ALLOWED_ORIGINS`)                                                                                                                                                                                                                                              |
| No real change                           | `package.json`: only the dash in the description is written differently                                                                                                                                                                                                              |
| Superseded by F-02                       | `compose.yaml`: it still gives issuer-service the platform login, which the service now refuses                                                                                                                                                                                      |
| Differ in both                           | `ARCHITECTURE.md`, `DATA_MODEL.md`, `DECISIONS.md`, `ROADMAP.md`, `SECURITY_MODEL.md`                                                                                                                                                                                                |

Safe way to keep all of it:

1. Commit the VK-4 and F02-S0 groups to a branch each, from the main working tree, adding files by name.
2. Compare the five documents by hand. The F-02 branch has the later F-02 statements; the working tree has
   the later VK-4 and F02-S0 ones.
3. Only when both branches exist and every entry is accounted for, let the owner decide to clean the
   working tree.

Until then do not switch branches, stash or pull there. `gateway/src/service.ts` was also changed on the
F-02 branch (the platform issuer list), so the VK-4 branch will need a small merge there.

## Checks after each merge

- `pnpm db:status` on a copy of an existing database as well as on an empty one.
- The full CI pipeline. After F-08 and F-02 are together, also the D-15 test with an administrator role.
