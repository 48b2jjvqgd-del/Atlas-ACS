# Identity Platform Service (`identity-platform-service`)

The privileged half of [identity-service](../identity-service/README.md), and the only process that holds its platform
database login (D-9, ADR-042). It is separate so that a compromised issuer request handler has no platform credential to steal, and no way to
administer accounts at the identity provider.

## Responsibilities

- Resolves principals for every service, and records sign-ins for the gateway.
- Administers platform users, custom roles and account status. Issuer administrators also reach account status,
  because authorising it needs the account's memberships in every issuer.
- Prepares accounts for accepted issuer invitations (ADR-043). `INVITATION_INTERVAL_MS` (default 1000) sets how
  often. A failure is logged with the invitation's id, never shown to the issuer.
- Records failed sign-ins from the identity provider, and publishes the events in `identity.outbox`.

Every service needs it to check a user: while it is down, no user request succeeds anywhere.

Do not add routes that take an issuer to this service. They belong to identity-service, whose database login
cannot see across issuers.

## Infrastructure dependencies

`postgres` (platform login only, schema `identity`), `rabbitmq`, and the identity provider's administration API. It owns no schema: the tables and migrations belong to identity-service, whose repository code it uses. See
[docs/DEVELOPMENT.md](../../docs/DEVELOPMENT.md).

## Running

```bash
pnpm --filter @atlas/identity-platform-service dev     # watch mode, reads ../../.env
pnpm --filter @atlas/identity-platform-service build && pnpm --filter @atlas/identity-platform-service start
```
