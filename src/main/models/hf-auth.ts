import { setTimeout as sleep } from 'node:timers/promises';
import type { HfAccountStatus, HfPage, HfSignInState } from '../../shared/types';
import { AppError } from '../errors';
import type { Vault } from '../vault/vault';
import { HF_ORIGIN, type HfCredentials, isRepoId, quoteRepo } from './hf';
import { type NetworkPolicy, openUrl, readJson } from './net';

// Public gated repos the account was let into; never its private repos or anything it could change.
const SCOPE = 'openid profile gated-repos';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const CLIENT_META = 'hf_client_id';
const ACCOUNT_META = 'hf_account';
// Refreshed this long before it lapses, so a request never starts with a token about to expire.
const EXPIRY_MARGIN_MS = 60_000;
const UNREADABLE = 'Hugging Face sent a reply Locret could not read';
const LOCKED = 'Locret is locked. Unlock it to use your Hugging Face sign-in, then try again.';

interface StoredAccount {
  /** The registration the tokens were issued to; refreshing needs it, even after a later re-registration. */
  clientId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  username: string | null;
}

interface Flow {
  abort: AbortController;
  /** The page the code is entered on; set once Hugging Face names it. */
  page: string;
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

export interface HfAccountOptions {
  vault: Pick<Vault, 'state' | 'session' | 'database'>;
  policy: NetworkPolicy;
  openExternal: (url: string) => Promise<void>;
  emit: (state: HfSignInState) => void;
  origin?: string;
  /** How long one of Hugging Face's seconds lasts; tests shorten it. */
  secondMs?: number;
}

/**
 * Sign in with Hugging Face by the device flow (RFC 8628), as a public client this copy of Locret registers
 * for itself (RFC 7591): main asks for a code, the owner approves it in their browser, main polls for the
 * token. Client id, tokens and username live only in vault.db's meta table and are read from there for each
 * gated request, so nothing outlives a lock; no token ever crosses IPC.
 */
export class HfAccount implements HfCredentials {
  #flow: Flow | null = null;
  #refreshing: Promise<StoredAccount | null> | null = null;

  constructor(private readonly options: HfAccountOptions) {}

  status(): HfAccountStatus {
    const account = this.#read();
    return { signedIn: account !== null, username: account?.username ?? null };
  }

  /** Opens the page to enter the code on and returns the code; the outcome comes later through `emit`. */
  async startSignIn(): Promise<HfSignInState> {
    this.cancelSignIn();
    const flow: Flow = { abort: new AbortController(), page: '' };
    this.#flow = flow;
    try {
      return await this.#start(flow);
    } catch (error) {
      if (this.#flow === flow) this.#flow = null;
      throw error;
    }
  }

  async #start(flow: Flow): Promise<HfSignInState> {
    const db = this.options.vault.database;
    const stored = db.prepare('SELECT value FROM meta WHERE key = ?').get(CLIENT_META) as { value: string } | undefined;
    let clientId = stored?.value ?? (await this.#register(flow));
    let device = await this.#post('/oauth/device', { client_id: clientId, scope: SCOPE }, flow);
    if (stored && rejectsClient(device)) {
      clientId = await this.#register(flow);
      device = await this.#post('/oauth/device', { client_id: clientId, scope: SCOPE }, flow);
    }
    if (device.status !== 200) {
      throw new AppError('unavailable', `Hugging Face would not start a sign-in (${device.status}). Try again later.`);
    }
    const deviceCode = device.body.device_code;
    const userCode = device.body.user_code;
    const verificationUri = device.body.verification_uri;
    if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof verificationUri !== 'string') {
      throw new AppError('unavailable', UNREADABLE);
    }
    const complete = device.body.verification_uri_complete;
    flow.page = this.#checked(typeof complete === 'string' ? complete : verificationUri);
    this.#checked(verificationUri);
    await this.options.openExternal(flow.page);
    void this.#poll(flow, clientId, deviceCode, seconds(device.body.interval) ?? 5, seconds(device.body.expires_in));
    return { status: 'waiting', userCode, verificationUri };
  }

  cancelSignIn(): void {
    this.#flow?.abort.abort();
    this.#flow = null;
  }

  /** Forgets the tokens; the client id stays, so the next sign-in does not register again. */
  signOut(): HfAccountStatus {
    this.cancelSignIn();
    this.options.vault.database.prepare('DELETE FROM meta WHERE key = ?').run(ACCOUNT_META);
    return this.status();
  }

