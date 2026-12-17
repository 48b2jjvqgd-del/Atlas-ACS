# Audit Service (`audit-service`)

> **Stage 1A status:** implemented — serves each issuer's own trail and the verification of its hash
> chain, read-only. [audit-platform-service](../audit-platform-service/README.md) writes the trail and answers
> platform-wide queries (ADR-042). Routes: `packages/contracts/src/http/v1/audit.ts`.

## Responsibilities

- Append-only, tamper-evident audit trail (schema `audit`).
- Records its own refused requests through `audit.outbox`, like every other producer.

## Does not own

The audited data itself — it records who changed what, when and why.

## Infrastructure dependencies

`postgres`, on its ordinary login only: it refuses to start with `PLATFORM_DATABASE_URL`. Connection URLs are required configuration when declared; see [docs/DEVELOPMENT.md](../../docs/DEVELOPMENT.md).

## Endpoints

| Path                | Purpose                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `GET /health/live`  | Liveness: the process is running.                                          |
| `GET /health/ready` | Readiness: dependencies reachable; `503` while not ready or shutting down. |
| `GET /info`         | Service metadata (name, version, environment, API versions, build).        |
| `GET /metrics`      | Prometheus metrics.                                                        |

## Running

```bash
pnpm --filter @atlas/audit-service dev     # watch mode, reads ../../.env
pnpm --filter @atlas/audit-service build && pnpm --filter @atlas/audit-service start
```
