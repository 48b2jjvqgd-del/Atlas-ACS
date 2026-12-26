-- Owner: identity-service
-- F-02 tenant isolation (gap G-1): row-level security on the transactional outbox.
--
-- Mechanism: option O-A in docs/security/LIFECYCLE_BLOCKER_REGISTER.md (workstream F02-TI). The
-- mechanism is D-9 (ADR-042, proposed; owner ratification outstanding).
--
-- Identical to issuer/20261214090000_outbox-tenant-isolation.sql. Platform rows matter more here:
-- role changes, platform user changes, IdP sign-in failures and catalogue synchronisation carry no
-- tenant and concern users who may belong to several issuers, so they are visible only with
-- platform-wide scope.
--
--   INSERT   a tenant context may append rows of its own declared tenants only.
--   SELECT, UPDATE, DELETE   platform-wide scope only (the relay, clean-up and counts).
--
-- The migrator's catalogue synchronisation (database/src/catalogue.ts) writes platform rows as the
-- table owner, which these policies do not apply to.

-- Up Migration
ALTER TABLE identity.outbox
  ADD COLUMN tenant_id uuid GENERATED ALWAYS AS ((envelope ->> 'tenantid')::uuid) STORED;
COMMENT ON COLUMN identity.outbox.tenant_id IS
  'Owning tenant, derived from envelope.tenantid (never written directly). NULL for platform rows.';

ALTER TABLE identity.outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbox_append ON identity.outbox FOR INSERT
  WITH CHECK (
    (SELECT identity.tenant_context_all())
    OR (tenant_id IS NOT NULL AND tenant_id = ANY ((SELECT identity.tenant_context_ids())::uuid[]))
  );
CREATE POLICY outbox_platform_read ON identity.outbox FOR SELECT
  USING ((SELECT identity.tenant_context_all()));
CREATE POLICY outbox_platform_update ON identity.outbox FOR UPDATE
  USING ((SELECT identity.tenant_context_all()))
  WITH CHECK ((SELECT identity.tenant_context_all()));
CREATE POLICY outbox_platform_delete ON identity.outbox FOR DELETE
  USING ((SELECT identity.tenant_context_all()));

COMMENT ON TABLE identity.outbox IS
  'Transactional outbox. Row-level security: tenant contexts append their own rows only; everything else needs platform-wide scope.';

-- Down Migration
COMMENT ON TABLE identity.outbox IS NULL;
DROP POLICY outbox_platform_delete ON identity.outbox;
DROP POLICY outbox_platform_update ON identity.outbox;
DROP POLICY outbox_platform_read ON identity.outbox;
DROP POLICY outbox_append ON identity.outbox;
ALTER TABLE identity.outbox DISABLE ROW LEVEL SECURITY;
ALTER TABLE identity.outbox DROP COLUMN tenant_id;
