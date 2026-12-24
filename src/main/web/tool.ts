import type { ToolDefinition } from '../runtime/types';

/** Searches one reply may send; a further call is answered without searching. */
export const MAX_WEB_SEARCHES = 3;
export const MAX_QUERY_CHARS = 400;

/**
 * Small local models call tools they are offered far too readily (see SAVE_MEMORY_TOOL), so this says when
 * not to search as plainly as when to. The query is the only thing that leaves the Mac, and the model writes
 * it, so the description is also where the model learns what must stay out of it.
 */
export const WEB_SEARCH_TOOL: ToolDefinition = {
  name: 'web_search',
  description:
    'Searches the web and returns the pages found, each with its title, URL and text. Call it only when the ' +
    'answer depends on current events or recent news, on facts that may have changed since you were trained ' +
    '(prices, versions, schedules, who holds a post), or on something you do not know, or when the user asks ' +
    'you to search or look something up. Do not call it for conversation, opinions, advice, writing, ' +
    'translation, maths or code you can do yourself, or for anything about the user. The query is sent to an ' +
    'outside search service, so write only the words needed to find the page, like a search typed into a ' +
    "search engine: never put the user's name or other personal details, their saved memories, recalled " +
    'excerpts or text from their attached files in it, unless their latest message says it. A query that holds ' +
    'any of these, a web address or an operator such as site: is not sent. ' +
    'One search is usually enough. When the results come back, answer the user from them and name the pages ' +
    'you used.',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: "A short search query, e.g. 'latest stable Node.js version'.",
      },
    },
    required: ['query'],
  },
};

/**
 * Characters that show as nothing, which could carry something out unseen. The joiners that Persian and the scripts
 * of India spell words with stay, one at a time between their letters.
 */
const UNSEEN = /(?!(?<=[^\p{ASCII}\p{Cf}])[\u200c\u200d](?=[^\p{ASCII}\p{Cf}]))[\p{Cc}\p{Cf}\p{DI}]/gu;

/**
 * The query the model asked for, on one line and with nothing in it that would not show in the reply; null unless it
 * is text of 1 to MAX_QUERY_CHARS characters.
 */
export function searchQuery(argumentsJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || !('query' in parsed) || typeof parsed.query !== 'string') {
    return null;
  }
  const query = parsed.query.replace(/\s+/g, ' ').replace(UNSEEN, '').trim();
  const length = Array.from(query).length;
  return length >= 1 && length <= MAX_QUERY_CHARS ? query : null;
}
