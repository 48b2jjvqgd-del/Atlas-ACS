# Issuer Platform Service (`issuer-platform-service`)

The privileged half of [issuer-service](../issuer-service/README.md), and the only process that holds its
platform database login (D-9, ADR-042). It is separate so that a compromised issuer request handler has no
platform credential to steal.

## Responsibilities

- Publishes the events in `issuer.outbox`, for every issuer.
- Completes offboardings whose grace period has ended (ADR-041): a scan for due ids, then one transaction
  per issuer in that issuer's scope.
- Answers `GET /v1/tenants` for users who hold `issuer.read` platform-wide. This is its only application
  route. Only api-gateway may call it, and the identity provider gives no other service a token for it.

Do not add issuer routes, or routes that take a request body, to this service.

## Infrastructure dependencies

`postgres` (platform login only, schema `issuer`) and `rabbitmq`. It owns no schema: the tables and
migrations belong to issuer-service, whose repository code it uses. See
[docs/DEVELOPMENT.md](../../docs/DEVELOPMENT.md).

## Running

```bash
pnpm --filter @atlas/issuer-platform-service dev     # watch mode, reads ../../.env
pnpm --filter @atlas/issuer-platform-service build && pnpm --filter @atlas/issuer-platform-service start
```
