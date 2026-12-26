# Identity Service (`identity-service`)

> **Stage 1A status:** implemented — users, roles (system and custom), permissions and issuer
> memberships; escalation guards. This is the tenant-facing half (ADR-042):
> [identity-platform-service](../identity-platform-service/README.md) holds the platform database login and does
> principal resolution, platform administration, Keycloak provisioning and sign-in ingestion. Routes: `packages/contracts/src/http/v1/identity.ts`.

## Responsibilities

- Portal identities, roles and granular permissions (schema `identity`).
- Integration with an external OpenID Connect provider (Keycloak locally).
- Source of the permission set used for permission-driven portal navigation.

- Accepts issuer invitations (ADR-043). identity-platform-service processes them in the background.

## Does not own

Cardholder authentication, which is the challenge-engine domain.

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
pnpm --filter @atlas/identity-service dev     # watch mode, reads ../../.env
pnpm --filter @atlas/identity-service build && pnpm --filter @atlas/identity-service start
```
