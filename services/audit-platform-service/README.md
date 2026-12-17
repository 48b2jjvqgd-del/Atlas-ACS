# Audit Platform Service (`audit-platform-service`)

The privileged half of [audit-service](../audit-service/README.md), and the only process that holds its platform
database login (D-9, ADR-042). It is the only process that can write the audit trail.

## Responsibilities

- Consumes `atlas.platform.activity-recorded.v1` (retry, dead-letter, idempotent) and appends each event to its
  issuer's hash chain or the platform chain.
- Publishes the refusals audit-service leaves in `audit.outbox`.
- Answers platform-wide audit queries and verifies the platform chain. Only api-gateway may call it.

Do not add routes that take an issuer to this service. They belong to audit-service, whose database login
cannot see across issuers.

## Infrastructure dependencies

`postgres` (platform login only, schema `audit`) and `rabbitmq`. It owns no schema: the tables and migrations belong to audit-service, whose repository code it uses. See
[docs/DEVELOPMENT.md](../../docs/DEVELOPMENT.md).

## Running

```bash
pnpm --filter @atlas/audit-platform-service dev     # watch mode, reads ../../.env
pnpm --filter @atlas/audit-platform-service build && pnpm --filter @atlas/audit-platform-service start
```
