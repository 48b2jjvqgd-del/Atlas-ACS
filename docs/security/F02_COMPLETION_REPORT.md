# F-02 tenant-isolation completion report

Written for: the owner, who decides on closure, and the independent reviewer.

**Date:** 16 December 2026, updated 21 December. **Branch:** `security/f02-tenant-isolation`, pushed. **Code:** `8a1a997`, then
`8a541c0`; later commits hold only documents and evidence.

## Update, 22 December 2026 (later)

The owner decided C1 to C9 ([F02_OWNER_APPROVAL.md](F02_OWNER_APPROVAL.md), section H). The six commits are
pushed (`a33c2f8`, CI run `50938153006` green), PR #38 is merged, and decisions D-16, D-17, D-19, D-20 and
D-21 are recorded. Repository visibility (C9) is held because of the issues reported there. Slice B increment
B1 is implemented in local commits, not pushed. **Status: TECHNICALLY COMPLETE for slice A, awaiting
independent review. F-02 is not closed.** No independent review has taken place.

## Update, 22 December 2026

This section supersedes the update of 21 December, which is kept below as the record of that date. The full
decision document is [F02_OWNER_APPROVAL.md](F02_OWNER_APPROVAL.md).

**Status: AWAITING OWNER DECISIONS. F-02 is not closed.** Six commits have been added since `84a11b6`. They
are local and not pushed:

- `203f485`: the VK-4 correction, D-12 pin and evidence, which existed only in `main`'s uncommitted working
  tree, are recovered.
- `03bdc37`: ADR-039 deviations 1, 2 and 6 are closed in the database.
- `3573568`: a procedure and a read-only preflight for deviation 4.
- `0ad716a`: monitoring foundations.
- `45b7976`: identity-platform-service fixes.
- The commit that adds this section holds documents and evidence only.

Locally, all 317 integration tests, 421 unit tests and 21 smoke tests pass, none skipped. Ten weakening
mutations were all detected. GitHub CI has not run on these commits. The 21 December table changes as
follows. Slice A deviations: 1, 2, 4 and 6 resolved, 3 and 7 await your decision, and 5 belongs to slice B.
The D-12 digest is confirmed as approved on 13 December, so step 2 of the 21 December closure list is
done. Independent verification is still **No** for every part.

## Update, 21 December 2026

