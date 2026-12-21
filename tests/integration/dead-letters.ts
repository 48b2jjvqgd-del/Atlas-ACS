import {
  replayHeaders,
  sendToQueueConfirmed,
  subscriptionTopology,
  type RabbitMqConnector,
  type SubscriptionRef,
} from '@atlas/service-kit';

/**
 * Returns dead letters of a test subscription to its main queue, with the headers custody-service
 * gives them, as the broker administrator. The product has no such path: only custody-service
 * replays, and dead-letter-custody.test.ts covers it.
 */
export async function replayAsAdministrator(
  connector: RabbitMqConnector,
  ref: SubscriptionRef,
  options: { messageIds?: readonly string[] } = {},
): Promise<{ replayed: number; skipped: number }> {
  const topology = subscriptionTopology(ref.service, ref.name, ref.retries);
  const channel = await connector.createConfirmChannel();
  let replayed = 0;
  let skipped = 0;
  try {
    // Skipped messages stay unacknowledged on this channel, so each message is seen once.
    for (;;) {
      const message = await channel.get(topology.deadLetterQueue, { noAck: false });
      if (!message) break;
      if (
        options.messageIds &&
        !options.messageIds.includes(String(message.properties.messageId))
      ) {
        skipped += 1; // returned to the queue when the channel closes
        continue;
      }
      await sendToQueueConfirmed(channel, topology.queue, message.content, {
        ...message.properties,
        headers: replayHeaders(message.properties.headers ?? {}),
      });
      channel.ack(message);
      replayed += 1;
    }
  } finally {
    await channel.close().catch(() => undefined);
  }
  return { replayed, skipped };
}
