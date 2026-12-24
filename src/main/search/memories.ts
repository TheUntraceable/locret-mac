import { randomUUID } from 'node:crypto';
import { type Id, MEMORY_LIMITS, type MemoryItem } from '../../shared/types';
import { AppError } from '../errors';
import type { ToolDefinition } from '../runtime/types';
import type { VaultDatabase } from '../vault/database';
import { fold, isUnspaced, sameWord, wordsOf } from './text';

/**
 * Characters of memories in the system text, about 1000 tokens: some 30-50 typical one-line memories,
 * 6% of the default 16K context. Smaller contexts get a quarter of their length in characters.
 */
export const MEMORY_BUDGET_CHARS = 4000;

export interface MemoryRow {
  id: string;
  text: string;
  source: 'user' | 'model';
  chat_id: string | null;
  message_id: string | null;
  created_at: number;
  updated_at: number;
}

export function toMemoryItem(row: MemoryRow): MemoryItem {
  return {
    id: row.id,
    text: row.text,
    source: row.source,
    chatId: row.chat_id,
    messageId: row.message_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Folded for duplicate detection: case and runs of whitespace do not make a memory new. */
function memoryKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function clean(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (!line) throw new AppError('invalid-request', 'A memory cannot be empty');
  if (line.length > MEMORY_LIMITS.chars) {
    throw new AppError('invalid-request', `A memory can be at most ${MEMORY_LIMITS.chars} characters`);
  }
  return line;
}

/**
 * Tuned against Qwen3.5 0.8B, which over-calls tools: each counter-example ("do you remember...?", recipes,
 * how they feel today, what is in the instructions) is a false save it made under a shorter description.
 * With this description and the check in saveFromTool, 5 runs per message: thinking on, 13 of 20 explicit
 * requests saved and 1 false memory in 55 ordinary messages; thinking off, 19 of 20 and 2 in 55.
 */
export const SAVE_MEMORY_TOOL: ToolDefinition = {
  name: 'save_memory',
  description:
    'Saves one lasting fact about the user to their long-term memory, which you will see in future ' +
    'conversations. Call it only in these two cases: (1) the user asks you to remember something or keep it in ' +
    "mind, e.g. 'remember that I am vegetarian'; (2) the user plainly tells you a lasting fact about themselves " +
    'or their ongoing work, e.g. their diet, allergies, family, job, projects or a decision they made. The fact ' +
    "must be in the user's own words in this message; never invent or infer one. Do not call it for questions " +
    "(including 'do you remember...?'), for requests or tasks (recipes, emails, recommendations), or for anything " +
    'temporary (how they feel today, what they want right now). Never save what you were told in these ' +
    'instructions, in saved memories or in recalled excerpts. If unsure, do not call it. Never save ' +
    'passwords, keys, account numbers or other secrets, and never save conversation transcripts. After saving, ' +
    'answer the user normally.',
  parameters: {
    type: 'object',
    properties: {
      fact: {
        type: 'string',
        description: "One short sentence about the user, in the third person, e.g. 'The user is vegetarian.'",
      },
    },
    required: ['fact'],
  },
};

/** Credentials and card or account numbers; the model is told never to save these, and this holds it to it. */
const SECRET = [
  /\b(password|passcode|passphrase|pin code|api[ _-]?key|secret key|private key|seed phrase|recovery phrase|access token)\b/i,
  /(?:\d[ -]?){12,}/,
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{24,}\b/,
];

export interface ToolOutcome {
  /** What the model is told. */
  result: string;
  /** The memory asked for, also when it was already saved, so the reply can confirm it either way. */
  saved: MemoryItem | null;
}

/** Saved memories: a short list the user reads and edits in Settings, and the model sees in every chat. */
export class MemoryStore {
  constructor(
    private readonly db: () => VaultDatabase,
    private readonly stamp: () => number,
  ) {}

  list(): MemoryItem[] {
    const rows = this.db().prepare('SELECT * FROM memories ORDER BY created_at DESC, id').all() as MemoryRow[];
    return rows.map(toMemoryItem);
  }

  /** An exact duplicate (ignoring case and spacing) returns the memory already saved. */
  add(text: string, origin: { chatId: Id; messageId: Id } | null = null): MemoryItem {
    const line = clean(text);
    const db = this.db();
    return db.transaction(() => {
      const existing = db.prepare('SELECT * FROM memories WHERE text_key = ?').get(memoryKey(line)) as
        | MemoryRow
        | undefined;
      if (existing) return toMemoryItem(existing);
      const { count } = db.prepare('SELECT count(*) AS count FROM memories').get() as { count: number };
      if (count >= MEMORY_LIMITS.count) {
        throw new AppError('invalid-request', `Memory is full (${MEMORY_LIMITS.count}). Delete some memories first.`);
      }
      const id = randomUUID();
      const now = this.stamp();
      db.prepare(
        `INSERT INTO memories (id, text, text_key, source, chat_id, message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        line,
        memoryKey(line),
        origin ? 'model' : 'user',
        origin?.chatId ?? null,
        origin?.messageId ?? null,
        now,
        now,
      );
      return this.get(id);
    })();
  }

  update(memoryId: Id, text: string): MemoryItem {
    const line = clean(text);
    const db = this.db();
    return db.transaction(() => {
      this.get(memoryId);
      const clash = db
        .prepare('SELECT id FROM memories WHERE text_key = ? AND id != ?')
        .get(memoryKey(line), memoryId) as { id: string } | undefined;
      if (clash) throw new AppError('invalid-request', 'That memory is already saved');
      db.prepare('UPDATE memories SET text = ?, text_key = ?, updated_at = ? WHERE id = ?').run(
        line,
        memoryKey(line),
        this.stamp(),
        memoryId,
      );
      return this.get(memoryId);
    })();
  }

  delete(memoryId: Id): void {
    if (this.db().prepare('DELETE FROM memories WHERE id = ?').run(memoryId).changes === 0) {
      throw new AppError('not-found', 'That memory no longer exists');
    }
  }

  get(memoryId: Id): MemoryItem {
    const row = this.db().prepare('SELECT * FROM memories WHERE id = ?').get(memoryId) as MemoryRow | undefined;
    if (!row) throw new AppError('not-found', 'That memory no longer exists');
    return toMemoryItem(row);
  }

  totalChars(): number {
    const { total } = this.db().prepare('SELECT coalesce(sum(length(text) + 3), 0) AS total FROM memories').get() as {
      total: number;
    };
    return total;
  }

  /**
   * The memories for a prompt, oldest first so the system text stays the same from turn to turn. When they
   * do not all fit the budget, the ones most relevant to the message being answered are chosen (by
   * `relevance`, highest first; memories it cannot score go last, newest first).
   */
  forPrompt(budgetChars: number, relevance: (text: string) => number | null): { texts: string[]; partial: boolean } {
    const all = (this.db().prepare('SELECT * FROM memories ORDER BY created_at, id').all() as MemoryRow[]).map(
      (row) => ({ text: row.text, createdAt: row.created_at, updatedAt: row.updated_at }),
    );
    const total = all.reduce((sum, memory) => sum + memory.text.length + 3, 0);
    if (total <= budgetChars) return { texts: all.map((memory) => memory.text), partial: false };
    const ranked = all
      .map((memory) => ({ ...memory, score: relevance(memory.text) }))
      .sort((a, b) => (b.score ?? -2) - (a.score ?? -2) || b.updatedAt - a.updatedAt);
    const chosen = new Set<string>();
    let used = 0;
    for (const memory of ranked) {
      if (used + memory.text.length + 3 > budgetChars) continue;
      used += memory.text.length + 3;
      chosen.add(memory.text);
    }
    return { texts: all.filter((memory) => chosen.has(memory.text)).map((memory) => memory.text), partial: true };
  }

  /** A `save_memory` call as the model wrote it: validated, stored, and answered in words the model reads. */
  saveFromTool(argumentsJson: string, origin: { chatId: Id; messageId: Id }, userMessage: string): ToolOutcome {
    let fact: unknown;
    try {
      fact = (JSON.parse(argumentsJson) as { fact?: unknown } | null)?.fact;
    } catch {
      return { result: 'Not saved: the arguments were not valid JSON. Pass {"fact": "..."}.', saved: null };
    }
    if (typeof fact !== 'string' || !fact.trim()) {
      return { result: 'Not saved: "fact" must be a non-empty string.', saved: null };
    }
    const line = fact.replace(/\s+/g, ' ').trim();
    if (line.length > MEMORY_LIMITS.chars) {
      return {
        result: `Not saved: a memory must be one short sentence (at most ${MEMORY_LIMITS.chars} characters).`,
        saved: null,
      };
    }
    if (SECRET.some((pattern) => pattern.test(line))) {
      return {
        result: 'Not saved: memories never hold passwords, keys, account numbers or other secrets.',
        saved: null,
      };
    }
    if (!saidBy(line, userMessage)) {
      return { result: 'Not saved: a memory must be something the user said in their latest message.', saved: null };
    }
    const duplicate = this.db().prepare('SELECT * FROM memories WHERE text_key = ?').get(memoryKey(line)) as
      | MemoryRow
      | undefined;
    if (duplicate) {
      return { result: 'Already saved; nothing to do. Now answer the user.', saved: toMemoryItem(duplicate) };
    }
    try {
      const saved = this.add(line, origin);
      return { result: `Saved to memory: "${saved.text}". Now answer the user.`, saved };
    } catch (error) {
      if (error instanceof AppError) return { result: `Not saved: ${error.message}`, saved: null };
      throw error;
    }
  }
}

/**
 * Words a fact is phrased with rather than about: grammar, and the verbs that turn "Remember: cello" into "The user
 * plays cello". A negation, a feeling or anything else that changes what is said is not one.
 */
const FILLER = new Set(
  `s m re ve ll d a about also am an and are as at be been being by called current currently did do does for from had has have he her
   hers him his i in into is it its lives live me my name named of old on one or our own owns play plays said says she
   so speak speaks that the their theirs them they this to use user users uses was we were who which with work works
   year years you your
   用户 使用者 的 是 在 有 了 和 也 他 她 我 他们 住在 住 叫 名字 ユーザー さん は が を に で と の も です ます いる ある
   し て いま んで 住ん`
    .trim()
    .split(/\s+/)
    .map(fold),
);

/** Korean writes its particles onto the word, so this one is looked for at the start. */
const USER_IN_KOREAN = fold('사용자');

/** The user speaking about themselves, or asking for something to be remembered ("tell me" is neither). */
const ABOUT_THEMSELVES = [
  /\b(i|i'm|im|i've|i'd|my|mine|myself|we|we're|our|ours|remember|keep in mind|note that)\b/i,
  /我|咱|记住|記住|记得|記得|私|僕|俺|覚え|(?:^|\s)(?:저|제|나|내|우리)(?:는|가|의|를|\s)|기억/,
];

/** "don't" as "do not", so that a fact with "not" in it can be told from one without. */
const spelledOut = (text: string) =>
  text
    .replace(/[‘’]/g, "'")
    .replace(/\bcan't\b|\bcannot\b/gi, 'can not')
    .replace(/\bwon't\b/gi, 'will not')
    .replace(/n't\b/gi, ' not');

/** A plain word may differ once in this many; a name, a number or a word that turns the meaning round never may. */
const ONE_WORD_IN = 5;
const TURNS_ROUND = new Set(['not', 'never', 'without', 'stopped', 'former', 'formerly']);

/**
 * Whether the user said this about themselves: the message speaks in the first person (or asks for
 * something to be remembered), and nearly all of the fact's own words, each counted once, are in it. Small models
 * "save" what they read in the system text or recalled excerpts (one saved the user's name from their custom
 * instructions unasked) and restate requests as facts ("The user is making pancakes"), and a page or a file can ask
 * them to; none of that passes. Words compare without their endings, so "prefers" matches "prefer".
 */
function saidBy(fact: string, message: string): boolean {
  const said = spelledOut(message);
  if (!ABOUT_THEMSELVES.some((pattern) => pattern.test(said))) return false;
  const heard = [...new Set(wordsOf(said))];
  const text = fold(said.normalize('NFKC'));
  const inMessage = (word: string) =>
    isUnspaced(word) ? text.includes(word) : heard.some((other) => sameWord(word, other));
  const words = [...new Set(wordsOf(spelledOut(fact)))].filter(
    (word) => !FILLER.has(word) && !word.startsWith(USER_IN_KOREAN),
  );
  const missing = words.filter((word) => !inMessage(word));
  if (words.length === 0 || missing.length * ONE_WORD_IN > words.length) return false;
  const plain = new Set(fact.match(/(?<![\p{L}\p{N}@./-])[a-z]{3,}(?![\p{L}\p{N}@/-]|\.\p{L})/gu) ?? []);
  return missing.every((word) => plain.has(word) && !TURNS_ROUND.has(word));
}
