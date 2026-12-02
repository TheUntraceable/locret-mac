import { CSPProvider } from '@base-ui/react/csp-provider';
import { lazy, Suspense, useEffect, useState } from 'react';
import type { VaultStatus } from '../../shared/types';
import { InsecureDevBadge } from './components/auth';
import { ToastProvider, toast } from './components/ui/toast';
import { TooltipProvider } from './components/ui/tooltip';
import { call } from './ipc';
import { CreateVault } from './screens/CreateVault';
import { LockScreen } from './screens/LockScreen';

// The chat UI (typesetter, KaTeX, highlighter) is only fetched once the vault is open, so the lock
// screen comes up fast.
const Shell = lazy(() => import('./shell/Shell'));

// Asked once per page load: main grants autoPrompt only to the first status read after launch.
let initialStatus: Promise<VaultStatus> | null = null;

// Locking reloads this whole page in a new renderer process, so there is no transition to unlocked → locked here.
export function App() {
  const [status, setStatus] = useState<VaultStatus | null>(null);

  useEffect(() => {
    initialStatus ??= call('vault:status');
    void initialStatus.then(setStatus);
  }, []);

  // After the toast provider below has mounted, or the toast would go nowhere.
  useEffect(() => {
    if (status?.imported) toast('Vault imported.');
  }, [status]);

  if (!status) return null;
  return (
    // Base UI's only inline <style> tags hide native scrollbars, which the strict CSP would refuse.
    <CSPProvider disableStyleElements>
      <TooltipProvider>
        <ToastProvider>
          {status.state === 'no-vault' && <CreateVault onCreated={setStatus} />}
          {status.state === 'locked' && <LockScreen autoPrompt={status.autoPrompt} onUnlocked={setStatus} />}
          {status.state === 'unlocked' && (
            <Suspense fallback={null}>
              <Shell />
            </Suspense>
          )}
          {status.insecureDevKey && <InsecureDevBadge />}
        </ToastProvider>
      </TooltipProvider>
    </CSPProvider>
  );
}
