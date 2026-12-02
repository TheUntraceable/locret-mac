import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { OPENING_MS, openVault } from './opening';

describe('openVault', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('starts loading the shell as soon as the vault opens, and hands over after the animation', async () => {
    const events: string[] = [];
    let open!: (status: string) => void;
    const done = openVault(() => new Promise<string>((resolve) => (open = resolve)), {
      onOpening: () => events.push('opening'),
      onOpened: (status) => events.push(`opened ${status}`),
      reducedMotion: false,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(events).toEqual([]);

    open('unlocked');
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['opening']);

    await vi.advanceTimersByTimeAsync(OPENING_MS - 1);
    expect(events).toEqual(['opening']);

    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['opening', 'opened unlocked']);
    await done;
  });

  test('hands over at once under reduced motion', async () => {
    const events: string[] = [];
    await openVault(async () => 'unlocked', {
      onOpening: () => events.push('opening'),
      onOpened: () => events.push('opened'),
      reducedMotion: true,
    });
    expect(events).toEqual(['opening', 'opened']);
  });

  test('a failed request never plays the opening', async () => {
    const onOpening = vi.fn();
    const onOpened = vi.fn();
    const done = openVault(() => Promise.reject(new Error('cancelled')), {
      onOpening,
      onOpened,
      reducedMotion: false,
    });
    await expect(done).rejects.toThrow('cancelled');
    await vi.advanceTimersByTimeAsync(OPENING_MS * 2);
    expect(onOpening).not.toHaveBeenCalled();
    expect(onOpened).not.toHaveBeenCalled();
  });
});
