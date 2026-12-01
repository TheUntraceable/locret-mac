import { useEffect, useState } from 'react';
import type { VaultStatus } from '../../shared/types';
import { InsecureDevBadge } from './components/ui';
import { call } from './ipc';
import { CreateVault } from './screens/CreateVault';
import { LockScreen } from './screens/LockScreen';
import { UnlockedShell } from './screens/UnlockedShell';

// Asked once per page load: main grants autoPrompt only to the first status read after launch.
const initialStatus = call('vault:status');

// Locking reloads this whole page in a new renderer process, so there is no transition to unlocked → locked here.
export function App() {
  const [status, setStatus] = useState<VaultStatus | null>(null);

  useEffect(() => {
    void initialStatus.then(setStatus);
  }, []);

  if (!status) return null;
  return (
    <>
      {status.state === 'no-vault' && <CreateVault onCreated={setStatus} />}
      {status.state === 'locked' && <LockScreen autoPrompt={status.autoPrompt} onUnlocked={setStatus} />}
      {status.state === 'unlocked' && <UnlockedShell />}
      {status.insecureDevKey && <InsecureDevBadge />}
    </>
  );
}
