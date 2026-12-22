import { isoTimestampSchema, tenantIdSchema, uuidSchema, z } from '@atlas/schemas';

/**
 * Dead letters in custody — custody-service (ADR-039, slice A).
 *
 *   GET  /v1/dead-letters/summary     how many each issuer has        platform.dead-letters.read
 *   GET  /v1/dead-letters?owner=…     one owner's dead letters        platform.dead-letters.read
 *   POST /v1/dead-letters/replays     replay some of one owner's      platform.dead-letters.replay
 *                                     (one person; non-production deployments only)
 *
 * Slice B (two people; docs/security/F02_SLICE_B_DESIGN.md):
 *   GET  /v1/dead-letters/requests?owner=…            list requests             platform.dead-letters.read
 *   POST /v1/dead-letters/requests                    request replay / discard  …replay / …discard
 *   POST /v1/dead-letters/requests/:id/decision       approve or reject         platform.dead-letters.approve
 *   POST /v1/dead-letters/requests/:id/cancellation   cancel (requester or approver)
 *   POST /v1/dead-letters/requests/:id/execution      execute (requester or approver)
 *
 * The owner is an issuer id, or `platform` for dead letters of no issuer. No endpoint covers more
 * than one owner, and none returns a message payload. Reads and replays are audited.
 */
export const deadLetterStates = ['held', 'replaying', 'replayed', 'discarded'] as const;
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
  discardedAt: isoTimestampSchema.nullable(),
  /** The payload is gone (discarded, or 30 days after release); the metadata and digest remain. */
  payloadPurged: z.boolean(),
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

const reasonSchema = z
  .string()
  .trim()
  .min(10)
  .max(500)
  .regex(/^\P{Cc}*$/u, 'The reason must not contain control characters');

export const replayDeadLettersRequestSchema = z.object({
  owner: deadLetterOwnerSchema,
  ids: z
    .array(uuidSchema)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length, 'Each dead letter may be named once'),
  // Copied into logs and the audit trail: no control characters (the database refuses them too).
  reason: reasonSchema,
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

// ---------------------------------------------------------------------------------------- slice B
export const privilegedActionSchema = z.enum(['replay', 'discard']);
export type PrivilegedAction = z.infer<typeof privilegedActionSchema>;
export const privilegedRequestStateSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'cancelled',
  'expired',
  'executed',
]);

export const createPrivilegedRequestSchema = z.object({
  action: privilegedActionSchema,
  owner: deadLetterOwnerSchema,
  ids: z
    .array(uuidSchema)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids).size === ids.length, 'Each dead letter may be named once'),
  reason: reasonSchema,
});
export type CreatePrivilegedRequest = z.infer<typeof createPrivilegedRequestSchema>;

export const privilegedRequestQuerySchema = z.object({
  owner: deadLetterOwnerSchema,
  state: privilegedRequestStateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type PrivilegedRequestQuery = z.infer<typeof privilegedRequestQuerySchema>;

/** SHA-256 of the canonical text, in hex: what the approver reviewed. */
export const requestDigestSchema = z.string().regex(/^[0-9a-f]{64}$/, 'A SHA-256 digest in hex');

export const decidePrivilegedRequestSchema = z
  .object({
    owner: deadLetterOwnerSchema,
    decision: z.enum(['approve', 'reject']),
    digest: requestDigestSchema,
    reason: reasonSchema.optional(),
  })
  .refine((body) => body.decision === 'approve' || body.reason !== undefined, {
    message: 'A rejection needs a reason',
    path: ['reason'],
  });
export type DecidePrivilegedRequest = z.infer<typeof decidePrivilegedRequestSchema>;

export const privilegedRequestOwnerSchema = z.object({ owner: deadLetterOwnerSchema });
export type PrivilegedRequestOwner = z.infer<typeof privilegedRequestOwnerSchema>;

export const privilegedRequestSchema = z.object({
  id: z.uuid(),
  action: privilegedActionSchema,
  tenantId: tenantIdSchema.nullable(),
  ids: z.array(z.uuid()),
  reason: z.string(),
  requestedBy: z.string(),
  /** RFC 8785 text of what the request does; `digest` is its SHA-256. */
  canonical: z.string(),
  digest: requestDigestSchema,
  requestedAt: isoTimestampSchema,
  expiresAt: isoTimestampSchema,
  state: privilegedRequestStateSchema,
  approvedBy: z.string().nullable(),
  approvedAt: isoTimestampSchema.nullable(),
  executeBefore: isoTimestampSchema.nullable(),
  closedAt: isoTimestampSchema.nullable(),
  closedBy: z.string().nullable(),
});
export type PrivilegedRequest = z.infer<typeof privilegedRequestSchema>;

export const discardResultSchema = z.object({
  requestId: z.uuid(),
  discarded: z.array(z.uuid()),
});
export type DiscardResult = z.infer<typeof discardResultSchema>;