  async open(target: HfPage): Promise<void> {
    const origin = this.options.origin ?? HF_ORIGIN;
    let url: string;
    if (target.page === 'sign-in') {
      if (!this.#flow?.page) throw new AppError('not-found', 'No sign-in is waiting');
      url = this.#flow.page;
    } else if (target.page === 'connected-applications') {
      url = `${origin}/settings/connected-applications`;
    } else {
      if (!isRepoId(target.repoId)) throw new AppError('invalid-request', 'That is not a Hugging Face repository');
      url = `${origin}/${quoteRepo(target.repoId)}`;
    }
    await this.options.openExternal(this.#checked(url));
  }

  onLock(): void {
    this.cancelSignIn();
    this.#refreshing = null;
  }

  async bearer(): Promise<string | null> {
    if (this.options.vault.state !== 'unlocked') throw new AppError('locked', LOCKED);
    const account = this.#read();
    if (!account) return null;
    if (!account.refreshToken || account.expiresAt === null || account.expiresAt - EXPIRY_MARGIN_MS > Date.now()) {
      return account.accessToken;
    }
    return (await this.#refresh(account))?.accessToken ?? null;
  }

  async rejected(bearer: string): Promise<'refreshed' | 'valid' | 'signed-out'> {
    const account = this.#read();
    if (!account) return 'signed-out';
    if (account.accessToken !== bearer) return 'refreshed';
    // Gated files answer 401 to a token that is fine but not let in, too; the account's own page tells them apart.
    const check = await openUrl(`${this.options.origin ?? HF_ORIGIN}/oauth/userinfo`, {
      policy: this.options.policy,
      bearer,
    });
    check.resume();
    if (check.statusCode !== 401) return 'valid';
    if (account.refreshToken && (await this.#refresh(account))) return 'refreshed';
    this.#forget(account.accessToken);
    return 'signed-out';
  }

  async #poll(flow: Flow, clientId: string, deviceCode: string, interval: number, expiresIn: number | null) {
    const secondMs = this.options.secondMs ?? 1000;
    // RFC 8628 suggests 15 minutes when the server names no lifetime.
    const deadline = Date.now() + (expiresIn ?? 900) * secondMs;
    let wait = interval;
    try {
      for (;;) {
        await sleep(wait * secondMs, undefined, { signal: flow.abort.signal });
        if (Date.now() >= deadline) return this.#finish(flow, { status: 'expired' });
        const reply = await this.#post(
          '/oauth/token',
          { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: clientId },
          flow,
        );
        if (reply.status === 200) {
          const tokens = this.#tokens(reply.body, clientId, null);
          const username = await this.#username(tokens.accessToken, flow.abort.signal);
          if (this.#flow !== flow) return;
          this.#write({ ...tokens, username });
          return this.#finish(flow, { status: 'signed-in', username });
        }
        const error = reply.body.error;
        if (error === 'authorization_pending') continue;
        if (error === 'slow_down') {
          wait += 5;
          continue;
        }
        if (error === 'expired_token') return this.#finish(flow, { status: 'expired' });
        if (error === 'access_denied') return this.#finish(flow, { status: 'denied' });
        // The next sign-in registers again rather than reuse a client Hugging Face no longer knows.
        if (rejectsClient(reply))
          this.options.vault.database.prepare('DELETE FROM meta WHERE key = ?').run(CLIENT_META);
        return this.#finish(flow, {
          status: 'error',
          message: `Hugging Face refused the sign-in (${reply.status}). Try again.`,
        });
      }
    } catch (error) {
      this.#finish(flow, {
        status: 'error',
        message: error instanceof AppError ? error.message : 'The sign-in stopped. Try again.',
      });
    }
  }

  #finish(flow: Flow, state: HfSignInState): void {
    if (this.#flow !== flow) return;
    this.#flow = null;
    this.options.emit(state);
  }

  async #register(flow: Flow): Promise<string> {
    const response = await openUrl(`${this.options.origin ?? HF_ORIGIN}/oauth/register`, {
      policy: this.options.policy,
      signal: flow.abort.signal,
      json: {
        client_name: 'Locret',
        // The device flow never redirects; Hugging Face asks for one all the same.
        redirect_uris: ['http://127.0.0.1/callback'],
        grant_types: [DEVICE_GRANT, 'refresh_token'],
        token_endpoint_auth_method: 'none',
        scope: SCOPE,
      },
    });
    const body = (await readJson(response, 64 * 1024)) as { client_id?: unknown } | null;
    if (this.#flow !== flow) throw new AppError('cancelled', 'Cancelled');
    const status = response.statusCode ?? 0;
    if (status !== 200 && status !== 201) {
      throw new AppError('unavailable', `Hugging Face would not register Locret (${status}). Try again later.`);
    }
    if (typeof body?.client_id !== 'string' || body.client_id === '') throw new AppError('unavailable', UNREADABLE);
    this.#setMeta(CLIENT_META, body.client_id);
    return body.client_id;
  }

