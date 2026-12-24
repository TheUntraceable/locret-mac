import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { type FormEvent, useId, useState } from 'react';
import { RECOVERY_PRESETS, type RecoveryDraft, type RecoveryInfo } from '../../../shared/types';
import { ShareFields, ShareInput, WordGrid } from '../components/shares';
import { Button } from '../components/ui/button';
import { Dialog, DialogActions } from '../components/ui/dialog';
import { toast } from '../components/ui/toast';
import { call, errorMessage } from '../ipc';

type Preset = (typeof RECOVERY_PRESETS)[number];

const fewer = (k: number) => (k === 2 ? 'One share alone reveals' : `Fewer than ${k} shares reveal`);

/**
 * Makes a set of shares and walks through them one at a time, then asks for one back. The words live
 * only in this dialog's state, dropped when it closes; main writes the slot only once the typed share
 * matches.
 */
export function CreateSharesDialog({
  open,
  onOpenChange,
  replacing,
  sealedKey,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  replacing: boolean;
  /** The vault has a seal secret, so the shares cover sealed chats too. */
  sealedKey: boolean;
  onCreated: (info: RecoveryInfo) => void;
}) {
  const [preset, setPreset] = useState<Preset>(RECOVERY_PRESETS[0]);
  const [draft, setDraft] = useState<RecoveryDraft | null>(null);
  // Which share is shown; the count of shares means the type-back step.
  const [step, setStep] = useState(0);
  const [saved, setSaved] = useState<Record<number, string>>({});
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const id = useId();

  const close = () => {
    if (busy) return;
    setDraft(null);
    setStep(0);
    setSaved({});
    setTyped('');
    setFailure(null);
    onOpenChange(false);
  };

  const make = async () => {
    setBusy(true);
    setFailure(null);
    try {
      setDraft(await call('recovery:create', { threshold: preset.threshold, shares: preset.shares }));
      setStep(0);
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const save = async (number: number, words: string[]) => {
    if (!draft) return;
    setFailure(null);
    try {
      const result = await call('recovery:save-share', { draftId: draft.draftId, share: words.join(' ') });
      if (result.status === 'saved') setSaved((files) => ({ ...files, [number]: result.fileName }));
    } catch (error) {
      setFailure(errorMessage(error));
    }
  };

  const finish = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const info = await call('recovery:confirm', { draftId: draft.draftId, share: typed });
      setBusy(false);
      close();
      toast('Recovery shares saved.', {
        description: `Any ${draft.threshold} of the ${draft.shares.length} open this vault.`,
      });
      onCreated(info);
    } catch (error) {
      setFailure(errorMessage(error));
      setBusy(false);
    }
  };

  const shown = draft?.shares[step];
  const title = !draft
    ? replacing
      ? 'Replace recovery shares'
      : 'Create recovery shares'
    : shown
      ? `Share ${shown.number} of ${draft.shares.length}`
      : `Type share ${draft.confirmNumber} back`;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()} title={title}>
      {!draft ? (
        <>
          <p className="mt-1.5 text-muted text-sm leading-5">
            A new recovery key, split into word lists to keep in different places. If this Mac is lost, they open a copy
            of the vault on another.
          </p>
          <RadioGroup
            value={preset.shares}
            onValueChange={(value) => setPreset(RECOVERY_PRESETS.find((p) => p.shares === value) ?? preset)}
            aria-label="How many shares"
            className="mt-4 grid grid-cols-2 gap-1.5"
          >
            {RECOVERY_PRESETS.map((option) => (
              <PresetOption key={option.shares} preset={option} />
            ))}
          </RadioGroup>
          <ul className="mt-4 list-disc space-y-1.5 pl-5 text-fg-2 text-sm leading-5">
            <li>
              Any {preset.threshold} shares and a copy of this vault’s folder, from a backup say, open everything on any
              Mac without Touch ID{sealedKey ? ', sealed chats included' : ''}.
            </li>
            <li>{fewer(preset.threshold)} nothing about the key.</li>
            <li>Locret keeps no copy. Each share is shown once; then you type one back.</li>
            <li>Rotating the vault key keeps them working; replacing or removing them stops them.</li>
            {replacing && (
              <li>
                Your current shares stop opening this vault once the new ones are saved: Locret changes the vault key,
                so it asks for Touch ID, then locks and reopens. With a backup from before, they still open that backup.
              </li>
            )}
          </ul>
          <p className="mt-4 rounded-control border border-warning/35 px-3 py-2.5 text-sm text-warning leading-5">
            Anyone who gathers {preset.threshold} shares and a copy of the vault can read every chat. Keep each share as
            carefully as a key.
          </p>
          {failure && <p className="mt-3 text-danger-fg text-sm">{failure}</p>}
          <DialogActions>
            <Button variant="secondary" size="sm" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy} onClick={() => void make()}>
              {busy ? 'Waiting for Touch ID…' : 'Make shares'}
            </Button>
          </DialogActions>
        </>
      ) : shown ? (
        <>
          <p className="mt-1.5 text-muted text-sm leading-5">
            Set {draft.kitId}. Write the words down in order, or save them as a file, and keep this share apart from the
            others.
          </p>
          <div className="mt-4">
            <WordGrid words={shown.words} />
          </div>
          <div className="mt-3 flex min-h-7 items-center gap-3">
            <Button variant="secondary" size="xs" onClick={() => void save(shown.number, shown.words)}>
              Save as text file…
            </Button>
            {saved[shown.number] && <span className="truncate text-muted text-xs">Saved as {saved[shown.number]}</span>}
          </div>
          {failure && <p className="mt-3 text-danger-fg text-sm">{failure}</p>}
          <DialogActions>
            {step === 0 ? (
              <Button variant="secondary" size="sm" onClick={close}>
                Cancel
              </Button>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setStep(step - 1)}>
                Back
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => {
                setFailure(null);
                setStep(step + 1);
              }}
            >
              {step + 1 < draft.shares.length ? 'Next share' : 'I’ve kept them all'}
            </Button>
          </DialogActions>
        </>
      ) : (
        <form onSubmit={finish} noValidate>
          <p className="mt-1.5 text-muted text-sm leading-5">
            From what you wrote down or saved, type share {draft.confirmNumber}. The shares aren’t shown again; if one
            wasn’t kept, cancel, and nothing is saved.
          </p>
          <div className="mt-4">
            <label htmlFor={`${id}-typed`} className="mb-1.5 block text-fg-2 text-xs">
              Share {draft.confirmNumber}
            </label>
            <ShareInput id={`${id}-typed`} value={typed} onChange={setTyped} rows={5} autoFocus invalid={!!failure} />
          </div>
          {failure && (
            <p role="alert" className="mt-2 text-danger-fg text-sm leading-5">
              {failure}
            </p>
          )}
          <DialogActions>
            <Button variant="secondary" size="sm" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !typed.trim()}>
              {busy ? (replacing ? 'Changing the key…' : 'Saving…') : 'Finish'}
            </Button>
          </DialogActions>
        </form>
      )}
    </Dialog>
  );
}

