import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { AppError } from '../errors';

export interface NetworkPolicy {
  /** Who the owner knows this traffic goes to; errors name it. */
  service: string;
  /** Completes "Locret only …", for the error when a request or a redirect is refused. */
  purpose: string;
  allows(url: URL): boolean;
}

function isHostOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Hugging Face and the CDN/storage hosts it redirects downloads to; HTTPS only, default port, no credentials. */
export const HUGGING_FACE_ONLY: NetworkPolicy = {
  service: 'Hugging Face',
  purpose: 'downloads from Hugging Face',
  allows: (url) =>
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (isHostOrSubdomain(url.hostname, 'huggingface.co') || isHostOrSubdomain(url.hostname, 'hf.co')),
};

/** Exa's hosted search endpoint and nothing else: not its other hosts, paths or ports, nor anything with a query. */
export const EXA_SEARCH_ONLY: NetworkPolicy = {
  service: 'Exa',
  purpose: 'searches the web through Exa',
  allows: (url) => url.href === 'https://mcp.exa.ai/mcp',
};

// Generic, so nothing about the person or the machine goes out with a request.
const HEADERS = { 'user-agent': 'Locret', accept: '*/*' };
const MAX_REDIRECTS = 10;
const OFFLINE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'ETIMEDOUT',
  'EHOSTUNREACH',
]);

export interface OpenOptions {
  policy: NetworkPolicy;
  headers?: Record<string, string>;
  /** Sent only while the request stays on the origin it started at; see openUrl. */
  bearer?: string;
  /** A body makes the request a POST. */
  form?: Record<string, string>;
  json?: unknown;
  signal?: AbortSignal;
  /** Resolve and connect over IPv4 only. */
  family?: 4;
}

/**
 * GET, or POST when there is a body, that follows redirects itself so every hop is checked against the policy before
 * any connection is made to it. Resolves with the first non-redirect response; the caller consumes it.
 */
export async function openUrl(url: string, options: OpenOptions): Promise<IncomingMessage> {
  let current = new URL(url);
  const origin = current.origin;
  // Downloads redirect to storage hosts with signed URLs. The token is for huggingface.co alone, so it is
  // never sent to another host, a subdomain included, nor again if a later hop comes back.
  let bearer = options.bearer;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!options.policy.allows(current)) {
      throw new AppError('unavailable', `Locret only ${options.policy.purpose}; refused ${current.host}`);
    }
    if (current.origin !== origin) bearer = undefined;
    const response = await send(current, options, bearer);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location) {
      response.resume();
      // A POST carries a device code or a refresh token; it is never replayed somewhere else.
      if (options.form || options.json !== undefined) {
        throw new AppError('unavailable', `${options.policy.service} sent a reply Locret could not read`);
      }
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new AppError('unavailable', `${options.policy.service} redirected too many times`);
}

function send(url: URL, options: OpenOptions, bearer: string | undefined): Promise<IncomingMessage> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const headers: Record<string, string> = { ...HEADERS, ...options.headers };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  let body: string | null = null;
  if (options.form) {
    body = new URLSearchParams(options.form).toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  } else if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    headers['content-type'] = 'application/json';
  }
  if (body !== null) headers['content-length'] = String(Buffer.byteLength(body));
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: body === null ? 'GET' : 'POST',
      headers,
      signal: options.signal,
      ...(options.family ? { family: options.family } : {}),
    });
    req.on('response', resolve);
    req.on('error', (error: NodeJS.ErrnoException) =>
      reject(networkError(error, options.signal, options.policy.service)),
    );
    req.setTimeout(30_000, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.end(body ?? undefined);
  });
}

export function networkError(
  error: NodeJS.ErrnoException,
  signal?: AbortSignal,
  service = HUGGING_FACE_ONLY.service,
): Error {
  if (signal?.aborted || error.name === 'AbortError') return new AppError('cancelled', 'Cancelled');
  if (error instanceof AppError) return error;
  if (error.code && OFFLINE_CODES.has(error.code)) {
    return new AppError('unavailable', `Can't reach ${service}. Check your internet connection and try again.`);
  }
  return error;
}

export async function readJson(response: IncomingMessage, limitBytes = 64 * 1024 * 1024): Promise<unknown> {
  const text = await readText(response, limitBytes, HUGGING_FACE_ONLY.service);
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError('unavailable', 'Hugging Face sent a reply Locret could not read');
  }
}

export async function readText(response: IncomingMessage, limitBytes: number, service: string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) {
      response.destroy();
      throw new AppError('unavailable', `${service} sent an unexpectedly large reply`);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
