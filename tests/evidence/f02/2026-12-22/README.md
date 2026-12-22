# F-02 evidence, 22 December 2026

Written for: the independent reviewer, and the owner.

**This is the author's own evidence, not independent verification.**

It covers commits `203f485` to `45b7976` on `security/f02-tenant-isolation`. Those commits are local and have
not been pushed, so GitHub Actions has not run on them.

| File                             | What it shows                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| [test-runs.md](test-runs.md)     | Every local check and its result, including what was not run                                |
| [mutations.txt](mutations.txt)   | 10 controls weakened one at a time, each detected by a named test                           |
| [mutations.py](mutations.py)     | The harness that produced them. It restores each file byte for byte and uses no Git command |
| [preflight.json](preflight.json) | Legacy-queue cutover preflight against the isolated broker                                  |

## Slice B increment B1 (added later on 22 December 2026)

The commits above were pushed later that day (C1), and CI run `50938153006` passed. The slice B files below
cover the local commits that follow them, which are not pushed. These too are the author's own evidence.

| File                                                         | What it shows                                                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| [slice-b-mutations.txt](slice-b-mutations.txt)               | 11 controls weakened one at a time: 10 detected first, 1 survived, a test was added, and it is now detected     |
| [slice-b-mutations.py](slice-b-mutations.py)                 | The harness. It restores each file byte for byte                                                                |
| [slice-b-integration-full.txt](slice-b-integration-full.txt) | Full local integration run: 307 passed, 30 skipped (broker-restart and VK-4 suites, which need their own setup) |

Also run locally with slice B: format, lint, typecheck and build clean; unit 426 of 426; smoke 21 of 21;
`promtool check rules` and `promtool test rules` on `atlas-custody`; `amtool check-config` and three route tests.
