-- Owner: custody-service
-- F-02 / ADR-039 slice B, increment B1 (22 December 2026; docs/security/F02_SLICE_B_DESIGN.md):
--   * two-person approval of replay and discard: a request bound to the RFC 8785 digest of what it does,
--     decided by somebody else, executed within the D-11 windows, revalidated at execution;
--   * controlled discard (D-7): the payload is purged, metadata and audit evidence are kept, and a
--     discarded dead letter can never be replayed;
--   * retention (D-2: payloads 30 days after release; D-3: metadata 400 days), terminal states only;
--   * approver authentication policy (D-6; freshness limit: owner decision B-1, open).
-- Every change is made by a SECURITY DEFINER function owned by atlas_ops_definer, and commits with its
-- audit event in the owner's trail or not at all. No login has any privilege on the new tables.

-- Up Migration
INSERT INTO ops.platform_access_reason (reason, routine, description) VALUES
  ('dead-letter.request-sweep', true, 'Find the ids of privileged dead-letter requests that have expired; each is closed in its owner''s scope (P12).'),
  ('dead-letter.retention', true, 'Apply custody retention: purge released payloads after 30 days, delete terminal metadata after 400 days (D-2, D-3; P13).'),
  ('dead-letter.platform-request', false, 'Request, decide, cancel or execute a replay or discard of dead letters that belong to no issuer (P14).')
ON CONFLICT (reason) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------
-- Approver authentication policy. One row, written only by the migration runner
-- (database/src/approval-mode.ts). Without it, or without a freshness value, every approval is refused.
CREATE TABLE ops.approval_policy (
  singleton         boolean     PRIMARY KEY DEFAULT true CONSTRAINT approval_policy_singleton CHECK (singleton),
  require_hwk       boolean     NOT NULL,
  freshness_seconds integer     CONSTRAINT approval_policy_freshness CHECK (freshness_seconds BETWEEN 30 AND 86400),
  environment       text        NOT NULL,
  recorded_at       timestamptz NOT NULL DEFAULT now(),
  recorded_by       text        NOT NULL
);
COMMENT ON TABLE ops.approval_policy IS
  'How recently, and with which second factor, an approver must have signed in (ADR-039, D-6). Written only by the migration runner.';
