# Weakening tests for ADR-039 slice B increment B1, 22 December 2026. Each mutation weakens one control
# in memory, runs the slice B integration suite, and restores the file byte for byte. No Git command.
# Usage (repository root, isolated stack running): python3 tests/evidence/f02/2026-12-22/slice-b-mutations.py [filter ...]
import os, subprocess, sys
os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', '..'))
M = 'database/migrations/ops/20261222090000_custody-two-person-approval.sql'
S = 'services/custody-service/src/service.ts'
T = 'tests/integration/dead-letter-approval.test.ts'
muts = [
 ('self-approval check removed (function)', M, "  IF p_decided_by = r.requested_by THEN", "  IF false THEN"),
 ('digest comparison removed', M, "  IF p_digest IS DISTINCT FROM r.digest THEN", "  IF false THEN"),
 ('freshness check removed', M, "     OR now() - p_auth_time > make_interval(secs => p.freshness_seconds) THEN", "     THEN"),
 ('second-factor check removed', M, "  IF (CASE WHEN p.require_hwk THEN NOT ('hwk' = ANY (coalesce(p_amr, '{}')))", "  IF false AND (CASE WHEN p.require_hwk THEN NOT ('hwk' = ANY (coalesce(p_amr, '{}')))"),
 ('executor participant check removed', M, "  IF p_executor IS DISTINCT FROM r.requested_by AND p_executor IS DISTINCT FROM r.approved_by THEN", "  IF false THEN"),
 ('approved-state check at execution removed', M, "  IF r.state <> 'approved' THEN", "  IF r.state NOT IN ('approved', 'pending', 'executed') THEN"),
 ('state graph: approved may go anywhere', M, "       OR (OLD.state = 'approved' AND NEW.state IN ('executed', 'cancelled', 'expired'))) THEN", "       OR (OLD.state IN ('approved', 'executed'))) THEN"),
 ('payload retention 30 -> 20 days', M, "                     AND x.replayed_at < now() - interval '30 days'", "                     AND x.replayed_at < now() - interval '20 days'"),
 ('delete guard on dead letters removed', M, "    IF OLD.state NOT IN ('replayed', 'discarded')", "    IF false AND OLD.state NOT IN ('replayed', 'discarded')"),
 ('revalidation of dead letters at replay removed', M, "  IF v_ok <> cardinality(r.dead_letter_ids) THEN\n    RAISE EXCEPTION 'at least one dead letter cannot be replayed now'", "  IF false THEN\n    RAISE EXCEPTION 'at least one dead letter cannot be replayed now'"),
 ('action permission check on request removed', S, "        if (!authorizer(request.principal!).can(needed)) {", "        if (false && !authorizer(request.principal!).can(needed)) {"),
]
only = sys.argv[1:]
for name, f, a, b in muts:
    if only and not any(o in name for o in only): continue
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
