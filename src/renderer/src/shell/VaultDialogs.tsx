import { type FormEvent, useId, useState } from 'react';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/controls';
import { Dialog, DialogActions } from '../components/ui/dialog';
import { toast } from '../components/ui/toast';
import { call, errorCode, errorMessage } from '../ipc';
import { useStore } from '../lib/store';
import { loadSession } from '../state/session';
import { setVaultDialog, ui } from '../state/ui';

const MIN_PASSPHRASE = 8;

export function VaultDialogs() {
  const dialog = useStore(ui, (state) => state.vaultDialog);
  const close = (open: boolean) => {
    if (!open) setVaultDialog(null);
  };
  return (
    <>
      <Dialog
        open={dialog === 'export'}
        onOpenChange={close}
        title="Export vault"
        description="Saves an encrypted copy of every chat, memory and setting to a file you choose. Anyone with the file and the passphrase can read it."
      >
        {dialog === 'export' && <ExportForm />}
      </Dialog>
      <Dialog
        open={dialog === 'import'}
        onOpenChange={close}
        title="Import vault"
        description="Replaces everything in this vault, every chat, memory and setting, with the contents of an export file."
      >
        {dialog === 'import' && <ImportForm />}
      </Dialog>
    </>
  );
}

function Labelled({
  label,
  error,
  children,
  id,
}: {
  label: string;
  error?: string;
  children: React.ReactNode;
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

function ExportForm() {
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const id = useId();

  const tooShort = passphrase.length < MIN_PASSPHRASE;
  const mismatch = confirm !== passphrase;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    setFailure(null);
    if (tooShort || mismatch) return;
    setBusy(true);
    try {
      const result = await call('vault:export', { passphrase });
      if (result.status === 'saved') {
        setVaultDialog(null);
        toast('Vault exported.', { description: `Saved as ${result.fileName}.` });
      }
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <p className="mt-4 rounded-control border border-warning/35 px-3 py-2.5 text-sm text-warning leading-5">
        Nobody can recover this passphrase, Locret included. If you forget it, the export can’t be opened.
      </p>
      <Labelled
        label="Passphrase"
        id={`${id}-p`}
        error={submitted && tooShort ? `Use at least ${MIN_PASSPHRASE} characters.` : undefined}
      >
        <Input
          id={`${id}-p`}
          type="password"
          autoComplete="new-password"
          autoFocus
          value={passphrase}
          aria-invalid={(submitted && tooShort) || undefined}
          onChange={(event) => setPassphrase(event.target.value)}
        />
      </Labelled>
      <Labelled
        label="Type it again"
        id={`${id}-c`}
        error={submitted && !tooShort && mismatch ? 'The passphrases don’t match.' : undefined}
      >
        <Input
          id={`${id}-c`}
          type="password"
          autoComplete="new-password"
          value={confirm}
          aria-invalid={(submitted && !tooShort && mismatch) || undefined}
          onChange={(event) => setConfirm(event.target.value)}
        />
      </Labelled>
      {failure && <p className="mt-3 text-danger-fg text-sm">Couldn’t export. {failure}</p>}
      <DialogActions>
        <Button variant="secondary" size="sm" onClick={() => setVaultDialog(null)}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? 'Choose where to save…' : 'Export…'}
        </Button>
      </DialogActions>
    </form>
  );
}

function ImportForm() {
  const [passphrase, setPassphrase] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const id = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!passphrase) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await call('vault:import', { passphrase });
      if (result.status === 'imported') {
        setVaultDialog(null);
        toast('Vault imported.');
        await loadSession({ land: false });
      }
    } catch (error) {
      setFailure(
        errorCode(error) === 'auth-failed'
          ? 'That passphrase doesn’t open this file. Check it and try again.'
          : errorMessage(error),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <p className="mt-4 rounded-control border border-danger/50 px-3 py-2.5 text-danger-fg text-sm leading-5">
        Your current chats will be gone. Export this vault first if you might want them back.
      </p>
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
      {failure && <p className="mt-3 text-danger-fg text-sm">{failure}</p>}
      <DialogActions>
        <Button variant="secondary" size="sm" onClick={() => setVaultDialog(null)}>
          Cancel
        </Button>
        <Button type="submit" variant="danger" size="sm" disabled={busy || !passphrase}>
          {busy ? 'Choose the file…' : 'Replace and import…'}
        </Button>
      </DialogActions>
    </form>
  );
}
