import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WebFrameMain } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type { RequestChannel, RequestOf } from '../shared/contract';
import { SealedChats } from './chat/sealed';
import { registerCoreHandlers } from './core-handlers';
import { AppError } from './errors';
import { IpcRouter } from './ipc';
import { SettingsStore } from './settings';
import { tempDirs } from './test/helpers';
import type { KeyAgreementProvider } from './vault/key-provider';
import { Recovery } from './vault/recovery';
import { softwareKeyProvider } from './vault/software-key';
import { Vault, vaultFiles } from './vault/vault';

const trustedFrame = {} as WebFrameMain;
const PASSPHRASE = 'correct horse battery';
const tempDir = tempDirs();

function setup(dir = tempDir(), provider: KeyAgreementProvider = softwareKeyProvider) {
  const vault = new Vault(vaultFiles(dir), provider);
  const router = new IpcRouter(
    vault,
    (frame) => frame === trustedFrame,
    () => [],
  );
  const dialogs = {
    exportPath: vi.fn(async (_defaultName: string): Promise<string | null> => null),
    importPath: vi.fn(async (): Promise<string | null> => null),
    sharePath: vi.fn(async (_defaultName: string): Promise<string | null> => null),
  };
  const sealed = new SealedChats({
    vault,
    runtime: { wipeConversationState: () => {} },
    endReply: () => {},
    endSpeech: () => {},
    emit: () => {},
  });
  const recovery = new Recovery({ vault, sealSecret: () => sealed.recoverySecret() });
  registerCoreHandlers(router, vault, new SettingsStore(join(dir, 'settings.json')), dialogs, sealed, recovery);
  const call = <C extends RequestChannel>(channel: C, request?: RequestOf<C>) =>
    router.dispatch(channel, trustedFrame, request);
  return { dir, vault, sealed, dialogs, call };
}

describe('vault export and import handlers', { timeout: 30_000 }, () => {
  it('refuse export while locked and import while a locked vault exists, before any dialog', async () => {
    const { vault, dialogs, call } = setup();
    await vault.create();
    vault.lock();
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toMatchObject({
      ok: false,
      error: { code: 'locked' },
    });
    expect(await call('vault:import', { passphrase: PASSPHRASE })).toMatchObject({
      ok: false,
      error: { code: 'locked' },
    });
    expect(dialogs.exportPath).not.toHaveBeenCalled();
    expect(dialogs.importPath).not.toHaveBeenCalled();
  });

  it('refuse export with no vault', async () => {
    const { dialogs, call } = setup();
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toMatchObject({
      ok: false,
      error: { code: 'locked' },
    });
    expect(dialogs.exportPath).not.toHaveBeenCalled();
  });

  it('check the passphrase before showing a dialog', async () => {
    const { vault, dialogs, call } = setup();
    await vault.create();
    for (const request of [{ passphrase: 'eleven11 ch' }, { passphrase: 42 }, {}, null]) {
      expect(await call('vault:export', request as never)).toMatchObject({
        ok: false,
        error: { code: 'invalid-request' },
      });
    }
    expect(await call('vault:import', { passphrase: '' })).toMatchObject({
      ok: false,
      error: { code: 'invalid-request' },
    });
    expect(dialogs.exportPath).not.toHaveBeenCalled();
    expect(dialogs.importPath).not.toHaveBeenCalled();
  });

  it('write nothing when the dialog is cancelled', async () => {
    const { dir, vault, dialogs, call } = setup();
    await vault.create();
    const before = readdirSync(dir).sort();
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toEqual({
      ok: true,
      value: { status: 'cancelled' },
    });
    expect(await call('vault:import', { passphrase: PASSPHRASE })).toEqual({
      ok: true,
      value: { status: 'cancelled' },
    });
    expect(dialogs.exportPath).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(vault.state).toBe('unlocked');
  });

  it('export to the chosen file and import it, with no vault and over an unlocked one', async () => {
    const source = setup();
    await source.vault.create();
    const outDir = tempDir();
    const file = join(outDir, 'Backup.locretvault');
    source.dialogs.exportPath.mockResolvedValue(file);
    expect(await source.call('vault:export', { passphrase: PASSPHRASE })).toEqual({
      ok: true,
      value: { status: 'saved', fileName: 'Backup.locretvault' },
    });
    expect(source.dialogs.exportPath.mock.calls[0]?.[0]).toMatch(/^Locret vault \d{4}-\d{2}-\d{2}\.locretvault$/);
    expect(readdirSync(outDir)).toEqual(['Backup.locretvault']);

    const empty = setup();
    empty.dialogs.importPath.mockResolvedValue(file);
    expect(await empty.call('vault:import', { passphrase: PASSPHRASE })).toEqual({
      ok: true,
      value: { status: 'imported' },
    });
    expect(empty.vault.state).toBe('unlocked');
    // The create-vault page stays and says so itself.
    expect(await empty.call('vault:status')).toMatchObject({ ok: true, value: { replaced: null } });

    // The session changes under this request; its reply must still arrive.
    source.dialogs.importPath.mockResolvedValue(file);
    expect(await source.call('vault:import', { passphrase: PASSPHRASE })).toEqual({
      ok: true,
      value: { status: 'imported' },
    });
    // The page reloaded by the lock hears of it once.
    expect(await source.call('vault:status')).toMatchObject({
      ok: true,
      value: { state: 'unlocked', replaced: 'imported' },
    });
    expect(await source.call('vault:status')).toMatchObject({ ok: true, value: { replaced: null } });
  });

  it('export asks for Touch ID with nothing ever sealed, and writes nothing when it is cancelled', async () => {
    let refuse = true;
    const reasons: (string | undefined)[] = [];
    const { vault, dialogs, call } = setup(tempDir(), {
      ...softwareKeyProvider,
      agreeHybrid: async (keys, peer, ciphertext, signal, reason) => {
        reasons.push(reason);
        if (reason === 'export' && refuse) throw new AppError('cancelled', 'Touch ID was cancelled');
        return softwareKeyProvider.agreeHybrid(keys, peer, ciphertext, signal, reason);
      },
    });
    await vault.create();
    reasons.length = 0;
    const outDir = tempDir();
    dialogs.exportPath.mockResolvedValue(join(outDir, 'Backup.locretvault'));
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toMatchObject({
      ok: false,
      error: { code: 'cancelled', message: 'Nothing was saved: Touch ID is needed to export the vault.' },
    });
    expect(readdirSync(outDir)).toEqual([]);
    refuse = false;
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toMatchObject({ ok: true });
    expect(reasons).toEqual(['export', 'export']);
    expect(vault.state).toBe('unlocked');
  });

  it('export asks once, for the sealed chats’ key, and writes nothing when that is cancelled', async () => {
    const reasons: (string | undefined)[] = [];
    const refusing: KeyAgreementProvider = {
      ...softwareKeyProvider,
      agreeHybrid: async (keys, peer, ciphertext, signal, reason) => {
        reasons.push(reason);
        if (reason === 'export-sealed') throw new AppError('cancelled', 'Touch ID was cancelled');
        return softwareKeyProvider.agreeHybrid(keys, peer, ciphertext, signal, reason);
      },
    };
    const { vault, sealed, dialogs, call } = setup(tempDir(), refusing);
    await vault.create();
    const outDir = tempDir();
    dialogs.exportPath.mockResolvedValue(join(outDir, 'Backup.locretvault'));
    // Nothing sealed yet: the vault key's own check, and the file is written.
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toMatchObject({ ok: true });
    expect(reasons.at(-1)).toBe('export');

    await sealed.create({
      modelId: null,
      systemPrompt: null,
      temperature: null,
      maxTokens: null,
      contextLength: null,
      recallEnabled: true,
    });
    expect((await call('vault:info')) as unknown).toMatchObject({
      ok: true,
      value: { sealed: { key: expect.objectContaining({ version: 2, provider: 'software' }), count: 0 } },
    });
    const second = join(outDir, 'Second.locretvault');
    dialogs.exportPath.mockResolvedValue(second);
    reasons.length = 0;
    expect(await call('vault:export', { passphrase: PASSPHRASE })).toMatchObject({
      ok: false,
      error: { code: 'cancelled', message: expect.stringMatching(/Nothing was saved.*sealed chats/) },
    });
    expect(reasons).toEqual(['export-sealed']);
    expect(readdirSync(outDir)).toEqual(['Backup.locretvault']);
  });

  it('run one export or import at a time', async () => {
    const { vault, dialogs, call } = setup();
    await vault.create();
    let answer!: (path: string | null) => void;
    dialogs.exportPath.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const first = call('vault:export', { passphrase: PASSPHRASE });
    expect(await call('vault:import', { passphrase: PASSPHRASE })).toMatchObject({
      ok: false,
      error: { code: 'busy' },
    });
    answer(null);
    expect(await first).toEqual({ ok: true, value: { status: 'cancelled' } });
  });
});

