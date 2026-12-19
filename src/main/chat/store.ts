import { randomUUID } from 'node:crypto';
import {
  type AttachmentData,
  type AttachmentKind,
  type AttachmentMeta,
  type Chat,
  type ChatListFilter,
  type ChatSettings,
  type ChatSummary,
  type Id,
  type Message,
  type MessagePathPage,
  type MessageRole,
  type MessageStats,
  type MessageStatus,
  type Page,
  PROJECT_LIMITS,
  type Project,
  type RecallSource,
  type WebSearch,
  type WebSearchResult,
} from '../../shared/types';
import { AppError } from '../errors';
import { type MemoryRow, toMemoryItem } from '../search/memories';
import type { VaultDatabase } from '../vault/database';
import { storedAudioDurationMs } from './attachments';

export const NEW_CHAT_TITLE = 'New chat';
const TITLE_LENGTH = 60;
const INSTRUCTIONS_KEY = 'instructions';

/** The first user message on one line, cut to 60 characters with an ellipsis. */
export function titleFrom(content: string): string {
  const line = content.replace(/\s+/g, ' ').trim();
  const chars = Array.from(line);
  if (chars.length <= TITLE_LENGTH) return line;
  return `${chars
    .slice(0, TITLE_LENGTH - 1)
    .join('')
    .trimEnd()}…`;
}

interface ChatRow {
  id: string;
  title: string;
  title_is_custom: number;
  starred: number;
  archived: number;
  model_id: string | null;
  system_prompt: string | null;
  temperature: number | null;
  max_tokens: number | null;
  context_length: number | null;
  recall_enabled: number;
  thinking: number | null;
  web_search: number;
  active_leaf_id: string | null;
  created_at: number;
  updated_at: number;
  project_id: string | null;
}

interface ProjectRow {
  id: string;
  name: string;
  instructions: string;
  created_at: number;
  updated_at: number;
  chat_count: number;
}

const PROJECT_COLUMNS = `id, name, instructions, created_at, updated_at,
  (SELECT count(*) FROM chats c WHERE c.project_id = projects.id AND c.active_leaf_id IS NOT NULL) AS chat_count`;

interface MessageRow {
  id: string;
  chat_id: string;
  parent_id: string | null;
  role: MessageRole;
  content: string;
  reasoning: string | null;
  status: MessageStatus;
  error: string | null;
  stats: string | null;
  created_at: number;
}

interface AttachmentRow {
  id: string;
  chat_id: string;
  message_id: string | null;
  kind: AttachmentKind;
  name: string;
  mime_type: string;
  size_bytes: number;
  extracted_chars: number | null;
  page_count: number | null;
  created_at: number;
}

interface WebSearchRow {
  id: string;
  query: string;
  finished_at: number | null;
  results: string | null;
  error: string | null;
  message_status: MessageStatus;
}

const ATTACHMENT_META_COLUMNS =
  'id, chat_id, message_id, kind, name, mime_type, size_bytes, extracted_chars, page_count, created_at';

export interface NewAttachment {
  kind: AttachmentKind;
  name: string;
  mimeType: string;
  text: string | null;
  pageCount: number | null;
  bytes: Uint8Array;
}

/** What the prompt needs of a stored attachment: the text, or the bytes of an image or of audio. */
export interface AttachmentContent {
  kind: AttachmentKind;
  name: string;
  mimeType: string;
  text: string | null;
  pageCount: number | null;
  bytes: Uint8Array | null;
}

/** A snippet from another chat as it was given to the model, kept so later prompts repeat it exactly. */
export interface RecallExcerpt {
  chatTitle: string;
  role: MessageRole;
  createdAt: number;
  snippet: string;
}

export interface NewRecall extends RecallExcerpt {
  sourceSeq: number;
  score: number;
}

export interface PathTurn {
  id: Id;
  role: MessageRole;
  content: string;
  attachments: AttachmentContent[];
  /** For a reply: what was recalled from other chats for it, in the order it was shown. */
  recall: RecallExcerpt[];
}

export interface MessageOutcome {
  content: string;
  reasoning: string | null;
  status: MessageStatus;
  error: string | null;
  stats: MessageStats | null;
}

