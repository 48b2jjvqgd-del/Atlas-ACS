-- Owner: identity-service
-- F-02 / D-9: lets the request process record a refused request without the platform login.
--
-- identity-service (the request process) holds its ordinary login only; its platform login belongs
-- to identity-platform-service (ADR-042, owner instruction of 16 December 2026). As in the issuer
-- schema, this function is the one narrow exception to the outbox policy: it appends an
-- access-denied event of identity-service with no tenant, and nothing else. It returns nothing and
-- reads nothing back, and records the use under the existing reason denial.platform-chain.

-- Up Migration
CREATE FUNCTION identity.append_platform_denial(p_id uuid, p_envelope jsonb, p_traceparent text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_id IS NULL OR p_envelope IS NULL
     OR p_envelope ->> 'id' IS DISTINCT FROM p_id::text
     OR p_envelope ->> 'type' IS DISTINCT FROM 'atlas.platform.activity-recorded.v1'
     OR p_envelope ->> 'source' IS DISTINCT FROM 'urn:atlas:service:identity-service'
     OR p_envelope ? 'tenantid'
     OR p_envelope -> 'data' ? 'tenantId'
     OR p_envelope #>> '{data,action}' IS DISTINCT FROM 'access.denied'
     OR p_envelope #>> '{data,outcome}' IS DISTINCT FROM 'denied'
     OR coalesce(p_envelope ->> 'correlationid', '') !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR length(p_envelope::text) > 16384 THEN
    RAISE EXCEPTION 'only an access-denied event of this service without a tenant can be appended'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO identity.outbox (id, event_type, envelope, traceparent)
  VALUES (p_id, p_envelope ->> 'type', p_envelope, p_traceparent);
  INSERT INTO identity.platform_access_log AS l
    (first_at, last_at, bucket, database_role, application_name, backend_pid, transaction_id,
     reason, correlation_id, actor)
  VALUES (v_now, v_now, date_trunc('hour', v_now AT TIME ZONE 'UTC'), session_user,
          left(coalesce(current_setting('application_name', true), ''), 64), pg_backend_pid(),
          pg_current_xact_id(), 'denial.platform-chain', p_envelope ->> 'correlationid',
          'identity-service')
  ON CONFLICT (bucket, database_role, backend_pid, reason) WHERE bucket IS NOT NULL
  DO UPDATE SET last_at = EXCLUDED.last_at, declarations = l.declarations + 1,
                application_name = EXCLUDED.application_name,
                transaction_id = EXCLUDED.transaction_id, correlation_id = EXCLUDED.correlation_id,
                actor = EXCLUDED.actor;
END;
$$;
REVOKE ALL ON FUNCTION identity.append_platform_denial(uuid, jsonb, text) FROM PUBLIC;
COMMENT ON FUNCTION identity.append_platform_denial(uuid, jsonb, text) IS
  'Appends one access-denied event without a tenant to the outbox, for the request process that holds no platform login. Refuses any other event. D-9, ADR-042.';

-- Down Migration
DROP FUNCTION identity.append_platform_denial(uuid, jsonb, text);
