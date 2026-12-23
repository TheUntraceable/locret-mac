import { AppError } from '../errors';
import { EXA_SEARCH_ONLY, type NetworkPolicy, openUrl, readText } from '../models/net';

/** A page a search found. Its text goes to the model for one reply and is never stored. */
export interface WebPage {
  title: string;
  url: string;
  text: string;
}

/** Sends one query and resolves with the pages found; throws AppError, with code 'cancelled' once `signal` aborts. */
export type SearchWeb = (query: string, signal: AbortSignal) => Promise<WebPage[]>;

export const EXA_ENDPOINT = 'https://mcp.exa.ai/mcp';
const RESULTS = 5;
const MAX_REPLY_BYTES = 512 * 1024;
const TIMEOUT_MS = 25_000;
const MAX_TITLE = 300;
const MAX_URL = 2048;
const SEPARATOR = '\n\n---\n\n';
// A page's own text often holds the same rule, so a result starts only where its header does.
const RESULT_START = /\n\n---\n\n(?=Title: [^\n]*\nURL: )/;

/**
 * Exa's free hosted MCP endpoint: no key, no session, one `tools/call` per query. Only the query (and the
 * connection's own IP address) leaves. Keyless access is refused (403) unless the connection is direct over
 * IPv4, so the request is forced onto it.
 */
export function exaSearch(options: { endpoint?: string; policy?: NetworkPolicy; timeoutMs?: number } = {}): SearchWeb {
  const { endpoint = EXA_ENDPOINT, policy = EXA_SEARCH_ONLY, timeoutMs = TIMEOUT_MS } = options;
  return async (query, signal) => {
    // Before any connection is opened: a reply already stopped sends nothing.
    if (signal.aborted) throw new AppError('cancelled', 'Cancelled');
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    try {
      const response = await openUrl(endpoint, {
        policy,
        family: 4,
        signal: controller.signal,
        headers: { accept: 'application/json, text/event-stream' },
        json: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'web_search_exa', arguments: { query, objective: query, numResults: RESULTS } },
        },
      });
      const status = response.statusCode ?? 0;
      if (status !== 200) {
        response.resume();
        throw statusError(status);
      }
      const body = await readText(response, MAX_REPLY_BYTES, policy.service);
      const type = String(response.headers['content-type'] ?? '');
      return pagesFrom(type.includes('text/event-stream') ? fromEvents(body) : parse(body));
    } catch (error) {
      if (signal.aborted) throw new AppError('cancelled', 'Cancelled');
      if (timedOut) throw new AppError('unavailable', 'Exa took too long to answer. Try again.');
      if (error instanceof AppError) throw error;
      throw new AppError('unavailable', 'The web search failed. Check your internet connection and try again.');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  };
}

function statusError(status: number): AppError {
  if (status === 429) {
    return new AppError(
      'unavailable',
      'Exa’s free web search limit is used up for now. It resets daily, so try again later.',
    );
  }
  if (status === 403) {
    return new AppError(
      'unavailable',
      'Exa refused the search. Search without a key needs a direct IPv4 connection, so a VPN, a proxy or an ' +
        'IPv6-only network blocks it.',
    );
  }
  return new AppError('unavailable', `Exa answered with an error (${status}). Try again later.`);
}

const UNREADABLE = 'Exa sent a reply Locret could not read';

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError('unavailable', UNREADABLE);
  }
}

/** The JSON-RPC reply out of a server-sent event stream: the data of the event that answers request 1. */
function fromEvents(body: string): unknown {
  for (const event of body.replace(/\r\n?/g, '\n').split('\n\n')) {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5))
      .join('\n');
    if (!data) continue;
    const message = parse(data);
    if (isObject(message) && message.id === 1) return message;
  }
  throw new AppError('unavailable', UNREADABLE);
}

function pagesFrom(reply: unknown): WebPage[] {
  const result = isObject(reply) && reply.error === undefined && isObject(reply.result) ? reply.result : null;
  // The keyless endpoint's rate limit comes and goes within seconds, and arrives as a 200 carrying this mark
  // rather than as a 429. Its text tells an assistant what to say, so it is never read.
  if (result && isObject(result._meta) && result._meta['ai.exa/rateLimited'] === true) {
    throw new AppError('unavailable', 'Exa’s free web search is at its rate limit right now. Try again in a moment.');
  }
  if (!result || result.isError === true) {
    throw new AppError('unavailable', 'Exa could not run the search. Try again later.');
  }
  const { content } = result;
  if (!Array.isArray(content)) throw new AppError('unavailable', UNREADABLE);
  const text = content
    .filter(
      (part): part is { type: 'text'; text: string } =>
        isObject(part) && part.type === 'text' && typeof part.text === 'string',
    )
    .map((part) => part.text)
    .join(SEPARATOR);
  const pages = new Map<string, WebPage>();
  for (const block of text.split(RESULT_START)) {
    const page = pageFrom(block);
    if (page && !pages.has(page.url)) pages.set(page.url, page);
  }
  return [...pages.values()].slice(0, RESULTS);
}

/** `Title:`, `URL:`, optional `Published:` and `Author:` lines, then `Highlights:` and the page's text. */
function pageFrom(block: string): WebPage | null {
  // Exa writes N/A for a page with no title; its host says more.
  const title = (/^Title: ?(.*)$/m.exec(block)?.[1]?.trim() ?? '').replace(/^N\/A$/, '');
  const url = /^URL: ?(\S+)\s*$/m.exec(block)?.[1] ?? '';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.href.length > MAX_URL) return null;
  const marker = /^Highlights:[ \t]*$/m.exec(block);
  const text = marker ? block.slice(marker.index + marker[0].length).trim() : '';
  return {
    title: Array.from(title || parsed.hostname)
      .slice(0, MAX_TITLE)
      .join(''),
    url: parsed.href,
    text,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
