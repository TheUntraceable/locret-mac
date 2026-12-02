import { useState } from 'react';
import type { IpcErrorCode } from '../../../shared/contract';
import type { VaultStatus } from '../../../shared/types';
import { AuthLayout } from '../components/auth';
import { Button } from '../components/ui/button';
import { call, errorCode } from '../ipc';

const MESSAGES: Partial<Record<IpcErrorCode, string>> = {
  cancelled: 'Touch ID was cancelled, so no vault was created.',
  'auth-failed': 'Touch ID didn’t recognise you. Try again.',
  unavailable: 'This Mac’s Secure Enclave isn’t available right now.',
};

export function CreateVault({ onCreated }: { onCreated: (status: VaultStatus) => void }) {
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
    />
  );
}
