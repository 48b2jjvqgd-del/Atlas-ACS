-- Owner: custody-service
-- F-02 / ADR-039, slice A hardening (21 December 2026):
--   * single-person replay is refused unless this deployment lists it in ops.allowed_approval_mode,
--     as the approved ADR-039 design requires. The table starts empty, so a deployment refuses until
--     the migration runner, explicitly told ATLAS_ENV=development, test or simulation, lists it;
--     staging and production are delisted on every run (database/src/approval-mode.ts);
--   * the replay limit (D-1, three per message) is also counted from the releases recorded here, so
--     repeated retries of a release whose outcome is unknown cannot exceed it;
--   * a reason may not contain control characters (it is copied into logs and the audit trail).
-- No login has any privilege on ops.allowed_approval_mode; only the migrator changes it.

-- Up Migration
CREATE TABLE ops.allowed_approval_mode (
  mode        text        PRIMARY KEY CONSTRAINT allowed_approval_mode_known CHECK (mode = 'single-person'),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by text        NOT NULL
);
COMMENT ON TABLE ops.allowed_approval_mode IS
  'Approval modes this deployment permits (ADR-039). Empty means two-person approval only, so replay is refused until slice B. Written only by the migration runner for ATLAS_ENV development, test or simulation.';
-- Like the platform-access reason catalogue, it holds no tenant data and is protected by privileges
-- alone: the owner (the migrator, i.e. the migration runner) writes it; the custody functions' owner
-- may only read it (database/src/roles.ts); no service login has any privilege on it.
REVOKE ALL ON ops.allowed_approval_mode FROM PUBLIC;

