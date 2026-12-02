import { useCallback, useEffect, useRef, useState } from 'react';
import type { IpcErrorCode } from '../../../shared/contract';
import type { VaultStatus } from '../../../shared/types';
import { AuthLayout } from '../components/auth';
import { Button } from '../components/ui/button';
import { call, errorCode } from '../ipc';

const MESSAGES: Partial<Record<IpcErrorCode, string>> = {
  cancelled: 'Unlock cancelled.',
  'auth-failed': 'That didn’t work. Try again.',
  unavailable: 'This Mac’s Secure Enclave isn’t available right now, so your vault can’t be opened.',
  corrupt: 'Your vault key can’t be opened on this Mac. It may be damaged or from another Mac.',
};

export function LockScreen({
  autoPrompt,
  onUnlocked,
}: {
  autoPrompt: boolean;
  onUnlocked: (status: VaultStatus) => void;
}) {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<IpcErrorCode | null>(null);
  const inFlight = useRef(false);
  // Set when the window loses focus while no prompt is showing. The Touch ID sheet itself takes focus,
  // so blur during a prompt must not count, or cancelling would immediately prompt again.
  const leftWhileIdle = useRef(false);

  const unlock = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWaiting(true);
    setError(null);
    try {
      onUnlocked(await call('vault:unlock'));
    } catch (failure) {
      setError(errorCode(failure));
      setWaiting(false);
    } finally {
      inFlight.current = false;
    }
  }, [onUnlocked]);

  useEffect(() => {
    if (!autoPrompt) return;
    if (document.hasFocus()) void unlock();
    else leftWhileIdle.current = true;
  }, [autoPrompt, unlock]);

  useEffect(() => {
    const onBlur = () => {
      if (!inFlight.current) leftWhileIdle.current = true;
    };
    const onFocus = () => {
      if (!leftWhileIdle.current) return;
      leftWhileIdle.current = false;
      void unlock();
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [unlock]);

  const blocked = error === 'unavailable' || error === 'corrupt';

  return (
    <AuthLayout
      title="Welcome back"
      body="Your chats are locked."
      action={
        <Button className="w-full" onClick={unlock} disabled={waiting}>
          {waiting ? 'Waiting for Touch ID…' : error && !blocked ? 'Try again' : 'Unlock with Touch ID'}
        </Button>
      }
      status={
        error && (
          <p className={error === 'cancelled' ? 'text-muted' : 'text-danger'}>
            {MESSAGES[error] ?? 'Something went wrong. Try again.'}
          </p>
        )
      }
    />
  );
}
