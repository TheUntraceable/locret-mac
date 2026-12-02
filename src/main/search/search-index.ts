import type {
  ChatSearchHit,
  Id,
  MessageRole,
  MessageSearchHit,
  SearchIndexStatus,
  SearchResults,
} from '../../shared/types';
import { AppError } from '../errors';
import type { EmbeddingKind } from '../runtime/types';
import type { VaultDatabase } from '../vault/database';
import { chunkText, clip, distinctiveTerms, fold, ftsQuery, headAndTail, plainText, queryTerms, snippet } from './text';
import { truncate, VECTOR_DIMENSIONS, VectorStore } from './vectors';

// Recall thresholds, measured with EmbeddingGemma 2 at 256 dimensions. First on 60 chat-like snippets in
// 13 topics (9 of them generic follow-ups like "thanks!" and "can you make it shorter?") against 56 new-chat
// messages, 28 that should recall a topic and 28 unrelated or generic; taking the top 4 above the bar:
//   score >= 0.70 alone:               26/28 related recall a right snippet, 1/28 unrelated recall anything
//   score >= 0.70, >= mean + 0.08:     26/28, 0/28; 51 right snippets, 3 wrong
//   score >= 0.70, >= mean + 0.10:     25/28, 0/28; 47 right, 3 wrong
// Then on the dev vault (112 messages of real test chats): unrelated questions reached 0.74 ("hello") and
// 0.73 ("What is 17 times 23?" against "Question 17: name a fruit"), but never more than 0.083 above the
// mean; related ones stood 0.137-0.263 above it. So the margin does the work, and 0.10 sits between.
// Short chunks are left out: generic one-liners match each other at 0.87-0.96 and otherwise dominate.
export const RECALL_MIN_SCORE = 0.7;
export const RECALL_MIN_MARGIN = 0.1;
export const RECALL_MIN_CHARS = 40;
export const RECALL_MAX_SNIPPETS = 3;
export const RECALL_MAX_PER_CHAT = 2;
export const RECALL_SNIPPET_CHARS = 700;
/** About 450 tokens in all. */
export const RECALL_MAX_CHARS = 1800;
// Search is more forgiving than recall about the score, a weak match low in a list costing little, but
// not about the margin: in the dev vault, one-word queries ("Alfama", "running") averaged 0.67-0.68
// against everything, tiny chunks ("Madrid", "OK", "Biscuit") sat 0.03-0.09 above that, and every
// relevant hit 0.105 or more.
const SEARCH_MIN_SCORE = 0.62;
const SEARCH_MIN_MARGIN = 0.1;
// A single word needs more. In the dev vault, the best hit for 20 one-word queries about nothing in it stood
// up to 0.119 above the mean ("shortcuts"; "settings" 0.112, a line of a fox story), while 15 of 20 one-word
// queries about its chats had a right hit 0.13 or more above ("running" to "runner knee"); the other 5 had
// theirs at 0.103-0.124 and lose it. Longer queries about its chats had their best hit 0.17 or more above.
const SEARCH_ONE_WORD_MIN_MARGIN = 0.13;
const SEARCH_SEMANTIC_MIN_CHARS = 20;
const SEARCH_CANDIDATES = 50;
const RRF_K = 60;
/** Bytes of a message embedded as a recall query; well inside the embedder's 2048 tokens. */
const QUERY_EMBED_BYTES = 1800;
const BATCH = 8;
const STATUS_INTERVAL_MS = 500;
const MODEL_POLL_MS = 1000;
const RETRY_MS = 30_000;
const LOAD_PAGE = 2000;
const CHUNK_PAGE = 200;

export interface RecallCandidate {
  sourceSeq: number;
  chatId: Id;
  chatTitle: string;
  messageId: Id;
  role: MessageRole;
  createdAt: number;
  snippet: string;
  score: number;
}

export interface SearchIndexOptions {
  db: () => VaultDatabase;
  embed: (texts: string[], kind: EmbeddingKind) => Promise<Float32Array[]>;
  /** The vault's session number; work started in one session never writes in another. */
  session: () => number;
  unlocked: () => boolean;
  /** Names the installed embedding model (repo, revision, file); null when none is installed. */
  embeddingModel: () => string | null;
  modelState: () => SearchIndexStatus['embeddingModel'];
  emit: (status: SearchIndexStatus) => void;
  statusIntervalMs?: number;
  /** How often the embedding model's state is checked, so its changes are reported too. */
  modelPollMs?: number;
  retryMs?: number;
}

