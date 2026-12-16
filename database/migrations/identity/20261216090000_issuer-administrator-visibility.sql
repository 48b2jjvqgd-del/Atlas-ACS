-- Owner: identity-service
-- F-08 with F-02 / D-15 (ADR-036, ADR-043): the last-administrator rule must not reveal whether an
-- invited person already had an account.
--
-- 20261211100000_issuer-last-administrator.sql counted every `active` account holding the
-- issuer-administrator role, and left the removal of an `invited` account unchecked. With
-- asynchronous invitations both tell a new account from an existing one:
--
--   * Removal. An issuer without another administrator invites somebody as administrator and
--     withdraws the invitation. For a new account (`invited`) that succeeded; for an account that
--     already existed (`active`) it was refused.
--   * Count. An issuer invites somebody as administrator and then tries to demote its only real
--     administrator. With an existing account that succeeded; with a new one it was refused. It
--     also left the issuer with an administrator who had never agreed to be one.
--
-- An administrator now counts, on both sides, only once the issuer itself sees them as active:
-- signed in since the membership began (`last_sign_in_at >= member_since`), the condition the
-- issuer's user list uses. member_since is a column of the membership, so the answer does not depend
-- on the invitation row, which the withdrawing transaction has already deleted when the deferred
-- check runs.
--
-- last_sign_in_at now decides who counts, so it can no longer move backwards or be cleared.

-- Up Migration
CREATE FUNCTION identity.issuer_sees_active_administrator(
  p_status text, p_last_sign_in_at timestamptz, p_member_since timestamptz
) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT (p_status = 'active' AND p_last_sign_in_at >= p_member_since) IS TRUE;
$$;
REVOKE ALL ON FUNCTION identity.issuer_sees_active_administrator(text, timestamptz, timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION identity.assert_issuer_keeps_administrator(p_tenant_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  remaining integer;
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'issuer administrator changes need READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('atlas.identity.issuer-administrators:' || p_tenant_id::text, 0));
  SELECT count(*) INTO remaining
    FROM (SELECT 1
            FROM identity.tenant_role_assignment a
            JOIN identity.user_account u ON u.id = a.user_id
           WHERE a.tenant_id = p_tenant_id
             AND a.role_key = 'issuer-administrator'
             AND identity.issuer_sees_active_administrator(u.status, u.last_sign_in_at, a.member_since)
         ) AS administrators;
  IF remaining = 0 THEN
    RAISE EXCEPTION 'issuer % must keep at least one active issuer administrator', p_tenant_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'issuer_last_administrator',
            DETAIL = p_tenant_id::text;
  END IF;
END;
$$;

-- Somebody who has not signed in since joining never was an active administrator here, whatever the
-- account's status, so taking the role away needs no check.
CREATE OR REPLACE FUNCTION identity.issuer_administrator_assignment_removed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identity.user_account u
                  WHERE u.id = OLD.user_id
                    AND (u.status = 'invited' OR (u.last_sign_in_at >= OLD.member_since) IS NOT TRUE)) THEN
    PERFORM identity.assert_issuer_keeps_administrator(OLD.tenant_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION identity.issuer_administrator_deactivated() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN
    SELECT DISTINCT a.tenant_id FROM identity.tenant_role_assignment a
     WHERE a.user_id = NEW.id AND a.role_key = 'issuer-administrator'
       AND OLD.last_sign_in_at >= a.member_since
     ORDER BY a.tenant_id
  LOOP
    PERFORM identity.assert_issuer_keeps_administrator(tenant);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE FUNCTION identity.enforce_last_sign_in_forward() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.last_sign_in_at IS NOT NULL
     AND (NEW.last_sign_in_at IS NULL OR NEW.last_sign_in_at < OLD.last_sign_in_at) THEN
    RAISE EXCEPTION 'the last sign-in cannot move backwards'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'user_account_last_sign_in_forward';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION identity.enforce_last_sign_in_forward() FROM PUBLIC;

-- Every SECURITY DEFINER function is private (T-ISO-07); these two were left executable by PUBLIC.
REVOKE ALL ON FUNCTION identity.issuer_administrator_assignment_removed() FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.issuer_administrator_deactivated() FROM PUBLIC;

CREATE TRIGGER user_account_last_sign_in_forward
  BEFORE UPDATE OF last_sign_in_at ON identity.user_account
  FOR EACH ROW EXECUTE FUNCTION identity.enforce_last_sign_in_forward();

-- Down Migration
DROP TRIGGER user_account_last_sign_in_forward ON identity.user_account;
DROP FUNCTION identity.enforce_last_sign_in_forward();
-- The two revocations above are kept: rolling back does not make these functions public again.

CREATE OR REPLACE FUNCTION identity.assert_issuer_keeps_administrator(p_tenant_id uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  remaining integer;
BEGIN
  IF current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'issuer administrator changes need READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('atlas.identity.issuer-administrators:' || p_tenant_id::text, 0));
  SELECT count(*) INTO remaining
    FROM (SELECT 1
            FROM identity.tenant_role_assignment a
            JOIN identity.user_account u ON u.id = a.user_id
           WHERE a.tenant_id = p_tenant_id
             AND a.role_key = 'issuer-administrator'
             AND u.status = 'active') AS administrators;
  IF remaining = 0 THEN
    RAISE EXCEPTION 'issuer % must keep at least one active issuer administrator', p_tenant_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'issuer_last_administrator',
            DETAIL = p_tenant_id::text;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION identity.issuer_administrator_assignment_removed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identity.user_account u
                  WHERE u.id = OLD.user_id AND u.status = 'invited') THEN
    PERFORM identity.assert_issuer_keeps_administrator(OLD.tenant_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION identity.issuer_administrator_deactivated() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN
    SELECT DISTINCT a.tenant_id FROM identity.tenant_role_assignment a
     WHERE a.user_id = NEW.id AND a.role_key = 'issuer-administrator'
     ORDER BY a.tenant_id
  LOOP
    PERFORM identity.assert_issuer_keeps_administrator(tenant);
  END LOOP;
  RETURN NULL;
END;
$$;

DROP FUNCTION identity.issuer_sees_active_administrator(text, timestamptz, timestamptz);
