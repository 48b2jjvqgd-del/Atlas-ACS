-- Owner: issuer-service
-- F-02 tenant isolation (gap G-1): row-level security on the transactional outbox.
--
-- Mechanism: option O-A in docs/security/LIFECYCLE_BLOCKER_REGISTER.md (workstream F02-TI). The
-- mechanism is D-9 (ADR-042, proposed; owner ratification outstanding).
--
-- Before this migration issuer.outbox had no row-level security: any statement run with the
-- issuer-service credentials, in any tenant context or none, could read, change or delete every
-- tenant's (and the platform's) pending, retrying, set-aside and retained audit events.
--
-- Ownership of a row is the tenant named in its envelope (envelope.tenantid). tenant_id is a
-- generated column derived from the envelope, so it cannot diverge from the event it describes;
-- an envelope whose tenantid is not a UUID cannot be inserted at all. A row without a tenant is a
-- platform row.
--
--   INSERT   a tenant context may append rows of its own declared tenants only; platform rows
--            (no tenant) and rows of other tenants need platform-wide scope.
--   SELECT   no request path reads the outbox, so reads need platform-wide scope: a tenant
--   UPDATE   context cannot see, change or delete any row, its own included. The relay, its
--   DELETE   retention clean-up and its pending()/setAside() counts declare platform-wide scope
--            explicitly (packages/service-kit/src/data/outbox.ts).
--
-- With no context nothing is visible and nothing can be appended (fail closed). The table owner
-- (atlas_migrator) is not subject to these policies; no running service uses that role.

-- Up Migration
ALTER TABLE issuer.outbox
  ADD COLUMN tenant_id uuid GENERATED ALWAYS AS ((envelope ->> 'tenantid')::uuid) STORED;
COMMENT ON COLUMN issuer.outbox.tenant_id IS
  'Owning tenant, derived from envelope.tenantid (never written directly). NULL for platform rows.';

ALTER TABLE issuer.outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbox_append ON issuer.outbox FOR INSERT
  WITH CHECK (
    (SELECT issuer.tenant_context_all())
    OR (tenant_id IS NOT NULL AND tenant_id = ANY ((SELECT issuer.tenant_context_ids())::uuid[]))
  );
CREATE POLICY outbox_platform_read ON issuer.outbox FOR SELECT
  USING ((SELECT issuer.tenant_context_all()));
CREATE POLICY outbox_platform_update ON issuer.outbox FOR UPDATE
  USING ((SELECT issuer.tenant_context_all()))
  WITH CHECK ((SELECT issuer.tenant_context_all()));
CREATE POLICY outbox_platform_delete ON issuer.outbox FOR DELETE
  USING ((SELECT issuer.tenant_context_all()));

COMMENT ON TABLE issuer.outbox IS
  'Transactional outbox. Rows are relayed to RabbitMQ and then marked published. Row-level security: tenant contexts append their own rows only; everything else needs platform-wide scope.';

-- Down Migration
COMMENT ON TABLE issuer.outbox IS 'Transactional outbox. Rows are relayed to RabbitMQ and then marked published.';
DROP POLICY outbox_platform_delete ON issuer.outbox;
DROP POLICY outbox_platform_update ON issuer.outbox;
DROP POLICY outbox_platform_read ON issuer.outbox;
DROP POLICY outbox_append ON issuer.outbox;
ALTER TABLE issuer.outbox DISABLE ROW LEVEL SECURITY;
ALTER TABLE issuer.outbox DROP COLUMN tenant_id;
