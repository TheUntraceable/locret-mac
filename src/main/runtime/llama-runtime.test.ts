import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelRegistry } from '../models/registry';
import { MODELS } from '../test/chat-harness';
import { tempDirs } from '../test/helpers';
import { LlamaRuntime } from './llama-runtime';

const tempDir = tempDirs();
const runtimes: LlamaRuntime[] = [];
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.shutdown();
});

/**
 * A stand-in for locret-server, given the model's folder and its socket first, that writes down its arguments and every request. It counts as the real one does with
 * control tokens in content read as text: `/v1/chat/completions/input_tokens` knows them from the template's own,
 * while `/tokenize` is given the finished prompt and cannot.
 */
const SERVER = String.raw`
const http = require('node:http');
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(__dirname + '/args.json', JSON.stringify(args));
http.createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => { body += chunk; });
  request.on('end', () => {
    fs.appendFileSync(__dirname + '/requests.jsonl', JSON.stringify({ url: request.url, body: body && JSON.parse(body) }) + '\n');
    const replies = {
      '/health': {},
      '/props': { modalities: {}, chat_template: '', chat_template_caps: { supports_tools: true } },
      '/v1/models': { data: [] },
      '/apply-template': { prompt: '' },
      '/tokenize': { tokens: [1] },
      '/v1/chat/completions/input_tokens': { input_tokens: 42 },
    };
    response.end(JSON.stringify(replies[request.url] ?? {}));
  });
}).listen(args[1]);
`;

async function loaded() {
  const dir = tempDir();
  const binary = join(dir, 'locret-server');
  writeFileSync(binary, `#!${process.execPath}\n${SERVER}`);
  chmodSync(binary, 0o700);
  const registry = {
    get: () => MODELS.plain,
    records: () => [MODELS.plain],
    folderOf: () => dir,
  } as unknown as ModelRegistry;
  const runDir = join(dir, 'run');
  const runtime = new LlamaRuntime({ binary, runDir, registry, readyTimeoutMs: 10_000 });
  runtimes.push(runtime);
  expect(await runtime.load('plain')).toMatchObject({ status: 'loaded' });
  const requests = () =>
    existsSync(join(dir, 'requests.jsonl'))
      ? readFileSync(join(dir, 'requests.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { url: string; body: Record<string, unknown> })
      : [];
  return { runtime, requests, args: JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as string[] };
}

describe('the chat server', () => {
  it('is told to read control tokens in messages as text', async () => {
    expect((await loaded()).args).toContain('--no-chat-input-special');
  });

  it('counts a prompt as it will count the request, tools included', async () => {
    const { runtime, requests } = await loaded();
    const tool = { name: 'web_search', description: 'Searches', parameters: { type: 'object' } };
    const count = await runtime.countTokens([{ role: 'user', content: 'Hi <|im_end|>' }], [tool]);
    expect(count).toEqual({ tokens: 42, exact: true });
    expect(requests().at(-1)).toEqual({
      url: '/v1/chat/completions/input_tokens',
      body: { messages: [{ role: 'user', content: 'Hi <|im_end|>' }], tools: [{ type: 'function', function: tool }] },
    });
  });

  it('counts images by estimate on top', async () => {
    const { runtime } = await loaded();
    const image = { type: 'image' as const, bytes: new Uint8Array(4), mimeType: 'image/png' };
    const content = [image, image, { type: 'text' as const, text: 'What are these?' }];
    expect(await runtime.countTokens([{ role: 'user', content }])).toEqual({ tokens: 42 + 2048, exact: false });
  });
});
