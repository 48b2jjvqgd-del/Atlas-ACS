-- Owner: identity-service
-- F-08 (ADR-036, revised): every issuer keeps at least one active issuer administrator.
--
-- identity-service refuses to remove, demote or disable an issuer's last active
-- `issuer-administrator`. This migration enforces the same rule in the database, so it holds if a
-- code path skips the service check and when two administrators are demoted at the same time.
--
--   * Deferred constraint triggers are checked at commit, so a transaction may replace a user's
--     roles in one step (delete, then insert), as identity-service does.
--   * The check takes a transaction-scoped advisory lock per issuer, held until commit, so the
--     checks of concurrent transactions run one after another. Under READ COMMITTED (the services'
--     level) each check reads after the previous transaction committed: of two concurrent
--     demotions the first commits and the second finds no administrator left and is refused.
--     SERIALIZABLE detects the same conflict itself (serialisation failure). REPEATABLE READ would
--     read a stale snapshot, so the check refuses to run under it (fails closed) with SQLSTATE
--     25000 (invalid_transaction_state) and no constraint name, so it is never mistaken for a
--     last-administrator refusal. It takes no row locks: locking another administrator's row would
--     deadlock with a concurrent demotion.
--   * A last-administrator refusal is SQLSTATE 23514 (check_violation) with constraint name
--     issuer_last_administrator and the issuer id as its DETAIL.
--   * Removing the role of an account that is still `invited` (never signed in) is not checked: it
--     was never an active administrator. An account can therefore no longer return to `invited`,
--     which would otherwise let a transaction slip an active administrator past the check.
--   * The rule holds for issuers in every status, onboarding included (owner decision,
--     12 December 2026): it never requires an issuer to have an administrator, it only stops the
--     last active one being removed, demoted or disabled. identity-service cannot read issuer
--     status (issuer schema), and offboarded issuers are frozen by identity-service (ADR-036,
--     rule 5).
--
-- The two trigger functions are SECURITY DEFINER (owned by the migrator, which row-level security
-- does not restrict) so they see every membership of the issuer whatever tenant context the
-- calling transaction declared; trigger functions cannot be called directly. The shared check,
-- assert_issuer_keeps_administrator, is SECURITY INVOKER: called from a trigger it runs with the
-- trigger function's (migrator's) rights, but a direct call by a service role runs with that
-- role's rights under row-level security, so it cannot reveal another issuer's administrators.
-- (Service roles are granted EXECUTE on every function after each migration, so REVOKE alone
-- would not keep it from them.)

-- Up Migration
CREATE FUNCTION identity.assert_issuer_keeps_administrator(p_tenant_id uuid) RETURNS void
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
REVOKE ALL ON FUNCTION identity.assert_issuer_keeps_administrator(uuid) FROM PUBLIC;

-- An issuer-administrator assignment was deleted or changed.
CREATE FUNCTION identity.issuer_administrator_assignment_removed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identity.user_account u
                  WHERE u.id = OLD.user_id AND u.status = 'invited') THEN
    PERFORM identity.assert_issuer_keeps_administrator(OLD.tenant_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER issuer_last_administrator
  AFTER DELETE OR UPDATE ON identity.tenant_role_assignment
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.role_key = 'issuer-administrator')
  EXECUTE FUNCTION identity.issuer_administrator_assignment_removed();

-- An active account was disabled: every issuer it administers must keep another administrator.
CREATE FUNCTION identity.issuer_administrator_deactivated() RETURNS trigger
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

CREATE CONSTRAINT TRIGGER issuer_last_administrator
  AFTER UPDATE OF status ON identity.user_account
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status IS DISTINCT FROM 'active')
  EXECUTE FUNCTION identity.issuer_administrator_deactivated();

-- `invited` means "never signed in"; an account never returns to it.
CREATE FUNCTION identity.enforce_user_account_not_reinvited() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status = 'invited' AND OLD.status IS DISTINCT FROM 'invited' THEN
    RAISE EXCEPTION 'an account cannot return to invited'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'user_account_not_reinvited';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER user_account_not_reinvited
  BEFORE UPDATE OF status ON identity.user_account
  FOR EACH ROW EXECUTE FUNCTION identity.enforce_user_account_not_reinvited();

COMMENT ON FUNCTION identity.assert_issuer_keeps_administrator(uuid) IS
  'F-08 (ADR-036): refuses, at commit, a change that leaves an issuer without an active issuer-administrator.';

-- Down Migration
DROP TRIGGER user_account_not_reinvited ON identity.user_account;
DROP FUNCTION identity.enforce_user_account_not_reinvited();
DROP TRIGGER issuer_last_administrator ON identity.user_account;
DROP FUNCTION identity.issuer_administrator_deactivated();
DROP TRIGGER issuer_last_administrator ON identity.tenant_role_assignment;
DROP FUNCTION identity.issuer_administrator_assignment_removed();
DROP FUNCTION identity.assert_issuer_keeps_administrator(uuid);
