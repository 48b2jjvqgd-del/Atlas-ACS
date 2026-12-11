import { canViewAs, systemRoles, viewAsRoleKeys, type ViewAs } from '@atlas/contracts';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useSession } from '../lib/session';
import { useTenant } from '../lib/tenant';
import { Button, Dialog, ErrorState, Field, Select, useToast } from './ui';

/**
 * View as issuer (ADR-040).
 *
 * A platform user previews the portal as one built-in issuer role. The gateway narrows the session
 * to that issuer and role, and every service enforces it, so what you see (and what is refused) is
 * what a real user with that role gets, never more than you already hold. It is read-only, and
 * starting, switching and ending it are recorded in the audit trail.
 */
type ViewAsRole = ViewAs['role'];

function RoleSelect({
  id,
  value,
  onChange,
  className,
}: {
  id?: string;
  value: ViewAsRole;
  onChange: (role: ViewAsRole) => void;
  className?: string;
}) {
  return (
    <Select
      id={id}
      value={value}
      onChange={(event) => onChange(event.target.value as ViewAsRole)}
      {...(className ? { className } : {})}
    >
      {viewAsRoleKeys.map((key) => (
        <option key={key} value={key}>
          {systemRoles[key].name}
        </option>
      ))}
    </Select>
  );
}

/** Button and dialog on the platform issuer page. Shown only to users allowed to view as. */
export function ViewAsIssuerButton({
  tenantId,
  issuerName,
}: {
  tenantId: string;
  issuerName: string;
}) {
  const { session, startViewAs } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState<ViewAsRole>('issuer-administrator');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (!session || session.viewAs || !canViewAs(session.principal)) return null;

  return (
    <>
      <Button onClick={() => setOpen(true)} data-testid="view-as-issuer">
        View as issuer
      </Button>
      {open && (
        <Dialog
          title={`View ${issuerName} as an issuer user`}
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                busy={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await startViewAs({ tenantId, role });
                    void navigate('/issuer');
                  } catch (failure) {
                    setError(failure);
                    setBusy(false);
                  }
                }}
              >
                Start viewing
              </Button>
            </>
          }
        >
          <Field label="Issuer role" hint={systemRoles[role].description}>
            {(id) => <RoleSelect id={id} value={role} onChange={setRole} />}
          </Field>
          <p className="text-sm leading-6 text-ink-muted">
            The portal and every service will treat you as a user of {issuerName} with this role
            only. You can switch role or exit at any time from the banner.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-xs leading-5 text-ink-subtle">
            <li>Read-only: any change is refused until you exit.</li>
            <li>Never more than your own access: permissions you do not hold are left out.</li>
            <li>Starting, switching and ending are recorded in the audit trail.</li>
          </ul>
          {error !== null && <ErrorState error={error} />}
        </Dialog>
      )}
    </>
  );
}

/** Banner across the top of every page while view-as is on. */
export function ViewAsBanner() {
  const { session, startViewAs, endViewAs } = useSession();
  const { names } = useTenant();
  const navigate = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const viewAs = session?.viewAs;
  if (!viewAs) return null;

  const run = async (action: () => Promise<void>, failureMessage: string) => {
    setBusy(true);
    try {
      await action();
    } catch {
      toast('error', failureMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      data-testid="view-as-banner"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-warn/40 bg-warn-soft px-4 py-2 text-sm text-ink sm:px-8"
    >
      <span className="min-w-0">
        Viewing as <strong>{systemRoles[viewAs.role].name}</strong> at{' '}
        <strong>{names[viewAs.tenantId] ?? 'issuer'}</strong>
        <span className="text-ink-muted"> · read-only</span>
      </span>
      <span className="ml-auto flex items-center gap-2">
        <label className="flex items-center gap-2 text-xs text-ink-muted">
          Role
          <RoleSelect
            value={viewAs.role}
            className="w-auto py-1 text-xs"
            onChange={(role) =>
              void run(
                () => startViewAs({ tenantId: viewAs.tenantId, role }),
                'Could not switch role.',
              )
            }
          />
        </label>
        <Button
          busy={busy}
          data-testid="view-as-exit"
          onClick={() =>
            void run(async () => {
              await endViewAs();
              void navigate(`/platform/issuers/${viewAs.tenantId}`);
            }, 'Could not exit view-as.')
          }
        >
          Exit
        </Button>
      </span>
    </div>
  );
}

/* ------------------------------------------------------------------ take control (ADR-040) */

function roleNames(keys: readonly string[]): string {
  const names = keys.map((key) =>
    Object.hasOwn(systemRoles, key) ? systemRoles[key as keyof typeof systemRoles].name : key,
  );
  return names.length > 0 ? names.join(', ') : 'platform user';
}

/**
 * Take control of an issuer: open its workspace with your own platform permissions. Nothing is
 * granted: platform permissions already apply to every issuer. Changes are allowed and audited
 * under your own user, and taking and leaving control are recorded too.
 */
export function TakeControlButton({
  tenantId,
  issuerName,
}: {
  tenantId: string;
  issuerName: string;
}) {
  const { session, takeControl } = useSession();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (!session || !canViewAs(session.principal)) return null;
  if (session.control?.tenantId === tenantId) {
    return (
      <Button variant="primary" onClick={() => void navigate('/issuer')}>
        Open issuer workspace
      </Button>
    );
  }

  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)} data-testid="take-control">
        Take control
      </Button>
      {open && (
        <Dialog
          title={`Take control of ${issuerName}?`}
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                busy={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await takeControl(tenantId);
                    void navigate('/issuer');
                  } catch (failure) {
                    setError(failure);
                    setBusy(false);
                  }
                }}
              >
                Take control
              </Button>
            </>
          }
        >
          <p className="text-sm leading-6 text-ink-muted">
            The issuer workspace opens on {issuerName} with your own permissions (
            {roleNames(session.principal.platformRoles)}), so you see every menu an issuer
            administrator sees and can make changes.
          </p>
          <ul className="list-disc space-y-1 pl-5 text-xs leading-5 text-ink-subtle">
            <li>Every change is recorded in the audit trail under your own name.</li>
            <li>Taking and leaving control are recorded too.</li>
            <li>You never get more than your platform role already allows.</li>
          </ul>
          {error !== null && <ErrorState error={error} />}
        </Dialog>
      )}
    </>
  );
}

/** Banner across the top of every page while a platform user has control of an issuer. */
export function ControlBanner() {
  const { session, leaveControl } = useSession();
  const { names } = useTenant();
  const navigate = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const control = session?.control;
  if (!session || !control) return null;

  return (
    <div
      role="status"
      data-testid="control-banner"
      className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-danger/40 bg-danger-soft px-4 py-2 text-sm text-ink sm:px-8"
    >
      <span className="min-w-0">
        In control of <strong>{names[control.tenantId] ?? 'issuer'}</strong> as{' '}
        <strong>{roleNames(session.principal.platformRoles)}</strong>
        <span className="text-ink-muted"> · changes are recorded under your name</span>
      </span>
      <Button
        className="ml-auto"
        busy={busy}
        data-testid="control-exit"
        onClick={async () => {
          setBusy(true);
          try {
            // Go to the issuer's page first: the platform workspace stays visible throughout, so
            // the shell never redirects away while the issuer workspace closes.
            await navigate(`/platform/issuers/${control.tenantId}`);
            await leaveControl();
          } catch {
            toast('error', 'Could not leave the issuer.');
          } finally {
            setBusy(false);
          }
        }}
      >
        Leave issuer
      </Button>
    </div>
  );
}
