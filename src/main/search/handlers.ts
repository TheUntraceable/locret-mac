import { AppError } from '../errors';
import type { IpcRouter } from '../ipc';
import type { MemoryStore } from './memories';
import type { SearchIndex } from './search-index';

/** The palette sends what was typed; anything longer than this is not a search. */
const MAX_QUERY = 10_000;
const MAX_LIMIT = 50;

export function registerSearchHandlers(router: IpcRouter, services: { search: SearchIndex; memories: MemoryStore }) {
  const { search, memories } = services;

  router.handle('search:query', (request) => {
    const query = text(request, 'query', MAX_QUERY, true);
    const limit = (request as { limit?: unknown } | undefined)?.limit;
    if (
      limit !== undefined &&
      (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
    ) {
      throw new AppError('invalid-request', `limit must be a whole number from 1 to ${MAX_LIMIT}`);
    }
    return search.search(query, (limit as number | undefined) ?? 20);
  });
  router.handle('search:status', () => search.status());

  router.handle('memory:list', () => memories.list());
  router.handle('memory:add', (request) => memories.add(text(request, 'text', 10_000)));
  router.handle('memory:update', (request) =>
    memories.update(text(request, 'memoryId', 100), text(request, 'text', 10_000)),
  );
  router.handle('memory:delete', (request) => {
    memories.delete(text(request, 'memoryId', 100));
    return undefined;
  });
}

function text(request: unknown, key: string, max: number, allowEmpty = false): string {
  const value = (request as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0) || value.length > max) {
    throw new AppError('invalid-request', `${key} must be a string of at most ${max} characters`);
  }
  return value;
}
