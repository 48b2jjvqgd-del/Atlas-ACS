import { isoTimestampSchema, tenantIdSchema, uuidSchema, z } from '@atlas/schemas';

/**
 * Dead letters in custody — custody-service (ADR-039, slice A).
 *
 *   GET  /v1/dead-letters/summary     how many each issuer has        platform.dead-letters.read
 *   GET  /v1/dead-letters?owner=…     one owner's dead letters        platform.dead-letters.read
 *   POST /v1/dead-letters/replays     replay some of one owner's      platform.dead-letters.replay
 *
 * The owner is an issuer id, or `platform` for dead letters of no issuer. No endpoint covers more
 * than one owner, and none returns a message payload. Reads and replays are audited.
 */
export const deadLetterStates = ['held', 'replaying', 'replayed'] as const;
export const deadLetterStateSchema = z.enum(deadLetterStates);

/**
 * Whose a dead letter is. Only `tenant` and `platform` can be replayed:
 *  - unverified: the broker does not vouch that its sender may speak for its source;
 *  - conflicting: the event names two different issuers;
 *  - unreadable: it is not a JSON event.
 */
export const deadLetterAttributionSchema = z.enum([
  'tenant',
  'platform',
  'unverified',
  'conflicting',
  'unreadable',
]);

export const deadLetterOwnerSchema = z.union([z.literal('platform'), tenantIdSchema]);
export type DeadLetterOwner = z.infer<typeof deadLetterOwnerSchema>;

export const deadLetterQuerySchema = z.object({
  owner: deadLetterOwnerSchema,
  state: deadLetterStateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type DeadLetterQuery = z.infer<typeof deadLetterQuerySchema>;

export const deadLetterSchema = z.object({
  id: z.uuid(),
  subscription: z.string(),
  tenantId: tenantIdSchema.nullable(),
  attribution: deadLetterAttributionSchema,
  messageId: z.string().nullable(),
  eventType: z.string().nullable(),
  eventSource: z.string().nullable(),
  correlationId: z.string().nullable(),
  /** Broker user that first sent the message, as the broker vouched for it. */
  producer: z.string().nullable(),
  deathReason: z.string().nullable(),
  payloadBytes: z.number().int(),
  /** Times it had been replayed when it died. It can be replayed three times. */
  replays: z.number().int(),
  state: deadLetterStateSchema,
  heldAt: isoTimestampSchema,
  replayingSince: isoTimestampSchema.nullable(),
  replayedAt: isoTimestampSchema.nullable(),
});
export type DeadLetter = z.infer<typeof deadLetterSchema>;

export const deadLetterSummarySchema = z.object({
  tenantId: tenantIdSchema.nullable(),
  attribution: deadLetterAttributionSchema,
  state: deadLetterStateSchema,
  deadLetters: z.number().int(),
  oldestHeldAt: isoTimestampSchema,
});
export type DeadLetterSummary = z.infer<typeof deadLetterSummarySchema>;

export const replayDeadLettersRequestSchema = z.object({
  owner: deadLetterOwnerSchema,
  ids: z
    .array(uuidSchema)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length, 'Each dead letter may be named once'),
  // Copied into logs and the audit trail: no control characters (the database refuses them too).
  reason: z
    .string()
    .trim()
    .min(10)
    .max(500)
    .regex(/^\P{Cc}*$/u, 'The reason must not contain control characters'),
});
export type ReplayDeadLettersRequest = z.infer<typeof replayDeadLettersRequestSchema>;

export const replayDeadLettersResultSchema = z.object({
  requestId: z.uuid(),
  /** Back on their queue. */
  replayed: z.array(z.uuid()),
  /** Not accepted by the broker, and held again. */
  returned: z.array(z.uuid()),
  /** Outcome not recorded: may be requested again after ten minutes. */
  unknown: z.array(z.uuid()),
});
export type ReplayDeadLettersResult = z.infer<typeof replayDeadLettersResultSchema>;
