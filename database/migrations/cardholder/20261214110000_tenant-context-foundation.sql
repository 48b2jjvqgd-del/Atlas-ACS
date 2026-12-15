-- Owner: cardholder-service
-- F-02 / G-6: tenant-context foundation for the cardholder schema, created before its first table.
--
-- The same context store, accessors and platform-scope capability as issuer, identity and audit
-- (their *_tenant-context-hardening.sql and *_platform-scope-capability.sql migrations), so a
-- future table here is isolated with the same pattern. The schema has no tables yet; this
-- migration creates none beyond the context store and the privileged-access records.
--
-- The reason catalogue is empty: platform-wide scope cannot be declared in this schema until a
-- reviewed migration adds a reason. A new tenant-owned table must enable row-level security with
-- policies on tenant_context_all()/tenant_context_ids() and be classified in the isolation
-- catalogue (tests/integration/database-tenant-isolation.test.ts), or CI fails. See
-- docs/security/TENANT_ISOLATION_GUIDE.md.
--
-- Design (D-9, docs/decisions/DECISIONS.md ADR-042):
--   * begin_tenant_context() declares tenant scope only. Asking it for platform-wide scope fails.
--   * begin_platform_context(reason, correlation id, actor, tenant) declares platform-wide scope.
--     Only the owning service's separate platform login may execute it (granted by
--     database/src/roles.ts, never by a migration); the ordinary service login may not. A custom
--     setting, SET ROLE or an injected expression in a tenant transaction cannot reach it: the
--     context is in a table no service role can touch, the tenant login is a member of no role,
--     and session_user cannot be changed without superuser.
--   * The reason must be in platform_access_reason, which only a migration changes.
--   * Each committed declaration is recorded in platform_access_log (routine reasons as hourly
--     aggregates per login, backend and reason), which no service role can read or change. Every
--     declaration, including one whose transaction rolls back, is also written to the server log.
--   * The context stays bound to the transaction id (xid8) and the backend: it ends with COMMIT
--     or ROLLBACK and is never visible to a later transaction on a pooled connection.

-- Up Migration
CREATE UNLOGGED TABLE cardholder.tenant_context (
  backend_pid  integer PRIMARY KEY,
  xact_id      xid8    NOT NULL,
  scope        text    NOT NULL,
  tenant_ids   uuid[]  NOT NULL,
  CONSTRAINT tenant_context_scope_valid CHECK (scope IN ('all', 'tenant')),
  CONSTRAINT tenant_context_all_has_no_list CHECK (scope = 'tenant' OR cardinality(tenant_ids) = 0)
);
COMMENT ON TABLE cardholder.tenant_context IS
  'Row-level-security context per backend and transaction. Written only by begin_tenant_context() and begin_platform_context(); no service role may read or write it.';

CREATE FUNCTION cardholder.tenant_context_all() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((SELECT c.scope = 'all' FROM cardholder.tenant_context c
                      WHERE c.backend_pid = pg_backend_pid()
                        AND c.xact_id = pg_current_xact_id_if_assigned()), false);
  $$;

CREATE FUNCTION cardholder.tenant_context_ids() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT coalesce((SELECT c.tenant_ids FROM cardholder.tenant_context c
                      WHERE c.backend_pid = pg_backend_pid()
                        AND c.xact_id = pg_current_xact_id_if_assigned()
                        AND c.scope = 'tenant'), '{}'::uuid[]);
  $$;

REVOKE ALL ON FUNCTION cardholder.tenant_context_all() FROM PUBLIC;
REVOKE ALL ON FUNCTION cardholder.tenant_context_ids() FROM PUBLIC;

-- Default privileges may already have granted the service role DML on the new table; revoke every
-- grant except the owner's without naming roles (migrations never mention roles).
DO $$
DECLARE grantee text;
BEGIN
  REVOKE ALL ON cardholder.tenant_context FROM PUBLIC;
  FOR grantee IN
    SELECT DISTINCT a.grantee::regrole::text
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'cardholder.tenant_context'::regclass AND a.grantee <> c.relowner AND a.grantee <> 0
  LOOP
    EXECUTE format('REVOKE ALL ON cardholder.tenant_context FROM %s', grantee);
  END LOOP;
END $$;

