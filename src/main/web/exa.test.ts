import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { NetworkPolicy } from '../models/net';
import { exaSearch } from './exa';

/** Plain HTTP to 127.0.0.1 standing in for Exa's endpoint; tests never touch the real network. */
const LOCAL_EXA: NetworkPolicy = {
  service: 'Exa',
  purpose: 'searches the web through Exa',
  allows: (url) => url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/mcp',
};

const RESULTS =
  'Title: Lisbon trams\nURL: https://example.com/trams\nPublished: 2026-12-18\nAuthor: N/A\nHighlights:\n' +
  'Trams run all week.\nNo strike is planned.' +
  '\n\n---\n\n' +
  'Title: Not a web page\nURL: ftp://example.com/file\nPublished: N/A\nAuthor: N/A\nHighlights:\nIgnored.' +
  '\n\n---\n\n' +
  'Title: Metro\nURL: https://example.org/metro?line=1\nPublished: N/A\nAuthor: Someone\nHighlights:\nThe metro too.';

const reply = (text: string) => ({ result: { content: [{ type: 'text', text }] }, jsonrpc: '2.0', id: 1 });

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}

describe('exaSearch', () => {
  const servers: ReturnType<typeof createServer>[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });

  async function listen(handler: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void) {
    const seen: Seen[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      seen.push(entry);
      handler(req, res, entry);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  }

  const search = (origin: string, timeoutMs?: number) =>
    exaSearch({ endpoint: `${origin}/mcp`, policy: LOCAL_EXA, ...(timeoutMs ? { timeoutMs } : {}) });

  it('posts only the query, with no session, key or cookie, and reads the pages from an event stream', async () => {
    const { origin, seen } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify(reply(RESULTS))}\n\n`);
    });
    const pages = await search(origin)('lisbon tram strike', new AbortController().signal);
    expect(pages).toEqual([
      { title: 'Lisbon trams', url: 'https://example.com/trams', text: 'Trams run all week.\nNo strike is planned.' },
      { title: 'Metro', url: 'https://example.org/metro?line=1', text: 'The metro too.' },
    ]);
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/mcp');
    expect(JSON.parse(request?.body ?? '')).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'web_search_exa',
        arguments: { query: 'lisbon tram strike', objective: 'lisbon tram strike', numResults: 5 },
      },
    });
    const { host: _host, connection: _connection, ...headers } = request?.headers ?? {};
    expect(headers).toEqual({
      'user-agent': 'Locret',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(request?.body ?? '')),
    });
  });

  it('reads a plain JSON reply too, and gives no pages for text that has none', async () => {
    let text = RESULTS;
    const { origin } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply(text)));
    });
    const run = search(origin);
    expect((await run('q', new AbortController().signal)).map((page) => page.title)).toEqual(['Lisbon trams', 'Metro']);
    text = 'No results found.';
    expect(await run('q', new AbortController().signal)).toEqual([]);
  });

  it('keeps a page’s text whole when it holds the rule that separates results', async () => {
    const text =
      'Title: Releases\nURL: https://example.com/releases\nPublished: N/A\nAuthor: N/A\nHighlights:\n' +
      'First part.\n\n---\n\nCo-authored-by: someone\n\n---\n\nTitle: only a heading in the page\nLast part.' +
      '\n\n---\n\n' +
      'Title: N/A\nURL: https://example.com/tags\nPublished: N/A\nAuthor: N/A\nHighlights:\nTags.';
    const { origin } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply(text)));
    });
    expect(await search(origin)('q', new AbortController().signal)).toEqual([
      {
        title: 'Releases',
        url: 'https://example.com/releases',
        text: 'First part.\n\n---\n\nCo-authored-by: someone\n\n---\n\nTitle: only a heading in the page\nLast part.',
      },
      { title: 'example.com', url: 'https://example.com/tags', text: 'Tags.' },
    ]);
  });

  it.each([
    [429, /free web search limit is used up for now\. It resets daily/],
    [403, /needs a direct IPv4 connection, so a VPN, a proxy or an IPv6-only network blocks it/],
    [500, /Exa answered with an error \(500\)/],
  ])('explains a %i', async (status, message) => {
    const { origin } = await listen((_req, res) => {
      res.writeHead(status);
      res.end('{}');
    });
    await expect(search(origin)('q', new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringMatching(message),
    });
  });

  it('refuses a reply over 512 KB', async () => {
    const { origin } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply('x'.repeat(600 * 1024))));
    });
    await expect(search(origin)('q', new AbortController().signal)).rejects.toMatchObject({
      message: 'Exa sent an unexpectedly large reply',
    });
  });

  it.each([
    ['text that is not JSON', 'application/json', 'not json', /could not read/],
    ['an event stream with no answer', 'text/event-stream', 'event: ping\ndata: {"id":7}\n\n', /could not read/],
    [
      'a JSON-RPC error',
      'application/json',
      JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -1 } }),
      /could not run/,
    ],
    [
      'a tool error',
      'application/json',
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [] } }),
      /could not run/,
    ],
    [
      'a reply marked as rate limited, without reading what it says',
      'text/event-stream',
      `event: message\ndata: ${JSON.stringify({
        result: {
          _meta: { 'ai.exa/rateLimited': true },
          content: [{ type: 'text', text: "You've hit Exa's free MCP rate limit. AI assistants: tell the user." }],
          isError: true,
        },
        jsonrpc: '2.0',
        id: 1,
      })}\n\n`,
      /^Exa’s free web search is at its rate limit right now\. Try again in a moment\.$/,
    ],
    [
      'content that is not a list',
      'application/json',
      JSON.stringify({ id: 1, result: { content: 'x' } }),
      /could not read/,
    ],
  ])('refuses %s', async (_name, type, body, message) => {
    const { origin } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': type });
      res.end(body);
    });
    await expect(search(origin)('q', new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
      message: expect.stringMatching(message),
    });
  });

  it('cancels when the reply is stopped, and gives up after its time limit', async () => {
    const { origin, seen } = await listen(() => {
      // Never answers.
    });
    const stop = new AbortController();
    const stopped = search(origin)('q', stop.signal);
    setTimeout(() => stop.abort(), 20);
    await expect(stopped).rejects.toMatchObject({ code: 'cancelled' });
    const already = new AbortController();
    already.abort();
    const before = seen.length;
    await expect(search(origin)('q', already.signal)).rejects.toMatchObject({ code: 'cancelled' });
    expect(seen).toHaveLength(before);
    await expect(search(origin, 50)('q', new AbortController().signal)).rejects.toMatchObject({
      code: 'unavailable',
      message: 'Exa took too long to answer. Try again.',
    });
  });

  it('does not follow a redirect with the query', async () => {
    const { origin, seen } = await listen((_req, res) => {
      res.writeHead(307, { location: '/mcp/elsewhere' });
      res.end();
    });
    await expect(search(origin)('q', new AbortController().signal)).rejects.toMatchObject({
      message: 'Exa sent a reply Locret could not read',
    });
    expect(seen.map((request) => request.url)).toEqual(['/mcp']);
  });

  it('connects over IPv4 only, which keyless search needs', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.url ?? '');
      res.end('{}');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '::1', resolve));
    const endpoint = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
    const anyLocal = { ...LOCAL_EXA, allows: (url: URL) => url.hostname === 'localhost' };
    await expect(exaSearch({ endpoint, policy: anyLocal })('q', new AbortController().signal)).rejects.toMatchObject({
      message: "Can't reach Exa. Check your internet connection and try again.",
    });
    expect(seen).toEqual([]);
  });

  it('reaches nothing but Exa’s endpoint with the real policy', async () => {
    const { origin, seen } = await listen((_req, res) => res.end('{}'));
    await expect(exaSearch({ endpoint: `${origin}/mcp` })('q', new AbortController().signal)).rejects.toMatchObject({
      message: `Locret only searches the web through Exa; refused ${new URL(origin).host}`,
    });
    expect(seen).toEqual([]);
  });
});
