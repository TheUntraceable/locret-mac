import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NetworkPolicy } from '../models/net';

type Value = string | number | boolean | { array: string[] } | { u32: number };

/** A minimal GGUF v3 file: header, the given metadata, no tensors, then `padding` filler bytes. */
export function ggufBytes(metadata: Record<string, Value>, padding = 0): Buffer {
  const parts: Buffer[] = [];
  const u32 = (value: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(value);
    parts.push(b);
  };
  const u64 = (value: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(value));
    parts.push(b);
  };
  const str = (value: string) => {
    const bytes = Buffer.from(value, 'utf8');
    u64(bytes.length);
    parts.push(bytes);
  };
  parts.push(Buffer.from('GGUF', 'ascii'));
  u32(3);
  u64(0);
  u64(Object.keys(metadata).length);
  for (const [key, value] of Object.entries(metadata)) {
    str(key);
    if (typeof value === 'string') {
      u32(8);
      str(value);
    } else if (typeof value === 'boolean') {
      u32(7);
      parts.push(Buffer.from([value ? 1 : 0]));
    } else if (typeof value === 'number') {
      u32(10);
      u64(value);
    } else if ('u32' in value) {
      u32(4);
      u32(value.u32);
    } else {
      u32(9);
      u32(8);
      u64(value.array.length);
      for (const item of value.array) str(item);
    }
  }
  parts.push(Buffer.alloc(padding, 7));
  return Buffer.concat(parts);
}

export interface FakeFile {
  path: string;
  bytes: Buffer;
  /** Published hash; defaults to the real one. */
  sha256?: string;
}

export interface FakeRepo {
  repoId: string;
  files: FakeFile[];
  gated?: false | 'auto' | 'manual';
  /** For a gated repo: whether signed-in accounts were let in (403 otherwise, as Hugging Face answers). */
  granted?: boolean;
}

/** Hugging Face's OAuth endpoints as Locret uses them: registration, device flow, refresh, userinfo. */
export interface FakeOauth {
  clients: Set<string>;
  /** Refuse every client, even one just registered. */
  refuseClients: boolean;
  /** Answers to the next device-code polls, in order (`invalid_client` comes as a 401); then a token. */
  polls: string[];
  /** When each token poll arrived, to check the interval and `slow_down`. */
  pollTimes: number[];
  /** Fields merged into the /oauth/device reply; `undefined` removes one. */
  device: Record<string, unknown>;
  /** Access tokens Hugging Face accepts, with the account each belongs to. */
  tokens: Map<string, string>;
  refreshTokens: Set<string>;
  /** Whether new tokens come with a refresh token and this lifetime in seconds. */
  issueRefresh: boolean;
  expiresIn: number | null;
  username: string;
}

export const COMMIT = 'a'.repeat(40);

/** Allows plain HTTP to 127.0.0.1 only; tests never touch the real network. */
export const LOCAL_ONLY: NetworkPolicy = {
  service: 'Hugging Face',
  purpose: 'downloads from Hugging Face',
  allows: (url) => url.protocol === 'http:' && url.hostname === '127.0.0.1',
};

export interface FakeHf {
  origin: string;
  requests: { method: string; path: string; range: string | undefined; authorization: string | undefined }[];
  oauth: FakeOauth;
  /** Where /resolve/ redirects; set to another origin to test the redirect policy. */
  cdnOrigin: string;
  /** Close the connection after this many body bytes of the next file response. */
  cutAfter: number | null;
  /** Delay between body chunks, so a test can pause mid-transfer. */
  chunkDelayMs: number;
  /** Give no Content-Length, and after the file go on sending until the client hangs up. */
  endless: boolean;
  close(): Promise<void>;
}