/** Where a store's chats live: vault.db, or the in-memory database of the incognito or the open sealed chat. */
export type StoreKind = 'vault' | 'incognito' | 'sealed';

/**
 * All chat storage. Reads the database through `db()` on every call, so nothing outlives a lock.
 * Writes that belong together run in one transaction. The incognito chat and the open sealed chat each
 * have a store of their own.
 */
export class ChatStore {
  #lastStamp = 0;

  constructor(
    private readonly db: () => VaultDatabase,
    readonly kind: StoreKind = 'vault',
  ) {}

  get incognito(): boolean {
    return this.kind === 'incognito';
  }

  get sealed(): boolean {
    return this.kind === 'sealed';
  }

  /** Milliseconds, strictly increasing within a run, so ordering by time never ties. */
  stamp(): number {
    this.#lastStamp = Math.max(Date.now(), this.#lastStamp + 1);
    return this.#lastStamp;
  }

  transaction<T>(work: () => T): T {
    return this.db().transaction(work)();
  }

  // Chats

  listChats(filter: ChatListFilter, cursor: string | null, limit: number): Page<ChatSummary> {
    const where = {
      starred: 'archived = 0 AND starred = 1',
      // A chat in a project is listed under it instead.
      recents: 'archived = 0 AND starred = 0 AND project_id IS NULL',
      archived: 'archived = 1',
    }[filter];
    return this.#page(where, [], cursor, limit);
  }

  /** A project's chats with messages, not archived, newest first; starred ones are listed here too. */
  listProjectChats(projectId: Id, cursor: string | null, limit: number): Page<ChatSummary> {
    return this.#page('project_id = ? AND archived = 0', [projectId], cursor, limit);
  }

  #page(where: string, params: unknown[], cursor: string | null, limit: number): Page<ChatSummary> {
    const after = cursor === null ? null : decodeCursor(cursor);
    const rows = this.db()
      .prepare(
        `SELECT * FROM chats WHERE ${where} AND active_leaf_id IS NOT NULL
         ${after ? 'AND (updated_at < ? OR (updated_at = ? AND id < ?))' : ''}
         ORDER BY updated_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, ...(after ? [after.updatedAt, after.updatedAt, after.id] : []), limit + 1) as ChatRow[];
    const items = rows.slice(0, limit).map(toSummary);
    const last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
  }

  findChat(chatId: Id): Chat | null {
    const row = this.db().prepare('SELECT * FROM chats WHERE id = ?').get(chatId) as ChatRow | undefined;
    if (!row) return null;
    const chat = toChat(row);
    if (this.kind === 'vault') return chat;
    // Never searches the web, whatever a row carried in says.
    const local = { ...chat, settings: { ...chat.settings, webSearch: false } };
    return this.incognito ? { ...local, incognito: true } : { ...local, sealed: true };
  }

  getChat(chatId: Id): Chat {
    const chat = this.findChat(chatId);
    if (!chat) throw new AppError('not-found', 'That chat no longer exists');
    return chat;
  }

  createChat(settings: ChatSettings, id: Id = randomUUID(), projectId: Id | null = null): Chat {
    const now = this.stamp();
    this.db()
      .prepare(
        `INSERT INTO chats (id, title, model_id, system_prompt, temperature, max_tokens, context_length,
           recall_enabled, thinking, web_search, created_at, updated_at, project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        NEW_CHAT_TITLE,
        settings.modelId,
        settings.systemPrompt,
        settings.temperature,
        settings.maxTokens,
        settings.contextLength,
        settings.recallEnabled ? 1 : 0,
        thinkingColumn(settings.thinking),
        this.#webSearchColumn(settings.webSearch),
        now,
        now,
        projectId,
      );
    return this.getChat(id);
  }

