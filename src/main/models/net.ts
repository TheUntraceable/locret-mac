import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { AppError } from '../errors';

export interface NetworkPolicy {
  allows(url: URL): boolean;
}

function isHostOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Hugging Face and the CDN/storage hosts it redirects downloads to; HTTPS only, default port, no credentials. */
export const HUGGING_FACE_ONLY: NetworkPolicy = {
  allows: (url) =>
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    (isHostOrSubdomain(url.hostname, 'huggingface.co') || isHostOrSubdomain(url.hostname, 'hf.co')),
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
  signal?: AbortSignal;
}

/**
 * GET that follows redirects itself so every hop is checked against the policy before any
 * connection is made to it. Resolves with the first non-redirect response; the caller consumes it.
 */
export async function openUrl(url: string, options: OpenOptions): Promise<IncomingMessage> {
  let current = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!options.policy.allows(current)) {
      throw new AppError('unavailable', `Locret only downloads from Hugging Face; refused ${current.host}`);
    }
    const response = await get(current, options);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location) {
      response.resume();
      current = new URL(location, current);
      continue;
    }
    return response;
  }
  throw new AppError('unavailable', 'Hugging Face redirected too many times');
}

function get(url: URL, options: OpenOptions): Promise<IncomingMessage> {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, { method: 'GET', headers: { ...HEADERS, ...options.headers }, signal: options.signal });
    req.on('response', resolve);
    req.on('error', (error: NodeJS.ErrnoException) => reject(networkError(error, options.signal)));
    req.setTimeout(30_000, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.end();
  });
}

export function networkError(error: NodeJS.ErrnoException, signal?: AbortSignal): Error {
  if (signal?.aborted || error.name === 'AbortError') return new AppError('cancelled', 'Cancelled');
  if (error instanceof AppError) return error;
  if (error.code && OFFLINE_CODES.has(error.code)) {
    return new AppError('unavailable', "Can't reach Hugging Face. Check your internet connection and try again.");
  }
  return error;
}

export async function readJson(response: IncomingMessage, limitBytes = 64 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > limitBytes) {
      response.destroy();
      throw new AppError('unavailable', 'Hugging Face sent an unexpectedly large reply');
    }
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError('unavailable', 'Hugging Face sent a reply Locret could not read');
  }
}