CREATE FUNCTION cardholder.begin_tenant_context(p_scope text, p_tenant_ids uuid[]) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_xact xid8 := pg_current_xact_id();
BEGIN
  IF p_scope = 'all' THEN
    RAISE EXCEPTION 'platform-wide scope is declared only through begin_platform_context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_scope IS NULL OR p_scope <> 'tenant' THEN
    RAISE EXCEPTION 'tenant context scope must be tenant' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_tenant_ids IS NULL OR array_position(p_tenant_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'tenant context needs a tenant list without nulls' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM cardholder.tenant_context
              WHERE backend_pid = pg_backend_pid() AND xact_id = v_xact) THEN
    RAISE EXCEPTION 'tenant context is already set for this transaction and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO cardholder.tenant_context (backend_pid, xact_id, scope, tenant_ids)
  VALUES (pg_backend_pid(), v_xact, 'tenant', p_tenant_ids)
  ON CONFLICT (backend_pid) DO UPDATE
    SET xact_id = EXCLUDED.xact_id, scope = EXCLUDED.scope, tenant_ids = EXCLUDED.tenant_ids;
END;
$$;
COMMENT ON FUNCTION cardholder.begin_tenant_context(text, uuid[]) IS
  'Sets the tenant RLS context for the current transaction. Callable once per transaction. Refuses platform-wide scope (D-9).';
REVOKE ALL ON FUNCTION cardholder.begin_tenant_context(text, uuid[]) FROM PUBLIC;

CREATE TABLE cardholder.platform_access_reason (
  reason       text    PRIMARY KEY,
  routine      boolean NOT NULL,
  description  text    NOT NULL,
  CONSTRAINT platform_access_reason_form
    CHECK (reason ~ '^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$' AND length(reason) <= 64),
  CONSTRAINT platform_access_reason_described CHECK (length(description) BETWEEN 20 AND 500)
);
COMMENT ON TABLE cardholder.platform_access_reason IS
  'Catalogue of the reasons for which platform-wide scope may be declared in this schema (D-9). Changed only by migration. Routine reasons are logged as hourly aggregates.';
-- No reason yet: platform-wide scope cannot be declared in this schema until a reviewed
-- migration adds one (and docs/security/SECURITY_MODEL.md lists it).

CREATE TABLE cardholder.platform_access_log (
  id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  first_at          timestamptz NOT NULL,
  last_at           timestamptz NOT NULL,
  bucket            timestamp,
  database_role     text        NOT NULL,
  application_name  text        NOT NULL,
  backend_pid       integer     NOT NULL,
  transaction_id    xid8        NOT NULL,
  reason            text        NOT NULL REFERENCES cardholder.platform_access_reason (reason),
  correlation_id    text        NOT NULL,
  actor             text,
  tenant_id         uuid,
  declarations      bigint      NOT NULL DEFAULT 1,
  CONSTRAINT platform_access_log_count CHECK (declarations > 0),
  CONSTRAINT platform_access_log_order CHECK (last_at >= first_at)
);
CREATE UNIQUE INDEX platform_access_log_routine_bucket
  ON cardholder.platform_access_log (bucket, database_role, backend_pid, reason) WHERE bucket IS NOT NULL;
CREATE INDEX platform_access_log_last_at ON cardholder.platform_access_log (last_at);
COMMENT ON TABLE cardholder.platform_access_log IS
  'Committed platform-wide scope declarations (D-9). One row per declaration, or one row per hour, login, backend and reason for routine reasons. Written only by begin_platform_context(); no service role may read or write it.';

CREATE FUNCTION cardholder.platform_access_log_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Only the hourly aggregate of a routine reason may change, and only forwards.
    IF OLD.bucket IS NULL OR NEW.bucket IS DISTINCT FROM OLD.bucket OR NEW.id <> OLD.id
       OR NEW.first_at <> OLD.first_at OR NEW.database_role <> OLD.database_role
       OR NEW.backend_pid <> OLD.backend_pid OR NEW.reason <> OLD.reason
       OR NEW.declarations <= OLD.declarations OR NEW.last_at < OLD.last_at THEN
      RAISE EXCEPTION 'platform access log entries cannot be changed' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.last_at > now() - interval '400 days' THEN
      RAISE EXCEPTION 'platform access log entries are kept for 400 days' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'the platform access log cannot be truncated' USING ERRCODE = 'insufficient_privilege';
END;
$$;
REVOKE ALL ON FUNCTION cardholder.platform_access_log_guard() FROM PUBLIC;
CREATE TRIGGER platform_access_log_guard BEFORE UPDATE OR DELETE ON cardholder.platform_access_log
  FOR EACH ROW EXECUTE FUNCTION cardholder.platform_access_log_guard();
CREATE TRIGGER platform_access_log_no_truncate BEFORE TRUNCATE ON cardholder.platform_access_log
  FOR EACH STATEMENT EXECUTE FUNCTION cardholder.platform_access_log_guard();