  /** Error replies are OAuth error bodies (400 while the owner has not approved yet), not failures. */
  async #post(path: string, form: Record<string, string>, flow: Flow | null): Promise<Reply> {
    const response = await openUrl(`${this.options.origin ?? HF_ORIGIN}${path}`, {
      policy: this.options.policy,
      form,
      signal: flow?.abort.signal,
    });
    const body = await readJson(response, 64 * 1024);
    if (flow && this.#flow !== flow) throw new AppError('cancelled', 'Cancelled');
    return {
      status: response.statusCode ?? 0,
      body: typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {},
    };
  }

  #tokens(
    body: Record<string, unknown>,
    clientId: string,
    previous: StoredAccount | null,
  ): Omit<StoredAccount, 'username'> {
    if (typeof body.access_token !== 'string' || body.access_token === '')
      throw new AppError('unavailable', UNREADABLE);
    const expiresIn = seconds(body.expires_in);
    return {
      clientId,
      accessToken: body.access_token,
      refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : (previous?.refreshToken ?? null),
      expiresAt: expiresIn === null ? null : Date.now() + expiresIn * 1000,
    };
  }

  async #username(accessToken: string, signal: AbortSignal): Promise<string | null> {
    const response = await openUrl(`${this.options.origin ?? HF_ORIGIN}/oauth/userinfo`, {
      policy: this.options.policy,
      bearer: accessToken,
      signal,
    });
    if (response.statusCode !== 200) {
      response.resume();
      return null;
    }
    const body = (await readJson(response, 64 * 1024)) as { preferred_username?: unknown } | null;
    return typeof body?.preferred_username === 'string' ? body.preferred_username : null;
  }

  #refresh(account: StoredAccount): Promise<StoredAccount | null> {
    this.#refreshing ??= this.#refreshNow(account).finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  async #refreshNow(account: StoredAccount): Promise<StoredAccount | null> {
    const session = this.options.vault.session;
    const reply = await this.#post(
      '/oauth/token',
      { grant_type: 'refresh_token', refresh_token: account.refreshToken ?? '', client_id: account.clientId },
      null,
    );
    if (this.options.vault.session !== session) return null;
    if (reply.status === 400 || reply.status === 401) {
      this.#forget(account.accessToken);
      return null;
    }
    if (reply.status !== 200) {
      throw new AppError('unavailable', `Hugging Face answered with an error (${reply.status}). Try again later.`);
    }
    const next = { ...this.#tokens(reply.body, account.clientId, account), username: account.username };
    this.#write(next);
    return next;
  }

  #read(): StoredAccount | null {
    const row = this.options.vault.database.prepare('SELECT value FROM meta WHERE key = ?').get(ACCOUNT_META) as
      | { value: string }
      | undefined;
    if (!row) return null;
    const account = JSON.parse(row.value) as StoredAccount;
    // Without a refresh token an expired sign-in is over; it reads as signed out from then on.
    if (!account.refreshToken && account.expiresAt !== null && account.expiresAt <= Date.now()) {
      this.#forget(account.accessToken);
      return null;
    }
    return account;
  }

  #write(account: StoredAccount): void {
    this.#setMeta(ACCOUNT_META, JSON.stringify(account));
  }

  #setMeta(key: string, value: string): void {
    this.options.vault.database
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  /** Only if it is still the token judged dead, so a sign-in that landed meanwhile is kept. */
  #forget(accessToken: string): void {
    const db = this.options.vault.database;
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(ACCOUNT_META) as { value: string } | undefined;
    if (row && (JSON.parse(row.value) as StoredAccount).accessToken === accessToken) {
      db.prepare('DELETE FROM meta WHERE key = ?').run(ACCOUNT_META);
    }
  }

  #checked(url: string): string {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new AppError('unavailable', UNREADABLE);
    }
    if (!this.options.policy.allows(parsed)) throw new AppError('unavailable', UNREADABLE);
    return parsed.href;
  }
}

function rejectsClient(reply: Reply): boolean {
  return reply.status === 401 || reply.body.error === 'invalid_client';
}

function seconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
