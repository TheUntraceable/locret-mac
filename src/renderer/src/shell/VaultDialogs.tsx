import { type FormEvent, useEffect, useId, useState } from 'react';
import { MIN_EXPORT_PASSPHRASE } from '../../../shared/types';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/controls';
import { Dialog, DialogActions } from '../components/ui/dialog';
import { toast } from '../components/ui/toast';
import { ImportForm, Labelled } from '../components/vault-import';
import { call, errorMessage } from '../ipc';
import { useStore } from '../lib/store';
import { loadSession } from '../state/session';
import { setVaultDialog, ui } from '../state/ui';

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
        description="Saves an encrypted copy of your chats, attachments, memories and instructions to a file you choose. Models and app settings, like auto-lock, aren’t included. Anyone with the file and the passphrase can read it."
      >
        {dialog === 'export' && <ExportForm />}
      </Dialog>
      <Dialog
        open={dialog === 'import'}
        onOpenChange={close}
        title="Import vault"
        description="Replaces this vault’s chats, attachments, memories and instructions with those in an export file, then reopens Locret on it. Models and app settings stay as they are."
      >
        {dialog === 'import' && <ImportVault />}
      </Dialog>
    </>
  );
}

function ExportForm() {
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [sealedKey, setSealedKey] = useState(false);
  const id = useId();

  useEffect(() => {
    call('vault:info').then(
      (info) => setSealedKey(info.sealed.key !== null),
      () => {},
    );
  }, []);

  const tooShort = [...passphrase].length < MIN_EXPORT_PASSPHRASE;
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
      <p className="mt-3 text-muted text-sm leading-5">
        After you choose where to save, Touch ID is asked for once more.
        {sealedKey && ' Your sealed chats go in too, and open on another Mac with this passphrase.'}
      </p>
      <Labelled
        label="Passphrase"
        id={`${id}-p`}
        error={submitted && tooShort ? `Use at least ${MIN_EXPORT_PASSPHRASE} characters.` : undefined}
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
          {busy ? 'Exporting…' : 'Export…'}
        </Button>
      </DialogActions>
    </form>
  );
}

function ImportVault() {
  const [shares, setShares] = useState(false);
  useEffect(() => {
    call('vault:info').then(
      (info) => setShares(info.recovery !== null),
      () => {},
    );
  }, []);
  return (
    <>
      <p className="mt-4 rounded-control border border-danger/50 px-3 py-2.5 text-danger-fg text-sm leading-5">
        Your current chats will be gone. Export this vault first if you might want them back.
      </p>
      {shares && (
        <p className="mt-3 text-muted text-sm leading-5">
          Your recovery shares belong to this vault and are removed with it. Make new ones for the imported vault in
          Settings → Security.
        </p>
      )}
      <ImportForm
        replacing
        onImported={() => {
          setVaultDialog(null);
          toast('Vault imported.');
          void loadSession({ land: false });
        }}
        actions={(submit) => (
          <DialogActions>
            <Button variant="secondary" size="sm" onClick={() => setVaultDialog(null)}>
              Cancel
            </Button>
            {submit}
          </DialogActions>
        )}
      />
    </>
  );
}
