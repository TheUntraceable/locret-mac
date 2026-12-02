import { AlertDialog } from '@base-ui/react/alert-dialog';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { type ReactNode, useState } from 'react';
import { Button } from './button';

const BACKDROP =
  'fixed inset-0 z-50 bg-bg/70 transition-opacity duration-(--duration-base) ease-(--ease-out) data-ending-style:opacity-0 data-starting-style:opacity-0';
const POPUP =
  'pop fixed top-1/2 left-1/2 z-50 max-h-[calc(100vh-32px)] w-[min(420px,calc(100vw-32px))] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-card border border-border-2 bg-surface p-5 text-fg outline-none [--transform-origin:center]';

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  initialFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  initialFocus?: React.RefObject<HTMLElement | null>;
}) {
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={BACKDROP} />
        <BaseDialog.Popup className={POPUP} initialFocus={initialFocus}>
          <BaseDialog.Title className="font-semibold text-lg">{title}</BaseDialog.Title>
          {description && (
            <BaseDialog.Description className="mt-1.5 text-muted text-sm leading-[20px]">
              {description}
            </BaseDialog.Description>
          )}
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="mt-5 flex justify-end gap-2">{children}</div>;
}

/** A confirmation, destructive unless `tone` says otherwise; the action may be async, and the dialog stays until it settles. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  onConfirm,
  tone = 'danger',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  onConfirm: () => void | Promise<void>;
  tone?: 'danger' | 'primary';
}) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className={BACKDROP} />
        <AlertDialog.Popup className={POPUP}>
          <AlertDialog.Title className="font-semibold text-lg">{title}</AlertDialog.Title>
          <AlertDialog.Description className="mt-1.5 text-muted text-sm leading-[20px]">
            {description}
          </AlertDialog.Description>
          <DialogActions>
            <AlertDialog.Close render={<Button variant="secondary" size="sm" />}>Cancel</AlertDialog.Close>
            <Button variant={tone} size="sm" disabled={busy} onClick={() => void confirm()}>
              {confirmLabel}
            </Button>
          </DialogActions>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
