import { FingerprintPattern } from 'lucide-react';
import { useState } from 'react';
import type { IpcErrorCode } from '../../../shared/contract';
import type { VaultStatus } from '../../../shared/types';
import { AuthLayout, type MarkState, QUIET_LINK } from '../components/auth';
import { Button } from '../components/ui/button';
import { ICON } from '../components/ui/icon';
import { toast } from '../components/ui/toast';
import { ImportForm } from '../components/vault-import';
import { call, errorCode } from '../ipc';
import { openVault, prefersReducedMotion } from '../lib/opening';
import { RecoverVault } from './RecoverVault';

const MESSAGES: Partial<Record<IpcErrorCode, string>> = {
  cancelled: 'Touch ID was cancelled, so no vault was created.',
  'auth-failed': 'Touch ID didn’t recognise you. Try again.',
  unavailable: 'This Mac’s Secure Enclave isn’t available right now.',
};

export function CreateVault({
  keyMissing,
  recovery,
  onOpening,
  onCreated,
}: {
  /** A vault's database is here without its key file: say so, and offer its recovery shares if it has any. */
  keyMissing: boolean;
  recovery: VaultStatus['recovery'];
  onOpening: () => void;
  onCreated: (status: VaultStatus) => void;
}) {
  const [importing, setImporting] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<IpcErrorCode | null>(null);
  const [failures, setFailures] = useState(0);

  const open = (request: () => Promise<VaultStatus>) =>
    openVault(request, {
      onOpening: () => {
        setOpening(true);
        onOpening();
      },
      onOpened: onCreated,
      reducedMotion: prefersReducedMotion(),
    });

  const create = async () => {
    setWaiting(true);
    setError(null);
    try {
      await open(() => call('vault:create'));
    } catch (failure) {
      const code = errorCode(failure);
      setError(code);
      if (code === 'auth-failed') setFailures((count) => count + 1);
      setWaiting(false);
    }
  };

  // Main leaves an imported vault open and, with no vault to lock first, keeps this page.
  const imported = async () => {
    await open(() => call('vault:status'));
    toast('Vault imported.');
  };

  const mark: MarkState = { arrival: 'fade', waiting, failures, opening };

  if (recovering && recovery) {
    return (
      <RecoverVault
        threshold={recovery.threshold}
        backLabel="Back"
        onBack={() => setRecovering(false)}
        onOpening={onOpening}
        onUnlocked={onCreated}
      />
    );
  }

  if (importing) {
    return (
      <AuthLayout
        title="Import a vault."
        body="Open a vault you exported from Locret, on this Mac or another."
        mark={mark}
        compact
        action={
          <ImportForm
            replacing={false}
            onImported={() => void imported()}
            actions={(submit) => <div className="mt-5">{submit}</div>}
          />
        }
        secondary={
          <button type="button" onClick={() => setImporting(false)} className={`mt-4 ${QUIET_LINK}`}>
            Create a new vault instead
          </button>
        }
      />
    );
  }

  return (
    <AuthLayout
      title={keyMissing ? 'Vault key missing.' : 'Welcome to Locret.'}
      body={
        keyMissing
          ? `Your chats are here, but vault.key isn’t. ${recovery ? 'Use your recovery shares, or restore' : 'Restore'} the file from a backup and reopen Locret. A new vault keeps this one in a folder of its own.`
          : 'Your chats are stored only on this Mac.'
      }
      mark={mark}
      action={
        <>
          {recovery && (
            <Button className="mb-2 w-full" onClick={() => setRecovering(true)} disabled={waiting} autoFocus>
              Recover with recovery shares
            </Button>
          )}
          <Button
            variant={keyMissing ? 'secondary' : undefined}
            className="w-full"
            onClick={create}
            disabled={waiting}
            autoFocus={!keyMissing}
          >
            <FingerprintPattern {...ICON} />
            {waiting
              ? 'Waiting for Touch ID…'
              : error
                ? 'Try again'
                : `Create ${keyMissing ? 'a new vault' : 'vault with Touch ID'}`}
          </Button>
        </>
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
