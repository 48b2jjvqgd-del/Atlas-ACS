import subprocess,sys,os
M='database/migrations/ops/20261217091000_dead-letter-custody.sql'
K='packages/service-kit/src/messaging.ts'
C='tests/integration/dead-letter-custody.test.ts'
muts=[
 ('no FORCE RLS on custody tables',M,"    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);\n","",C),
 ('owner check is a no-op',M,"  IF p_tenant_id IS NULL THEN\n    IF NOT ops.tenant_context_all() THEN","  IF false THEN\n    IF NOT ops.tenant_context_all() THEN",C),
 ('replay without audit-event check',M,"       OR v_event #>> '{data,actor,id}' IS DISTINCT FROM p_operator\n","",C),
 ('unverified sender attributed',M,"  ELSIF NOT coalesce(p_producer_verified, false) THEN","  ELSIF false THEN",C),
 ('replay limit removed',M,"AND d.replays < 3","",C),
 ('consumer skips sender check',K,"  if (options.provisioned && !producerMatchesSource(aside.producer, event.source)) {","  if (false) {",C),
 ('relay trusts stated header',K,"  const { [PRODUCER_HEADER]: _stated, ...kept } = this.message.properties.headers ?? {};","  const kept = this.message.properties.headers ?? {};",C),
 ('ingest acks before storing','services/custody-service/src/ingest.ts',"            if (stored) channel.ack(message);","            if (stored || true) channel.ack(message);",C),
 ('gateway may read DLQ','infrastructure/docker/rabbitmq/service-users.txt',"api-gateway;^$;^atlas\\.events$;^$","api-gateway;^$;^atlas\\.events$;^audit-service\\.activity-recorded\\.v2\\.dlq$",'scripts/compose-secrets.test.mjs'),
 ('custody table granted to ordinary login','database/src/roles.ts',"ops: { dead_letter: null, dead_letter_replay: null, outbox: 'INSERT' }","ops: { dead_letter: 'SELECT', dead_letter_replay: null, outbox: 'INSERT' }",C),
]
for name,f,a,b,test in muts:
    s=open(f).read(); assert a in s,(name,a); open(f,'w').write(s.replace(a,b,1))
    proj='unit' if test.startswith('scripts') else 'integration'
    r=subprocess.run(['pnpm','-s','vitest','run','--project',proj,test],capture_output=True,text=True,env={**os.environ,'CI':'true'})
    subprocess.run(['git','checkout','--',f])
    fails=[l.strip() for l in r.stdout.splitlines() if l.strip().startswith('×')]
    print(f"{'DETECTED' if r.returncode else 'SURVIVED'}: {name} ({len(fails)} failing)"); [print('   ',x[:130]) for x in fails[:4]]
    sys.stdout.flush()
