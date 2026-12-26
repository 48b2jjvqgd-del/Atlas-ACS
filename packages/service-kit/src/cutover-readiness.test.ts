import { describe, expect, it } from 'vitest';
import { cutoverReadiness, type QueueState } from './messaging-migration.js';

const q = (
  queue: string,
  version: 1 | 2,
  role: QueueState['role'],
  messages = 0,
  consumers = 0,
  exists = true,
): QueueState => ({ queue, version, role, exists, messages, consumers });

const current = [
  q('s.v2', 2, 'main', 5, 1),
  q('s.v2.retry.1', 2, 'retry', 2),
  q('s.v2.dlq', 2, 'dead-letter', 1, 1),
];

describe('legacy cutover readiness (ADR-039 slice A, deviation 4)', () => {
  it('lets consumers switch only when no version-1 main or delay queue holds or serves messages', () => {
    expect(
      cutoverReadiness([...current, q('s', 1, 'main', 0), q('s.retry.1', 1, 'retry', 0)]),
    ).toEqual({
      consumersMaySwitch: true,
      legacyRetired: false,
      legacyDeadLetters: 0,
      blockers: [],
    });
    const busy = cutoverReadiness([
      ...current,
      q('s', 1, 'main', 3),
      q('s.retry.2', 1, 'retry', 1),
    ]);
    expect(busy.consumersMaySwitch).toBe(false);
    expect(busy.blockers).toHaveLength(2);
    const served = cutoverReadiness([...current, q('s', 1, 'main', 0, 1)]);
    expect(served.consumersMaySwitch).toBe(false);
    expect(served.blockers[0]).toMatch(/consumer/);
  });

  it('does not let version-1 dead letters block the switch, but counts them until retired', () => {
    const readiness = cutoverReadiness([...current, q('s.dlq', 1, 'dead-letter', 7)]);
    expect(readiness).toMatchObject({
      consumersMaySwitch: true,
      legacyRetired: false,
      legacyDeadLetters: 7,
    });
  });

  it('ignores version-2 traffic and queues that do not exist', () => {
    expect(
      cutoverReadiness([
        ...current,
        q('s', 1, 'main', 0, 0, false),
        q('s.dlq', 1, 'dead-letter', 0, 0, false),
      ]),
    ).toEqual({
      consumersMaySwitch: true,
      legacyRetired: true,
      legacyDeadLetters: 0,
      blockers: [],
    });
  });
});