  /** `title` null hands the title back to the first message. */
  updateChat(
    chatId: Id,
    patch: {
      title?: string | null;
      starred?: boolean;
      archived?: boolean;
      settings?: Partial<ChatSettings>;
      projectId?: Id | null;
    },
  ): Chat {
    return this.transaction(() => {
      const chat = this.getChat(chatId);
      const settings = { ...chat.settings, ...patch.settings };
      const db = this.db();
      db.prepare(
        `UPDATE chats SET starred = ?, archived = ?, project_id = ?, model_id = ?, system_prompt = ?,
           temperature = ?, max_tokens = ?, context_length = ?, recall_enabled = ?, thinking = ?, web_search = ?
         WHERE id = ?`,
      ).run(
        (patch.starred ?? chat.starred) ? 1 : 0,
        (patch.archived ?? chat.archived) ? 1 : 0,
        patch.projectId === undefined ? (chat.projectId ?? null) : patch.projectId,
        settings.modelId,
        settings.systemPrompt,
        settings.temperature,
        settings.maxTokens,
        settings.contextLength,
        settings.recallEnabled ? 1 : 0,
        thinkingColumn(settings.thinking),
        this.#webSearchColumn(settings.webSearch),
        chatId,
      );
      if (typeof patch.title === 'string') {
        db.prepare('UPDATE chats SET title = ?, title_is_custom = 1 WHERE id = ?').run(patch.title, chatId);
      } else if (patch.title === null) {
        db.prepare('UPDATE chats SET title_is_custom = 0 WHERE id = ?').run(chatId);
        this.refreshTitle(chatId);
      }
      return this.getChat(chatId);
    });
  }

  deleteChat(chatId: Id): void {
    const result = this.db().prepare('DELETE FROM chats WHERE id = ?').run(chatId);
    if (result.changes === 0) throw new AppError('not-found', 'That chat no longer exists');
  }

  setChatModel(chatId: Id, modelId: Id): void {
    this.db().prepare('UPDATE chats SET model_id = ? WHERE id = ?').run(modelId, chatId);
  }

  touch(chatId: Id): void {
    this.db().prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(this.stamp(), chatId);
  }

  summary(chatId: Id): ChatSummary {
    const row = this.db().prepare('SELECT * FROM chats WHERE id = ?').get(chatId) as ChatRow | undefined;
    if (!row) throw new AppError('not-found', 'That chat no longer exists');
    return this.sealed ? { ...toSummary(row), sealed: true } : toSummary(row);
  }

  /**
   * Keeps an automatic title equal to the first user message of the path shown, so editing that message
   * or switching to another version of it retitles the chat. Returns whether the title changed.
   */
  refreshTitle(chatId: Id): boolean {
    const chat = this.getChat(chatId);
    if (chat.titleIsCustom) return false;
    const root = chat.activeLeafId ? this.#ancestors(chat.activeLeafId, Number.MAX_SAFE_INTEGER).at(-1) : undefined;
    let title = root ? titleFrom(root.content) : '';
    if (!title && root) {
      const first = this.db()
        .prepare('SELECT name FROM attachments WHERE message_id = ? ORDER BY position LIMIT 1')
        .get(root.id) as { name: string } | undefined;
      title = first ? titleFrom(first.name) : '';
    }
    title ||= NEW_CHAT_TITLE;
    if (title === chat.title) return false;
    this.db().prepare('UPDATE chats SET title = ? WHERE id = ?').run(title, chatId);
    return true;
  }

  // Messages

  findMessage(messageId: Id): Message | null {
    const row = this.db().prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow | undefined;
    return row ? this.#toMessage(row) : null;
  }

  getMessage(messageId: Id): Message {
    const message = this.findMessage(messageId);
    if (!message) throw new AppError('not-found', 'That message no longer exists');
    return message;
  }

