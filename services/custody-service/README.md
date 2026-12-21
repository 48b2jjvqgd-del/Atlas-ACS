# Custody Service (`custody-service`)

Holds dead letters: messages a consumer could not process (ADR-039, slice A). It keeps issuers apart and lets
platform staff replay a message only for one issuer at a time, by name and with a reason.

## Responsibilities

- Takes every dead letter off its queue into `ops.dead_letter`, and acknowledges it only after the database commit.
  It is the only service whose broker user may read a dead-letter queue.
- Decides whose each one is: an issuer, the platform, or nobody when the sender is not verified, the event names two
  issuers, or it cannot be read. The last group can be listed but not replayed.
- Lists dead letters of one owner, without their content: `GET /v1/dead-letters?owner=<issuer id|platform>`
  (`platform.dead-letters.read`). Counts per owner: `GET /v1/dead-letters/summary`.
- Replays up to 50 of one owner's: `POST /v1/dead-letters/replays` with `owner`, `ids` and `reason`
  (`platform.dead-letters.replay`). Each is recorded in that owner's audit trail in the same transaction. A message
  can be replayed three times.

Both permissions are platform-only. Platform Super Admin has them; give them to others through a custom role.

## Infrastructure dependencies

`postgres` (schema `ops`, ordinary and platform login) and `rabbitmq`. Neither login has any privilege on the custody
tables: the functions in
[the migration](../../database/migrations/ops/20261217091000_dead-letter-custody.sql) are the only way in, and forced
row-level security binds those too. Do not add routes for issuer users here: this process holds a platform login.

## Running

```bash
pnpm --filter @atlas/custody-service dev     # watch mode, reads ../../.env
pnpm --filter @atlas/custody-service build && pnpm --filter @atlas/custody-service start
```

Tests: `tests/integration/dead-letter-custody.test.ts`.
