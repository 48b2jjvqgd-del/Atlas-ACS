-- Owner: issuer-service
-- Offboarding grace period (ADR-041).
--
-- Offboarding no longer takes effect at once. An issuer first enters `offboarding` (pending): it
-- behaves as suspended and the request can be cancelled, which restores the status it had before.
-- When the grace period ends, issuer-service completes it: the issuer becomes `offboarded`, which
-- stays terminal and irreversible as before.
--
-- The constraint keeps the pending fields and the status consistent: both are set exactly while
-- the issuer is `offboarding`, and the restored status is never `offboarding` or `offboarded`.

-- Up Migration
ALTER TABLE issuer.tenant DROP CONSTRAINT tenant_status_valid;
ALTER TABLE issuer.tenant ADD CONSTRAINT tenant_status_valid
  CHECK (status IN ('onboarding', 'active', 'suspended', 'offboarding', 'offboarded'));

ALTER TABLE issuer.tenant
  ADD COLUMN offboard_at timestamptz,
  ADD COLUMN status_before_offboarding text;

ALTER TABLE issuer.tenant ADD CONSTRAINT tenant_offboarding_pending_consistent CHECK (
  (status = 'offboarding') = (offboard_at IS NOT NULL)
  AND (status = 'offboarding') = (status_before_offboarding IS NOT NULL)
  AND (status_before_offboarding IS NULL
       OR status_before_offboarding IN ('onboarding', 'active', 'suspended'))
);

COMMENT ON COLUMN issuer.tenant.offboard_at IS
  'While status is offboarding: when the offboarding takes effect (ADR-041).';
COMMENT ON COLUMN issuer.tenant.status_before_offboarding IS
  'While status is offboarding: the status restored if offboarding is cancelled (ADR-041).';

-- Down Migration
-- Pending offboardings are cancelled (restored) rather than lost or completed early.
UPDATE issuer.tenant
   SET status = status_before_offboarding, offboard_at = NULL, status_before_offboarding = NULL
 WHERE status = 'offboarding';
ALTER TABLE issuer.tenant DROP CONSTRAINT tenant_offboarding_pending_consistent;
ALTER TABLE issuer.tenant DROP COLUMN status_before_offboarding;
ALTER TABLE issuer.tenant DROP COLUMN offboard_at;
ALTER TABLE issuer.tenant DROP CONSTRAINT tenant_status_valid;
ALTER TABLE issuer.tenant ADD CONSTRAINT tenant_status_valid
  CHECK (status IN ('onboarding', 'active', 'suspended', 'offboarded'));
