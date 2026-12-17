-- Owner: audit-service
-- F-02 / D-9: audit-service (the request process) loses its platform login and its right to write
-- the audit trail. Both now belong to audit-platform-service (ADR-042, owner instruction of
-- 16 December 2026).
--
-- Until now audit-service wrote its own refusals straight into the trail, which needs platform-wide
-- scope. They now go through an outbox like every other producer's, and the one consumer appends
-- them. The outbox has the same columns, policies and append_platform_denial function as the issuer
-- and identity ones, with two differences in privileges (database/src/roles.ts): the ordinary login
-- may only INSERT into it, and only the platform login may UPDATE or DELETE it (to mark rows
-- published and clear old ones). The trail itself stays append-only for both, and read-only for the
-- ordinary login.

-- Up Migration
INSERT INTO audit.platform_access_reason (reason, routine, description) VALUES
  ('outbox.relay', true, 'Outbox relay: claim, publish, mark and set aside rows of every tenant and the platform; retention clean-up; backlog counts (P1).'),
  ('denial.platform-chain', true, 'Append an access-denied audit entry that belongs to no tenant (platform chain) to the outbox (P2).')
  ON CONFLICT (reason) DO NOTHING;

CREATE TABLE audit.outbox (
  id              uuid        PRIMARY KEY,
  event_type      text        NOT NULL,
  envelope        jsonb       NOT NULL,
  traceparent     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  attempts        integer     NOT NULL DEFAULT 0,
  last_error      text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  relay_sequence  bigint      GENERATED ALWAYS AS IDENTITY,
  tenant_id       uuid        GENERATED ALWAYS AS ((envelope ->> 'tenantid')::uuid) STORED,
  CONSTRAINT outbox_relay_sequence_unique UNIQUE (relay_sequence)
);
CREATE INDEX outbox_pending_idx ON audit.outbox (relay_sequence) WHERE published_at IS NULL;
COMMENT ON TABLE audit.outbox IS
  'Transactional outbox for the audit API''s own refused requests. Row-level security: tenant contexts append their own rows only; everything else needs platform-wide scope.';
COMMENT ON COLUMN audit.outbox.tenant_id IS
  'Owning tenant, derived from envelope.tenantid (never written directly). NULL for platform rows.';

ALTER TABLE audit.outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY outbox_append ON audit.outbox FOR INSERT
  WITH CHECK (
    (SELECT audit.tenant_context_all())
    OR (tenant_id IS NOT NULL AND tenant_id = ANY ((SELECT audit.tenant_context_ids())::uuid[]))
  );
CREATE POLICY outbox_platform_read ON audit.outbox FOR SELECT
  USING ((SELECT audit.tenant_context_all()));
CREATE POLICY outbox_platform_update ON audit.outbox FOR UPDATE
  USING ((SELECT audit.tenant_context_all()))
  WITH CHECK ((SELECT audit.tenant_context_all()));
CREATE POLICY outbox_platform_delete ON audit.outbox FOR DELETE
  USING ((SELECT audit.tenant_context_all()));

CREATE FUNCTION audit.append_platform_denial(p_id uuid, p_envelope jsonb, p_traceparent text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_id IS NULL OR p_envelope IS NULL
     OR p_envelope ->> 'id' IS DISTINCT FROM p_id::text
     OR p_envelope ->> 'type' IS DISTINCT FROM 'atlas.platform.activity-recorded.v1'
     OR p_envelope ->> 'source' IS DISTINCT FROM 'urn:atlas:service:audit-service'
     OR p_envelope ? 'tenantid'
     OR p_envelope -> 'data' ? 'tenantId'
     OR p_envelope #>> '{data,action}' IS DISTINCT FROM 'access.denied'
     OR p_envelope #>> '{data,outcome}' IS DISTINCT FROM 'denied'
     OR coalesce(p_envelope ->> 'correlationid', '') !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR length(p_envelope::text) > 16384 THEN
    RAISE EXCEPTION 'only an access-denied event of this service without a tenant can be appended'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO audit.outbox (id, event_type, envelope, traceparent)
  VALUES (p_id, p_envelope ->> 'type', p_envelope, p_traceparent);
  INSERT INTO audit.platform_access_log AS l
    (first_at, last_at, bucket, database_role, application_name, backend_pid, transaction_id,
     reason, correlation_id, actor)
  VALUES (v_now, v_now, date_trunc('hour', v_now AT TIME ZONE 'UTC'), session_user,
          left(coalesce(current_setting('application_name', true), ''), 64), pg_backend_pid(),
          pg_current_xact_id(), 'denial.platform-chain', p_envelope ->> 'correlationid',
          'audit-service')
  ON CONFLICT (bucket, database_role, backend_pid, reason) WHERE bucket IS NOT NULL
  DO UPDATE SET last_at = EXCLUDED.last_at, declarations = l.declarations + 1,
                application_name = EXCLUDED.application_name,
                transaction_id = EXCLUDED.transaction_id, correlation_id = EXCLUDED.correlation_id,
                actor = EXCLUDED.actor;
END;
$$;
REVOKE ALL ON FUNCTION audit.append_platform_denial(uuid, jsonb, text) FROM PUBLIC;
COMMENT ON FUNCTION audit.append_platform_denial(uuid, jsonb, text) IS
  'Appends one access-denied event without a tenant to the outbox, for the request process that holds no platform login. Refuses any other event. D-9, ADR-042.';

-- Down Migration
DROP FUNCTION audit.append_platform_denial(uuid, jsonb, text);
DROP TABLE audit.outbox;
-- Uses of the two reasons stay in the access log, which is never deleted early, so the reasons stay
-- too if they were used; the down migration then leaves them in the catalogue.
DELETE FROM audit.platform_access_reason r
 WHERE r.reason IN ('outbox.relay', 'denial.platform-chain')
   AND NOT EXISTS (SELECT 1 FROM audit.platform_access_log l WHERE l.reason = r.reason);
