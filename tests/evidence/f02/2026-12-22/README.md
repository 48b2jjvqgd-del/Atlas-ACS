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