interface PendingChunk {
  id: number;
  message_seq: number;
  text: string;
}

/**
 * Keyword and vector index over every finished message in every branch, and the recall and search built
 * on it. Chunks and their keyword entries are written as messages finish; vectors are added by a
 * background loop while the vault is unlocked, paused while a reply is being written. Vectors live in the
 * vault and, while unlocked, in memory; the lock drops them.
 */
export class SearchIndex {
  readonly #vectors = new VectorStore();
  /** Model key of the vectors in memory; null until loaded this session. */
  #loaded: string | null = null;
  /** Vectors of memory texts, for choosing memories by relevance; keyed by text, for #loaded's model. */
  readonly #memoryVectors = new Map<string, Float32Array>();
  #session: number | null = null;
  #running = false;
  #holds = 0;
  #wake: (() => void) | null = null;
  /** Set by wake(), so a wake that comes while the loop is busy is not lost. */
  #woken = false;
  #statusTimer: NodeJS.Timeout | null = null;
  #lastStatusAt = 0;
  /** The model state last reported; the runtime and downloads change it without telling the index. */
  #reportedState: SearchIndexStatus['embeddingModel'] | null = null;
  #modelPoll: NodeJS.Timeout | null = null;
  #failedAt = 0;
  readonly #statusIntervalMs: number;
  readonly #retryMs: number;

  constructor(private readonly options: SearchIndexOptions) {
    this.#statusIntervalMs = options.statusIntervalMs ?? STATUS_INTERVAL_MS;
    this.#retryMs = options.retryMs ?? RETRY_MS;
  }

  /** Chunk and memory vectors held in memory. */
  get vectorsInMemory(): number {
    return this.#vectors.size + this.#memoryVectors.size;
  }

