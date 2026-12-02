import { useState } from 'react';
import type { IpcErrorCode } from '../../../shared/contract';
import type { VaultStatus } from '../../../shared/types';
import { AuthLayout } from '../components/auth';
import { Button } from '../components/ui/button';
import { toast } from '../components/ui/toast';
import { ImportForm } from '../components/vault-import';
import { call, errorCode } from '../ipc';

const MESSAGES: Partial<Record<IpcErrorCode, string>> = {
  cancelled: 'Touch ID was cancelled, so no vault was created.',
  'auth-failed': 'Touch ID didn’t recognise you. Try again.',
  unavailable: 'This Mac’s Secure Enclave isn’t available right now.',
};

const QUIET_LINK = 'no-drag rounded-control px-2 py-1 text-muted text-sm hover:text-fg';

export function CreateVault({ onCreated }: { onCreated: (status: VaultStatus) => void }) {
  const [importing, setImporting] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<IpcErrorCode | null>(null);

  const create = async () => {
    setWaiting(true);
    setError(null);
    try {
      onCreated(await call('vault:create'));
    } catch (failure) {
      setError(errorCode(failure));
      setWaiting(false);
    }
  };

  // Main leaves an imported vault open and, with no vault to lock first, keeps this page.
  const imported = async () => {
    onCreated(await call('vault:status'));
    toast('Vault imported.');
  };

  if (importing) {
    return (
      <AuthLayout
        title="Import a vault"
        body="Open a vault you exported from Locret, on this Mac or another."
        action={
          <ImportForm
            replacing={false}
            onImported={() => void imported()}
            actions={(submit) => <div className="mt-5">{submit}</div>}
          />
        }
        status={null}
        secondary={
          <button type="button" onClick={() => setImporting(false)} className={QUIET_LINK}>
            Create a new vault instead
          </button>
        }
      />
    );
  }

  return (
    <AuthLayout
      title="Welcome to Locret"
      body="Everything stays on this Mac."
      action={
        <Button className="w-full" onClick={create} disabled={waiting}>
          {waiting ? 'Waiting for Touch ID…' : error ? 'Try again' : 'Create vault with Touch ID'}
        </Button>
      }
      status={
        error && (
          <p className={error === 'cancelled' ? 'text-muted' : 'text-danger'}>
            {MESSAGES[error] ?? 'Something went wrong. Try again.'}
          </p>
        )
      }
      secondary={
        <button type="button" onClick={() => setImporting(true)} disabled={waiting} className={QUIET_LINK}>
          Import a vault
        </button>
      }
    />
  );
}
