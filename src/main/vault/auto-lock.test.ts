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

  it('says when it will lock, from the same idle time, and nothing while held, off or locked', () => {
    let unlocked = true;
    let minutes: AutoLockMinutes = 5;
    let now = 1_000_000;
    let systemIdle = 0;
    const autoLock = new AutoLock({
      minutes: () => minutes,
      systemIdleSeconds: () => systemIdle,
      isUnlocked: () => unlocked,
      lock: vi.fn(),
      now: () => now,
    });
    expect(autoLock.locksAt()).toBe(now + 5 * 60_000);

    now += 4 * 60_000;
    systemIdle = 4 * 60;
    expect(autoLock.locksAt()).toBe(1_000_000 + 5 * 60_000);
    // Touching the Mac moves it on.
    systemIdle = 0;
    expect(autoLock.locksAt()).toBe(now + 5 * 60_000);

    const release = autoLock.hold();
    expect(autoLock.locksAt()).toBeNull();
    release();
    expect(autoLock.locksAt()).toBe(now + 5 * 60_000);

    minutes = null;
    expect(autoLock.locksAt()).toBeNull();
    minutes = 1;
    unlocked = false;
    expect(autoLock.locksAt()).toBeNull();
  });

  it('never locks when set to never', () => {
    const { autoLock, lock, advance } = setup(null);
    advance(24 * 60 * 60_000);
    autoLock.tick();
    expect(lock).not.toHaveBeenCalled();
  });
});