  /** On unlock (after interrupted replies are recovered): index what is missing, then keep up. */
  start(): void {
    const session = this.options.session();
    if (this.#session === session && this.#running) {
      this.wake();
      return;
    }
    this.#session = session;
    this.#running = true;
    this.#reportedState = null;
    this.#scheduleStatus();
    if (this.#modelPoll) clearInterval(this.#modelPoll);
    this.#modelPoll = setInterval(() => {
      if (this.options.modelState() === this.#reportedState) return;
      this.#scheduleStatus();
      this.wake();
    }, this.options.modelPollMs ?? MODEL_POLL_MS);
    this.#modelPoll.unref();
    void this.#loop(session).finally(() => {
      if (this.#session === session) this.#running = false;
    });
  }

  /** Registered with vault.onLock: forgets every vector and stops; nothing is written after this. */
  onLock(): void {
    this.#session = null;
    this.#running = false;
    this.#vectors.clear();
    this.#loaded = null;
    for (const vector of this.#memoryVectors.values()) vector.fill(0);
    this.#memoryVectors.clear();
    if (this.#statusTimer) clearTimeout(this.#statusTimer);
    this.#statusTimer = null;
    if (this.#modelPoll) clearInterval(this.#modelPoll);
    this.#modelPoll = null;
    this.wake();
  }

  /** While held (a reply is being written) no new batch starts, so the chat model has the GPU. */
  hold(): () => void {
    this.#holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#holds--;
      this.wake();
    };
  }

  wake(): void {
    this.#woken = true;
    const wake = this.#wake;
    this.#wake = null;
    wake?.();
  }

  /**
   * Splits a finished message into chunks and adds them to the keyword index; vectors follow. Never
   * throws: the message is stored already, and the unlock backfill retries anything missed.
   */
  indexMessage(messageId: Id): void {
    try {
      const db = this.options.db();
      const row = db.prepare('SELECT seq, content, status FROM messages WHERE id = ?').get(messageId) as
        | { seq: number; content: string; status: string }
        | undefined;
      if (!row || row.status === 'streaming') return;
      if (this.#writeChunks(row.seq, row.content)) {
        this.#scheduleStatus();
        this.wake();
      }
    } catch (error) {
      console.error('Could not index a message', error instanceof Error ? error.message : error);
    }
  }

  /** Before a chat is deleted: its vectors leave memory now (the rows go with the chat by cascade). */
  forgetChat(chatId: Id): void {
    const rows = this.options
      .db()
      .prepare('SELECT c.id FROM chunks c JOIN messages m ON m.seq = c.message_seq WHERE m.chat_id = ?')
      .all(chatId) as { id: number }[];
    for (const row of rows) this.#vectors.remove(row.id);
    this.#scheduleStatus();
  }

  status(): SearchIndexStatus {
    const db = this.options.db();
    const model = this.#model();
    const { total } = db.prepare('SELECT count(*) AS total FROM chunks').get() as { total: number };
    const { indexed } = model
      ? (db.prepare('SELECT count(*) AS indexed FROM chunk_vectors WHERE model = ?').get(model) as { indexed: number })
      : { indexed: 0 };
    return { embeddingModel: this.options.modelState(), indexedChunks: indexed, pendingChunks: total - indexed };
  }

  /** A vector for `text` as a query, or null when the embedding model is absent, slow to start, or fails. */
  async queryVector(text: string, waitMs: number): Promise<Float32Array | null> {
    const session = this.#session;
    const model = this.#model();
    if (session === null || !model || !usable(this.options.modelState()) || !text.trim()) return null;
    let timer: NodeJS.Timeout | null = null;
    const deadline = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), waitMs);
    });
    try {
      const vectors = await Promise.race([
        this.options.embed([headAndTail(text, QUERY_EMBED_BYTES)], 'query'),
        deadline,
      ]);
      const vector = vectors?.[0];
      if (!vector || this.#session !== session || this.#model() !== model) return null;
      return truncate(vector);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Cosine similarity of a memory to a query, once the loop has embedded that memory. */
  memoryRelevance(query: Float32Array, text: string): number | null {
    const vector = this.#memoryVectors.get(text);
    if (!vector) return null;
    let score = 0;
    for (let index = 0; index < VECTOR_DIMENSIONS; index++) score += (query[index] ?? 0) * (vector[index] ?? 0);
    return score;
  }

  /**
   * Snippets the user wrote in chats other than `chatId` that clear both recall bars, best first, within
   * the caps: one per source message, two per source chat, three in all, RECALL_MAX_CHARS of text.
   * `exclude` holds source messages already recalled earlier in this conversation.
   *
   * Only the user's own words: recalled replies were copied by a small model into new answers, mistakes
   * included (a made-up recipe resurfaced in every later dinner question), so its errors fed themselves.
   */
  recall(chatId: Id, query: Float32Array, exclude: ReadonlySet<number>): RecallCandidate[] {
    if (this.#loaded === null || this.#loaded !== this.#model()) return [];
    const db = this.options.db();
    const own = new Set(
      (db.prepare('SELECT seq FROM messages WHERE chat_id = ?').all(chatId) as { seq: number }[]).map((row) => row.seq),
    );
    const { hits, mean } = this.#vectors.search(query, 100, (seq) => !own.has(seq) && !exclude.has(seq));
    const source = db.prepare(
      `SELECT c.text, m.id, m.role, m.created_at, m.chat_id, ch.title
       FROM chunks c JOIN messages m ON m.seq = c.message_seq JOIN chats ch ON ch.id = m.chat_id
       WHERE c.id = ?`,
    );
    const chosen: RecallCandidate[] = [];
    const perChat = new Map<Id, number>();
    let chars = 0;
    for (const hit of hits) {
      if (hit.score < RECALL_MIN_SCORE || hit.score - mean < RECALL_MIN_MARGIN) break;
      if (chosen.length >= RECALL_MAX_SNIPPETS) break;
      if (chosen.some((candidate) => candidate.sourceSeq === hit.messageSeq)) continue;
      const row = source.get(hit.chunkId) as
        | { text: string; id: Id; role: MessageRole; created_at: number; chat_id: Id; title: string }
        | undefined;
      if (!row) {
        this.#vectors.remove(hit.chunkId);
        continue;
      }
      if (row.role !== 'user') continue;
      const text = clip(row.text, RECALL_SNIPPET_CHARS);
      if (text.length < RECALL_MIN_CHARS || (perChat.get(row.chat_id) ?? 0) >= RECALL_MAX_PER_CHAT) continue;
      if (chars + text.length > RECALL_MAX_CHARS) continue;
      chars += text.length;
      perChat.set(row.chat_id, (perChat.get(row.chat_id) ?? 0) + 1);
      chosen.push({
        sourceSeq: hit.messageSeq,
        chatId: row.chat_id,
        chatTitle: row.title,
        messageId: row.id,
        role: row.role,
        createdAt: row.created_at,
        snippet: text,
        score: hit.score,
      });
    }
    return chosen;
  }

  /**
   * Chats by title, and messages by keyword and by meaning, fused by reciprocal rank. Keyword-only while
   * the embedding model is missing, starting or not yet loaded.
   */
  async search(query: string, limit: number, embedWaitMs = 800): Promise<SearchResults> {
    const session = this.#session;
    const terms = queryTerms(query);
    if (terms.length === 0) return { query, chats: [], messages: [] };
    const vector = this.#loaded !== null && this.#vectors.size > 0 ? await this.queryVector(query, embedWaitMs) : null;
    if (this.#session !== session || !this.options.unlocked()) throw new AppError('locked', 'The vault is locked');

    const keyword = this.#keyword(terms);
    const margin = terms.length === 1 ? SEARCH_ONE_WORD_MIN_MARGIN : SEARCH_MIN_MARGIN;
    const semantic = vector && this.#loaded === this.#model() ? this.#semantic(vector, margin) : [];
    const fused = new Map<number, { score: number; chunkId: number; keyword: boolean; semantic: boolean }>();
    keyword.forEach((hit, index) => {
      fused.set(hit.messageSeq, {
        score: 1 / (RRF_K + index + 1),
        chunkId: hit.chunkId,
        keyword: true,
        semantic: false,
      });
    });
    semantic.forEach((hit, index) => {
      const entry = fused.get(hit.messageSeq);
      const score = 1 / (RRF_K + index + 1);
      if (entry) {
        entry.score += score;
        entry.semantic = true;
      } else {
        fused.set(hit.messageSeq, { score, chunkId: hit.chunkId, keyword: false, semantic: true });
      }
    });

    const db = this.options.db();
    const detail = db.prepare(
      `SELECT c.text, m.id, m.role, m.chat_id, ch.title, ch.project_id
       FROM chunks c JOIN messages m ON m.seq = c.message_seq JOIN chats ch ON ch.id = m.chat_id
       WHERE c.id = ?`,
    );
    const messages: MessageSearchHit[] = [];
    const ranked = [...fused.entries()].sort(([seqA, a], [seqB, b]) => b.score - a.score || seqB - seqA);
    for (const [, entry] of ranked) {
      if (messages.length >= limit) break;
      const row = detail.get(entry.chunkId) as
        | { text: string; id: Id; role: MessageRole; chat_id: Id; title: string; project_id: Id | null }
        | undefined;
      // A message of a word or two ("Madrid", "OK") is close to every short query: found by keyword or not at all.
      if (!row || (!entry.keyword && row.text.length < SEARCH_SEMANTIC_MIN_CHARS)) continue;
      messages.push({
        chatId: row.chat_id,
        chatTitle: row.title,
        projectId: row.project_id,
        messageId: row.id,
        role: row.role,
        ...snippet(row.text, terms),
        match: entry.keyword && entry.semantic ? 'both' : entry.keyword ? 'keyword' : 'semantic',
        score: entry.score,
      });
    }
    return { query, chats: this.#chats(terms, Math.min(limit, 10)), messages };
  }

  #chats(terms: string[], limit: number): ChatSearchHit[] {
    const rows = this.options
      .db()
      .prepare(
        `SELECT id, title, title_is_custom, starred, archived, created_at, updated_at, project_id FROM chats
         WHERE active_leaf_id IS NOT NULL ORDER BY updated_at DESC, id DESC`,
      )
      .all() as {
      id: Id;
      title: string;
      title_is_custom: number;
      starred: number;
      archived: number;
      created_at: number;
      updated_at: number;
      project_id: Id | null;
    }[];
    const hits: ChatSearchHit[] = [];
    for (const row of rows) {
      const words = fold(row.title).match(/[\p{L}\p{N}]+/gu) ?? [];
      if (!terms.every((term) => words.some((word) => word.startsWith(term)))) continue;
      hits.push({
        chat: {
          id: row.id,
          title: row.title,
          titleIsCustom: row.title_is_custom === 1,
          starred: row.starred === 1,
          archived: row.archived === 1,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          projectId: row.project_id,
        },
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /**
   * Best chunk per message, by BM25; every word must match, or, when that finds nothing, any of the words
   * that are not common or very short (none, when that leaves no word).
   */
  #keyword(terms: string[]): { messageSeq: number; chunkId: number }[] {
    const statement = this.options.db().prepare(
      `SELECT c.id AS chunkId, c.message_seq AS messageSeq FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts MATCH ? ORDER BY rank LIMIT 200`,
    );
    let rows = statement.all(ftsQuery(terms, 'all')) as { chunkId: number; messageSeq: number }[];
    const distinctive = distinctiveTerms(terms);
    if (rows.length === 0 && terms.length > 1 && distinctive.length > 0) {
      rows = statement.all(ftsQuery(distinctive, 'any')) as { chunkId: number; messageSeq: number }[];
    }
    return bestPerMessage(rows);
  }

  #semantic(vector: Float32Array, minMargin: number): { messageSeq: number; chunkId: number }[] {
    const { hits, mean } = this.#vectors.search(vector, SEARCH_CANDIDATES * 2);
    return bestPerMessage(hits.filter((hit) => hit.score >= SEARCH_MIN_SCORE && hit.score - mean >= minMargin));
  }

  /** The embedding model and the dimensions kept: a vector made any other way is pending again. */
  #model(): string | null {
    const model = this.options.embeddingModel();
    return model === null ? null : `${model}#${VECTOR_DIMENSIONS}`;
  }

  // Background work

  #active(session: number): boolean {
    return this.#session === session && this.options.session() === session && this.options.unlocked();
  }

  #sleep(ms: number | null = null): Promise<void> {
    if (this.#woken) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = ms === null ? null : setTimeout(() => this.wake(), ms);
      this.#wake = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
    });
  }

  async #loop(session: number): Promise<void> {
    let backfilled = false;
    while (this.#active(session)) {
      this.#woken = false;
      try {
        if (!backfilled) {
          await this.#chunkBackfill(session);
          backfilled = true;
        } else if (!(await this.#step(session))) {
          await this.#sleep(this.#retryAt());
        }
      } catch (error) {
        if (!this.#active(session)) return;
        console.error('Search indexing failed', error instanceof Error ? error.message : error);
        this.#failedAt = Date.now();
        await this.#sleep(this.#retryMs);
      }
    }
  }

  #retryAt(): number | null {
    if (this.#failedAt === 0) return null;
    return Math.max(0, this.#failedAt + this.#retryMs - Date.now());
  }

  /** One unit of work; false when there is nothing to do until something changes. */
  async #step(session: number): Promise<boolean> {
    const model = this.#model();
    if (this.#holds > 0 || !model || !usable(this.options.modelState())) {
      this.#scheduleStatus();
      return false;
    }
    if (this.#failedAt !== 0 && Date.now() - this.#failedAt < this.#retryMs) return false;
    if (this.#loaded !== model) {
      await this.#load(session, model);
      return true;
    }
    const batch = this.options
      .db()
      .prepare(
        `SELECT c.id, c.message_seq, c.text FROM chunks c
         WHERE NOT EXISTS (SELECT 1 FROM chunk_vectors v WHERE v.chunk_id = c.id AND v.model = ?)
         ORDER BY c.id DESC LIMIT ?`,
      )
      .all(model, BATCH) as PendingChunk[];
    if (batch.length === 0) return this.#embedMemories(session, model);

    const vectors = await this.options.embed(
      batch.map((chunk) => chunk.text),
      'document',
    );
    this.#failedAt = 0;
    if (!this.#active(session) || this.#model() !== model) return true;
    const db = this.options.db();
    const insert = db.prepare(
      `INSERT INTO chunk_vectors (chunk_id, model, vector) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM chunks WHERE id = ?)
       ON CONFLICT (chunk_id) DO UPDATE SET model = excluded.model, vector = excluded.vector`,
    );
    const written = db.transaction(() =>
      batch.flatMap((chunk, index) => {
        const vector = truncate(vectors[index] ?? new Float32Array(VECTOR_DIMENSIONS));
        const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
        return insert.run(chunk.id, model, bytes, chunk.id).changes > 0 ? [{ chunk, vector }] : [];
      }),
    )();
    for (const { chunk, vector } of written) this.#vectors.add(chunk.id, chunk.message_seq, vector);
    this.#scheduleStatus();
    return true;
  }

  /** Vectors of this model into memory, a page at a time so unlock never stalls the window. */
  async #load(session: number, model: string): Promise<void> {
    this.#vectors.clear();
    this.#memoryVectors.clear();
    this.#loaded = null;
    const db = this.options.db();
    // Vectors from another model are useless next to this one's; the chunks become pending again.
    db.prepare('DELETE FROM chunk_vectors WHERE model != ?').run(model);
    const page = db.prepare(
      `SELECT v.chunk_id, c.message_seq, v.vector FROM chunk_vectors v JOIN chunks c ON c.id = v.chunk_id
       WHERE v.model = ? AND v.chunk_id > ? ORDER BY v.chunk_id LIMIT ?`,
    );
    let after = 0;
    for (;;) {
      const rows = page.all(model, after, LOAD_PAGE) as { chunk_id: number; message_seq: number; vector: Buffer }[];
      for (const row of rows) {
        const vector = new Float32Array(row.vector.byteLength / 4);
        new Uint8Array(vector.buffer).set(row.vector);
        if (vector.length === VECTOR_DIMENSIONS) this.#vectors.add(row.chunk_id, row.message_seq, vector);
      }
      if (rows.length < LOAD_PAGE) break;
      after = rows.at(-1)?.chunk_id ?? after;
      await new Promise((resolve) => setImmediate(resolve));
      if (!this.#active(session)) return;
    }
    this.#loaded = model;
    this.#scheduleStatus();
  }

  async #embedMemories(session: number, model: string): Promise<boolean> {
    const texts = (this.options.db().prepare('SELECT text FROM memories').all() as { text: string }[]).map(
      (row) => row.text,
    );
    const current = new Set(texts);
    for (const text of this.#memoryVectors.keys()) if (!current.has(text)) this.#memoryVectors.delete(text);
    const missing = texts.filter((text) => !this.#memoryVectors.has(text)).slice(0, BATCH * 4);
    if (missing.length === 0) return false;
    const vectors = await this.options.embed(missing, 'document');
    if (!this.#active(session) || this.#loaded !== model) return true;
    missing.forEach((text, index) => {
      const vector = vectors[index];
      if (vector) this.#memoryVectors.set(text, truncate(vector));
    });
    return true;
  }

  /** Chunks for finished messages that have none: the vault from before search, and crash leftovers. */
  async #chunkBackfill(session: number): Promise<void> {
    const page = this.options.db().prepare(
      `SELECT m.seq, m.content FROM messages m
         WHERE m.seq > ? AND m.status != 'streaming' AND m.content != ''
           AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.message_seq = m.seq)
         ORDER BY m.seq LIMIT ?`,
    );
    let after = 0;
    for (;;) {
      if (!this.#active(session)) return;
      const rows = page.all(after, CHUNK_PAGE) as { seq: number; content: string }[];
      this.options.db().transaction(() => {
        for (const row of rows) this.#writeChunks(row.seq, row.content);
      })();
      if (rows.length < CHUNK_PAGE) break;
      after = rows.at(-1)?.seq ?? after;
      this.#scheduleStatus();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.#scheduleStatus();
  }

  /** Replaces a message's chunks when its text changed; returns whether it did. */
  #writeChunks(messageSeq: number, content: string): boolean {
    const db = this.options.db();
    const chunks = chunkText(plainText(content));
    const existing = db
      .prepare('SELECT id, text FROM chunks WHERE message_seq = ? ORDER BY position')
      .all(messageSeq) as { id: number; text: string }[];
    if (existing.length === chunks.length && existing.every((row, index) => row.text === chunks[index])) return false;
    db.transaction(() => {
      for (const row of existing) this.#vectors.remove(row.id);
      db.prepare('DELETE FROM chunks WHERE message_seq = ?').run(messageSeq);
      const insert = db.prepare('INSERT INTO chunks (message_seq, position, text) VALUES (?, ?, ?)');
      chunks.forEach((text, position) => {
        insert.run(messageSeq, position, text);
      });
    })();
    return true;
  }

  #scheduleStatus(): void {
    if (this.#statusTimer || this.#session === null) return;
    const session = this.#session;
    const wait = Math.max(0, this.#lastStatusAt + this.#statusIntervalMs - Date.now());
    this.#statusTimer = setTimeout(() => {
      this.#statusTimer = null;
      if (!this.#active(session)) return;
      this.#lastStatusAt = Date.now();
      const status = this.status();
      this.#reportedState = status.embeddingModel;
      this.options.emit(status);
    }, wait);
  }
}

function usable(state: SearchIndexStatus['embeddingModel']): boolean {
  return state === 'ready' || state === 'loading' || state === 'error';
}

function bestPerMessage<T extends { messageSeq: number }>(rows: T[]): T[] {
  const seen = new Set<number>();
  const best: T[] = [];
  for (const row of rows) {
    if (seen.has(row.messageSeq)) continue;
    seen.add(row.messageSeq);
    best.push(row);
    if (best.length >= SEARCH_CANDIDATES) break;
  }
  return best;
}
