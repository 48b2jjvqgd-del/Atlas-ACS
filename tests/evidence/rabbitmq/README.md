# RabbitMQ 4.4.1 digest evidence (ROADMAP F02-S0)

The analysis and the recommendation are in
[F02_S0_RABBITMQ_DIGEST.md](../../../docs/security/F02_S0_RABBITMQ_DIGEST.md). The owner approved
the pin (D-12, 13 December 2026); it was re-resolved unchanged on 2026-12-13T23:25:47Z and applied in
`compose.yaml` (section 7 of that document).

`4.4.1-management-alpine/` holds the exact bytes the registry served on 2026-12-13T22:36Z for
`docker.io/library/rabbitmq:4.4.1-management-alpine`:

- the OCI image index;
- the linux/amd64 and linux/arm64/v8 image manifests;
- the config blobs for those two platforms.

The files use a `.raw` extension so that formatters never rewrite them: a digest is the SHA-256 of
the exact bytes, and reformatting would change them. `SHA256SUMS` lists their hashes, and each hash
equals the digest of the object it holds.

**Category:** repeatable, not automated.

## Offline check of the stored bytes

```sh
cd tests/evidence/rabbitmq/4.4.1-management-alpine && sha256sum -c SHA256SUMS
# The index must name the platform manifests:
grep -o 'sha256:97c0cbb2[0-9a-f]*\|sha256:f5bcba42[0-9a-f]*' index.oci.json.raw
```

## Online re-resolution (before owner approval, and in every AM-17 run)

```sh
TOKEN=$(curl -fsS "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/rabbitmq:pull" | jq -r .token)
curl -fsS -D - -o /tmp/idx.json -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json' \
  https://registry-1.docker.io/v2/library/rabbitmq/manifests/4.4.1-management-alpine | grep -i docker-content-digest
sha256sum /tmp/idx.json   # must equal the header and e9c134e8…
docker buildx imagetools inspect rabbitmq:4.4.1-management-alpine | head -3
```

If the tag no longer resolves to
`sha256:e9c134e8b52728c318298028ece105cee663df795de370155869843fcdd04a1a`, the tag has been rebuilt.
Record the new digest and present both to the owner; do not change the pin silently.
