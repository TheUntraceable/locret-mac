import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { call, errorCode, errorMessage } from '../ipc';
import { Button } from './ui/button';
import { Input } from './ui/controls';

export function Labelled({
  label,
  error,
  children,
  id,
}: {
  label: string;
  error?: string;
  children: ReactNode;
  id: string;
}) {
  return (
    <div className="mt-4">
      <label htmlFor={id} className="mb-1.5 block text-fg-2 text-xs">
        {label}
      </label>
      {children}
      {error && <p className="mt-1.5 text-danger-fg text-xs">{error}</p>}
    </div>
  );
}

/**
 * The passphrase half of an import; main shows the open panel and, once the file checks out, asks
 * for Touch ID to keep the vault on this Mac. Used over an open vault and on the create-vault screen.
 */
export function ImportForm({
  replacing,
  onImported,
  actions,
}: {
  /** An open vault is being replaced: the button warns, and a failure says it was left alone. */
  replacing: boolean;
  onImported: () => void;
  actions: (submit: ReactNode) => ReactNode;
}) {
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const id = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!passphrase || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await call('vault:import', { passphrase });
      if (result.status === 'imported') onImported();
    } catch (error) {
      const problem =
        errorCode(error) === 'auth-failed'
          ? 'That passphrase doesn’t open this file. Check it and try again.'
          : errorMessage(error);
      setFailure(replacing ? `${problem} Your vault hasn’t been changed.` : problem);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className="text-left">
      <Labelled label="Passphrase of the export file" id={`${id}-p`}>
        <Input
          id={`${id}-p`}
          type="password"
          autoComplete="off"
          autoFocus
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
        />
      </Labelled>
      {failure && (
        <p role="alert" className="mt-3 text-danger-fg text-sm">
          {failure}
        </p>
      )}
      {actions(
        <Button
          type="submit"
          variant={replacing ? 'danger' : 'primary'}
          size={replacing ? 'sm' : 'md'}
          className={replacing ? '' : 'w-full'}
          disabled={busy || !passphrase}
        >
          {busy ? 'Importing…' : replacing ? 'Replace and import…' : 'Choose the export file…'}
        </Button>,
      )}
    </form>
  );
}
