import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_ONLY } from '../test/fake-hf';
import { HUGGING_FACE_ONLY, openUrl } from './net';

describe('HUGGING_FACE_ONLY', () => {
  it.each([
    'https://huggingface.co/api/models/u/r',
    'https://cdn-lfs.huggingface.co/repos/x',
    'https://hf.co/u/r',
    'https://us.aws.cdn.hf.co/xet-bridge-us/abc',
    'https://cas-bridge.xethub.hf.co/xet-bridge-us/abc',
  ])('allows %s', (url) => {
    expect(HUGGING_FACE_ONLY.allows(new URL(url))).toBe(true);
  });

  it.each([
    'http://huggingface.co/u/r',
    'https://huggingface.co:8443/u/r',
    'https://user:pass@huggingface.co/u/r',
    'https://huggingface.co.evil.com/x',
    'https://evilhuggingface.co/x',
    'https://hf.com/x',
    'https://github.com/x',
    'https://s3.amazonaws.com/x',
    'https://127.0.0.1/x',
  ])('refuses %s', (url) => {
    expect(HUGGING_FACE_ONLY.allows(new URL(url))).toBe(false);
  });
});

describe('openUrl', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('refuses a redirect to a host outside the policy without contacting it', async () => {
    let elsewhereHits = 0;
    const elsewhere = await listen((_req, res) => {
      elsewhereHits++;
      res.end('secret');
    });
    // Same machine, but "localhost" is not on the allowlist, so the hop must be refused.
    const target = elsewhere.replace('127.0.0.1', 'localhost');
    const origin = await listen((_req, res) => {
      res.writeHead(302, { location: `${target}/file` });
      res.end();
    });
    await expect(openUrl(`${origin}/start`, { policy: LOCAL_ONLY })).rejects.toMatchObject({
      message: expect.stringContaining('refused localhost'),
    });
    expect(elsewhereHits).toBe(0);
  });

  it('follows relative redirects that stay on allowed hosts', async () => {
    const origin = await listen((req, res) => {
      if (req.url === '/start') {
        res.writeHead(307, { location: '/final' });
        res.end();
      } else {
        res.end('ok');
      }
    });
    const response = await openUrl(`${origin}/start`, { policy: LOCAL_ONLY });
    expect(response.statusCode).toBe(200);
    response.resume();
  });

  it('refuses the first request too, not only redirects', async () => {
    await expect(openUrl('https://example.com/', { policy: HUGGING_FACE_ONLY })).rejects.toMatchObject({
      message: expect.stringContaining('refused example.com'),
    });
  });

  it('sends the token only to the origin it started at, never across a redirect, even back again', async () => {
    const seen: [string, string | undefined][] = [];
    let home = '';
    const storage = await listen((req, res) => {
      seen.push([`storage${req.url}`, req.headers.authorization]);
      res.writeHead(302, { location: `${home}/back` });
      res.end();
    });
    home = await listen((req, res) => {
      seen.push([`home${req.url}`, req.headers.authorization]);
      if (req.url === '/start') {
        res.writeHead(302, { location: '/moved' });
      } else if (req.url === '/moved') {
        res.writeHead(302, { location: `${storage}/signed` });
      }
      res.end('ok');
    });
    const response = await openUrl(`${home}/start`, { policy: LOCAL_ONLY, bearer: 'hf_oauth_secret' });
    response.resume();
    expect(seen).toEqual([
      ['home/start', 'Bearer hf_oauth_secret'],
      ['home/moved', 'Bearer hf_oauth_secret'],
      ['storage/signed', undefined],
      ['home/back', undefined],
    ]);
  });

  it('posts a body and refuses to replay it on a redirect', async () => {
    const bodies: string[] = [];
    const origin = await listen(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      bodies.push(`${req.method} ${req.url} ${req.headers['content-type']} ${body}`);
      if (req.url === '/moved') {
        res.writeHead(307, { location: '/elsewhere' });
      }
      res.end('{}');
    });
    const response = await openUrl(`${origin}/token`, { policy: LOCAL_ONLY, form: { device_code: 'a b&c' } });
    response.resume();
    await expect(openUrl(`${origin}/moved`, { policy: LOCAL_ONLY, json: { a: 1 } })).rejects.toThrow();
    expect(bodies).toEqual([
      'POST /token application/x-www-form-urlencoded device_code=a+b%26c',
      'POST /moved application/json {"a":1}',
    ]);
  });
});