CREATE OR REPLACE FUNCTION ops.request_dead_letter_replay(
  p_request uuid, p_tenant_id uuid, p_ids uuid[], p_operator text, p_reason text,
  p_audit_events jsonb[], p_traceparent text
) RETURNS TABLE (id uuid, subscription text, payload bytea, headers jsonb, properties jsonb, producer text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count   integer := cardinality(p_ids);
  v_visible integer;
  v_ready   integer;
  v_event   jsonb;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  -- ADR-039: one person may release a dead letter only where this deployment lists single-person
  -- mode. Nothing lists it by default, so a deployment that was not explicitly marked as
  -- development, test or simulation refuses (two-person approval is slice B).
  IF NOT EXISTS (SELECT 1 FROM ops.allowed_approval_mode m WHERE m.mode = 'single-person') THEN
    RAISE EXCEPTION 'single-person replay is not permitted in this deployment (ADR-039: two-person approval)'
      USING ERRCODE = 'DL403';
  END IF;
  IF p_request IS NULL OR coalesce(v_count, 0) NOT BETWEEN 1 AND 50
     OR array_position(p_ids, NULL) IS NOT NULL
     OR (SELECT count(DISTINCT i) FROM unnest(p_ids) i) <> v_count THEN
    RAISE EXCEPTION 'a replay names 1 to 50 different dead letters' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(p_operator, '') !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500
     OR p_reason ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'a replay needs a named operator and a reason' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One audit event per dead letter, saying exactly this. They commit with the replay or not at all.
  IF coalesce(cardinality(p_audit_events), 0) <> v_count
     OR (SELECT count(DISTINCT e #>> '{data,resource,id}') FROM unnest(p_audit_events) e) <> v_count THEN
    RAISE EXCEPTION 'a replay needs one audit event for each dead letter'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOREACH v_event IN ARRAY p_audit_events LOOP
    IF v_event IS NULL
       OR v_event ->> 'type' IS DISTINCT FROM 'atlas.platform.activity-recorded.v1'
       OR v_event ->> 'source' IS DISTINCT FROM 'urn:atlas:service:custody-service'
       OR (v_event ->> 'tenantid') IS DISTINCT FROM p_tenant_id::text
       OR (v_event #>> '{data,tenantId}') IS DISTINCT FROM p_tenant_id::text
       OR v_event #>> '{data,action}' IS DISTINCT FROM 'messaging.dead-letter.replay-requested'
       OR v_event #>> '{data,outcome}' IS DISTINCT FROM 'success'
       OR v_event #>> '{data,actor,type}' IS DISTINCT FROM 'user'
       OR v_event #>> '{data,actor,id}' IS DISTINCT FROM p_operator
       OR v_event #>> '{data,reason}' IS DISTINCT FROM p_reason
       OR v_event #>> '{data,resource,type}' IS DISTINCT FROM 'dead-letter'
       OR (v_event #>> '{data,resource,id}')::uuid <> ALL (p_ids) THEN
      RAISE EXCEPTION 'the audit event does not describe this replay'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END LOOP;

  PERFORM 1 FROM ops.dead_letter d
    WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
    ORDER BY d.id FOR UPDATE;
  -- A replay whose outcome was never recorded (a crash between release and publication) may be
  -- requested again after ten minutes. The consumer ignores an event it has already applied.
  SELECT count(*),
         count(*) FILTER (WHERE d.attribution IN ('tenant', 'platform') AND d.replays < 3
           AND (d.state = 'held'
                OR (d.state = 'replaying' AND d.replaying_since < now() - interval '10 minutes'))
           -- D-1 counted from what this database released, not only from the message header: every
           -- release of the same message (same subscription and bytes) that reached, or may have
           -- reached, the broker. An outcome never recorded counts, because it may have been sent.
           AND (SELECT count(*) FROM ops.dead_letter_replay r
                  JOIN ops.dead_letter o ON o.id = r.dead_letter_id
                 WHERE o.subscription = d.subscription AND o.payload_digest = d.payload_digest
                   AND r.published IS DISTINCT FROM false) < 3)
    INTO v_visible, v_ready
    FROM ops.dead_letter d
   WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id;
  IF v_visible <> v_count THEN
    RAISE EXCEPTION 'dead letter not found' USING ERRCODE = 'DL404';
  END IF;
  IF v_ready <> v_count THEN
    RAISE EXCEPTION 'dead letter cannot be replayed' USING ERRCODE = 'DL409';
  END IF;

  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    SELECT (e ->> 'id')::uuid, e ->> 'type', e, p_traceparent FROM unnest(p_audit_events) e;
  INSERT INTO ops.dead_letter_replay (id, dead_letter_id, tenant_id, operator, reason, audit_event_id)
    SELECT p_request, (e #>> '{data,resource,id}')::uuid, p_tenant_id, p_operator, p_reason,
           (e ->> 'id')::uuid
      FROM unnest(p_audit_events) e;
  RETURN QUERY
    UPDATE ops.dead_letter d
       SET state = 'replaying', replay_request = p_request, replaying_since = now()
     WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
    RETURNING d.id, d.subscription, d.payload, d.headers, d.properties, d.producer;
END;
$$;

-- Down Migration
CREATE OR REPLACE FUNCTION ops.request_dead_letter_replay(
  p_request uuid, p_tenant_id uuid, p_ids uuid[], p_operator text, p_reason text,
  p_audit_events jsonb[], p_traceparent text
) RETURNS TABLE (id uuid, subscription text, payload bytea, headers jsonb, properties jsonb, producer text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count   integer := cardinality(p_ids);
  v_visible integer;
  v_ready   integer;
  v_event   jsonb;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  IF p_request IS NULL OR coalesce(v_count, 0) NOT BETWEEN 1 AND 50
     OR array_position(p_ids, NULL) IS NOT NULL
     OR (SELECT count(DISTINCT i) FROM unnest(p_ids) i) <> v_count THEN
    RAISE EXCEPTION 'a replay names 1 to 50 different dead letters' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(p_operator, '') !~ '^[A-Za-z0-9._:-]{1,128}$'
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'a replay needs a named operator and a reason' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- One audit event per dead letter, saying exactly this. They commit with the replay or not at all.
  IF coalesce(cardinality(p_audit_events), 0) <> v_count
     OR (SELECT count(DISTINCT e #>> '{data,resource,id}') FROM unnest(p_audit_events) e) <> v_count THEN
    RAISE EXCEPTION 'a replay needs one audit event for each dead letter'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOREACH v_event IN ARRAY p_audit_events LOOP
    IF v_event IS NULL
       OR v_event ->> 'type' IS DISTINCT FROM 'atlas.platform.activity-recorded.v1'
       OR v_event ->> 'source' IS DISTINCT FROM 'urn:atlas:service:custody-service'
       OR (v_event ->> 'tenantid') IS DISTINCT FROM p_tenant_id::text
       OR (v_event #>> '{data,tenantId}') IS DISTINCT FROM p_tenant_id::text
       OR v_event #>> '{data,action}' IS DISTINCT FROM 'messaging.dead-letter.replay-requested'
       OR v_event #>> '{data,outcome}' IS DISTINCT FROM 'success'
       OR v_event #>> '{data,actor,type}' IS DISTINCT FROM 'user'
       OR v_event #>> '{data,actor,id}' IS DISTINCT FROM p_operator
       OR v_event #>> '{data,reason}' IS DISTINCT FROM p_reason
       OR v_event #>> '{data,resource,type}' IS DISTINCT FROM 'dead-letter'
       OR (v_event #>> '{data,resource,id}')::uuid <> ALL (p_ids) THEN
      RAISE EXCEPTION 'the audit event does not describe this replay'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END LOOP;

  PERFORM 1 FROM ops.dead_letter d
    WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
    ORDER BY d.id FOR UPDATE;
  -- A replay whose outcome was never recorded (a crash between release and publication) may be
  -- requested again after ten minutes. The consumer ignores an event it has already applied.
  SELECT count(*),
         count(*) FILTER (WHERE d.attribution IN ('tenant', 'platform') AND d.replays < 3
           AND (d.state = 'held'
                OR (d.state = 'replaying' AND d.replaying_since < now() - interval '10 minutes')))
    INTO v_visible, v_ready
    FROM ops.dead_letter d
   WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id;
  IF v_visible <> v_count THEN
    RAISE EXCEPTION 'dead letter not found' USING ERRCODE = 'DL404';
  END IF;
  IF v_ready <> v_count THEN
    RAISE EXCEPTION 'dead letter cannot be replayed' USING ERRCODE = 'DL409';
  END IF;

  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    SELECT (e ->> 'id')::uuid, e ->> 'type', e, p_traceparent FROM unnest(p_audit_events) e;
  INSERT INTO ops.dead_letter_replay (id, dead_letter_id, tenant_id, operator, reason, audit_event_id)
    SELECT p_request, (e #>> '{data,resource,id}')::uuid, p_tenant_id, p_operator, p_reason,
           (e ->> 'id')::uuid
      FROM unnest(p_audit_events) e;
  RETURN QUERY
    UPDATE ops.dead_letter d
       SET state = 'replaying', replay_request = p_request, replaying_since = now()
     WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
    RETURNING d.id, d.subscription, d.payload, d.headers, d.properties, d.producer;
END;
$$;
DROP TABLE ops.allowed_approval_mode;
