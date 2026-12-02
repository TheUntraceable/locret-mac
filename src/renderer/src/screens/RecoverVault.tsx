import { type FormEvent, useState } from 'react';
import type { VaultStatus } from '../../../shared/types';
import { AuthLayout } from '../components/auth';
import { ShareFields } from '../components/shares';
import { Button } from '../components/ui/button';
import { toast } from '../components/ui/toast';
import { call, errorCode, errorMessage } from '../ipc';
import { openVault, prefersReducedMotion } from '../lib/opening';
import { QUIET_LINK } from './CreateVault';

/**
 * Opens the vault from recovery shares, for a copy of it this Mac's keys cannot open. Main checks every
 * word; once the shares open the database, Touch ID is asked once to keep the vault on this Mac.
 */
export function RecoverVault({
  threshold,
  onBack,
  onOpening,
  onUnlocked,
}: {
  threshold: number;
  onBack: () => void;
  onOpening: () => void;
  onUnlocked: (status: VaultStatus) => void;
}) {
  const [values, setValues] = useState<string[]>(() => Array(threshold).fill(''));
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [failures, setFailures] = useState(0);

  const recover = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await openVault(() => call('recovery:recover', { shares: values }), {
        onOpening: () => {
          setOpening(true);
          onOpening();
        },
        onOpened: (status) => {
          onUnlocked(status);
          toast('Vault recovered.', {
            description: 'This Mac now keeps it under new keys. Your shares still open it.',
          });
        },
        reducedMotion: prefersReducedMotion(),
      });
    } catch (error) {
      setFailure(errorMessage(error));
      if (errorCode(error) !== 'cancelled') setFailures((count) => count + 1);
      setBusy(false);
    }
  };

  return (
    <AuthLayout
      title="Recover your vault."
      body={`Enter any ${threshold} of your recovery shares.`}
      mark={{ arrival: 'fade', waiting: busy, failures, opening }}
      compact
      wide
      action={
        <form onSubmit={recover} noValidate className="text-left">
          <ShareFields values={values} onChange={setValues} rows={3} />
          {failure && (
            <p role="alert" className="mt-3 text-danger-fg text-sm leading-5">
              {failure}
            </p>
          )}
          <Button type="submit" className="mt-5 w-full" disabled={busy || values.some((value) => !value.trim())}>
            {busy ? 'Recovering…' : 'Recover vault'}
          </Button>
          <p className="mt-3 text-center text-faint text-xs leading-4">
            Then Touch ID is asked once, to keep the vault on this Mac under new keys.
          </p>
        </form>
      }
      secondary={
        <button type="button" onClick={onBack} disabled={busy} className={`mt-3 ${QUIET_LINK}`}>
          Unlock with Touch ID instead
        </button>
      }
    />
  );
}
