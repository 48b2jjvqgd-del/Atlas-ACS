-- Owner: custody-service
-- F-02 / ADR-039, slice A: custody of dead letters with tenant isolation.
--
-- A dead letter is taken off its broker queue into ops.dead_letter, where it belongs to one issuer,
-- to the platform, or (when it cannot be attributed safely) to nobody. From then on:
--   * no login has any privilege on the table, the platform login included. The functions below are
--     the only way in. Row-level security is FORCED, so it binds the functions too, although they
--     run as the owner: each sees exactly what the calling transaction's context allows;
--   * the list returns metadata, never a payload;
--   * a payload leaves the table only through request_dead_letter_replay: one issuer (or the
--     platform) at a time, for a named operator with a reason, and with one audit event per dead
--     letter, stored in the same transaction. Without the events there is no replay.

-- Up Migration
INSERT INTO ops.platform_access_reason (reason, routine, description) VALUES
  ('outbox.relay', true, 'Outbox relay: claim, publish, mark and set aside rows of every tenant and the platform; retention clean-up; backlog counts (P1).'),
  ('denial.platform-chain', true, 'Append an access-denied audit entry that belongs to no tenant (platform chain) to the outbox (P2).'),
  ('dead-letter.ingest', true, 'Take dead letters of any tenant from a dead-letter queue into custody (P9).'),
  ('dead-letter.platform-read', false, 'Counts of held dead letters per issuer, and the list of those that belong to no issuer (P10).'),
  ('dead-letter.platform-replay', false, 'Replay dead letters that belong to the platform, never to an issuer (P11).');

CREATE TABLE ops.outbox (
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
CREATE INDEX outbox_pending_idx ON ops.outbox (relay_sequence) WHERE published_at IS NULL;
COMMENT ON TABLE ops.outbox IS
  'Transactional outbox of custody-service. Row-level security: tenant contexts append their own rows only; everything else needs platform-wide scope.';
COMMENT ON COLUMN ops.outbox.tenant_id IS
  'Owning tenant, derived from envelope.tenantid (never written directly). NULL for platform rows.';

ALTER TABLE ops.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE ops.outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_append ON ops.outbox FOR INSERT
  WITH CHECK (
    (SELECT ops.tenant_context_all())
    OR (tenant_id IS NOT NULL AND tenant_id = ANY ((SELECT ops.tenant_context_ids())::uuid[]))
  );
CREATE POLICY outbox_platform_read ON ops.outbox FOR SELECT
  USING ((SELECT ops.tenant_context_all()));
CREATE POLICY outbox_platform_update ON ops.outbox FOR UPDATE
  USING ((SELECT ops.tenant_context_all()))
  WITH CHECK ((SELECT ops.tenant_context_all()));
CREATE POLICY outbox_platform_delete ON ops.outbox FOR DELETE
  USING ((SELECT ops.tenant_context_all()));

CREATE TABLE ops.dead_letter (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription      text        NOT NULL,
  tenant_id         uuid,
  attribution       text        NOT NULL,
  message_id        text,
  event_type        text,
  event_source      text,
  correlation_id    text,
  producer          text,
  producer_verified boolean     NOT NULL,
  death_reason      text,
  payload           bytea       NOT NULL,
  payload_digest    bytea       NOT NULL,
  headers           jsonb       NOT NULL,
  properties        jsonb       NOT NULL,
  replays           integer     NOT NULL,
  state             text        NOT NULL DEFAULT 'held',
  held_at           timestamptz NOT NULL DEFAULT now(),
  replay_request    uuid,
  replaying_since   timestamptz,
  replayed_at       timestamptz,
  CONSTRAINT dead_letter_once UNIQUE (subscription, payload_digest, replays),
  CONSTRAINT dead_letter_state CHECK (state IN ('held', 'replaying', 'replayed')),
  CONSTRAINT dead_letter_state_fields CHECK (
    (state = 'held') = (replay_request IS NULL)
    AND (state = 'held') = (replaying_since IS NULL)
    AND (state = 'replayed') = (replayed_at IS NOT NULL)),
  CONSTRAINT dead_letter_attribution
    CHECK (attribution IN ('tenant', 'platform', 'unverified', 'conflicting', 'unreadable')),
  CONSTRAINT dead_letter_tenant CHECK ((attribution = 'tenant') = (tenant_id IS NOT NULL)),
  CONSTRAINT dead_letter_owner_verified
    CHECK (attribution NOT IN ('tenant', 'platform') OR producer_verified),
  CONSTRAINT dead_letter_replays CHECK (replays >= 0)
);
CREATE INDEX dead_letter_owner_idx ON ops.dead_letter (tenant_id, state, held_at);
COMMENT ON TABLE ops.dead_letter IS
  'Dead letters in custody (ADR-039). No login has any privilege on it; only the dead-letter functions read or write it, under forced row-level security.';
COMMENT ON COLUMN ops.dead_letter.attribution IS
  'Whose it is: tenant or platform when the broker vouched for the sender and the event is consistent; otherwise why it could not be attributed. Only tenant and platform can be replayed.';

CREATE TABLE ops.dead_letter_replay (
  id             uuid        NOT NULL,
  dead_letter_id uuid        NOT NULL REFERENCES ops.dead_letter (id),
  tenant_id      uuid,
  operator       text        NOT NULL,
  reason         text        NOT NULL,
  audit_event_id uuid        NOT NULL,
  requested_at   timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  published      boolean,
  PRIMARY KEY (id, dead_letter_id),
  CONSTRAINT dead_letter_replay_finished CHECK ((finished_at IS NULL) = (published IS NULL))
);
CREATE INDEX dead_letter_replay_letter_idx ON ops.dead_letter_replay (dead_letter_id);
COMMENT ON TABLE ops.dead_letter_replay IS
  'Every replay of a dead letter: who, why, when, whether it reached the broker, and its audit event.';

DO $$
DECLARE grantee text; target regclass;
BEGIN
  FOREACH target IN ARRAY ARRAY['ops.dead_letter', 'ops.dead_letter_replay']::regclass[] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY custody_isolation ON %s
         USING ((SELECT ops.tenant_context_all()) OR tenant_id = ANY ((SELECT ops.tenant_context_ids())::uuid[]))
         WITH CHECK ((SELECT ops.tenant_context_all()) OR tenant_id = ANY ((SELECT ops.tenant_context_ids())::uuid[]))',
      target);
    -- Default privileges may already have granted the service logins DML; migrations name no role.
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

