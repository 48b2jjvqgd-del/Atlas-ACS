# F-02 test evidence

Written for: the independent reviewer, and the owner.

**This is the author's own evidence, not independent verification.** All runs were made on 16 December 2026 on
one development machine, with synthetic data and random credentials, in containers separate from the
development stack. **GitHub Actions has not run on these commits**, because the branch is not pushed.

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