This section replaces the recommendation, status, risks and closure steps below, which are kept as the record
of 16 December. The branch is now pushed (draft pull request #37, not to be merged).

**Recommendation: do not close F-02 yet.** Everything the owner authorised on 16 December is implemented and
passes the author's tests and GitHub CI, but nobody independent has verified it, and several decisions are
the owner's.

| Part                                         | Implemented     | Tested (author, CI) | Independently verified | Approved                           |
| -------------------------------------------- | --------------- | ------------------- | ---------------------- | ---------------------------------- |
| Row-level security on all tenant data tables | Yes             | Yes                 | **No**                 | As part of ADR-042                 |
| D-9 condition, issuer-service                | Yes             | Yes                 | **No**                 | Owner to confirm                   |
| D-9 condition, identity- and audit-service   | Yes (`5f1b37e`) | Yes                 | **No**                 | Instructed 16 December; to confirm |
| D-15, asynchronous invitations, with F-08    | Yes             | Yes                 | **No**                 | **No**: revised ADR-043 awaits you |
| Dead letters, ADR-039 slice A (`5961b37`)    | Yes             | Yes                 | **No**                 | Authorised; 7 deviations await you |
| Dead letters, ADR-039 slice B                | **No**          | —                   | —                      | Not authorised                     |

**CI.** `9f074e4` (after merging #35, #32, #33, #34 and the vite fix) and `5f1b37e`: 6 of 6 jobs passed.
`5961b37`: 5 of 6 passed; the full-stack job failed at startup because challenge-engine had lost its Valkey connection when the shared credentials were removed (a defect of `5961b37`, fixed with a guarding test in `23fae32`; its result is on pull request #37). Locally on `5961b37`: unit 403, integration 281 (24 of them custody),
smoke 21, all passing; 9 of 10 weakening mutations of the custody controls detected, the tenth equivalent.

**Outstanding risks.**

| Risk                                                                                   | Handling                                        |
| -------------------------------------------------------------------------------------- | ----------------------------------------------- |
| One person can replay a dead letter (with permission, reason and audit)                | Slice B (two-person approval); not production   |
| identity-platform-service is on the path of every request and holds IdP administration | Accept, or harden before production             |
| A compromised platform process reaches its own schema platform-wide (recorded)         | Accepted by ADR-042; alerting before production |
| The custody functions are owned by the migrator; the broker administrator still exists | ADR-039 deviations 1 and 3                      |
| Dead letters are kept indefinitely                                                     | Slice B (retention D-2, D-3)                    |
| A compromised service can declare any issuer it knows the id of                        | Tracked separately (ADR-034)                    |
| main's dependency audit fails until #38 is merged                                      | Owner to authorise merging #38                  |
| The repository is public: F-02 details, including residual risks, are visible          | Owner's decision                                |

**Needed to close F-02.**

| #   | Step                                                                                | Who                  |
| --- | ----------------------------------------------------------------------------------- | -------------------- |
| 1   | Approve or reject the revised ADR-043, and slice A's deviations (ADR-039 "Slice A") | Owner                |
| 2   | Confirm the RabbitMQ 4.4.1 digest for gate AM-17                                    | Owner                |
| 3   | Independent review of the branch ([F02_REVIEW_PACKAGE.md](F02_REVIEW_PACKAGE.md))   | Independent reviewer |
| 4   | Fix what the review finds; final CI on the integrated commit                        | Developer            |
| 5   | Authorise merging #38, then F-02; closure decision                                  | Owner                |

Stage 1B has not been started.

## Record of 16 December 2026

## Recommendation

**Do not close F-02 and do not release this branch yet.** The database isolation, the D-9 split for
issuer-service and the new invitation workflow are implemented, and all tests pass. Four things still block
closure:

1. **Dead letters have no tenant isolation.** The work needs your authorisation.
2. **Nobody independent has reviewed the change.**
3. **The revised ADR-043 needs your approval**, and you need to decide whether identity-service and
   audit-service may keep both database logins.
4. **The dependency audit fails until pull request #35 is merged**, and GitHub CI has not run on this branch.

## Status

| Part                                         | Implemented | Tested | Independently verified | Approved                               |
| -------------------------------------------- | ----------- | ------ | ---------------------- | -------------------------------------- |
| Row-level security on all tenant data tables | Yes         | Yes    | **No**                 | As part of ADR-042                     |
| D-9, platform-wide access (ADR-042)          | Yes         | Yes    | **No**                 | With conditions                        |
| D-9 condition, issuer-service                | Yes         | Yes    | **No**                 | Owner to confirm                       |
| D-9 condition, identity- and audit-service   | **No**      | —      | —                      | **Owner decision**                     |
| D-15, asynchronous invitations (ADR-043)     | Yes         | Yes    | **No**                 | **No**: first version rejected         |
| Dead letters (ADR-039)                       | **No**      | **No** | **No**                 | Design only; isolation work unapproved |

"Tested" means the author's own tests. It is not independent verification.

## 1. Architectural decisions

- **ADR-042 (D-9): approved with conditions.** Platform-wide database access needs its own login, a reason
  from a fixed list and a correlation id. It lasts for one transaction, and each committed use is recorded.
- **ADR-043 (D-15): proposed, revised.** You rejected the minimum response time. It is removed and replaced
  by the workflow in section 3.
- **ADR-039 (dead letters): design approved earlier.** Nothing is implemented.

All three are in [DECISIONS.md](../decisions/DECISIONS.md).

## 2. D-9: can a compromised issuer-service get the platform login?

**At `8a1a997`, yes.** issuer-service held both passwords in one process, so your condition was not met.

**At `8a541c0`, no route was found.** A new process, `issuer-platform-service`, now holds the platform login
and does the platform-wide work. issuer-service has only its ordinary login and refuses to start if it is given
the other one.

| Checked                      | Result                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Secrets in the container     | The running issuer-service holds its ordinary database login and its own client secret. It has no broker or cache credential |
| Restrictions in the database | Its login cannot declare platform-wide access, switch role, read password hashes or read server files                        |
| Service identity             | It has its own identity, which gets no token for `issuer-platform-service`; that service accepts calls only from the gateway |
| Its one platform function    | It can add an access-denied event that names no issuer, and nothing else                                                     |

**Remaining risk**

- **identity-service and audit-service still hold both logins** in the process that answers issuer requests.
  Whoever controls one of them can reach every issuer's data in its schema.
- **A fully compromised `issuer-platform-service`** can read and change every issuer. It is small: one read-only
  route and one caller. Its uses are recorded, but nothing raises an alert.
- **A compromised issuer-service can still act for any single issuer whose id it knows.** F-02 tracks this
  separately.

ADR-042 has the full list.

## 3. D-15: invitations

- **What the issuer sees.** Every valid invitation gets the same immediate answer, `202 accepted`, with only what
  the issuer sent. The request does not look the account up, so there is no difference to hide. The user list
  shows `invited` until the person signs in.
- **What happens afterwards.** A background worker in identity-service creates or finds the account and adds the
  membership. It retries without giving up, and repeating a step is safe. Failures are visible only in
  internal logs and on the stored row.
- **Tested.** Identical answers and identical database statements for new, existing and disabled accounts;
  provider outage; several workers at once; role changes and withdrawal during processing; and the full
  sign-in journey.
- **Remaining risk.** An issuer administrator who tries to disable one of their own signed-in members is refused
  if that person also belongs elsewhere, which reveals the fact. Support must look in the logs when an
  invitation keeps failing. ADR-043 has the rest.

## 4. ADR-039: dead letters

**Isolation is missing, so under your direction it must be fixed before F-02 closes.** A dead letter is an event
that could not be processed. All issuers' dead letters sit in one RabbitMQ queue. Every service that holds the
shared broker account can read, replay or empty it, and no approval or audit record is needed. No route by which
an issuer could reach it was found.

It was not implemented, because the ROADMAP requires a separate authorisation for each ADR-039 activity.
[F02_DEAD_LETTER_CUSTODY.md](F02_DEAD_LETTER_CUSTODY.md) splits it into slice A (isolation, needed for F-02)
and slice B (everything else, which can follow later).

## 5. Independent security review

**Not done.** [F02_REVIEW_PACKAGE.md](F02_REVIEW_PACKAGE.md) lists what to review, the files and the questions
that matter most. `8a1a997` is unchanged. The review must also cover `8a541c0`, which replaces both the D-9 and
the D-15 parts of it.

The author's own review found and fixed one defect in the new process: identity-service refused its
requests to resolve a user. The unit test had hidden this; a system test now covers it.

## 6. CI and dependency audit

**GitHub CI has not run on F-02**, because the branch may not be pushed without your authorisation. The same
steps were run locally on 16 December, on `8a541c0` merged with pull request #35 (throwaway merge `987e7e0`).
All 24 steps passed.

| Check                                      | Result                                                        |
| ------------------------------------------ | ------------------------------------------------------------- |
| Format, lint, types, build                 | Pass                                                          |
| Unit; start-up of every service            | 344 of 344; 16 of 16                                          |
| Integration                                | 204 of 204, none skipped, including a broker restart          |
| Migrations                                 | Apply, roll back and re-apply pass                            |
| Full stack: system tests; browser journeys | 46 of 46; 5 of 5                                              |
| Portal tests                               | 25 passed, 5 skipped                                          |
| Deliberately weakened controls             | 19 of 19 noticed by a test                                    |
| Dependency audit, F-02 alone               | **Fails**: one critical and two high `cross-spawn` advisories |
| Dependency audit, with pull request #35    | Pass                                                          |

The advisories come from `main`, not from F-02. #35 passes all its GitHub checks. The same audit job is the
only one failing on #32, #33 and #34. `origin/main` (`b8f1a2d`) is already contained in F-02, so #35 is the only
difference from the intended base until other pull requests merge.

The broker was RabbitMQ 4.4.0, as `compose.yaml` names it on this branch. Details and limits:
[tests/evidence/f02](../../tests/evidence/f02/README.md).

## 7. Branches and worktrees

Recommended order: **#35, #32, #33, #34 (F-08), then F-02.** #35 merges cleanly with F-02. F-08 conflicts in six
files, and three further problems would not show up as conflicts:

- Migration order: F-08 has to be applied first.
- One F-08 trigger would reveal again whether an invited account exists.
- F-08's limit on which roles may be granted must also cover invitations.

Uncommitted work in the main working tree (RabbitMQ image, VK-4 sessions, sign-in settings) was left untouched.
Nothing was merged, reset, stashed or cleaned. Steps:
[F02_INTEGRATION_PLAN.md](F02_INTEGRATION_PLAN.md).

**Documents.** All 138 relative links in the repository's documents resolve, including the five reported as broken:
they pointed to RabbitMQ and VK-4 documents that exist only in the main working tree. The ROADMAP, security model,
decisions and this report give the same statuses.

## 8. Outstanding risks

| Risk                                                                             | Handling                                      |
| -------------------------------------------------------------------------------- | --------------------------------------------- |
| Dead letters readable and replayable by any service with the broker account      | **Blocks closure**; slice A                   |
| identity- and audit-service hold both logins                                     | **Owner decision**                            |
| One shared broker account: a compromised service can publish or read any event   | Slice A, step A1; ROADMAP entry condition 4   |
| Platform-wide access is recorded, but nobody is alerted                          | Open; before production                       |
| The database administrator or migration login can remove the record's protection | Open; before production                       |
| A compromised service can declare any issuer it knows the id of                  | Tracked separately from F-02 (ADR-034)        |
| A shared member can be recognised when disabling is refused                      | Owner decision (ADR-043)                      |
| F-08 and F-02 interact                                                           | Handle and test in the F-02 merge (section 7) |

## 9. Before any deployment

- Add `issuer-platform-service` with its own client secret and `PLATFORM_DATABASE_URL`, and **remove
  `PLATFORM_DATABASE_URL` from issuer-service**, which otherwise does not start.
- Import the new Keycloak client and scope. An existing realm does not pick them up by itself.
- Deploy and roll back the migrations together with the services
  ([MIGRATION_STRATEGY.md](../MIGRATION_STRATEGY.md)).

## 10. Needed to close F-02

| #   | Step                                                                        | Who                  |
| --- | --------------------------------------------------------------------------- | -------------------- |
| 1   | Authorise dead-letter slice A, and the RabbitMQ 4.4.1 image on this branch  | Owner                |
| 2   | Approve or reject the revised ADR-043                                       | Owner                |
| 3   | Decide on identity- and audit-service: split, or accept the risk in writing | Owner                |
| 4   | Merge #35; authorise pushing F-02 so that GitHub CI can run                 | Owner                |
| 5   | Implement and test slice A, and the split if chosen                         | Developer            |
| 6   | Review `8a1a997`, `8a541c0` and the later code                              | Independent reviewer |
| 7   | Final CI on the integrated commit, then the closure decision                | Owner                |

Stage 1B has not been started and stays blocked by F-02.
