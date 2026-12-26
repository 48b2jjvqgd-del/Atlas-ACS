/**
 * Queue-topology tooling (ADR-038; procedure in docs/architecture/MESSAGING.md).
 *
 * Usage (RABBITMQ_URL from the environment or the repository .env):
 *   pnpm --filter @atlas/service-kit messaging-topology status   [subscription]
 *   pnpm --filter @atlas/service-kit messaging-topology preflight [subscription] [--require-retired]
 *   pnpm --filter @atlas/service-kit messaging-topology retire   [subscription]
 *   pnpm --filter @atlas/service-kit messaging-topology rollback [subscription] [--wait-ms <n>]
 *
 * RABBITMQ_URL must be a broker administrator: no service's own broker user can do any of this.
 * Dead letters are not replayed here but through custody-service (ADR-039).
 *
 * preflight is read-only: it prints JSON evidence (no credentials) and exits 1 unless every version-1
 * main and delay queue is empty and unconsumed, so that consumers that no longer drain version 1 may
 * be deployed (ADR-039 slice A; procedure in docs/security/F02_LEGACY_DLQ_CUTOVER.md). With
 * --require-retired it also requires that no version-1 queue exists any more.
 *
 * [subscription] defaults to every production subscription. Every
 * command is safe to repeat. Exit code 1 means "refused or not finished: read the output".
 */
import { createLogger } from '@atlas/observability';
import { createRabbitMqConnector } from '../connectors/rabbitmq.js';
import {
  cutoverReadiness,
  inspectTopology,
  productionSubscriptions,
  retireLegacyQueues,
  rollBackToLegacy,
} from '../messaging-migration.js';

const COMMANDS = ['status', 'preflight', 'retire', 'rollback'];

const [command = 'status', ...rest] = process.argv.slice(2);
const options = new Map<string, string[]>();
const positional: string[] = [];
for (let i = 0; i < rest.length; i += 1) {
  const arg = rest[i]!;
  if (arg.startsWith('--')) {
    options.set(arg, [...(options.get(arg) ?? []), rest[i + 1] ?? '']);
    i += 1;
  } else positional.push(arg);
}
const option = (name: string) => options.get(name)?.[0];
const waitMs = Number(option('--wait-ms') ?? 2 * 60_000 + 10_000);
const targets = positional.length
  ? productionSubscriptions.filter((s) => positional.includes(`${s.service}.${s.name}`))
  : productionSubscriptions;

const url = process.env.RABBITMQ_URL;
if (!url) {
  console.error('RABBITMQ_URL is not set');
  process.exit(2);
}
if (targets.length === 0 || !COMMANDS.includes(command)) {
  const names = productionSubscriptions.map((s) => `${s.service}.${s.name}`).join('|');
  console.error(`usage: messaging-topology ${COMMANDS.join('|')} [${names}]`);
  process.exit(2);
}

const connector = createRabbitMqConnector({
  url,
  connectionName: 'messaging-topology-cli',
  logger: createLogger({ service: 'cli', version: '0', environment: 'cli', level: 'silent' }),
});
let failed = false;
try {
  for (const target of targets) {
    const label = `${target.service}.${target.name}`;
    if (command === 'preflight') {
      const states = await inspectTopology(connector, target);
      const readiness = cutoverReadiness(states);
      const requireRetired = options.has('--require-retired');
      failed ||= !readiness.consumersMaySwitch || (requireRetired && !readiness.legacyRetired);
      console.log(
        JSON.stringify(
          {
            subscription: label,
            checkedAt: new Date().toISOString(),
            broker: `${new URL(url).hostname}${new URL(url).pathname}`,
            ...readiness,
            queues: states.map(({ queue, version, role, exists, messages, consumers }) => ({
              queue,
              version,
              role,
              exists,
              messages,
              consumers,
            })),
          },
          null,
          2,
        ),
      );
      continue;
    }
    if (command === 'retire') {
      const result = await retireLegacyQueues(connector, target);
      failed ||= Boolean(result.refused);
      console.log(label, result.refused ? `REFUSED (${result.refused})` : 'retired', {
        retired: result.retired,
        deadLettersMoved: result.deadLettersMoved,
      });
    } else if (command === 'rollback') {
      const result = await rollBackToLegacy(connector, { ...target, waitMs });
      failed ||= Boolean(result.refused) || result.remaining.length > 0;
      console.log(
        label,
        result.refused
          ? `REFUSED (${result.refused})`
          : `moved ${result.moved}; ${
              result.remaining.length
                ? `still waiting: ${result.remaining.join(', ')} (run again)`
                : 'version-2 queues empty'
            }`,
      );
    }
    console.table(await inspectTopology(connector, target));
  }
} finally {
  await connector.close();
}
process.exit(failed ? 1 : 0);
