# Weakening tests, 22 December 2026. Each mutation is applied in memory, the named test run, and the file
# restored byte for byte. VK-4 mutations need ATLAS_DEFECT_VALKEY_URL (a disposable Valkey).
# Usage: python3 tests/evidence/f02/2026-12-22/mutations.py [name filter ...]
import subprocess, sys, os
os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', '..'))  # repository root
H='database/migrations/ops/20261221090000_custody-replay-hardening.sql'
R='database/src/roles.ts'
C='tests/integration/dead-letter-custody.test.ts'
V='services/api-gateway/src/service.ts'
G='tests/integration/gateway-session-revocation.test.ts'
muts=[
 ('approval-mode check removed',H,"  IF NOT EXISTS (SELECT 1 FROM ops.allowed_approval_mode m WHERE m.mode = 'single-person') THEN","  IF false THEN",C,'integration',{}),
 ('lineage count removed',H,"                   AND r.published IS DISTINCT FROM false) < 3)","                   AND r.published IS DISTINCT FROM false) < 999)",C,'integration',{}),
 ('reason control-char check removed (DB)',H,"     OR p_reason ~ '[[:cntrl:]]' THEN","     THEN",C,'integration',{}),
 ('definer ownership not applied',R,"  if (await applyOpsDefinerOwnership(client)) {","  if (false && (await applyOpsDefinerOwnership(client))) {",C,'integration',{}),
 ('definer granted a table outside ops',R,"  await client.query(`GRANT USAGE ON SCHEMA ops TO ${definer}`);","  await client.query(`GRANT USAGE ON SCHEMA ops TO ${definer}`);\n  await client.query(`GRANT USAGE ON SCHEMA issuer TO ${definer}`);\n  await client.query(`GRANT SELECT ON issuer.tenant TO ${definer}`);",C,'integration',{}),
 ('VK-4 overflow guard disabled',V,"      Date.now() < overflow.until && record.authenticatedAt <= overflow.cutoff;","      false && record.authenticatedAt <= overflow.cutoff;",G,'integration',{'needs_valkey':True}),
 ('VK-4 pending revocation not checked on load',V,"      if (pendingRevocations.has(id)) {\n        // Signed out","      if (false) {\n        // Signed out",G,'integration',{'needs_valkey':True}),
 ('cursor lock without SKIP LOCKED','services/identity-service/src/repository.ts',"WHERE id = 1 FOR UPDATE SKIP LOCKED'","WHERE id = 1 FOR UPDATE'",'tests/integration/idp-event-cursor.test.ts','integration',{}),
 ('cursor may move backwards','services/identity-service/src/repository.ts',"SET last_event_time = greatest(identity.idp_event_cursor.last_event_time, EXCLUDED.last_event_time)`","SET last_event_time = EXCLUDED.last_event_time`",'tests/integration/idp-event-cursor.test.ts','integration',{}),
 ('one page only (pre-fix behaviour)','services/identity-platform-service/src/identity-provider.ts',"for (let page = 0; page < LOGIN_ERROR_MAX_PAGES; page += 1) {","for (let page = 0; page < 1; page += 1) {",'services/identity-platform-service/src/identity-provider.test.ts','unit',{}),
]
only=sys.argv[1:] 
for name,f,a,b,test,proj,opt in muts:
    if only and not any(o in name for o in only): continue
    orig=open(f,'rb').read(); s=orig.decode()
    assert s.count(a)==1,(name,s.count(a))
    open(f,'w').write(s.replace(a,b,1))
    try:
        env={**os.environ,'CI':'true'}
        r=subprocess.run(['pnpm','-s','exec','vitest','run','--project',proj,test],capture_output=True,text=True,env=env,timeout=900)
    finally:
        open(f,'wb').write(orig)
    assert open(f,'rb').read()==orig
    fails=[l.strip() for l in r.stdout.splitlines() if l.strip().startswith('×')]
    skipped='skipped' in r.stdout and 'passed' not in r.stdout
    print(f"{'DETECTED' if r.returncode else 'SURVIVED'}: {name} ({len(fails)} failing)"); [print('   ',x[:140]) for x in fails[:4]]
    sys.stdout.flush()