REVOKE ALL ON ops.approval_policy FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------------
-- Canonical form (RFC 8785) of a request. Every value is a string and every key ASCII, so JCS reduces
-- to sorted keys, no whitespace and JSON string escaping; the inputs cannot contain control characters
-- (checked below), so only quotation mark and reverse solidus need escaping.
CREATE FUNCTION ops.jcs_string(p_value text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp
  RETURN '"' || replace(replace(p_value, '\', '\\'), '"', '\"') || '"';

CREATE FUNCTION ops.uuids_sorted_distinct(p_ids uuid[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
  RETURN p_ids IS NOT NULL AND array_position(p_ids, NULL) IS NULL
     AND p_ids = ARRAY(SELECT DISTINCT i FROM unnest(p_ids) i ORDER BY i);

CREATE FUNCTION ops.privileged_request_canonical(
  p_action text, p_tenant_id uuid, p_ids uuid[], p_digests bytea[], p_reason text, p_request uuid,
  p_requested_by text
) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
  RETURN '{"action":' || ops.jcs_string(p_action)
    || ',"items":[' || coalesce((
         SELECT string_agg('{"deadLetter":"' || i.id::text || '","payloadDigest":"' || encode(i.digest, 'hex') || '"}',
                           ',' ORDER BY i.ord)
           FROM unnest(p_ids, p_digests) WITH ORDINALITY AS i(id, digest, ord)), '')
    || '],"owner":' || ops.jcs_string(coalesce(p_tenant_id::text, 'platform'))
    || ',"reason":' || ops.jcs_string(p_reason)
    || ',"request":' || ops.jcs_string(p_request::text)
    || ',"requestedBy":' || ops.jcs_string(p_requested_by)
    || '}';

-- ---------------------------------------------------------------------------------------------------
CREATE TABLE ops.privileged_request (
  id              uuid        PRIMARY KEY,
  action          text        NOT NULL,
  tenant_id       uuid,
  dead_letter_ids uuid[]      NOT NULL,
  payload_digests bytea[]     NOT NULL,
  reason          text        NOT NULL,
  requested_by    text        NOT NULL,
  canonical       text        NOT NULL,
  digest          bytea       NOT NULL,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  state           text        NOT NULL DEFAULT 'pending',
  approved_by     text,
  approved_at     timestamptz,
  execute_before  timestamptz,
  closed_at       timestamptz,
  closed_by       text,
  CONSTRAINT privileged_request_binding UNIQUE (id, requested_by, digest),
  CONSTRAINT privileged_request_action CHECK (action IN ('replay', 'discard')),
  CONSTRAINT privileged_request_state
    CHECK (state IN ('pending', 'approved', 'rejected', 'cancelled', 'expired', 'executed')),
  CONSTRAINT privileged_request_items CHECK (
    ops.uuids_sorted_distinct(dead_letter_ids) AND cardinality(dead_letter_ids) BETWEEN 1 AND 50
    AND cardinality(payload_digests) = cardinality(dead_letter_ids)
    AND array_position(payload_digests, NULL) IS NULL),
  CONSTRAINT privileged_request_operator CHECK (requested_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT privileged_request_reason
    CHECK (length(btrim(reason)) BETWEEN 10 AND 500 AND reason !~ '[[:cntrl:]]'),
  CONSTRAINT privileged_request_expiry CHECK (expires_at = requested_at + interval '24 hours'),
  -- AM-05: the text is exactly the canonical form of the enforced columns, and the digest its SHA-256.
  CONSTRAINT privileged_request_canonical CHECK (canonical = ops.privileged_request_canonical(
    action, tenant_id, dead_letter_ids, payload_digests, reason, id, requested_by)),
  CONSTRAINT privileged_request_digest CHECK (digest = sha256(convert_to(canonical, 'UTF8'))),
  CONSTRAINT privileged_request_approval CHECK (
    (approved_by IS NULL) = (approved_at IS NULL) AND (approved_by IS NULL) = (execute_before IS NULL)
    AND (state NOT IN ('approved', 'executed') OR approved_by IS NOT NULL)
    AND (state <> 'pending' OR approved_by IS NULL)
    AND approved_by IS DISTINCT FROM requested_by
    AND (execute_before IS NULL OR execute_before <= expires_at)),
  CONSTRAINT privileged_request_closed CHECK (
    (state IN ('pending', 'approved')) = (closed_at IS NULL) AND (closed_at IS NULL) = (closed_by IS NULL))
);
CREATE INDEX privileged_request_owner_idx ON ops.privileged_request (tenant_id, state, requested_at);
CREATE INDEX privileged_request_due_idx ON ops.privileged_request (expires_at) WHERE state IN ('pending', 'approved');
COMMENT ON TABLE ops.privileged_request IS
  'A request to replay or discard dead letters of one owner, bound to the digest of its canonical form (ADR-039 slice B).';

CREATE TABLE ops.privileged_decision (
  request_id   uuid        NOT NULL,
  tenant_id    uuid,
  requested_by text        NOT NULL,
  digest       bytea       NOT NULL,
  decided_by   text        NOT NULL,
  decision     text        NOT NULL,
  reason       text,
  auth_time    timestamptz NOT NULL,
  amr          text[]      NOT NULL,
  decided_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, decided_by),
  -- A decision exists only for the exact request and digest it names.
  CONSTRAINT privileged_decision_binding FOREIGN KEY (request_id, requested_by, digest)
    REFERENCES ops.privileged_request (id, requested_by, digest),
  -- Two people: whoever asked cannot decide.
  CONSTRAINT privileged_decision_other_person CHECK (decided_by <> requested_by),
  CONSTRAINT privileged_decision_operator CHECK (decided_by ~ '^[A-Za-z0-9._:-]{1,128}$'),
  CONSTRAINT privileged_decision_kind CHECK (decision IN ('approve', 'reject')),
  CONSTRAINT privileged_decision_reason CHECK (
    (reason IS NULL AND decision = 'approve')
    OR (length(btrim(reason)) BETWEEN 10 AND 500 AND reason !~ '[[:cntrl:]]'))
);
COMMENT ON TABLE ops.privileged_decision IS
  'Each person''s decision on a privileged dead-letter request, with how recently and how they authenticated.';

-- Discard (D-7) and retention (D-2) on the dead letter itself.
ALTER TABLE ops.dead_letter
  ADD COLUMN discard_request   uuid,
  ADD COLUMN discarded_at      timestamptz,
  ADD COLUMN payload_purged_at timestamptz,
  DROP CONSTRAINT dead_letter_state,
  DROP CONSTRAINT dead_letter_state_fields,
  ADD CONSTRAINT dead_letter_state CHECK (state IN ('held', 'replaying', 'replayed', 'discarded')),
  ADD CONSTRAINT dead_letter_state_fields CHECK (
    (state IN ('held', 'discarded')) = (replay_request IS NULL)
    AND (state IN ('held', 'discarded')) = (replaying_since IS NULL)
    AND (state = 'replayed') = (replayed_at IS NOT NULL)
    AND (state = 'discarded') = (discarded_at IS NOT NULL)
    AND (state = 'discarded') = (discard_request IS NOT NULL)
    AND (payload_purged_at IS NULL OR (state IN ('replayed', 'discarded') AND octet_length(payload) = 0))
    AND (state <> 'discarded' OR payload_purged_at IS NOT NULL));
ALTER TABLE ops.dead_letter_replay ADD COLUMN approved_by text;
COMMENT ON COLUMN ops.dead_letter_replay.approved_by IS
  'The second person, for a replay executed from an approved request; null for single-person replay (non-production only).';

DO $$
DECLARE grantee text; target regclass;
BEGIN
  FOREACH target IN ARRAY ARRAY['ops.privileged_request', 'ops.privileged_decision']::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY custody_isolation ON %s
         USING ((SELECT ops.tenant_context_all()) OR tenant_id = ANY ((SELECT ops.tenant_context_ids())::uuid[]))
         WITH CHECK ((SELECT ops.tenant_context_all()) OR tenant_id = ANY ((SELECT ops.tenant_context_ids())::uuid[]))',
      target);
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

-- ---------------------------------------------------------------------------------------------------
-- Guards that hold even against a defect in the functions below (only the migrator, the owner of the
-- tables, or a superuser can disable them).
CREATE FUNCTION ops.guard_privileged_request() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state IN ('pending', 'approved') OR OLD.closed_at >= now() - interval '400 days' THEN
      RAISE EXCEPTION 'a privileged request is kept for 400 days after it closed (D-3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.id, NEW.action, NEW.tenant_id, NEW.dead_letter_ids, NEW.payload_digests, NEW.reason,
      NEW.requested_by, NEW.canonical, NEW.digest, NEW.requested_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.action, OLD.tenant_id, OLD.dead_letter_ids, OLD.payload_digests, OLD.reason,
      OLD.requested_by, OLD.canonical, OLD.digest, OLD.requested_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'a privileged request cannot be changed; make a new one' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT ((OLD.state = 'pending' AND NEW.state IN ('approved', 'rejected', 'cancelled', 'expired'))
       OR (OLD.state = 'approved' AND NEW.state IN ('executed', 'cancelled', 'expired'))) THEN
    RAISE EXCEPTION 'a privileged request cannot go from % to %', OLD.state, NEW.state
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.state = 'approved'
     AND (NEW.approved_by, NEW.approved_at, NEW.execute_before)
         IS DISTINCT FROM (OLD.approved_by, OLD.approved_at, OLD.execute_before) THEN
    RAISE EXCEPTION 'an approval cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER privileged_request_guard BEFORE UPDATE OR DELETE ON ops.privileged_request
  FOR EACH ROW EXECUTE FUNCTION ops.guard_privileged_request();

CREATE FUNCTION ops.guard_privileged_decision() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' OR OLD.decided_at >= now() - interval '400 days' THEN
    RAISE EXCEPTION 'a decision is kept unchanged for 400 days (D-3)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER privileged_decision_guard BEFORE UPDATE OR DELETE ON ops.privileged_decision
  FOR EACH ROW EXECUTE FUNCTION ops.guard_privileged_decision();

CREATE FUNCTION ops.guard_dead_letter() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('replayed', 'discarded')
       OR coalesce(OLD.discarded_at, OLD.replayed_at) >= now() - interval '400 days' THEN
      RAISE EXCEPTION 'a dead letter is kept until 400 days after it was replayed or discarded (D-3)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'discarded' AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a discarded dead letter cannot change (D-7)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.payload_digest IS DISTINCT FROM OLD.payload_digest
     OR (NEW.payload IS DISTINCT FROM OLD.payload
         AND NOT (octet_length(NEW.payload) = 0 AND NEW.payload_purged_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'a dead letter''s payload can only be purged' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dead_letter_guard BEFORE UPDATE OR DELETE ON ops.dead_letter
  FOR EACH ROW EXECUTE FUNCTION ops.guard_dead_letter();

CREATE FUNCTION ops.guard_dead_letter_replay() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF coalesce(OLD.finished_at, OLD.requested_at) >= now() - interval '400 days' THEN
    RAISE EXCEPTION 'a replay record is kept for 400 days (D-3)' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER dead_letter_replay_guard BEFORE DELETE ON ops.dead_letter_replay
  FOR EACH ROW EXECUTE FUNCTION ops.guard_dead_letter_replay();

-- ---------------------------------------------------------------------------------------------------
-- Helpers (SECURITY INVOKER; executed as atlas_ops_definer from the functions below).

-- The audit event a change must commit with: from custody-service, in the owner's trail, saying exactly
-- this action by this actor about this resource, with this reason (or none).
CREATE FUNCTION ops.assert_custody_audit_event(
  p_event jsonb, p_tenant_id uuid, p_action text, p_actor_type text, p_actor text,
  p_resource_type text, p_resource_id text, p_reason text
) RETURNS void
  LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_event IS NULL
     OR p_event ->> 'type' IS DISTINCT FROM 'atlas.platform.activity-recorded.v1'
     OR p_event ->> 'source' IS DISTINCT FROM 'urn:atlas:service:custody-service'
     OR (p_event ->> 'id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR (p_event ->> 'tenantid') IS DISTINCT FROM p_tenant_id::text
     OR (p_event #>> '{data,tenantId}') IS DISTINCT FROM p_tenant_id::text
     OR p_event #>> '{data,action}' IS DISTINCT FROM p_action
     OR p_event #>> '{data,outcome}' IS DISTINCT FROM 'success'
     OR p_event #>> '{data,actor,type}' IS DISTINCT FROM p_actor_type
     OR p_event #>> '{data,actor,id}' IS DISTINCT FROM p_actor
     OR p_event #>> '{data,reason}' IS DISTINCT FROM p_reason
     OR p_event #>> '{data,resource,type}' IS DISTINCT FROM p_resource_type
     OR p_event #>> '{data,resource,id}' IS DISTINCT FROM p_resource_id THEN
    RAISE EXCEPTION 'the audit event does not describe this change' USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;

-- Whether a dead letter may be released now (slice A rules, D-1 counted per lineage).
CREATE FUNCTION ops.dead_letter_replayable(p_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  RETURN EXISTS (
    SELECT 1 FROM ops.dead_letter d
     WHERE d.id = p_id AND d.attribution IN ('tenant', 'platform') AND d.replays < 3
       AND (d.state = 'held' OR (d.state = 'replaying' AND d.replaying_since < now() - interval '10 minutes'))
       AND (SELECT count(*) FROM ops.dead_letter_replay r JOIN ops.dead_letter o ON o.id = r.dead_letter_id
             WHERE o.subscription = d.subscription AND o.payload_digest = d.payload_digest
               AND r.published IS DISTINCT FROM false) < 3);

CREATE FUNCTION ops.assert_operator(p_operator text) RETURNS void
  LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF coalesce(p_operator, '') !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
    RAISE EXCEPTION 'a named operator is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
END;
$$;

-- Locks an approved request for execution and checks everything again (owner brief: "execution must
-- revalidate approval").
CREATE FUNCTION ops.lock_approved_request(p_request uuid, p_tenant_id uuid, p_action text, p_executor text)
  RETURNS ops.privileged_request
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
DECLARE r ops.privileged_request;
BEGIN
  SELECT * INTO r FROM ops.privileged_request q
   WHERE q.id = p_request AND q.tenant_id IS NOT DISTINCT FROM p_tenant_id AND q.action = p_action
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'DL404';
  END IF;
  IF r.state <> 'approved' THEN
    RAISE EXCEPTION 'the request is %, not approved', r.state USING ERRCODE = 'DL409';
  END IF;
  IF now() >= r.execute_before THEN
    RAISE EXCEPTION 'the approval has expired' USING ERRCODE = 'DL410';
  END IF;
  IF p_executor IS DISTINCT FROM r.requested_by AND p_executor IS DISTINCT FROM r.approved_by THEN
    RAISE EXCEPTION 'only the requester or the approver executes a request' USING ERRCODE = 'DL403';
  END IF;
  IF r.canonical IS DISTINCT FROM ops.privileged_request_canonical(
       r.action, r.tenant_id, r.dead_letter_ids, r.payload_digests, r.reason, r.id, r.requested_by)
     OR r.digest IS DISTINCT FROM sha256(convert_to(r.canonical, 'UTF8'))
     OR NOT EXISTS (SELECT 1 FROM ops.privileged_decision d
                     WHERE d.request_id = r.id AND d.decided_by = r.approved_by AND d.decision = 'approve'
                       AND d.digest = r.digest AND d.decided_by <> r.requested_by) THEN
    RAISE EXCEPTION 'the approval does not match the request' USING ERRCODE = 'DL412';
  END IF;
  RETURN r;
END;
$$;

-- ---------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.create_privileged_request(
  p_request uuid, p_action text, p_tenant_id uuid, p_ids uuid[], p_requested_by text, p_reason text,
  p_audit_event jsonb, p_traceparent text
) RETURNS TABLE (canonical text, digest bytea, expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count   integer := cardinality(p_ids);
  v_ids     uuid[];
  v_digests bytea[];
  v_visible integer;
  v_ready   integer;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  PERFORM ops.assert_operator(p_requested_by);
  IF p_request IS NULL OR p_action IS NULL OR p_action NOT IN ('replay', 'discard')
     OR coalesce(v_count, 0) NOT BETWEEN 1 AND 50 OR array_position(p_ids, NULL) IS NOT NULL
     OR (SELECT count(DISTINCT i) FROM unnest(p_ids) i) <> v_count THEN
    RAISE EXCEPTION 'a request replays or discards 1 to 50 different dead letters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 OR p_reason ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'a request needs a reason' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM ops.assert_custody_audit_event(p_audit_event, p_tenant_id, 'messaging.dead-letter.request-created',
    'user', p_requested_by, 'dead-letter-request', p_request::text, p_reason);

  PERFORM 1 FROM ops.dead_letter d
   WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id ORDER BY d.id FOR UPDATE;
  SELECT count(*),
         count(*) FILTER (WHERE CASE p_action WHEN 'replay' THEN ops.dead_letter_replayable(d.id)
                                              ELSE d.state = 'held' END),
         array_agg(d.id ORDER BY d.id), array_agg(d.payload_digest ORDER BY d.id)
    INTO v_visible, v_ready, v_ids, v_digests
    FROM ops.dead_letter d
   WHERE d.id = ANY (p_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id;
  IF v_visible <> v_count THEN
    RAISE EXCEPTION 'dead letter not found' USING ERRCODE = 'DL404';
  END IF;
  IF v_ready <> v_count THEN
    RAISE EXCEPTION 'at least one dead letter cannot be %ed now', p_action USING ERRCODE = 'DL409';
  END IF;

  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    VALUES ((p_audit_event ->> 'id')::uuid, p_audit_event ->> 'type', p_audit_event, p_traceparent);
  RETURN QUERY
    INSERT INTO ops.privileged_request AS q
      (id, action, tenant_id, dead_letter_ids, payload_digests, reason, requested_by, canonical, digest,
       requested_at, expires_at)
    SELECT p_request, p_action, p_tenant_id, v_ids, v_digests, p_reason, p_requested_by, c.text,
           sha256(convert_to(c.text, 'UTF8')), now(), now() + interval '24 hours'
      FROM (SELECT ops.privileged_request_canonical(p_action, p_tenant_id, v_ids, v_digests, p_reason,
                                                    p_request, p_requested_by) AS text) c
    RETURNING q.canonical, q.digest, q.expires_at;
END;
$$;

CREATE FUNCTION ops.decide_privileged_request(
  p_request uuid, p_tenant_id uuid, p_decided_by text, p_decision text, p_digest bytea,
  p_auth_time timestamptz, p_amr text[], p_reason text, p_audit_event jsonb, p_traceparent text
) RETURNS TABLE (state text, execute_before timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r ops.privileged_request;
  p ops.approval_policy;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  PERFORM ops.assert_operator(p_decided_by);
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'a decision approves or rejects' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT * INTO r FROM ops.privileged_request q
   WHERE q.id = p_request AND q.tenant_id IS NOT DISTINCT FROM p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'DL404';
  END IF;
  IF r.state <> 'pending' THEN
    RAISE EXCEPTION 'the request is %, not pending', r.state USING ERRCODE = 'DL409';
  END IF;
  IF now() >= r.expires_at THEN
    RAISE EXCEPTION 'the request has expired' USING ERRCODE = 'DL410';
  END IF;
  IF p_decided_by = r.requested_by THEN
    RAISE EXCEPTION 'a request is decided by somebody other than its requester (ADR-039)'
      USING ERRCODE = 'DL403';
  END IF;
  IF p_digest IS DISTINCT FROM r.digest THEN
    RAISE EXCEPTION 'the digest does not match the request' USING ERRCODE = 'DL412';
  END IF;
  SELECT * INTO p FROM ops.approval_policy;
  IF NOT FOUND OR p.freshness_seconds IS NULL THEN
    RAISE EXCEPTION 'no approval policy is recorded for this deployment' USING ERRCODE = 'DL428';
  END IF;
  -- D-6 and AM-14: auth_time from the verified token; at most one minute of clock skew ahead.
  IF p_auth_time IS NULL OR p_auth_time > now() + interval '1 minute'
     OR now() - p_auth_time > make_interval(secs => p.freshness_seconds) THEN
    RAISE EXCEPTION 'the decision needs a recent sign-in' USING ERRCODE = 'DL401';
  END IF;
  IF (CASE WHEN p.require_hwk THEN NOT ('hwk' = ANY (coalesce(p_amr, '{}')))
           ELSE NOT (coalesce(p_amr, '{}') && ARRAY['otp', 'hwk']) END) THEN
    RAISE EXCEPTION 'the decision needs a second factor%', CASE WHEN p.require_hwk THEN ' (hardware key)' ELSE '' END
      USING ERRCODE = 'DL402';
  END IF;
  IF p_decision = 'reject'
     AND (p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 10 AND 500 OR p_reason ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'a rejection needs a reason' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM ops.assert_custody_audit_event(p_audit_event, p_tenant_id,
    CASE p_decision WHEN 'approve' THEN 'messaging.dead-letter.request-approved'
                    ELSE 'messaging.dead-letter.request-rejected' END,
    'user', p_decided_by, 'dead-letter-request', p_request::text, p_reason);

  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    VALUES ((p_audit_event ->> 'id')::uuid, p_audit_event ->> 'type', p_audit_event, p_traceparent);
  INSERT INTO ops.privileged_decision
    (request_id, tenant_id, requested_by, digest, decided_by, decision, reason, auth_time, amr)
    VALUES (r.id, r.tenant_id, r.requested_by, p_digest, p_decided_by, p_decision, p_reason, p_auth_time,
            coalesce(p_amr, '{}'));
  IF p_decision = 'approve' THEN
    RETURN QUERY
      UPDATE ops.privileged_request q
         SET state = 'approved', approved_by = p_decided_by, approved_at = now(),
             execute_before = least(now() + interval '4 hours', q.expires_at)
       WHERE q.id = r.id
      RETURNING q.state, q.execute_before;
  ELSE
    RETURN QUERY
      UPDATE ops.privileged_request q
         SET state = 'rejected', closed_at = now(), closed_by = p_decided_by
       WHERE q.id = r.id
      RETURNING q.state, q.execute_before;
  END IF;
END;
$$;

CREATE FUNCTION ops.cancel_privileged_request(
  p_request uuid, p_tenant_id uuid, p_actor text, p_audit_event jsonb, p_traceparent text
) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE r ops.privileged_request;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  PERFORM ops.assert_operator(p_actor);
  SELECT * INTO r FROM ops.privileged_request q
   WHERE q.id = p_request AND q.tenant_id IS NOT DISTINCT FROM p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request not found' USING ERRCODE = 'DL404';
  END IF;
  IF r.state NOT IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'the request is already %', r.state USING ERRCODE = 'DL409';
  END IF;
  IF p_actor IS DISTINCT FROM r.requested_by AND p_actor IS DISTINCT FROM r.approved_by THEN
    RAISE EXCEPTION 'only the requester or the approver cancels a request' USING ERRCODE = 'DL403';
  END IF;
  PERFORM ops.assert_custody_audit_event(p_audit_event, p_tenant_id, 'messaging.dead-letter.request-cancelled',
    'user', p_actor, 'dead-letter-request', p_request::text, NULL);
  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    VALUES ((p_audit_event ->> 'id')::uuid, p_audit_event ->> 'type', p_audit_event, p_traceparent);
  UPDATE ops.privileged_request q SET state = 'cancelled', closed_at = now(), closed_by = p_actor
   WHERE q.id = r.id;
END;
$$;

CREATE FUNCTION ops.execute_replay_request(
  p_request uuid, p_tenant_id uuid, p_executor text, p_audit_events jsonb[], p_traceparent text
) RETURNS TABLE (id uuid, subscription text, payload bytea, headers jsonb, properties jsonb, producer text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r       ops.privileged_request;
  v_event jsonb;
  v_ok    integer;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  PERFORM ops.assert_operator(p_executor);
  r := ops.lock_approved_request(p_request, p_tenant_id, 'replay', p_executor);

  PERFORM 1 FROM ops.dead_letter d
   WHERE d.id = ANY (r.dead_letter_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
   ORDER BY d.id FOR UPDATE;
  -- Every dead letter is still the one that was approved, and may still be released.
  SELECT count(*) INTO v_ok
    FROM unnest(r.dead_letter_ids, r.payload_digests) AS i(id, digest)
    JOIN ops.dead_letter d ON d.id = i.id AND d.payload_digest = i.digest
                          AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
   WHERE ops.dead_letter_replayable(d.id);
  IF v_ok <> cardinality(r.dead_letter_ids) THEN
    RAISE EXCEPTION 'at least one dead letter cannot be replayed now' USING ERRCODE = 'DL409';
  END IF;

  IF coalesce(cardinality(p_audit_events), 0) <> cardinality(r.dead_letter_ids)
     OR (SELECT count(DISTINCT e #>> '{data,resource,id}') FROM unnest(p_audit_events) e)
        <> cardinality(r.dead_letter_ids) THEN
    RAISE EXCEPTION 'a replay needs one audit event for each dead letter' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOREACH v_event IN ARRAY p_audit_events LOOP
    IF (v_event #>> '{data,resource,id}')::uuid <> ALL (r.dead_letter_ids) THEN
      RAISE EXCEPTION 'the audit event does not describe this change' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM ops.assert_custody_audit_event(v_event, p_tenant_id, 'messaging.dead-letter.replay-requested',
      'user', p_executor, 'dead-letter', v_event #>> '{data,resource,id}', r.reason);
  END LOOP;

  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    SELECT (e ->> 'id')::uuid, e ->> 'type', e, p_traceparent FROM unnest(p_audit_events) e;
  INSERT INTO ops.dead_letter_replay (id, dead_letter_id, tenant_id, operator, approved_by, reason, audit_event_id)
    SELECT r.id, (e #>> '{data,resource,id}')::uuid, p_tenant_id, r.requested_by, r.approved_by, r.reason,
           (e ->> 'id')::uuid
      FROM unnest(p_audit_events) e;
  UPDATE ops.privileged_request q SET state = 'executed', closed_at = now(), closed_by = p_executor
   WHERE q.id = r.id;
  RETURN QUERY
    UPDATE ops.dead_letter d
       SET state = 'replaying', replay_request = r.id, replaying_since = now()
     WHERE d.id = ANY (r.dead_letter_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
    RETURNING d.id, d.subscription, d.payload, d.headers, d.properties, d.producer;
END;
$$;

CREATE FUNCTION ops.execute_discard_request(
  p_request uuid, p_tenant_id uuid, p_executor text, p_audit_events jsonb[], p_traceparent text
) RETURNS TABLE (id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r       ops.privileged_request;
  v_event jsonb;
  v_ok    integer;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  PERFORM ops.assert_operator(p_executor);
  r := ops.lock_approved_request(p_request, p_tenant_id, 'discard', p_executor);

  PERFORM 1 FROM ops.dead_letter d
   WHERE d.id = ANY (r.dead_letter_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
   ORDER BY d.id FOR UPDATE;
  SELECT count(*) INTO v_ok
    FROM unnest(r.dead_letter_ids, r.payload_digests) AS i(id, digest)
    JOIN ops.dead_letter d ON d.id = i.id AND d.payload_digest = i.digest
                          AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
   WHERE d.state = 'held';
  IF v_ok <> cardinality(r.dead_letter_ids) THEN
    RAISE EXCEPTION 'at least one dead letter is no longer held' USING ERRCODE = 'DL409';
  END IF;

  IF coalesce(cardinality(p_audit_events), 0) <> cardinality(r.dead_letter_ids)
     OR (SELECT count(DISTINCT e #>> '{data,resource,id}') FROM unnest(p_audit_events) e)
        <> cardinality(r.dead_letter_ids) THEN
    RAISE EXCEPTION 'a discard needs one audit event for each dead letter' USING ERRCODE = 'insufficient_privilege';
  END IF;
  FOREACH v_event IN ARRAY p_audit_events LOOP
    IF (v_event #>> '{data,resource,id}')::uuid <> ALL (r.dead_letter_ids) THEN
      RAISE EXCEPTION 'the audit event does not describe this change' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM ops.assert_custody_audit_event(v_event, p_tenant_id, 'messaging.dead-letter.discarded',
      'user', p_executor, 'dead-letter', v_event #>> '{data,resource,id}', r.reason);
  END LOOP;

  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    SELECT (e ->> 'id')::uuid, e ->> 'type', e, p_traceparent FROM unnest(p_audit_events) e;
  UPDATE ops.privileged_request q SET state = 'executed', closed_at = now(), closed_by = p_executor
   WHERE q.id = r.id;
  -- D-7: the payload goes, the metadata and the digest of what was discarded stay.
  RETURN QUERY
    UPDATE ops.dead_letter d
       SET state = 'discarded', discard_request = r.id, discarded_at = now(),
           payload = '\x'::bytea, payload_purged_at = now()
     WHERE d.id = ANY (r.dead_letter_ids) AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
    RETURNING d.id;
END;
$$;

-- The expiry sweep: ids only, platform-wide; each request is then closed in its owner's scope.
CREATE FUNCTION ops.due_privileged_requests(p_limit integer)
  RETURNS TABLE (id uuid, tenant_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT ops.tenant_context_all() THEN
    RAISE EXCEPTION 'the expiry sweep needs platform-wide scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
    SELECT q.id, q.tenant_id FROM ops.privileged_request q
     WHERE (q.state = 'pending' AND now() >= q.expires_at)
        OR (q.state = 'approved' AND now() >= q.execute_before)
     ORDER BY q.expires_at
     LIMIT least(greatest(coalesce(p_limit, 100), 1), 500);
END;
$$;

CREATE FUNCTION ops.expire_privileged_request(
  p_request uuid, p_tenant_id uuid, p_audit_event jsonb, p_traceparent text
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE r ops.privileged_request;
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  SELECT * INTO r FROM ops.privileged_request q
   WHERE q.id = p_request AND q.tenant_id IS NOT DISTINCT FROM p_tenant_id FOR UPDATE;
  IF NOT FOUND OR NOT ((r.state = 'pending' AND now() >= r.expires_at)
                       OR (r.state = 'approved' AND now() >= r.execute_before)) THEN
    RETURN false;
  END IF;
  PERFORM ops.assert_custody_audit_event(p_audit_event, p_tenant_id, 'messaging.dead-letter.request-expired',
    'service', 'custody-service', 'dead-letter-request', p_request::text, NULL);
  INSERT INTO ops.outbox (id, event_type, envelope, traceparent)
    VALUES ((p_audit_event ->> 'id')::uuid, p_audit_event ->> 'type', p_audit_event, p_traceparent);
  UPDATE ops.privileged_request q SET state = 'expired', closed_at = now(), closed_by = 'custody-service'
   WHERE q.id = r.id;
  RETURN true;
END;
$$;

-- Lists the requests of one owner (no payloads; the canonical text, so an approver can check it).
CREATE FUNCTION ops.list_privileged_requests(p_tenant_id uuid, p_state text, p_limit integer)
  RETURNS TABLE (
    id uuid, action text, tenant_id uuid, dead_letter_ids uuid[], reason text, requested_by text,
    canonical text, digest bytea, requested_at timestamptz, expires_at timestamptz, state text,
    approved_by text, approved_at timestamptz, execute_before timestamptz, closed_at timestamptz,
    closed_by text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  RETURN QUERY
    SELECT q.id, q.action, q.tenant_id, q.dead_letter_ids, q.reason, q.requested_by, q.canonical, q.digest,
           q.requested_at, q.expires_at, q.state, q.approved_by, q.approved_at, q.execute_before,
           q.closed_at, q.closed_by
      FROM ops.privileged_request q
     WHERE q.tenant_id IS NOT DISTINCT FROM p_tenant_id AND (p_state IS NULL OR q.state = p_state)
     ORDER BY q.requested_at DESC
     LIMIT least(greatest(coalesce(p_limit, 50), 1), 200);
END;
$$;

-- Retention (D-2, D-3). Platform-wide: it reaches every owner, and only rows whose time has come.
CREATE FUNCTION ops.apply_custody_retention(p_limit integer)
  RETURNS TABLE (payloads_purged integer, dead_letters_deleted integer, requests_deleted integer)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit   integer := least(greatest(coalesce(p_limit, 500), 1), 5000);
  v_purged  integer;
  v_letters integer;
  v_reqs    integer;
  v_ids     uuid[];
BEGIN
  IF NOT ops.tenant_context_all() THEN
    RAISE EXCEPTION 'retention needs platform-wide scope' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- D-2: a released payload 30 days after its release. Held and replaying ones are never purged.
  UPDATE ops.dead_letter d SET payload = '\x'::bytea, payload_purged_at = now()
   WHERE d.id IN (SELECT x.id FROM ops.dead_letter x
                   WHERE x.state = 'replayed' AND x.payload_purged_at IS NULL
                     AND x.replayed_at < now() - interval '30 days'
                   ORDER BY x.replayed_at LIMIT v_limit);
  GET DIAGNOSTICS v_purged = ROW_COUNT;

  -- D-3: metadata of terminal dead letters 400 days after they became terminal, with their replay records.
  SELECT coalesce(array_agg(y.id), '{}') INTO v_ids FROM (
    SELECT x.id FROM ops.dead_letter x
     WHERE x.state IN ('replayed', 'discarded')
       AND coalesce(x.discarded_at, x.replayed_at) < now() - interval '400 days'
       AND NOT EXISTS (SELECT 1 FROM ops.dead_letter_replay r
                        WHERE r.dead_letter_id = x.id
                          AND coalesce(r.finished_at, r.requested_at) >= now() - interval '400 days')
     ORDER BY x.id LIMIT v_limit) y;
  DELETE FROM ops.dead_letter_replay r WHERE r.dead_letter_id = ANY (v_ids);
  DELETE FROM ops.dead_letter d WHERE d.id = ANY (v_ids);
  GET DIAGNOSTICS v_letters = ROW_COUNT;

  -- D-3: closed requests and their decisions 400 days after they closed.
  DELETE FROM ops.privileged_decision dc
   USING ops.privileged_request q
   WHERE dc.request_id = q.id AND q.state NOT IN ('pending', 'approved')
     AND q.closed_at < now() - interval '400 days' AND dc.decided_at < now() - interval '400 days';
  DELETE FROM ops.privileged_request q
   WHERE q.id IN (SELECT x.id FROM ops.privileged_request x
                   WHERE x.state NOT IN ('pending', 'approved') AND x.closed_at < now() - interval '400 days'
                     AND NOT EXISTS (SELECT 1 FROM ops.privileged_decision dc WHERE dc.request_id = x.id)
                   ORDER BY x.closed_at LIMIT v_limit);
  GET DIAGNOSTICS v_reqs = ROW_COUNT;
  RETURN QUERY SELECT v_purged, v_letters, v_reqs;
END;
$$;

-- The list shows discards and purges. Its result type changes, so it is dropped and created again;
-- database/src/roles.ts gives it back to atlas_ops_definer after the migration.
DROP FUNCTION ops.list_dead_letters(uuid, text, integer);
CREATE FUNCTION ops.list_dead_letters(p_tenant_id uuid, p_state text, p_limit integer)
  RETURNS TABLE (
    id uuid, subscription text, tenant_id uuid, attribution text, message_id text, event_type text,
    event_source text, correlation_id text, producer text, death_reason text, payload_bytes integer,
    replays integer, state text, held_at timestamptz, replaying_since timestamptz,
    replayed_at timestamptz, discarded_at timestamptz, payload_purged boolean)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  RETURN QUERY
    SELECT d.id, d.subscription, d.tenant_id, d.attribution, d.message_id, d.event_type,
           d.event_source, d.correlation_id, d.producer, d.death_reason, octet_length(d.payload),
           d.replays, d.state, d.held_at, d.replaying_since, d.replayed_at, d.discarded_at,
           d.payload_purged_at IS NOT NULL
      FROM ops.dead_letter d
     WHERE d.tenant_id IS NOT DISTINCT FROM p_tenant_id AND (p_state IS NULL OR d.state = p_state)
     ORDER BY d.held_at DESC, d.id
     LIMIT least(greatest(p_limit, 1), 200);
END;
$$;
REVOKE ALL ON FUNCTION ops.list_dead_letters(uuid, text, integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION ops.jcs_string(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.uuids_sorted_distinct(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.privileged_request_canonical(text, uuid, uuid[], bytea[], text, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.guard_privileged_request() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.guard_privileged_decision() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.guard_dead_letter() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.guard_dead_letter_replay() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.assert_custody_audit_event(jsonb, uuid, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.dead_letter_replayable(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.assert_operator(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.lock_approved_request(uuid, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.create_privileged_request(uuid, text, uuid, uuid[], text, text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.decide_privileged_request(uuid, uuid, text, text, bytea, timestamptz, text[], text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.cancel_privileged_request(uuid, uuid, text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.execute_replay_request(uuid, uuid, text, jsonb[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.execute_discard_request(uuid, uuid, text, jsonb[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.due_privileged_requests(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.expire_privileged_request(uuid, uuid, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.list_privileged_requests(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.apply_custody_retention(integer) FROM PUBLIC;

-- Down Migration
-- Refuses while any request or discarded dead letter exists: they are the evidence of decisions taken.
DO $$
BEGIN
  ALTER TABLE ops.privileged_request NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE ops.dead_letter NO FORCE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM ops.privileged_request) OR EXISTS (SELECT 1 FROM ops.dead_letter WHERE state = 'discarded'
     OR payload_purged_at IS NOT NULL) THEN
    RAISE EXCEPTION 'privileged requests or discarded dead letters exist: rolling back would destroy evidence';
  END IF;
  ALTER TABLE ops.dead_letter FORCE ROW LEVEL SECURITY;
END $$;
DROP FUNCTION ops.apply_custody_retention(integer);
DROP FUNCTION ops.list_dead_letters(uuid, text, integer);
CREATE FUNCTION ops.list_dead_letters(p_tenant_id uuid, p_state text, p_limit integer)
  RETURNS TABLE (
    id uuid, subscription text, tenant_id uuid, attribution text, message_id text, event_type text,
    event_source text, correlation_id text, producer text, death_reason text, payload_bytes integer,
    replays integer, state text, held_at timestamptz, replaying_since timestamptz,
    replayed_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  RETURN QUERY
    SELECT d.id, d.subscription, d.tenant_id, d.attribution, d.message_id, d.event_type,
           d.event_source, d.correlation_id, d.producer, d.death_reason, octet_length(d.payload),
           d.replays, d.state, d.held_at, d.replaying_since, d.replayed_at
      FROM ops.dead_letter d
     WHERE d.tenant_id IS NOT DISTINCT FROM p_tenant_id AND (p_state IS NULL OR d.state = p_state)
     ORDER BY d.held_at DESC, d.id
     LIMIT least(greatest(p_limit, 1), 200);
END;
$$;
REVOKE ALL ON FUNCTION ops.list_dead_letters(uuid, text, integer) FROM PUBLIC;
DROP FUNCTION ops.list_privileged_requests(uuid, text, integer);
DROP FUNCTION ops.expire_privileged_request(uuid, uuid, jsonb, text);
DROP FUNCTION ops.due_privileged_requests(integer);
DROP FUNCTION ops.execute_discard_request(uuid, uuid, text, jsonb[], text);
DROP FUNCTION ops.execute_replay_request(uuid, uuid, text, jsonb[], text);
DROP FUNCTION ops.cancel_privileged_request(uuid, uuid, text, jsonb, text);
DROP FUNCTION ops.decide_privileged_request(uuid, uuid, text, text, bytea, timestamptz, text[], text, jsonb, text);
DROP FUNCTION ops.create_privileged_request(uuid, text, uuid, uuid[], text, text, jsonb, text);
DROP FUNCTION ops.lock_approved_request(uuid, uuid, text, text);
DROP FUNCTION ops.assert_operator(text);
DROP FUNCTION ops.dead_letter_replayable(uuid);
DROP FUNCTION ops.assert_custody_audit_event(jsonb, uuid, text, text, text, text, text, text);
DROP TRIGGER dead_letter_replay_guard ON ops.dead_letter_replay;
DROP TRIGGER dead_letter_guard ON ops.dead_letter;
DROP FUNCTION ops.guard_dead_letter_replay();
DROP FUNCTION ops.guard_dead_letter();
DROP TABLE ops.privileged_decision;
DROP TABLE ops.privileged_request;
DROP FUNCTION ops.guard_privileged_decision();
DROP FUNCTION ops.guard_privileged_request();
DROP FUNCTION ops.privileged_request_canonical(text, uuid, uuid[], bytea[], text, uuid, text);
DROP FUNCTION ops.uuids_sorted_distinct(uuid[]);
DROP FUNCTION ops.jcs_string(text);
ALTER TABLE ops.dead_letter_replay DROP COLUMN approved_by;
ALTER TABLE ops.dead_letter
  DROP CONSTRAINT dead_letter_state_fields,
  DROP CONSTRAINT dead_letter_state,
  DROP COLUMN payload_purged_at,
  DROP COLUMN discarded_at,
  DROP COLUMN discard_request,
  ADD CONSTRAINT dead_letter_state CHECK (state IN ('held', 'replaying', 'replayed')),
  ADD CONSTRAINT dead_letter_state_fields CHECK (
    (state = 'held') = (replay_request IS NULL)
    AND (state = 'held') = (replaying_since IS NULL)
    AND (state = 'replayed') = (replayed_at IS NOT NULL));
DROP TABLE ops.approval_policy;
DELETE FROM ops.platform_access_reason r
 WHERE r.reason IN ('dead-letter.request-sweep', 'dead-letter.retention', 'dead-letter.platform-request')
   AND NOT EXISTS (SELECT 1 FROM ops.platform_access_log l WHERE l.reason = r.reason);
