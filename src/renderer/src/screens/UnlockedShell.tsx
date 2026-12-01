import { useEffect, useState } from 'react';
import { AUTO_LOCK_OPTIONS, type AutoLockMinutes, type Settings, type VaultInfo } from '../../../shared/types';
import { Button, TitleBar } from '../components/ui';
import { call } from '../ipc';

const autoLockLabel = (minutes: AutoLockMinutes) =>
  minutes === null ? 'Never' : `After ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Placeholder until the chat UI lands: proves a value round-trips through the encrypted database.
export function UnlockedShell() {
  const [info, setInfo] = useState<VaultInfo | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);

  useEffect(() => {
    void call('vault:info').then(setInfo);
    void call('settings:get').then(setSettings);
    return window.locret.on('settings:changed', setSettings);
  }, []);

  const changeAutoLock = async (value: string) => {
    const autoLockMinutes = value === 'never' ? null : (Number(value) as AutoLockMinutes);
    setSettings(await call('settings:update', { autoLockMinutes }));
  };

  return (
    <div className="flex h-full flex-col">
      <TitleBar />
      <main className="flex flex-1 items-start justify-center px-6 pt-16">
        <div className="w-full max-w-md animate-enter">
          <h1 className="font-semibold text-xl tracking-[-0.01em]">Your vault is open</h1>
          <p className="mt-1.5 text-muted">Chats will appear here.</p>

          <dl className="mt-8 divide-y divide-border rounded-card border border-border bg-surface">
            <div className="flex items-center justify-between px-4 py-3">
              <dt className="text-muted">Vault created</dt>
              <dd data-testid="vault-created">{info ? dateFormat.format(info.createdAt) : '…'}</dd>
            </div>
            <div className="flex items-center justify-between px-4 py-3">
              <dt className="text-muted">Schema version</dt>
              <dd>{info?.schemaVersion ?? '…'}</dd>
            </div>
            <div className="flex items-center justify-between px-4 py-2">
              <dt>
                <label htmlFor="auto-lock" className="text-muted">
                  Auto-lock
                </label>
              </dt>
              <dd>
                <select
                  id="auto-lock"
                  className="h-8 rounded-control border border-border bg-field px-2.5 text-fg hover:border-border-strong"
                  value={settings ? String(settings.autoLockMinutes ?? 'never') : ''}
                  disabled={!settings}
                  onChange={(event) => void changeAutoLock(event.target.value)}
                >
                  {AUTO_LOCK_OPTIONS.map((minutes) => (
                    <option key={String(minutes)} value={String(minutes ?? 'never')}>
                      {autoLockLabel(minutes)}
                    </option>
                  ))}
                </select>
              </dd>
            </div>
          </dl>

          <div className="mt-6 flex items-center gap-3">
            <Button variant="secondary" onClick={() => void call('vault:lock')}>
              Lock
            </Button>
            <span className="text-muted text-sm">⌘L</span>
          </div>
        </div>
      </main>
    </div>
  );
}
