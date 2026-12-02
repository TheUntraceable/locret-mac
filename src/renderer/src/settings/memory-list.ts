import type { MemoryItem } from '../../../shared/types';

// Main's limits (src/main/search/memories.ts), which shared/types does not carry yet.
export const MEMORY_MAX_CHARS = 300;
export const MEMORY_LIMIT = 200;

/** Main lists memories newest first; one added or restored here goes where a fresh list would put it. */
export function placeMemory(list: MemoryItem[], item: MemoryItem): MemoryItem[] {
  return [...list.filter((other) => other.id !== item.id), item].sort(
    (a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id),
  );
}

/** As main counts it: runs of whitespace are one space, and the ends are trimmed. */
export const memoryLength = (text: string) => text.replace(/\s+/g, ' ').trim().length;
