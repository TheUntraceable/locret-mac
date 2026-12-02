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
}

export const COMMIT = 'a'.repeat(40);

/** Allows plain HTTP to 127.0.0.1 only; tests never touch the real network. */
export const LOCAL_ONLY: NetworkPolicy = { allows: (url) => url.protocol === 'http:' && url.hostname === '127.0.0.1' };

export interface FakeHf {
  origin: string;
  requests: { path: string; range: string | undefined }[];
  /** Where /resolve/ redirects; set to another origin to test the redirect policy. */
  cdnOrigin: string;
  /** Close the connection after this many body bytes of the next file response. */
  cutAfter: number | null;
  /** Delay between body chunks, so a test can pause mid-transfer. */
  chunkDelayMs: number;
  close(): Promise<void>;
}

export async function startFakeHf(repos: FakeRepo[]): Promise<FakeHf> {
  const byId = new Map(repos.map((repo) => [repo.repoId, repo]));
  const state: FakeHf = {
    origin: '',
    requests: [],
    cdnOrigin: '',
    cutAfter: null,
    chunkDelayMs: 0,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    state.requests.push({ path: url.pathname, range: req.headers.range });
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
        'content-length': body.length,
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

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
