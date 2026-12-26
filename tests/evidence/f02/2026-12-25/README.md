# F-02 evidence, 25 December 2026

Written for: the independent reviewer. **The author's own evidence, not independent verification.**

| File                                         | What it shows                                                                                                                       |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [am04-mutations.txt](am04-mutations.txt)     | Two weakenings of the canonical form (database backslash escape, contract control-character check); both detected by the AM-04 test |
| [am04-mutations.py](am04-mutations.py)       | The harness. It restores each file byte for byte                                                                                    |
| [integration-full.txt](integration-full.txt) | Full local integration run with the AM-04 test: 308 passed, 30 skipped (broker-restart and VK-4 files, which need their own setup)  |

Also run locally on 25 December: format, lint and typecheck clean; unit 432 of 432, including the six tests of
`scripts/check-pnpm-install.mjs`. The isolated stack's Compose override was lost when an old scratchpad was
cleared. It was recreated with the same ports, and `docker compose config --hash` matched each running container's
recorded configuration hash before any test ran.
