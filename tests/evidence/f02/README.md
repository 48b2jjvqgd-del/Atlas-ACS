# F-02 test evidence

Written for: the independent reviewer, and the owner.

**This is the author's own evidence, not independent verification.**

## Update, 17 to 21 December 2026

The branch is pushed and GitHub Actions runs on it (draft pull request #37). The files below the next heading
are the earlier record, from 16 December, before the branch was pushed.

| Commit    | What it adds                                                                                                     | GitHub Actions (all six jobs)                                                                                    | Run           |
| --------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------- |
| `9f074e4` | F-02 merged with main after PR #35, #32, #33, #34, #38's fix                                                     | 6 of 6 passed                                                                                                    | `49934802485` |
| `5f1b37e` | identity- and audit-service split (ADR-042)                                                                      | 6 of 6 passed                                                                                                    | `49938971896` |
| `5961b37` | ADR-039 slice A: dead-letter custody                                                                             | 5 of 6 passed; **Full stack failed at startup**: challenge-engine had no Valkey connection (defect of `5961b37`) | `50924395980` |
| `23fae32` | Fix: challenge-engine's Valkey connection, and a test that every service's connections match its declared stores | see PR #37                                                                                                       | —             |
| `84a11b6` | Head of pull request #37, including `23fae32` and the slice A documents                                          | 6 of 6 passed                                                                                                    | `50925810241` |

Local runs on `5961b37` (isolated stack, RabbitMQ 4.4.1 pinned by digest): typecheck, lint and format clean;
unit 403 of 403; integration 281 of 281 (23 files, including 24 custody tests); smoke 21 of 21; build clean;
Compose configuration valid. System and browser tests were left to GitHub Actions.

| File                                                   | What it shows                                                               |
| ------------------------------------------------------ | --------------------------------------------------------------------------- |
| [dead-letter-mutations.txt](dead-letter-mutations.txt) | 10 custody controls weakened one at a time: 9 detected, 1 equivalent mutant |

[container-credentials.txt](container-credentials.txt) predates both changes: since `5961b37` no service holds
the broker administrator credential, and each holds only its own broker user.

**22 December 2026.** Evidence for the commits after `84a11b6` (local, not pushed) is in
[2026-12-22/](2026-12-22/README.md).

## Record of 16 December 2026

All runs were made on 16 December 2026 on one development machine, with synthetic data and random credentials,
in containers separate from the development stack. GitHub Actions had not run on these commits then.

| File                                                   | What it shows                                                                                          | Commit               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ | -------------------- |
| [ci-summary.txt](ci-summary.txt)                       | Each step of the CI workflow, with exit code and duration. All 24 are 0                                | `987e7e0`            |
| [ci-test-output.txt](ci-test-output.txt)               | Output of the test steps                                                                               | `987e7e0`            |
| [dependency-audit.txt](dependency-audit.txt)           | The audit gate fails on F-02 alone and passes with pull request #35                                    | `8a541c0`, `987e7e0` |
| [weakening.txt](weakening.txt)                         | 19 controls weakened one at a time, with the test that noticed each                                    | see below            |
| [container-credentials.txt](container-credentials.txt) | Credentials the running containers really hold, with the values masked                                 | see below            |
| [rls-policies.txt](rls-policies.txt)                   | Row-level security, policies, privileges, definer functions and logins, read from the running database | `987e7e0`            |
| [sha256-manifest.txt](sha256-manifest.txt)             | Hashes of the main code, migration and test files at both commits                                      | `8a1a997`, `8a541c0` |

**Commits.** `8a541c0` is the final F-02 code. `987e7e0` is a throwaway merge of it with `bc3570c` (pull request
#35), made because the audit cannot pass without that fix. It exists only in a temporary clone; repeat it with
`git merge bc3570c` on `8a541c0`, which has no conflicts.

**Weakening and credentials** were run on `cceef1b`, an earlier state of the same commit, also unpublished.
`8a541c0` differs from it by one line in `compose.yaml` (issuer-service no longer gets the cache
credential), the test for that line, and documents.

## Differences from GitHub Actions

- The steps ran one after another on one machine, not in separate clean runners, with dependencies already
  installed. Images were built with `docker compose build`, not with the workflow's build actions.
- The shared `pnpm install --frozen-lockfile` ran once. Uploads of artefacts were left out.
- The sign-in rate limit was raised to 500, as the workflow does for the system job.

The five skipped portal tests are layout tests that apply to only one screen size. Two `ECONNREFUSED` lines in the portal output come
from tests that run without a gateway.
