import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HfSignInState } from '../../shared/types';
import { type FakeHf, LOCAL_ONLY, startFakeHf } from '../test/fake-hf';
import { tempDirs } from '../test/helpers';
import { softwareKeyProvider } from '../vault/software-key';
import { Vault, vaultFiles } from '../vault/vault';
import { HfAccount } from './hf-auth';

const tempDir = tempDirs();
// One of Hugging Face's seconds lasts this many milliseconds here, so a 5 s interval is 50 ms.
const SECOND_MS = 10;

let hf: FakeHf | null = null;
const accounts: HfAccount[] = [];
afterEach(async () => {
  for (const account of accounts.splice(0)) account.cancelSignIn();
  await hf?.close();
  hf = null;
});

async function setup() {
  hf = await startFakeHf([]);
  const dir = tempDir();
  const vault = new Vault(vaultFiles(dir), softwareKeyProvider);
  await vault.create();
  const states: HfSignInState[] = [];
  const opened: string[] = [];
  const account = new HfAccount({
    vault,
    policy: LOCAL_ONLY,
    origin: hf.origin,
    secondMs: SECOND_MS,
    openExternal: async (url) => {
      opened.push(url);
    },
    emit: (state) => states.push(state),
  });
  accounts.push(account);
  vault.onLock(() => account.onLock());
  const outcome = async () => {
    await until(() => states.length > 0);
    return states.at(-1);
  };
  return { dir, vault, account, hf, states, opened, outcome };
}

async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const meta = (vault: Vault, key: string) =>
  (vault.database.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;

function filesContaining(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text));
}

