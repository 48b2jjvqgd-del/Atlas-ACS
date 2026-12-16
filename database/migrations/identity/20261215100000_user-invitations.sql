-- Owner: identity-service
-- F-02 / D-15 (ADR-043): issuer invitations are accepted at once and processed later.
--
-- The request stores what the issuer asked for and answers the same for every email address. A
-- background worker then finds or creates the account. Until the person signs in, the issuer sees
-- the invitation, not the account, so neither the answer nor anything the issuer can look at
-- later depends on whether an account existed.
--
-- A row is the desired state of one invitation, unique per issuer and email. `revision` changes
-- with every request, so a worker that started from an older revision writes nothing. Columns
-- marked internal are diagnostics: no API returns them.

-- Up Migration
CREATE TABLE identity.user_invitation (
  id               uuid        PRIMARY KEY,
  tenant_id        uuid        NOT NULL,
  email            text        NOT NULL,
  display_name     text        NOT NULL,
  roles            text[]      NOT NULL,
  invited_by       text        NOT NULL,
  correlation_id   text        NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  revision         integer     NOT NULL DEFAULT 1,
  state            text        NOT NULL DEFAULT 'pending',
  attempts         integer     NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  leased_until     timestamptz,
  last_error       text,
  user_id          uuid        REFERENCES identity.user_account (id) ON DELETE CASCADE,
  email_due        boolean     NOT NULL DEFAULT false,
  processed_at     timestamptz,
  CONSTRAINT user_invitation_tenant_email_key UNIQUE (tenant_id, email),
  CONSTRAINT user_invitation_state CHECK (state IN ('pending', 'processed')),
  CONSTRAINT user_invitation_roles CHECK (cardinality(roles) BETWEEN 1 AND 200 AND array_position(roles, NULL) IS NULL),
  CONSTRAINT user_invitation_processed CHECK (state = 'pending' OR user_id IS NOT NULL),
  CONSTRAINT user_invitation_stage_1a_synthetic_email CHECK (
    email ~ '@(([a-z0-9-]+\.)*(test|example|invalid|localhost)|([a-z0-9-]+\.)*example\.(com|net|org))$'
  )
);
CREATE INDEX user_invitation_due ON identity.user_invitation (next_attempt_at)
  WHERE state = 'pending' OR email_due;
CREATE INDEX user_invitation_member ON identity.user_invitation (tenant_id, user_id);
COMMENT ON TABLE identity.user_invitation IS
  'Issuer invitations: desired state, processed by identity-service in the background (D-15, ADR-043). Deleted when withdrawn, or once the person has signed in.';
COMMENT ON COLUMN identity.user_invitation.user_id IS
  'Internal: the account found or created. Never returned to an issuer before the person signs in.';
COMMENT ON COLUMN identity.user_invitation.last_error IS
  'Internal: short error code of the last failed attempt. No API returns it.';

ALTER TABLE identity.user_invitation ENABLE ROW LEVEL SECURITY;
CREATE POLICY user_invitation_isolation ON identity.user_invitation
  USING (
    (SELECT identity.tenant_context_all())
    OR tenant_id = ANY ((SELECT identity.tenant_context_ids())::uuid[])
  )
  WITH CHECK (
    (SELECT identity.tenant_context_all())
    OR tenant_id = ANY ((SELECT identity.tenant_context_ids())::uuid[])
  );

INSERT INTO identity.platform_access_reason (reason, routine, description) VALUES
  ('invitation.due-scan', true, 'Read the ids of invitations that are due and of their issuers, and delete those whose person has signed in. Each invitation is processed in its issuer''s tenant scope (P8, ADR-043).');

-- Down Migration
DROP TABLE identity.user_invitation;
ALTER TABLE identity.platform_access_log DISABLE TRIGGER platform_access_log_guard;
DELETE FROM identity.platform_access_log WHERE reason = 'invitation.due-scan';
ALTER TABLE identity.platform_access_log ENABLE TRIGGER platform_access_log_guard;
DELETE FROM identity.platform_access_reason WHERE reason = 'invitation.due-scan';
