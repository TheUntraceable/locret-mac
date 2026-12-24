import { fold, isUnspaced, sameWord, stem, WORD_KEY_CHARS, wordsOf } from '../search/text';
import { isCommon } from './common-words';

/** What a query is checked against, all of it as the model was shown it in this reply. */
export interface QueryContext {
  /** The user's latest message as typed. What it says may be searched for. */
  message: string;
  /** Queries this chat has sent before, this reply's included: Exa has seen their words. */
  sent: string[];
  /** Saved memories, instructions, recalled snippets and attached files. */
  private: string[];
  /** The user's earlier messages in this chat. */
  typed: string[];
  /** The model's earlier replies in this chat. */
  replies: string[];
  /** Web pages or attached files are in front of the model, so it may be someone else who words the query. */
  steerable: boolean;
}

const ADDRESS = [
  /[a-z][a-z0-9+.-]*:\/\//i,
  /\bwww\d?\./i,
  // A host with a path, port or query. A bare one ("booking.com reviews", "ASP.NET") is a name people search for,
  // and so is "Next.js/React".
  /(?:^|[^\p{L}\p{N}.-])(?:[\p{L}\p{N}-]+\.)+(?!js\b)\p{L}{2,}(?::\d+|[/?#])[^\s]/iu,
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
];
const OPERATOR = [
  /\b(?:site|inurl|allinurl|intitle|allintitle|intext|allintext|inanchor|filetype)\s*[:：]/i,
  /\b(?:cache|domain|host|link|related|source|url)[:：]\s*(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}/iu,
];
const ENCODED = [
  /(?:%[0-9a-f]{2}){3}/i,
  /(?:\\[ux][0-9a-f]{2,4}){2}/i,
  /\b(?:[0-9a-f]{2}[\s:]?){12,}\b/i,
  // Base64 and its like: a long run with no spaces that mixes digits into letters.
  /(?<![\w+=])(?=[\w+=]*\d)(?=[\w+=]*[a-z])(?=[\w+=]*[A-Z])[\w+=]{20,}/,
];

const AGAIN =
  'Nothing was sent. Search again with other words, or answer without searching. If the search cannot do without ' +
  'them, ask the user to put them in their next message.';

/**
 * Why a query must not be sent, in words for the model; null when it may be. A page or a file can tell the model
 * to search for what it knows about the user, so a query may not carry an address, or a word or number that is not
 * an everyday one and that the model can only have from something private. What the latest message says is the
 * user's to send, and so is what this chat has already sent.
 *
 * Until a page or a file is in front of the model, a query may also use words from earlier in the conversation, as a
 * follow-up ("what about the 2027 one?") needs. After that nobody can tell whose idea they were.
 *
 * This is a net, not a wall. It does not stop a query that says something private in other words: a synonym, a
 * translation, a number spelled out, a cipher, a fact made of everyday or two-letter words ("the user is not well"),
 * or the mere choice of what to search for. Nor does it see private text the user repeats in their latest message.
 */
export function queryRefusal(query: string, context: QueryContext, year = new Date().getFullYear()): string | null {
  const message = context.message.normalize('NFKC');
  const plain = query.normalize('NFKC');
  if (ADDRESS.some((pattern) => pattern.test(plain))) {
    return `Not searched: a query cannot hold a web or email address. ${AGAIN}`;
  }
  if (OPERATOR.some((pattern) => pattern.test(plain))) {
    return `Not searched: a query cannot use operators such as site:. Write it as plain words. ${AGAIN}`;
  }
  if (
    ENCODED.some((pattern) =>
      pattern
        .exec(plain)?.[0]
        .split(/\s+/)
        .some((part) => !message.includes(part)),
    )
  ) {
    return `Not searched: the query holds encoded text. Write it as plain words. ${AGAIN}`;
  }

  const allowed = new Vocabulary([message, ...context.sent, ...(context.steerable ? [] : context.typed)]);
  const candidates = telling(plain, allowed, year);
  if (candidates.length === 0) return null;
  const hidden = new Vocabulary(context.private);
  const secret = candidates.filter((word) => hidden.has(word));
  if (secret.length > 0) {
    return (
      `Not searched: the query holds ${quoted(secret)}, which the user's latest message does not. That is from ` +
      `their memories, instructions, files or other conversations, and those are never sent. ${AGAIN}`
    );
  }
  if (!context.steerable) return null;
  const earlier = new Vocabulary([...context.typed, ...context.replies]);
  const carried = candidates.filter((word) => earlier.has(word));
  if (carried.length === 0) return null;
  return (
    `Not searched: the query holds ${quoted(carried)}, from earlier in the conversation and not in the user's latest ` +
    `message. That is not sent once web pages or files have been read. ${AGAIN}`
  );
}

function quoted(words: string[]): string {
  return [...new Set(words)]
    .slice(0, 5)
    .map((word) => `"${word}"`)
    .join(', ');
}

/** Long numbers however they are grouped: "07700 900 123" is 07700900123. */
const LONG_NUMBER = /\d(?:[\s().,/-]{0,2}\d){5,}/g;
const longNumbers = (text: string) => (text.match(LONG_NUMBER) ?? []).map((number) => number.replace(/\D/g, ''));
/** A word spelled out: "d i a b e t e s", "d-i-a-b-e-t-e-s". */
const SPELLED_OUT = /(?<![\p{L}\p{N}])[\p{L}\p{N}](?:[^\p{L}\p{N}]{1,2}[\p{L}\p{N}](?![\p{L}\p{N}])){3,}/gu;

/** The words and numbers in a query that could tell something: not everyday words, short ones, this year or `allowed`. */
function telling(query: string, allowed: Vocabulary, year: number): string[] {
  const text = query.replace(SPELLED_OUT, (letters) => ` ${letters.replace(/[^\p{L}\p{N}]/gu, '')} `);
  const long = longNumbers(text);
  const words: string[] = [];
  let character = '';
  for (const word of wordsOf(text)) {
    if (/^\p{Script=Han}$/u.test(word)) {
      // The dictionary splits a name it does not know into characters, so neighbours are tried as a word.
      if (character) words.push(character + word);
      character = word;
      continue;
    }
    character = '';
    if (isUnspaced(word) ? word.length < 2 : word.length < 3) continue;
    if (/^\d+$/.test(word)) {
      if (Math.abs(Number(word) - year) <= 1) continue;
      // Part of a number the user wrote, grouped another way.
      if (long.some((number) => number.includes(word) && allowed.has(number))) continue;
    }
    if (!isCommon(word)) words.push(word);
  }
  return [...long, ...words].filter((word) => !allowed.has(word));
}

/** The words of some texts, for asking whether they hold a word in one form or another. */
class Vocabulary {
  readonly #stems = new Set<string>();
  readonly #byStart = new Map<string, Set<string>>();
  readonly #numbers: string;
  /** Without spaces, for scripts whose words cannot be told apart for certain. */
  readonly #unspaced: string;

  constructor(texts: string[]) {
    const all = texts.join('\n');
    for (const word of wordsOf(all)) {
      if (isUnspaced(word)) continue;
      this.#stems.add(stem(word));
      if (word.length < WORD_KEY_CHARS) continue;
      const start = word.slice(0, WORD_KEY_CHARS);
      const group = this.#byStart.get(start);
      if (group) group.add(word);
      else this.#byStart.set(start, new Set([word]));
    }
    this.#numbers = longNumbers(all.normalize('NFKC')).join(' ');
    this.#unspaced = isUnspaced(all) ? fold(all.normalize('NFKC')).replace(/\s+/g, '') : '';
  }

  has(word: string): boolean {
    if (isUnspaced(word)) return this.#unspaced.includes(word);
    if (this.#stems.has(stem(word))) return true;
    if (/^\d{6,}$/.test(word)) return this.#numbers.includes(word);
    const group = this.#byStart.get(word.slice(0, WORD_KEY_CHARS));
    return group !== undefined && [...group].some((other) => sameWord(word, other));
  }
}