-- Default privileges may already have granted the service role DML on the new tables; revoke every
-- grant except the owner's without naming roles (migrations never mention roles).
DO $$
DECLARE grantee text; target regclass;
BEGIN
  FOREACH target IN ARRAY ARRAY['cardholder.platform_access_reason', 'cardholder.platform_access_log']::regclass[] LOOP
    EXECUTE format('REVOKE ALL ON %s FROM PUBLIC', target);
    FOR grantee IN
      SELECT DISTINCT a.grantee::regrole::text
        FROM pg_class c, aclexplode(c.relacl) a
       WHERE c.oid = target AND a.grantee <> c.relowner AND a.grantee <> 0
    LOOP
      EXECUTE format('REVOKE ALL ON %s FROM %s', target, grantee);
    END LOOP;
  END LOOP;
END $$;

CREATE FUNCTION cardholder.begin_platform_context(
  p_reason text, p_correlation_id text, p_actor text DEFAULT NULL, p_tenant_id uuid DEFAULT NULL
) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_xact    xid8        := pg_current_xact_id();
  v_now     timestamptz := clock_timestamp();
  v_app     text        := left(coalesce(current_setting('application_name', true), ''), 64);
  v_routine boolean;
BEGIN
  SELECT r.routine INTO v_routine FROM cardholder.platform_access_reason r WHERE r.reason = p_reason;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'platform-wide scope needs a catalogued reason' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_correlation_id IS NULL OR p_correlation_id !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'platform-wide scope needs a correlation id' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_actor IS NOT NULL AND p_actor !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'platform-wide scope actor must be an identifier' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM cardholder.tenant_context
              WHERE backend_pid = pg_backend_pid() AND xact_id = v_xact) THEN
    RAISE EXCEPTION 'tenant context is already set for this transaction and cannot be changed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO cardholder.tenant_context (backend_pid, xact_id, scope, tenant_ids)
  VALUES (pg_backend_pid(), v_xact, 'all', '{}')
  ON CONFLICT (backend_pid) DO UPDATE
    SET xact_id = EXCLUDED.xact_id, scope = EXCLUDED.scope, tenant_ids = EXCLUDED.tenant_ids;
  IF v_routine THEN
    INSERT INTO cardholder.platform_access_log AS l
      (first_at, last_at, bucket, database_role, application_name, backend_pid, transaction_id,
       reason, correlation_id, actor, tenant_id)
    VALUES (v_now, v_now, date_trunc('hour', v_now AT TIME ZONE 'UTC'), session_user, v_app,
            pg_backend_pid(), v_xact, p_reason, p_correlation_id, p_actor, p_tenant_id)
    ON CONFLICT (bucket, database_role, backend_pid, reason) WHERE bucket IS NOT NULL
    DO UPDATE SET last_at = EXCLUDED.last_at, declarations = l.declarations + 1,
                  application_name = EXCLUDED.application_name,
                  transaction_id = EXCLUDED.transaction_id, correlation_id = EXCLUDED.correlation_id,
                  actor = EXCLUDED.actor, tenant_id = EXCLUDED.tenant_id;
  ELSE
    INSERT INTO cardholder.platform_access_log
      (first_at, last_at, bucket, database_role, application_name, backend_pid, transaction_id,
       reason, correlation_id, actor, tenant_id)
    VALUES (v_now, v_now, NULL, session_user, v_app, pg_backend_pid(), v_xact, p_reason,
            p_correlation_id, p_actor, p_tenant_id);
  END IF;
  -- Also in the server log, which keeps declarations whose transaction later rolls back.
  RAISE LOG 'atlas platform scope declared: schema=cardholder role=% reason=% correlation=% xact=%',
    session_user, p_reason, p_correlation_id, v_xact;
END;
$$;
COMMENT ON FUNCTION cardholder.begin_platform_context(text, text, text, uuid) IS
  'Declares platform-wide RLS scope for the current transaction, for a catalogued reason, and records it (D-9). Callable once per transaction, and only by the platform login of the owning service.';
REVOKE ALL ON FUNCTION cardholder.begin_platform_context(text, text, text, uuid) FROM PUBLIC;

-- Down Migration
DROP FUNCTION cardholder.begin_platform_context(text, text, text, uuid);
DROP TABLE cardholder.platform_access_log;
DROP FUNCTION cardholder.platform_access_log_guard();
DROP TABLE cardholder.platform_access_reason;
DROP FUNCTION cardholder.begin_tenant_context(text, uuid[]);
DROP FUNCTION cardholder.tenant_context_ids();
DROP FUNCTION cardholder.tenant_context_all();
DROP TABLE cardholder.tenant_context;