export async function startFakeHf(repos: FakeRepo[]): Promise<FakeHf> {
  const byId = new Map(repos.map((repo) => [repo.repoId, repo]));
  const state: FakeHf = {
    origin: '',
    requests: [],
    oauth: {
      clients: new Set(),
      refuseClients: false,
      polls: [],
      pollTimes: [],
      device: {},
      tokens: new Map(),
      refreshTokens: new Set(),
      issueRefresh: false,
      expiresIn: null,
      username: 'owner',
    },
    cdnOrigin: '',
    cutAfter: null,
    chunkDelayMs: 0,
    endless: false,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  let issued = 0;
  let registered = 0;
  const issue = (res: ServerResponse) => {
    issued++;
    const token = `hf_oauth_${issued}`;
    state.oauth.tokens.set(token, state.oauth.username);
    const refresh = state.oauth.issueRefresh ? `refresh_${issued}` : undefined;
    if (refresh) state.oauth.refreshTokens.add(refresh);
    const expires = state.oauth.expiresIn;
    send(res, 200, {
      access_token: token,
      token_type: 'bearer',
      ...(refresh ? { refresh_token: refresh } : {}),
      ...(expires !== null ? { expires_in: expires } : {}),
    });
  };

  const oauth = async (req: IncomingMessage, res: ServerResponse, path: string, bearer: string | null) => {
    const text = await readBody(req);
    if (path === '/oauth/register') {
      const body = JSON.parse(text) as { token_endpoint_auth_method?: string };
      if (body.token_endpoint_auth_method !== 'none') return send(res, 400, { error: 'invalid_client_metadata' });
      registered++;
      const clientId = `client-${registered}`;
      state.oauth.clients.add(clientId);
      return send(res, 200, { client_id: clientId, client_secret_expires_at: 0, ...body });
    }
    if (path === '/oauth/userinfo') {
      const username = bearer ? state.oauth.tokens.get(bearer) : undefined;
      return username ? send(res, 200, { sub: '1', preferred_username: username }) : send(res, 401, {});
    }
    const form = new URLSearchParams(text);
    if (state.oauth.refuseClients || !state.oauth.clients.has(form.get('client_id') ?? ''))
      return send(res, 401, { error: 'invalid_client' });
    if (path === '/oauth/device') {
      const reply: Record<string, unknown> = {
        device_code: 'device-code',
        user_code: 'ABCD-EFGH',
        verification_uri: `${state.origin}/oauth/device`,
        expires_in: 300,
        ...state.oauth.device,
      };
      return send(res, 200, reply);
    }
    if (path === '/oauth/token' && form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
      state.oauth.pollTimes.push(Date.now());
      const next = state.oauth.polls.shift();
      if (next === 'invalid_client') return send(res, 401, { error: next });
      return next ? send(res, 400, { error: next, error_description: next }) : issue(res);
    }
    if (path === '/oauth/token' && form.get('grant_type') === 'refresh_token') {
      const refresh = form.get('refresh_token') ?? '';
      if (!state.oauth.refreshTokens.delete(refresh)) return send(res, 400, { error: 'invalid_grant' });
      return issue(res);
    }
    send(res, 400, { error: 'unsupported_grant_type' });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const authorization = req.headers.authorization;
    state.requests.push({ method: req.method ?? '', path: url.pathname, range: req.headers.range, authorization });
    const bearer = authorization?.match(/^Bearer (.+)$/)?.[1] ?? null;
    if (url.pathname.startsWith('/oauth/')) return oauth(req, res, url.pathname, bearer);
    // Like Hugging Face, a token it does not know is refused everywhere, even on public pages.
    if (authorization && !(bearer && state.oauth.tokens.has(bearer))) return send(res, 401, {});
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (parts[0] === 'api' && parts[1] === 'models') {
      const repo = byId.get(`${parts[2]}/${parts[3]}`);
      if (!repo) return send(res, 401, { error: 'Invalid username or password.' });
      if (parts[4] === 'revision') {
        if (parts[5] !== 'main' && parts[5] !== COMMIT) return send(res, 404, { error: `Invalid rev id: ${parts[5]}` });
        return send(res, 200, { id: repo.repoId, sha: COMMIT, gated: repo.gated ?? false });
      }
      if (parts[4] === 'tree') {
        return send(
          res,
          200,
          repo.files.map((file) => ({
            type: 'file',
            path: file.path,
            size: file.bytes.length,
            lfs: { oid: file.sha256 ?? sha256(file.bytes), size: file.bytes.length },
          })),
        );
      }
    }
    if (parts[2] === 'resolve') {
      const repo = byId.get(`${parts[0]}/${parts[1]}`);
      const path = parts.slice(4).join('/');
      if (!repo?.files.some((file) => file.path === path)) return send(res, 404, {});
      if (repo.gated && !bearer) return send(res, 401, { error: 'Access to this model is restricted.' });
      if (repo.gated && !repo.granted) return send(res, 403, { error: 'You are not in the authorized list.' });
      res.writeHead(302, { location: `${state.cdnOrigin || state.origin}/cdn/${repo.repoId}/${path}` });
      return res.end();
    }
    if (parts[0] === 'cdn') {
      const repo = byId.get(`${parts[1]}/${parts[2]}`);
      const file = repo?.files.find((candidate) => candidate.path === parts.slice(3).join('/'));
      if (!file) return send(res, 404, {});
      const range = req.headers.range?.match(/^bytes=(\d+)-$/);
      const start = range ? Number(range[1]) : 0;
      if (start >= file.bytes.length) return send(res, 416, {});
      const body = file.bytes.subarray(start);
      res.writeHead(range ? 206 : 200, {
        ...(state.endless ? {} : { 'content-length': body.length }),
        ...(range ? { 'content-range': `bytes ${start}-${file.bytes.length - 1}/${file.bytes.length}` } : {}),
      });
      const cut = state.cutAfter;
      state.cutAfter = null;
      const step = 16 * 1024;
      for (let offset = 0; offset < body.length; offset += step) {
        if (cut !== null && offset >= cut) {
          res.destroy();
          return;
        }
        if (!res.write(body.subarray(offset, offset + step))) await new Promise((r) => res.once('drain', r));
        if (state.chunkDelayMs) await new Promise((r) => setTimeout(r, state.chunkDelayMs));
        if (res.destroyed) return;
      }
      while (state.endless && !res.destroyed) {
        res.write(Buffer.alloc(step));
        await new Promise((r) => setTimeout(r, 1));
      }
      return res.end();
    }
    send(res, 404, {});
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