describe('signing in with Hugging Face', { timeout: 30_000 }, () => {
  it('registers, shows the code, polls through pending and slow_down, and keeps the token only in vault.db', async () => {
    const { dir, vault, account, hf, opened, outcome } = await setup();
    hf.oauth.polls.push('authorization_pending', 'slow_down', 'authorization_pending');
    expect(account.status()).toEqual({ signedIn: false, username: null });

    const waiting = await account.startSignIn();
    expect(waiting).toEqual({ status: 'waiting', userCode: 'ABCD-EFGH', verificationUri: `${hf.origin}/oauth/device` });
    expect(opened).toEqual([`${hf.origin}/oauth/device`]);
    expect(await outcome()).toEqual({ status: 'signed-in', username: 'owner' });
    expect(account.status()).toEqual({ signedIn: true, username: 'owner' });

    // No interval in the reply: 5 s between polls, 10 s once Hugging Face asked to slow down.
    const gaps = hf.oauth.pollTimes.slice(1).map((time, i) => time - (hf.oauth.pollTimes[i] ?? 0));
    expect(hf.oauth.pollTimes).toHaveLength(4);
    expect(gaps[0]).toBeGreaterThanOrEqual(5 * SECOND_MS - 2);
    expect(gaps[1]).toBeGreaterThanOrEqual(10 * SECOND_MS - 2);
    expect(gaps[2]).toBeGreaterThanOrEqual(10 * SECOND_MS - 2);

    const token = await account.bearer();
    expect(token).toBe('hf_oauth_1');
    expect(meta(vault, 'hf_account')).toContain('hf_oauth_1');
    expect(filesContaining(dir, 'hf_oauth_1')).toEqual([]);
    expect(filesContaining(dir, 'client-1')).toEqual([]);
    expect(hf.requests.filter((r) => r.authorization).map((r) => r.path)).toEqual(['/oauth/userinfo']);
  });

  it('stops when the code expires or the owner denies it', async () => {
    const { account, hf, states } = await setup();
    hf.oauth.polls.push('authorization_pending', 'expired_token');
    await account.startSignIn();
    await until(() => states.length === 1);
    expect(states[0]).toEqual({ status: 'expired' });

    hf.oauth.polls.push('access_denied');
    await account.startSignIn();
    await until(() => states.length === 2);
    expect(states[1]).toEqual({ status: 'denied' });
    expect(account.status().signedIn).toBe(false);
    expect(hf.oauth.polls).toEqual([]);
  });

  it('gives up by itself once the code’s lifetime is over', async () => {
    const { account, hf, outcome } = await setup();
    hf.oauth.device = { expires_in: 12, interval: 1 };
    hf.oauth.polls.push(...Array(100).fill('authorization_pending'));
    await account.startSignIn();
    expect(await outcome()).toEqual({ status: 'expired' });
    expect(hf.oauth.pollTimes.length).toBeLessThan(15);
  });

  it('reuses its registration, registers once more when Hugging Face forgot it, and keeps it after sign-out', async () => {
    const { vault, account, hf, states } = await setup();
    await account.startSignIn();
    await until(() => states.length === 1);
    expect(meta(vault, 'hf_client_id')).toBe('client-1');

    expect(account.signOut()).toEqual({ signedIn: false, username: null });
    expect(meta(vault, 'hf_account')).toBeUndefined();
    expect(meta(vault, 'hf_client_id')).toBe('client-1');
    await account.startSignIn();
    await until(() => states.length === 2);
    const registrations = () => hf.requests.filter((r) => r.path === '/oauth/register').length;
    expect(registrations()).toBe(1);

    hf.oauth.clients.clear();
    await account.startSignIn();
    await until(() => states.length === 3);
    expect(states[2]).toMatchObject({ status: 'signed-in' });
    expect(registrations()).toBe(2);
    expect(meta(vault, 'hf_client_id')).toBe('client-2');

    // A client refused right after registering is not registered again: no loop.
    hf.oauth.refuseClients = true;
    const before = registrations();
    await expect(account.startSignIn()).rejects.toMatchObject({ code: 'unavailable' });
    expect(registrations()).toBe(before + 1);
  });

  it('is cancelled by a lock and writes nothing, and a lock keeps an existing sign-in for after unlock', async () => {
    const { vault, account, hf, states } = await setup();
    await account.startSignIn();
    await until(() => states.length === 1);
    expect(await account.bearer()).toBe('hf_oauth_1');

    hf.oauth.polls.push(...Array(100).fill('authorization_pending'));
    await account.startSignIn();
    await until(() => hf.oauth.pollTimes.length >= 2);
    vault.lock();
    const polled = hf.oauth.pollTimes.length;
    hf.oauth.polls.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 20 * SECOND_MS));
    expect(hf.oauth.pollTimes.length).toBe(polled);
    expect(states).toHaveLength(1);
    await expect(account.bearer()).rejects.toMatchObject({ code: 'locked' });
    await expect(account.open({ page: 'sign-in' })).rejects.toMatchObject({ code: 'not-found' });

    await vault.unlock();
    expect(account.status()).toEqual({ signedIn: true, username: 'owner' });
    expect(await account.bearer()).toBe('hf_oauth_1');
  });

  it('refreshes a token about to expire, and is signed out when the refresh is refused', async () => {
    const { vault, account, hf, states } = await setup();
    hf.oauth.issueRefresh = true;
    hf.oauth.expiresIn = 30;
    await account.startSignIn();
    await until(() => states.length === 1);
    expect(await account.bearer()).toBe('hf_oauth_2');
    expect(JSON.parse(meta(vault, 'hf_account') ?? '{}')).toMatchObject({
      accessToken: 'hf_oauth_2',
      refreshToken: 'refresh_2',
      username: 'owner',
    });

    hf.oauth.refreshTokens.clear();
    expect(await account.bearer()).toBeNull();
    expect(account.status().signedIn).toBe(false);
  });

  it('tells a token Hugging Face dropped from one that is merely not let in', async () => {
    const { account, hf, states } = await setup();
    await account.startSignIn();
    await until(() => states.length === 1);
    expect(await account.rejected('hf_oauth_1')).toBe('valid');
    expect(account.status().signedIn).toBe(true);

    hf.oauth.tokens.clear();
    expect(await account.rejected('hf_oauth_1')).toBe('signed-out');
    expect(account.status().signedIn).toBe(false);
  });

  it('opens only pages main builds on Hugging Face', async () => {
    const { account, hf, opened } = await setup();
    await account.open({ page: 'repo', repoId: 'orcarouter/Qwen3.8-27B-Uncensored-GGUF' });
    await account.open({ page: 'connected-applications' });
    await expect(account.open({ page: 'repo', repoId: '../../evil' })).rejects.toMatchObject({
      code: 'invalid-request',
    });
    hf.oauth.device = { verification_uri: 'https://evil.example/device' };
    await expect(account.startSignIn()).rejects.toMatchObject({ code: 'unavailable' });
    expect(opened).toEqual([
      `${hf.origin}/orcarouter/Qwen3.8-27B-Uncensored-GGUF`,
      `${hf.origin}/settings/connected-applications`,
    ]);
  });
});
