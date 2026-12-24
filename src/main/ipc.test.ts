import type { WebContents, WebFrameMain } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { CHANNEL_STATES, REQUEST_CHANNELS } from '../shared/contract';
import type { VaultState } from '../shared/types';
import { AppError } from './errors';
import { IpcRouter, type VaultGate } from './ipc';

const trustedFrame = {} as WebFrameMain;

function setup(state: VaultState) {
  const gate: { state: VaultState; session: number } = { state, session: 0 };
  const sent: [string, unknown][] = [];
  const contents = {
    isDestroyed: () => false,
    send: (event: string, payload: unknown) => sent.push([event, payload]),
  } as unknown as WebContents;
  const router = new IpcRouter(
    gate as VaultGate,
    (frame) => frame === trustedFrame,
    () => [contents],
  );
  return { gate, router, sent };
}

describe('IPC router', () => {
  it.each(['locked', 'no-vault'] as const)(
    'refuses a non-vault channel while %s, without running the handler',
    async (state) => {
      const { router } = setup(state);
      const handler = vi.fn(() => []);
      router.handle('memory:list', handler);
      const result = await router.dispatch('memory:list', trustedFrame, undefined);
      expect(result).toEqual({ ok: false, error: { code: 'locked', message: expect.any(String) } });
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('serves the same channel once unlocked', async () => {
    const { router } = setup('unlocked');
    router.handle('memory:list', () => []);
    expect(await router.dispatch('memory:list', trustedFrame, undefined)).toEqual({ ok: true, value: [] });
  });

  it('only lets vault status, create, unlock, import and recovery through while not unlocked', () => {
    const open = REQUEST_CHANNELS.filter((channel) => channel in CHANNEL_STATES).sort();
    expect(open).toEqual(['recovery:recover', 'vault:create', 'vault:import', 'vault:status', 'vault:unlock']);
    expect(CHANNEL_STATES['recovery:recover']).toEqual(['locked', 'no-vault']);
  });

  it.each(REQUEST_CHANNELS.filter((channel) => !(channel in CHANNEL_STATES)))(
    'guards %s while locked',
    async (channel) => {
      const { router } = setup('locked');
      const result = await router.dispatch(channel, trustedFrame, undefined);
      expect(result).toMatchObject({ ok: false, error: { code: 'locked' } });
    },
  );

  it('answers vault status while locked', async () => {
    const { router } = setup('locked');
    router.handle('vault:status', () => ({
      state: 'locked',
      autoPrompt: false,
      insecureDevKey: false,
      recovery: null,
    }));
    expect(await router.dispatch('vault:status', trustedFrame, undefined)).toMatchObject({ ok: true });
  });

  it('rejects unknown channels and untrusted senders', async () => {
    const { router } = setup('unlocked');
    router.handle('memory:list', () => []);
    expect(await router.dispatch('fs:read', trustedFrame, undefined)).toMatchObject({
      ok: false,
      error: { code: 'invalid-request' },
    });
    expect(await router.dispatch('memory:list', {} as WebFrameMain, undefined)).toMatchObject({
      ok: false,
      error: { code: 'invalid-request' },
    });
    expect(await router.dispatch('memory:list', null, undefined)).toMatchObject({ ok: false });
  });

  it('drops a reply whose handler finished after the vault locked', async () => {
    const { gate, router } = setup('unlocked');
    router.handle('memory:list', async () => {
      gate.state = 'locked';
      gate.session++;
      return [{ id: 'm', text: 'secret' } as never];
    });
    expect(await router.dispatch('memory:list', trustedFrame, undefined)).toMatchObject({
      ok: false,
      error: { code: 'locked' },
    });
  });

  it('turns AppErrors into their code and hides other errors', async () => {
    const { router } = setup('unlocked');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    router.handle('memory:add', () => {
      throw new AppError('invalid-request', 'Text is empty');
    });
    router.handle('memory:list', () => {
      throw new Error('SQLITE_CORRUPT at /Users/someone/secret');
    });
    expect(await router.dispatch('memory:add', trustedFrame, { text: '' })).toEqual({
      ok: false,
      error: { code: 'invalid-request', message: 'Text is empty' },
    });
    expect(await router.dispatch('memory:list', trustedFrame, undefined)).toEqual({
      ok: false,
      error: { code: 'internal', message: 'Something went wrong' },
    });
    log.mockRestore();
  });

  it('delivers events only while unlocked', () => {
    const { gate, router, sent } = setup('unlocked');
    router.emit('chats:changed', { chatId: 'c', change: 'deleted', chat: null });
    gate.state = 'locked';
    router.emit('chats:changed', { chatId: 'c', change: 'deleted', chat: null });
    expect(sent).toHaveLength(1);
  });

  it('refuses a second handler for the same channel', () => {
    const { router } = setup('unlocked');
    router.handle('memory:list', () => []);
    expect(() => router.handle('memory:list', () => [])).toThrow(/Duplicate/);
  });
});