function PresetOption({ preset }: { preset: Preset }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
    <label className="flex cursor-default gap-3 rounded-control border border-border px-3 py-2.5 transition-colors duration-(--duration-fast) has-data-checked:border-border-strong has-data-checked:bg-surface-2">
      <Radio.Root
        value={preset.shares}
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-border-strong outline-none focus-visible:outline-2 focus-visible:outline-fg focus-visible:outline-offset-2 data-checked:border-fg"
      >
        <Radio.Indicator className="size-2 rounded-full bg-fg data-unchecked:hidden" />
      </Radio.Root>
      <span className="min-w-0">
        <span className="block text-fg text-sm">
          {preset.threshold} of {preset.shares}
        </span>
        <span className="mt-0.5 block text-muted text-xs">
          Keep {preset.shares}, use any {preset.threshold}
        </span>
      </span>
    </label>
  );
}

/** Rebuilds the recovery key from shares and compares it with the slot's; nothing is opened or changed. */
export function CheckSharesDialog({
  open,
  onOpenChange,
  threshold,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threshold: number;
}) {
  const [values, setValues] = useState<string[]>(() => Array(threshold).fill(''));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  const close = () => {
    setValues(Array(threshold).fill(''));
    setResult(null);
    onOpenChange(false);
  };

  const check = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      await call('recovery:check', { shares: values });
      setResult({ ok: true, message: 'These shares open this vault.' });
    } catch (error) {
      setResult({ ok: false, message: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && close()}
      title="Check recovery shares"
      description={`Type any ${threshold} of your shares. Locret checks they rebuild this vault’s recovery key; nothing is opened or changed.`}
    >
      <form onSubmit={check} noValidate>
        <ShareFields values={values} onChange={setValues} rows={3} />
        {result && (
          <p
            role={result.ok ? 'status' : 'alert'}
            className={`mt-3 text-sm leading-5 ${result.ok ? 'text-success-fg' : 'text-danger-fg'}`}
          >
            {result.message}
          </p>
        )}
        <DialogActions>
          <Button variant="secondary" size="sm" onClick={close}>
            {result?.ok ? 'Done' : 'Cancel'}
          </Button>
          <Button type="submit" size="sm" disabled={busy || values.some((value) => !value.trim())}>
            {busy ? 'Checking…' : 'Check'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