  /** `before` pages towards the root: the page holds its ancestors only. */
  path(chatId: Id, before: Id | null, limit: number): MessagePathPage {
    const chat = this.getChat(chatId);
    let start = chat.activeLeafId;
    if (before !== null) {
      const anchor = this.findMessage(before);
      if (!anchor || anchor.chatId !== chatId) throw new AppError('not-found', 'That message no longer exists');
      start = anchor.parentId;
    }
    if (start === null) return { chatId, activeLeafId: chat.activeLeafId, messages: [], olderCursor: null };
    const rows = this.#ancestors(start, limit + 1);
    const page = rows.slice(0, limit).reverse();
    return {
      chatId,
      activeLeafId: chat.activeLeafId,
      messages: page.map((row) => this.#toMessage(row)),
      olderCursor: rows.length > limit ? (page[0]?.id ?? null) : null,
    };
  }

  /** Root to `leafId`, oldest first, with what the prompt needs of each attachment. */
  turns(leafId: Id): PathTurn[] {
    const attachments = this.db().prepare(
      `SELECT kind, name, mime_type, text, page_count,
              CASE WHEN kind IN ('image', 'audio') THEN bytes END AS bytes
       FROM attachments WHERE message_id = ? ORDER BY position`,
    );
    const recall = this.db().prepare(
      `SELECT r.chat_title, s.role, s.created_at, r.snippet FROM recalls r
       JOIN messages m ON m.seq = r.reply_seq JOIN messages s ON s.seq = r.source_seq
       WHERE m.id = ? ORDER BY r.position`,
    );
    return this.#ancestors(leafId, Number.MAX_SAFE_INTEGER)
      .reverse()
      .map((row) => ({
        id: row.id,
        role: row.role,
        content: row.content,
        recall:
          row.role === 'assistant'
            ? (
                recall.all(row.id) as { chat_title: string; role: MessageRole; created_at: number; snippet: string }[]
              ).map((excerpt) => ({
                chatTitle: excerpt.chat_title,
                role: excerpt.role,
                createdAt: excerpt.created_at,
                snippet: excerpt.snippet,
              }))
            : [],
        attachments: (
          attachments.all(row.id) as {
            kind: AttachmentKind;
            name: string;
            mime_type: string;
            text: string | null;
            page_count: number | null;
            bytes: Buffer | null;
          }[]
        ).map((attachment) => ({
          kind: attachment.kind,
          name: attachment.name,
          mimeType: attachment.mime_type,
          text: attachment.text,
          pageCount: attachment.page_count,
          bytes: attachment.bytes ? new Uint8Array(attachment.bytes) : null,
        })),
      }));
  }

  /** Kinds and names of the images and audio on the path from the root to `leafId`. */
  mediaOnPath(leafId: Id | null): { kind: AttachmentKind; name: string }[] {
    if (leafId === null) return [];
    const ids = this.#ancestors(leafId, Number.MAX_SAFE_INTEGER).map((row) => row.id);
    if (ids.length === 0) return [];
    return this.db()
      .prepare(
        `SELECT kind, name FROM attachments WHERE kind IN ('image', 'audio')
         AND message_id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as { kind: AttachmentKind; name: string }[];
  }

  /** The leaf a switch to `messageId` lands on: the one most recently shown below it. */
  branchLeaf(chatId: Id, messageId: Id): Id {
    const row = this.db()
      .prepare(
        `WITH RECURSIVE down(id) AS (
           SELECT id FROM messages WHERE id = ? AND chat_id = ?
           UNION ALL
           SELECT m.id FROM messages m JOIN down ON m.parent_id = down.id
         )
         SELECT m.id FROM down JOIN messages m ON m.id = down.id
         ORDER BY m.activated_at IS NULL, m.activated_at DESC, m.seq DESC LIMIT 1`,
      )
      .get(messageId, chatId) as { id: string } | undefined;
    if (!row) throw new AppError('not-found', 'That message no longer exists');
    return row.id;
  }

  setActiveLeaf(chatId: Id, leafId: Id): void {
    const db = this.db();
    db.prepare('UPDATE messages SET activated_at = ? WHERE id = ?').run(this.stamp(), leafId);
    db.prepare('UPDATE chats SET active_leaf_id = ? WHERE id = ?').run(leafId, chatId);
  }

  insertMessage(message: {
    chatId: Id;
    parentId: Id | null;
    role: MessageRole;
    content: string;
    status: MessageStatus;
  }): Id {
    const id = randomUUID();
    this.db()
      .prepare(
        `INSERT INTO messages (id, chat_id, parent_id, role, content, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, message.chatId, message.parentId, message.role, message.content, message.status, this.stamp());
    return id;
  }

  savePartial(messageId: Id, content: string, reasoning: string): void {
    this.db()
      .prepare("UPDATE messages SET content = ?, reasoning = ? WHERE id = ? AND status = 'streaming'")
      .run(content, reasoning || null, messageId);
  }

  finishMessage(messageId: Id, outcome: MessageOutcome): void {
    this.db()
      .prepare(
        "UPDATE messages SET content = ?, reasoning = ?, status = ?, error = ?, stats = ? WHERE id = ? AND status = 'streaming'",
      )
      .run(
        outcome.content,
        outcome.reasoning || null,
        outcome.status,
        outcome.error,
        outcome.stats ? JSON.stringify(outcome.stats) : null,
        messageId,
      );
  }

  saveRecall(messageId: Id, recall: NewRecall[]): void {
    const insert = this.db().prepare(
      `INSERT INTO recalls (reply_seq, position, source_seq, chat_title, snippet, score)
       SELECT seq, ?, ?, ?, ?, ? FROM messages WHERE id = ?`,
    );
    this.transaction(() => {
      recall.forEach((excerpt, position) => {
        insert.run(position, excerpt.sourceSeq, excerpt.chatTitle, excerpt.snippet, excerpt.score, messageId);
      });
    });
  }

  /** Source messages already recalled for replies on the path to `leafId`; they are in the prompt already. */
  recalledOnPath(leafId: Id): Set<number> {
    const ids = this.#ancestors(leafId, Number.MAX_SAFE_INTEGER).map((row) => row.id);
    const rows = this.db()
      .prepare(
        `SELECT r.source_seq FROM recalls r JOIN messages m ON m.seq = r.reply_seq
         WHERE m.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as { source_seq: number }[];
    return new Set(rows.map((row) => row.source_seq));
  }

  /** Written before the query leaves, so a search is on record whether or not an answer comes back. */
  addWebSearch(chatId: Id, messageId: Id, query: string): Id {
    const id = randomUUID();
    this.db()
      .prepare('INSERT INTO web_searches (id, chat_id, message_id, query, sent_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, chatId, messageId, query, this.stamp());
    return id;
  }

  finishWebSearch(searchId: Id, outcome: { results: WebSearchResult[]; error: string | null }): void {
    this.db()
      .prepare('UPDATE web_searches SET finished_at = ?, results = ?, error = ? WHERE id = ?')
      .run(this.stamp(), JSON.stringify(outcome.results), outcome.error, searchId);
  }

  webSearches(messageId: Id): WebSearch[] {
    const rows = this.db()
      .prepare(
        `SELECT w.id, w.query, w.finished_at, w.results, w.error, m.status AS message_status
         FROM web_searches w JOIN messages m ON m.id = w.message_id
         WHERE w.message_id = ? ORDER BY w.sent_at, w.id`,
      )
      .all(messageId) as WebSearchRow[];
    return rows.map(toWebSearch);
  }

  /** On unlock: a reply that was being written when the app died ends as stopped, with what had been saved. */
  recoverInterrupted(): number {
    return this.db().prepare("UPDATE messages SET status = 'stopped' WHERE status = 'streaming'").run().changes;
  }

  /**
   * On unlock: drafts do not survive a lock (the renderer is reset), so chats nothing was ever sent in and
   * attachments never sent with a message are removed rather than left to accumulate.
   */
  pruneDrafts(): { chats: number; attachments: number } {
    return this.transaction(() => {
      const db = this.db();
      const attachments = db.prepare('DELETE FROM attachments WHERE message_id IS NULL').run().changes;
      const chats = db
        .prepare('DELETE FROM chats WHERE NOT EXISTS (SELECT 1 FROM messages WHERE messages.chat_id = chats.id)')
        .run().changes;
      return { chats, attachments };
    });
  }

  // Attachments

  addAttachment(chatId: Id, attachment: NewAttachment, id: Id = randomUUID()): AttachmentMeta {
    this.db()
      .prepare(
        `INSERT INTO attachments (id, chat_id, kind, name, mime_type, size_bytes, extracted_chars, page_count,
           created_at, text, bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        chatId,
        attachment.kind,
        attachment.name,
        attachment.mimeType,
        attachment.bytes.byteLength,
        attachment.text === null ? null : attachment.text.length,
        attachment.pageCount,
        this.stamp(),
        attachment.text,
        Buffer.from(attachment.bytes.buffer, attachment.bytes.byteOffset, attachment.bytes.byteLength),
      );
    return this.attachmentMeta(id);
  }

  #attachmentRow(attachmentId: Id): AttachmentRow {
    const row = this.db()
      .prepare(`SELECT ${ATTACHMENT_META_COLUMNS} FROM attachments WHERE id = ?`)
      .get(attachmentId) as AttachmentRow | undefined;
    if (!row) throw new AppError('not-found', 'That attachment no longer exists');
    return row;
  }

  attachmentMeta(attachmentId: Id): AttachmentMeta {
    return toAttachmentMeta(this.#attachmentRow(attachmentId));
  }

  attachmentData(attachmentId: Id): AttachmentData {
    const meta = this.attachmentMeta(attachmentId);
    const { bytes } = this.db().prepare('SELECT bytes FROM attachments WHERE id = ?').get(attachmentId) as {
      bytes: Buffer;
    };
    return { meta, bytes: new Uint8Array(bytes) };
  }

  /** Files added to a chat and not sent yet, with their contents, in the order they were added. */
  unsentAttachments(chatId: Id): (NewAttachment & { id: Id })[] {
    const rows = this.db()
      .prepare(
        `SELECT id, kind, name, mime_type, page_count, text, bytes FROM attachments
         WHERE chat_id = ? AND message_id IS NULL ORDER BY created_at, id`,
      )
      .all(chatId) as (Pick<AttachmentRow, 'id' | 'kind' | 'name' | 'mime_type' | 'page_count'> & {
      text: string | null;
      bytes: Buffer;
    })[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      mimeType: row.mime_type,
      text: row.text,
      pageCount: row.page_count,
      bytes: new Uint8Array(row.bytes),
    }));
  }

  removeUnsentAttachment(attachmentId: Id): void {
    const row = this.#attachmentRow(attachmentId);
    if (row.message_id !== null) {
      throw new AppError('invalid-request', 'Attachments already sent with a message cannot be removed');
    }
    this.db().prepare('DELETE FROM attachments WHERE id = ?').run(attachmentId);
  }

  /** Kinds and names of attachments a new message would carry, checked before anything is written. */
  attachmentsFor(chatId: Id, attachmentIds: Id[], reusableFrom: Id | null): { kind: AttachmentKind; name: string }[] {
    return attachmentIds.map((attachmentId) => {
      const row = this.#attachmentRow(attachmentId);
      const usable = row.message_id === null || (reusableFrom !== null && row.message_id === reusableFrom);
      if (row.chat_id !== chatId || !usable) {
        throw new AppError('invalid-request', 'That attachment belongs to another message or chat');
      }
      return { kind: row.kind, name: row.name };
    });
  }

  /**
   * Unsent attachments move onto the message; ones already on `reusableFrom` (an edit keeping the original's
   * files) are copied, so each version owns its files and deleting one leaves the other intact.
   */
  attach(messageId: Id, attachmentIds: Id[]): void {
    const db = this.db();
    const move = db.prepare('UPDATE attachments SET message_id = ?, position = ? WHERE id = ? AND message_id IS NULL');
    const copy = db.prepare(
      `INSERT INTO attachments (id, chat_id, message_id, position, kind, name, mime_type, size_bytes, extracted_chars,
         page_count, created_at, text, bytes)
       SELECT ?, chat_id, ?, ?, kind, name, mime_type, size_bytes, extracted_chars, page_count, created_at, text, bytes
       FROM attachments WHERE id = ?`,
    );
    attachmentIds.forEach((attachmentId, position) => {
      if (move.run(messageId, position, attachmentId).changes === 0) {
        copy.run(randomUUID(), messageId, position, attachmentId);
      }
    });
  }

  // Projects

  listProjects(): Project[] {
    return (
      this.db()
        .prepare(`SELECT ${PROJECT_COLUMNS} FROM projects ORDER BY name COLLATE NOCASE, created_at`)
        .all() as ProjectRow[]
    ).map(toProject);
  }

  getProject(projectId: Id): Project {
    const row = this.db().prepare(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`).get(projectId) as
      | ProjectRow
      | undefined;
    if (!row) throw new AppError('not-found', 'That project no longer exists');
    return toProject(row);
  }

  createProject(name: string, instructions: string): Project {
    return this.transaction(() => {
      const { count } = this.db().prepare('SELECT count(*) AS count FROM projects').get() as { count: number };
      if (count >= PROJECT_LIMITS.count) {
        throw new AppError('invalid-request', `You can have at most ${PROJECT_LIMITS.count} projects`);
      }
      this.#refuseTakenName(name, null);
      const id = randomUUID();
      const now = this.stamp();
      this.db()
        .prepare('INSERT INTO projects (id, name, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, instructions, now, now);
      return this.getProject(id);
    });
  }

  updateProject(projectId: Id, patch: { name?: string; instructions?: string }): Project {
    return this.transaction(() => {
      const project = this.getProject(projectId);
      if (patch.name !== undefined) this.#refuseTakenName(patch.name, projectId);
      this.db()
        .prepare('UPDATE projects SET name = ?, instructions = ?, updated_at = ? WHERE id = ?')
        .run(patch.name ?? project.name, patch.instructions ?? project.instructions, this.stamp(), projectId);
      return this.getProject(projectId);
    });
  }

  /** Every chat in the project, drafts and archived ones included, and whether each is listed anywhere. */
  projectChats(projectId: Id): { id: Id; listed: boolean }[] {
    return (
      this.db()
        .prepare('SELECT id, active_leaf_id IS NOT NULL AS listed FROM chats WHERE project_id = ?')
        .all(projectId) as { id: Id; listed: number }[]
    ).map((row) => ({ id: row.id, listed: row.listed === 1 }));
  }

  /** Its chats go with it when `deleteChats`, else they are left in no project. */
  deleteProject(projectId: Id, deleteChats: boolean): void {
    this.transaction(() => {
      const db = this.db();
      if (deleteChats) db.prepare('DELETE FROM chats WHERE project_id = ?').run(projectId);
      const result = db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
      if (result.changes === 0) throw new AppError('not-found', 'That project no longer exists');
    });
  }

  /** The project a chat's replies take instructions from; null when it is in none. */
  chatProject(chatId: Id): { name: string; instructions: string } | null {
    const row = this.db()
      .prepare('SELECT p.name, p.instructions FROM chats c JOIN projects p ON p.id = c.project_id WHERE c.id = ?')
      .get(chatId) as { name: string; instructions: string } | undefined;
    return row ?? null;
  }

  #refuseTakenName(name: string, except: Id | null): void {
    const taken = this.db()
      .prepare('SELECT 1 FROM projects WHERE name = ? COLLATE NOCASE AND id IS NOT ?')
      .get(name, except);
    if (taken) throw new AppError('invalid-request', `You already have a project called “${name}”`);
  }

  // Instructions

  instructions(): string {
    const row = this.db().prepare('SELECT value FROM meta WHERE key = ?').get(INSTRUCTIONS_KEY) as
      | { value: string }
      | undefined;
    return row?.value ?? '';
  }

  setInstructions(text: string): string {
    this.db()
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(INSTRUCTIONS_KEY, text);
    return text;
  }

  /** Nearest first: `startId`, its parent, and so on, at most `limit` rows. */
  #ancestors(startId: Id, limit: number): MessageRow[] {
    return this.db()
      .prepare(
        `WITH RECURSIVE up(id, depth) AS (
           SELECT id, 0 FROM messages WHERE id = ?
           UNION ALL
           SELECT m.parent_id, up.depth + 1 FROM up JOIN messages m ON m.id = up.id
           WHERE m.parent_id IS NOT NULL
           LIMIT ?
         )
         SELECT m.id, m.chat_id, m.parent_id, m.role, m.content, m.reasoning, m.status, m.error, m.stats, m.created_at
         FROM up JOIN messages m ON m.id = up.id ORDER BY up.depth`,
      )
      .all(startId, limit) as MessageRow[];
  }

  #toMessage(row: MessageRow): Message {
    const db = this.db();
    const ids = (
      db
        .prepare('SELECT id FROM messages WHERE chat_id = ? AND parent_id IS ? ORDER BY seq')
        .all(row.chat_id, row.parent_id) as { id: string }[]
    ).map((sibling) => sibling.id);
    const attachments = db
      .prepare(`SELECT ${ATTACHMENT_META_COLUMNS} FROM attachments WHERE message_id = ? ORDER BY position`)
      .all(row.id) as AttachmentRow[];
    // The chat title is today's, for the UI; the prompt replays the title as it was when recalled.
    const recall = db
      .prepare(
        `SELECT s.chat_id, ch.title, s.id, r.snippet, r.score FROM recalls r
         JOIN messages m ON m.seq = r.reply_seq JOIN messages s ON s.seq = r.source_seq JOIN chats ch ON ch.id = s.chat_id
         WHERE m.id = ? ORDER BY r.position`,
      )
      .all(row.id) as { chat_id: string; title: string; id: string; snippet: string; score: number }[];
    const memories = db
      .prepare('SELECT * FROM memories WHERE message_id = ? ORDER BY created_at, id')
      .all(row.id) as MemoryRow[];
    return {
      id: row.id,
      chatId: row.chat_id,
      parentId: row.parent_id,
      role: row.role,
      content: row.content,
      reasoning: row.reasoning,
      status: row.status,
      error: row.error,
      createdAt: row.created_at,
      siblings: { ids, index: ids.indexOf(row.id) },
      attachments: attachments.map(toAttachmentMeta),
      stats: row.stats ? (JSON.parse(row.stats) as MessageStats) : null,
      recall: recall.map(
        (source): RecallSource => ({
          chatId: source.chat_id,
          chatTitle: source.title,
          messageId: source.id,
          snippet: source.snippet,
          score: source.score,
        }),
      ),
      savedMemories: memories.map(toMemoryItem),
      webSearches: this.webSearches(row.id),
    };
  }

  // A store other than the vault's never turns it on, so a chat moved into the vault later starts without it.
  #webSearchColumn(webSearch: boolean | undefined): number {
    return this.kind === 'vault' && webSearch === true ? 1 : 0;
  }
}

function toSummary(row: ChatRow): ChatSummary {
  return {
    id: row.id,
    title: row.title,
    titleIsCustom: row.title_is_custom === 1,
    starred: row.starred === 1,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    projectId: row.project_id,
  };
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    chatCount: row.chat_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toChat(row: ChatRow): Chat {
  return {
    ...toSummary(row),
    settings: {
      modelId: row.model_id,
      systemPrompt: row.system_prompt,
      temperature: row.temperature,
      maxTokens: row.max_tokens,
      contextLength: row.context_length,
      recallEnabled: row.recall_enabled === 1,
      thinking: row.thinking === null ? null : row.thinking === 1,
      webSearch: row.web_search === 1,
    },
    activeLeafId: row.active_leaf_id,
  };
}

function toWebSearch(row: WebSearchRow): WebSearch {
  const answered = row.finished_at !== null;
  return {
    id: row.id,
    query: row.query,
    results: row.results ? (JSON.parse(row.results) as WebSearchResult[]) : [],
    error: answered || row.message_status === 'streaming' ? row.error : 'The reply ended before an answer came back.',
    pending: !answered && row.message_status === 'streaming',
  };
}

function thinkingColumn(thinking: boolean | null | undefined): number | null {
  return thinking === undefined || thinking === null ? null : thinking ? 1 : 0;
}

function toAttachmentMeta(row: AttachmentRow): AttachmentMeta {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    extractedChars: row.extracted_chars,
    pageCount: row.page_count,
    durationMs: row.kind === 'audio' ? storedAudioDurationMs(row.size_bytes) : null,
    createdAt: row.created_at,
  };
}

// Keyset cursors: a page starts strictly after the last row of the one before, so rows that move
// between requests are neither repeated nor skipped among the rows that did not.
function encodeCursor(chat: ChatSummary): string {
  return Buffer.from(JSON.stringify([chat.updatedAt, chat.id])).toString('base64url');
}

function decodeCursor(cursor: string): { updatedAt: number; id: string } {
  try {
    const [updatedAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[];
    if (typeof updatedAt === 'number' && typeof id === 'string') return { updatedAt, id };
  } catch {
    // Falls through to the error below.
  }
  throw new AppError('invalid-request', 'Invalid cursor');
}