-- The functions below each name the owner they work for: an issuer, or NULL for the platform. An
-- issuer's rows can be reached only from that one issuer's own context. A platform-wide context,
-- which could see them, is refused, so "the platform's dead letters" never means "everyone's".
CREATE FUNCTION ops.assert_custody_context(p_tenant_id uuid) RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_tenant_id IS NULL THEN
    IF NOT ops.tenant_context_all() THEN
      RAISE EXCEPTION 'dead letters without an issuer need platform-wide scope'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF ops.tenant_context_ids() IS DISTINCT FROM ARRAY[p_tenant_id] THEN
    RAISE EXCEPTION 'dead letters of an issuer need the context of that issuer alone'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION ops.assert_custody_context(uuid) FROM PUBLIC;

-- Takes one dead letter into custody. The owner is derived here from the payload, not taken from
-- the caller. False when it is already there: the broker delivers again after a lost acknowledgement.
CREATE FUNCTION ops.ingest_dead_letter(
  p_subscription text, p_message_id text, p_payload bytea, p_headers jsonb, p_properties jsonb,
  p_producer text, p_producer_verified boolean, p_replays integer, p_death_reason text
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_event       jsonb;
  v_envelope    uuid;
  v_data        uuid;
  v_attribution text;
  v_tenant      uuid;
BEGIN
  PERFORM ops.assert_custody_context(NULL);
  BEGIN
    v_event := convert_from(p_payload, 'UTF8')::jsonb;
    IF jsonb_typeof(v_event) IS DISTINCT FROM 'object'
       OR jsonb_typeof(v_event -> 'data') IS DISTINCT FROM 'object' THEN
      v_event := NULL;
    ELSE
      v_envelope := (v_event ->> 'tenantid')::uuid;
      v_data := (v_event #>> '{data,tenantId}')::uuid;
    END IF;
  EXCEPTION WHEN data_exception OR program_limit_exceeded THEN
    v_event := NULL;
  END;
  IF v_event IS NULL THEN
    v_attribution := 'unreadable';
  ELSIF NOT coalesce(p_producer_verified, false) THEN
    v_attribution := 'unverified';
  ELSIF v_envelope <> v_data THEN
    v_attribution := 'conflicting';
  ELSE
    v_tenant := coalesce(v_envelope, v_data);
    v_attribution := CASE WHEN v_tenant IS NULL THEN 'platform' ELSE 'tenant' END;
  END IF;
  INSERT INTO ops.dead_letter
    (subscription, tenant_id, attribution, message_id, event_type, event_source, correlation_id,
     producer, producer_verified, death_reason, payload, payload_digest, headers, properties, replays)
  VALUES
    (p_subscription, v_tenant, v_attribution, left(p_message_id, 200),
     left(v_event ->> 'type', 200), left(v_event ->> 'source', 200),
     left(v_event ->> 'correlationid', 128), left(p_producer, 200),
     coalesce(p_producer_verified, false), left(p_death_reason, 64), p_payload, sha256(p_payload),
     p_headers, p_properties, p_replays)
  ON CONFLICT ON CONSTRAINT dead_letter_once DO NOTHING;
  RETURN FOUND;
END;
$$;

-- Metadata of one owner's dead letters, newest first. No payload, headers or properties.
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

-- How many dead letters each owner has, so that staff know where to look. Counts only.
CREATE FUNCTION ops.dead_letter_summary()
  RETURNS TABLE (tenant_id uuid, attribution text, state text, dead_letters integer, oldest_held_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_custody_context(NULL);
  RETURN QUERY
    SELECT d.tenant_id, d.attribution, d.state, count(*)::integer, min(d.held_at)
      FROM ops.dead_letter d
     GROUP BY d.tenant_id, d.attribution, d.state
     ORDER BY min(d.held_at);
END;
$$;

-- Releases dead letters of one owner for replay: all of them or none. SQLSTATE DL404: one of them is
-- not this owner's (or does not exist). DL409: one cannot be replayed now.
CREATE FUNCTION ops.request_dead_letter_replay(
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

-- Records the outcome of one replayed dead letter: published, or returned to custody.
CREATE FUNCTION ops.finish_dead_letter_replay(
  p_request uuid, p_tenant_id uuid, p_id uuid, p_published boolean
) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_custody_context(p_tenant_id);
  IF p_published IS NULL THEN
    RAISE EXCEPTION 'a replay was published or it was not' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE ops.dead_letter d
     SET state = CASE WHEN p_published THEN 'replayed' ELSE 'held' END,
         replayed_at = CASE WHEN p_published THEN now() END,
         replay_request = CASE WHEN p_published THEN d.replay_request END,
         replaying_since = CASE WHEN p_published THEN d.replaying_since END
   WHERE d.id = p_id AND d.tenant_id IS NOT DISTINCT FROM p_tenant_id
     AND d.state = 'replaying' AND d.replay_request = p_request;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE ops.dead_letter_replay r
     SET finished_at = now(), published = p_published
   WHERE r.id = p_request AND r.dead_letter_id = p_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION ops.ingest_dead_letter(text, text, bytea, jsonb, jsonb, text, boolean, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.list_dead_letters(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.dead_letter_summary() FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.request_dead_letter_replay(uuid, uuid, uuid[], text, text, jsonb[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.finish_dead_letter_replay(uuid, uuid, uuid, boolean) FROM PUBLIC;

-- Down Migration
-- Refuses while dead letters are in custody: the table is then their only copy.
DO $$
BEGIN
  -- Forced row-level security hides the rows from the owner as well, so lift it for the check.
  ALTER TABLE ops.dead_letter NO FORCE ROW LEVEL SECURITY;
  IF EXISTS (SELECT 1 FROM ops.dead_letter WHERE state <> 'replayed') THEN
    RAISE EXCEPTION 'dead letters are still in custody: replay or export them first';
  END IF;
END $$;
DROP FUNCTION ops.finish_dead_letter_replay(uuid, uuid, uuid, boolean);
DROP FUNCTION ops.request_dead_letter_replay(uuid, uuid, uuid[], text, text, jsonb[], text);
DROP FUNCTION ops.dead_letter_summary();
DROP FUNCTION ops.list_dead_letters(uuid, text, integer);
DROP FUNCTION ops.ingest_dead_letter(text, text, bytea, jsonb, jsonb, text, boolean, integer, text);
DROP FUNCTION ops.assert_custody_context(uuid);
DROP TABLE ops.dead_letter_replay;
DROP TABLE ops.dead_letter;
DROP TABLE ops.outbox;
DELETE FROM ops.platform_access_reason r
 WHERE NOT EXISTS (SELECT 1 FROM ops.platform_access_log l WHERE l.reason = r.reason);
