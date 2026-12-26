# Weakening tests for the AM-04 canonical-form test, 25 December 2026. Same mechanics as
# ../2026-12-22/slice-b-mutations.py: weaken one control, run the suite, restore the file byte for byte.
# Usage (repository root, isolated stack running): python3 tests/evidence/f02/2026-12-25/am04-mutations.py
import os, subprocess, sys
os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', '..'))
M = 'database/migrations/ops/20261222090000_custody-two-person-approval.sql'
C = 'packages/contracts/src/http/v1/dead-letters.ts'
T = 'tests/integration/dead-letter-approval.test.ts'
muts = [
    ('database canonical form no longer escapes the backslash', M,
     "RETURN '\"' || replace(replace(p_value, '\\', '\\\\'), '\"', '\\\"') || '\"';",
     "RETURN '\"' || replace(p_value, '\"', '\\\"') || '\"';"),
    ('contract no longer refuses control characters in a reason', C,
     ".regex(/^\\P{Cc}*$/u, 'The reason must not contain control characters');",
     ";"),
]
for name, f, a, b in muts:
    orig = open(f, 'rb').read(); s = orig.decode()
    assert s.count(a) == 1, (name, s.count(a))
    open(f, 'w').write(s.replace(a, b, 1))
    try:
        r = subprocess.run(['pnpm', '-s', 'exec', 'vitest', 'run', '--project', 'integration', T], capture_output=True, text=True, timeout=900)
    finally:
        open(f, 'wb').write(orig)
    assert open(f, 'rb').read() == orig
    fails = [l.strip() for l in r.stdout.splitlines() if l.strip().startswith('×')]
    print(f"{'DETECTED' if r.returncode else 'SURVIVED'}: {name} ({len(fails)} failing)")
    for x in fails[:4]: print('   ', x[:150])
    sys.stdout.flush()
