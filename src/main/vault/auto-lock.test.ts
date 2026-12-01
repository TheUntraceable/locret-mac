import { describe, expect, it, vi } from 'vitest';
import type { AutoLockMinutes } from '../../shared/types';
import { AutoLock } from './auto-lock';

function setup(minutes: AutoLockMinutes = 5) {
  let now = 0;
  let systemIdle = 0;
  const lock = vi.fn();
  const autoLock = new AutoLock({
    minutes: () => minutes,
    systemIdleSeconds: () => systemIdle,
    isUnlocked: () => true,
    lock,
    now: () => now,
  });
  const advance = (ms: number, { idle = true } = {}) => {
    now += ms;
    systemIdle = idle ? systemIdle + ms / 1000 : 0;
  };
  return { autoLock, lock, advance };
}

describe('auto-lock', () => {
  it('locks once the Mac has been idle for the configured time', () => {
    const { autoLock, lock, advance } = setup(5);
    advance(4 * 60_000);
    autoLock.tick();
    expect(lock).not.toHaveBeenCalled();
    advance(60_000);
    autoLock.tick();
    expect(lock).toHaveBeenCalledOnce();
  });

  it('does not lock while someone is using the Mac', () => {
    const { autoLock, lock, advance } = setup(1);
    advance(10 * 60_000, { idle: false });
    autoLock.tick();
    expect(lock).not.toHaveBeenCalled();
  });

  it('pauses while held and restarts the clock on release', () => {
    const { autoLock, lock, advance } = setup(1);
    const release = autoLock.hold();
    advance(10 * 60_000);
    autoLock.tick();
    expect(lock).not.toHaveBeenCalled();

    release();
    release();
    advance(30_000);
    autoLock.tick();
    expect(lock).not.toHaveBeenCalled();
    advance(30_000);
    autoLock.tick();
    expect(lock).toHaveBeenCalledOnce();
  });

  it('never locks when set to never', () => {
    const { autoLock, lock, advance } = setup(null);
    advance(24 * 60 * 60_000);
    autoLock.tick();
    expect(lock).not.toHaveBeenCalled();
  });
});
