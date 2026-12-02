import { Toast } from '@base-ui/react/toast';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';

const manager = Toast.createToastManager();

interface ToastOptions {
  description?: string;
  tone?: 'default' | 'danger';
  action?: { label: string; onClick: () => void };
}

/** Confirmations are in the past tense ("Chat archived."); failures name the problem and the next step. */
export function toast(title: string, { description, tone = 'default', action }: ToastOptions = {}) {
  return manager.add({
    title,
    description,
    type: tone,
    priority: tone === 'danger' ? 'high' : 'low',
    timeout: action || tone === 'danger' ? 7_000 : 4_000,
    actionProps: action ? { children: action.label, onClick: action.onClick } : undefined,
  });
}

export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <Toast.Provider toastManager={manager} limit={3}>
      {children}
      <Toast.Portal>
        <Toast.Viewport className="fixed top-15 right-4 z-60 w-[min(360px,calc(100vw-32px))] outline-none">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((item) => (
    <Toast.Root
      key={item.id}
      toast={item}
      className="toast absolute top-0 right-0 left-0 rounded-card border border-border-2 bg-surface-2 text-fg"
    >
      <Toast.Content className="flex min-h-11 items-center gap-3 py-2 pr-2 pl-3.5 transition-opacity duration-(--duration-fast) data-behind:opacity-0 data-expanded:opacity-100">
        <div className="min-w-0 flex-1">
          <Toast.Title
            className={`text-sm ${item.type === 'danger' ? 'font-medium text-danger-fg' : 'font-medium text-fg'}`}
          />
          <Toast.Description className="mt-0.5 text-muted text-xs" />
        </div>
        {item.actionProps && (
          <Toast.Action className="no-drag h-7 shrink-0 rounded-[7px] px-2.5 font-medium text-fg text-sm hover:bg-surface-3" />
        )}
        <Toast.Close
          aria-label="Dismiss"
          className="flex size-7 shrink-0 items-center justify-center rounded-[7px] text-faint hover:bg-surface-3 hover:text-fg"
        >
          <X size={14} strokeWidth={1.75} />
        </Toast.Close>
      </Toast.Content>
    </Toast.Root>
  ));
}