describe('vault security handlers', { timeout: 30_000 }, () => {
  it('describe the vault from its key file and cipher settings', async () => {
    const { vault, call } = setup();
    await vault.create();
    const info = await call('vault:info');
    expect(info).toEqual({
      ok: true,
      value: {
        createdAt: expect.any(Number),
        schemaVersion: expect.any(Number),
        keyRotatedAt: null,
        key: expect.objectContaining({ version: 2, provider: 'software', agreement: ['ECDH P-256', 'ML-KEM-1024'] }),
        database: expect.objectContaining({ format: 'SQLCipher 4', pageMac: 'HMAC-SHA-512' }),
        sealed: expect.objectContaining({ key: null, count: 0 }),
        recovery: null,
      },
    });
  });

  it('verify the open vault', async () => {
    const { vault, call } = setup();
    await vault.create();
    expect(await call('vault:verify')).toEqual({
      ok: true,
      value: { ok: true, pages: expect.any(Number), elapsedMs: expect.any(Number), problems: [] },
    });
  });

  it('rotate the key, and the reloaded page hears of it once', async () => {
    const { vault, call } = setup();
    await vault.create();
    const keyText = () => readFileSync(vault.files.keyFile, 'utf8');
    const before = keyText();
    // The vault is locked on the way, so this reply is withheld from the page it would have gone to.
    expect(await call('vault:rotate')).toMatchObject({ ok: false, error: { code: 'locked' } });
    expect(vault.state).toBe('unlocked');
    expect(await call('vault:status')).toMatchObject({ ok: true, value: { replaced: 'rotated' } });
    expect(await call('vault:status')).toMatchObject({ ok: true, value: { replaced: null } });
    expect(await call('vault:info')).toMatchObject({ ok: true, value: { keyRotatedAt: expect.any(Number) } });
    expect(keyText()).not.toBe(before);
  });

  it('refuse rotate and verify while locked', async () => {
    const { vault, call } = setup();
    await vault.create();
    vault.lock();
    for (const channel of ['vault:rotate', 'vault:verify', 'vault:info'] as const) {
      expect(await call(channel)).toMatchObject({ ok: false, error: { code: 'locked' } });
    }
    expect(vault.state).toBe('locked');
  });
});
