-- Owner: identity-service
-- F-02 tenant isolation (gap G-2): row-level security on the user directory and the platform-only
-- identity tables.
--
-- Mechanism: option U-A in docs/security/LIFECYCLE_BLOCKER_REGISTER.md (workstream F02-TI), with
-- one declared cross-tenant lookup for invitations (D-9, ADR-042). The lookup returns only the id of
-- the account with exactly that email: identity-service needs it to add an existing account to an
-- issuer, and never passes the fact that it exists, or its status, back to the issuer (D-15,
-- ADR-043).
--
-- Before this migration identity.user_account had no row-level security, so in a tenant context
-- findUser() and findUserByEmail() returned users of any issuer, and the tenant routes relied on a
-- later application check alone. platform_role_assignment and idp_event_cursor had none either.
--
-- identity.user_account (a user may belong to several issuers; platform users belong to none):
--   SELECT   platform-wide scope, or the user has a membership in a declared tenant. The
--            membership sub-query is itself subject to the tenant_role_assignment policy.
--   INSERT   platform-wide scope, or a declared (non-empty) tenant context. A user created in a
--            tenant context must hold a membership in one of its tenants when the transaction
--            commits (deferred constraint trigger), so a tenant context cannot create users that
--            belong to nobody or only to another tenant.
--   UPDATE, DELETE   platform-wide scope only (status, sign-in and platform administration).
--
-- identity.user_directory_lookup(email): the one declared cross-tenant read. It answers "which
-- account, if any, has exactly this email?" with the id only, and refuses to run without a declared
-- context. Used by the invitation paths.
--
-- identity.platform_role_assignment and identity.idp_event_cursor hold platform data only: every
-- command needs platform-wide scope.

-- tenant_role_assignment.member_since: when the person became a member. An issuer's view of a
-- member is relative to it (D-15, ADR-043). granted_at cannot serve: it restarts when a role is
-- replaced. Existing members get their account's creation time, so that issuers keep seeing them
-- as they do today.

-- Up Migration
ALTER TABLE identity.tenant_role_assignment ADD COLUMN member_since timestamptz NOT NULL DEFAULT now();
UPDATE identity.tenant_role_assignment a
   SET member_since = u.created_at
  FROM identity.user_account u
 WHERE u.id = a.user_id;
COMMENT ON COLUMN identity.tenant_role_assignment.member_since IS
  'When the membership of this tenant began. The same on every role of the membership; kept when roles change.';

ALTER TABLE identity.user_account ENABLE ROW LEVEL SECURITY;

CREATE POLICY user_account_read ON identity.user_account FOR SELECT
  USING (
    (SELECT identity.tenant_context_all())
    OR EXISTS (
      SELECT 1 FROM identity.tenant_role_assignment a
       WHERE a.user_id = user_account.id
         AND a.tenant_id = ANY ((SELECT identity.tenant_context_ids())::uuid[])
    )
  );
CREATE POLICY user_account_create ON identity.user_account FOR INSERT
  WITH CHECK (
    (SELECT identity.tenant_context_all())
    OR cardinality((SELECT identity.tenant_context_ids())::uuid[]) > 0
  );
CREATE POLICY user_account_platform_update ON identity.user_account FOR UPDATE
  USING ((SELECT identity.tenant_context_all()))
  WITH CHECK ((SELECT identity.tenant_context_all()));
CREATE POLICY user_account_platform_delete ON identity.user_account FOR DELETE
  USING ((SELECT identity.tenant_context_all()));

-- Runs as the inserting role (not SECURITY DEFINER), so it sees memberships through the same
-- tenant_role_assignment policy, and does nothing for a role that row-level security does not
-- apply to (the table owner: migrations and seeds).
CREATE FUNCTION identity.enforce_user_account_tenant_membership() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT row_security_active('identity.user_account'::regclass) OR identity.tenant_context_all() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM identity.tenant_role_assignment a
     WHERE a.user_id = NEW.id AND a.tenant_id = ANY (identity.tenant_context_ids())
  ) THEN
    RAISE EXCEPTION 'a user created in a tenant context must belong to one of its tenants'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION identity.enforce_user_account_tenant_membership() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER user_account_tenant_membership
  AFTER INSERT ON identity.user_account
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION identity.enforce_user_account_tenant_membership();

CREATE FUNCTION identity.user_directory_lookup(p_email text) RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT (identity.tenant_context_all() OR cardinality(identity.tenant_context_ids()) > 0) THEN
    RAISE EXCEPTION 'user directory lookup needs a declared tenant context'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN (SELECT u.id FROM identity.user_account u WHERE u.email = p_email);
END;
$$;
REVOKE ALL ON FUNCTION identity.user_directory_lookup(text) FROM PUBLIC;
COMMENT ON FUNCTION identity.user_directory_lookup(text) IS
  'Declared cross-tenant lookup for invitations: the id of the account with exactly this email, or NULL. Needs a declared context. D-9, D-15.';

ALTER TABLE identity.platform_role_assignment ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_role_assignment_platform_only ON identity.platform_role_assignment
  USING ((SELECT identity.tenant_context_all()))
  WITH CHECK ((SELECT identity.tenant_context_all()));

ALTER TABLE identity.idp_event_cursor ENABLE ROW LEVEL SECURITY;
CREATE POLICY idp_event_cursor_platform_only ON identity.idp_event_cursor
  USING ((SELECT identity.tenant_context_all()))
  WITH CHECK ((SELECT identity.tenant_context_all()));

-- Down Migration
ALTER TABLE identity.tenant_role_assignment DROP COLUMN member_since;
DROP POLICY idp_event_cursor_platform_only ON identity.idp_event_cursor;
ALTER TABLE identity.idp_event_cursor DISABLE ROW LEVEL SECURITY;
DROP POLICY platform_role_assignment_platform_only ON identity.platform_role_assignment;
ALTER TABLE identity.platform_role_assignment DISABLE ROW LEVEL SECURITY;
DROP FUNCTION identity.user_directory_lookup(text);
DROP TRIGGER user_account_tenant_membership ON identity.user_account;
DROP FUNCTION identity.enforce_user_account_tenant_membership();
DROP POLICY user_account_platform_delete ON identity.user_account;
DROP POLICY user_account_platform_update ON identity.user_account;
DROP POLICY user_account_create ON identity.user_account;
DROP POLICY user_account_read ON identity.user_account;
ALTER TABLE identity.user_account DISABLE ROW LEVEL SECURITY;
