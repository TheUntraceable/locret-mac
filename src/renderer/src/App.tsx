import { CSPProvider } from '@base-ui/react/csp-provider';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import type { VaultReplaced, VaultStatus } from '../../shared/types';
import { InsecureDevBadge } from './components/auth';
import { ToastProvider, toast } from './components/ui/toast';
import { TooltipProvider } from './components/ui/tooltip';
import { call } from './ipc';
import { CreateVault } from './screens/CreateVault';
import { LockScreen } from './screens/LockScreen';

// The chat UI (typesetter, KaTeX, highlighter) is only fetched once the vault is open, so the lock
// screen comes up fast.
const Shell = lazy(() => import('./shell/Shell'));

const REPLACED: Record<VaultReplaced, [title: string, description?: string]> = {
  imported: ['Vault imported.'],
  rotated: ['Vault key rotated.', 'The database is now encrypted under a new master key.'],
  'shares-replaced': ['Recovery shares replaced.', 'The old ones no longer open this vault.'],
  'shares-removed': ['Recovery shares removed.', 'They no longer open this vault.'],
};

// Asked once per page load: main grants autoPrompt only to the first status read after launch.
let initialStatus: Promise<VaultStatus> | null = null;

// Locking reloads this whole page in a new renderer process, so there is no transition to unlocked → locked here.
export function App() {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  // Set the moment the vault opens: the shell mounts under the lock screen's opening, so its code and
  // session load while the animation plays. It rises in when it has laid itself out, whenever that is.
  const [opened, setOpened] = useState(false);
  const onOpening = useCallback(() => setOpened(true), []);

  useEffect(() => {
    initialStatus ??= call('vault:status');
    void initialStatus.then(setStatus);
  }, []);

  // After the toast provider below has mounted, or the toast would go nowhere.
  useEffect(() => {
    if (!status?.replaced) return;
    const [title, description] = REPLACED[status.replaced];
    toast(title, { description });
  }, [status]);

  if (!status) return null;
  return (
    // Base UI's only inline <style> tags hide native scrollbars, which the strict CSP would refuse.
    <CSPProvider disableStyleElements>
      <TooltipProvider>
        <ToastProvider>
          {(status.state === 'unlocked' || opened) && (
            <div className={`h-full ${opened ? '*:animate-shell-in' : ''}`}>
              <Suspense fallback={null}>
                <Shell />
              </Suspense>
            </div>
          )}
          {status.state === 'no-vault' && (
            <CreateVault
              keyMissing={status.keyMissing === true}
              recovery={status.recovery}
              onOpening={onOpening}
              onCreated={setStatus}
            />
          )}
          {status.state === 'locked' && (
            <LockScreen
              autoPrompt={status.autoPrompt}
              recovery={status.recovery}
              onOpening={onOpening}
              onUnlocked={setStatus}
            />
          )}
          {status.insecureDevKey && <InsecureDevBadge />}
        </ToastProvider>
      </TooltipProvider>
    </CSPProvider>
  );
}
