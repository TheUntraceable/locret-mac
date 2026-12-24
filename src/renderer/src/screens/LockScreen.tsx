import { FingerprintPattern } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { IpcErrorCode } from '../../../shared/contract';
import type { VaultStatus } from '../../../shared/types';
import { AuthLayout, QUIET_LINK } from '../components/auth';
import { Button } from '../components/ui/button';
import { ICON } from '../components/ui/icon';
import { Kbd } from '../components/ui/kbd';
import { call, errorCode } from '../ipc';
import { greeting } from '../lib/greeting';
import { openVault, prefersReducedMotion } from '../lib/opening';
import { RecoverVault } from './RecoverVault';

const MESSAGES: Partial<Record<IpcErrorCode, string>> = {
  cancelled: 'Unlock cancelled.',
  'auth-failed': 'That didn’t work. Try again.',
  unavailable: 'This Mac’s Secure Enclave isn’t available right now, so your vault can’t be opened.',
  corrupt: 'Your vault key can’t be opened on this Mac. It may be damaged or from another Mac.',
};

const isBlocked = (error: IpcErrorCode | null) => error === 'unavailable' || error === 'corrupt';

export function LockScreen({
  autoPrompt,
  recovery,
  onOpening,
  onUnlocked,
}: {
  autoPrompt: boolean;
  /** vault.recovery's threshold, when there is one: the screen offers to recover with shares. */
  recovery: VaultStatus['recovery'];
  /** The vault is open and the opening has begun; must be stable, like `onUnlocked`. */
  onOpening: () => void;
  onUnlocked: (status: VaultStatus) => void;
}) {
  const [waiting, setWaiting] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<IpcErrorCode | null>(null);
  const [failures, setFailures] = useState(0);
  const [recovering, setRecovering] = useState(false);
  const [hour, setHour] = useState(() => new Date().getHours());
  const button = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  // Read by the focus and Return handlers, so neither raises Touch ID while shares are being typed.
  const recoveringRef = useRef(false);
  recoveringRef.current = recovering;
  // Set when the window loses focus while no prompt is showing. The Touch ID sheet itself takes focus,
  // so blur during a prompt must not count, or cancelling would immediately prompt again.
  const leftWhileIdle = useRef(false);

  const unlock = useCallback(async () => {
    if (inFlight.current || recoveringRef.current) return;
    inFlight.current = true;
    setWaiting(true);
    setError(null);
    try {
      await openVault(() => call('vault:unlock'), {
        onOpening: () => {
          setOpening(true);
          onOpening();
        },
        onOpened: onUnlocked,
        reducedMotion: prefersReducedMotion(),
      });
    } catch (failure) {
      const code = errorCode(failure);
      setError(code);
      if (code !== 'cancelled' && !isBlocked(code)) setFailures((count) => count + 1);
      setWaiting(false);
    } finally {
      inFlight.current = false;
    }
  }, [onOpening, onUnlocked]);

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

  // The focused button already answers Return; this catches it after a click elsewhere took focus away.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && event.target === document.body) void unlock();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [unlock]);

  // A disabled button drops focus; hand it back once the prompt is over.
  useEffect(() => {
    if (!waiting) button.current?.focus();
  }, [waiting]);

  // The screen can stay up for hours; the greeting catches up whenever the window comes back.
  useEffect(() => {
    const onFocus = () => setHour(new Date().getHours());
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const blocked = isBlocked(error);

  if (recovering && recovery) {
    return (
      <RecoverVault
        threshold={recovery.threshold}
        backLabel="Unlock with Touch ID instead"
        onBack={() => setRecovering(false)}
        onOpening={onOpening}
        onUnlocked={onUnlocked}
      />
    );
  }

  // After an unlock that failed for a reason other than a cancel, this Mac's key may simply not be the
  // one the vault was made with: shares are then the way in, and the link says so plainly.
  const stuck = error !== null && error !== 'cancelled';

  return (
    <AuthLayout
      title={greeting(hour)}
      body="Your chats are locked."
      mark={{ arrival: autoPrompt ? 'fade' : 'assemble', waiting, failures, opening }}
      action={
        <Button ref={button} className="w-full" onClick={unlock} disabled={waiting}>
          <FingerprintPattern {...ICON} />
          {waiting ? 'Waiting for Touch ID…' : error && !blocked ? 'Try again' : 'Unlock with Touch ID'}
        </Button>
      }
      status={
        error ? (
          <p className={error === 'cancelled' ? 'text-muted' : 'text-danger'}>
            {MESSAGES[error] ?? 'Something went wrong. Try again.'}
          </p>
        ) : (
          !waiting && (
            <p className="text-faint text-xs">
              or press <Kbd className="text-muted">Return</Kbd>
            </p>
          )
        )
      }
      secondary={
        recovery &&
        (stuck ? (
          <Button variant="secondary" className="mt-1 w-full" disabled={waiting} onClick={() => setRecovering(true)}>
            Recover with recovery shares
          </Button>
        ) : (
          <button type="button" disabled={waiting} onClick={() => setRecovering(true)} className={QUIET_LINK}>
            Recover with shares
          </button>
        ))
      }
    />
  );
}
