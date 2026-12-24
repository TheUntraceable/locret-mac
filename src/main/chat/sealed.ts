import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { EventMap } from '../../shared/contract';
import type { Chat, ChatSettings, Id, SealedChatSummary, SealedInfo } from '../../shared/types';
import { AppError } from '../errors';
import type { ModelRuntime } from '../runtime/types';
import { openMemoryDatabase, openSerializedDatabase, type VaultDatabase } from '../vault/database';
import { type AuthReason, type KeyAgreementProvider, newKeyPair } from '../vault/key-provider';
import { chatKey, openChat, readSealKey, SEALED_FORMAT, sealChat, writeSealKey } from '../vault/seal';
import { describeKeyFile, generateMasterKey, type KeyFile, unwrapMasterKey, wrapMasterKey } from '../vault/wrap';
import { ChatStore } from './store';

export interface SealedOptions {
  vault: { readonly database: VaultDatabase; readonly session: number; readonly provider: KeyAgreementProvider };
  runtime: Pick<ModelRuntime, 'wipeConversationState'>;
  /** Ends the chat's reply in progress, if any, storing what it has written so far. */
  endReply: (chatId: Id) => void;
  /** Stops replies being read aloud and ends the voice helper, which holds the text it was given. */
  endSpeech: () => void;
  emit: (event: 'sealed:changed', payload: EventMap['sealed:changed']) => void;
  /** Handed the seal secret each time Touch ID unwraps or makes it, so recovery shares can cover it. */
  onSecret?: (secret: Buffer) => void;
}

interface Held {
  chatId: Id;
  format: number;
  /** This chat's key, zeroed when it closes. */
  key: Buffer;
  db: VaultDatabase;
  /** total_changes() when last written to vault.db, so a chat that did not change is not rewritten. */
  saved: number;
  /** The newest message when it was opened: anything newer was sent to the model. */
  lastSeq: number;
}

interface SealedRow {
  format: number;
  created_at: number;
  updated_at: number;
  nonce: Buffer;
  ciphertext: Buffer;
}

/**
 * Sealed chats: each one is its own database, serialized, under a key derived from the seal secret and
 * its id, in one row of sealed_chats. The seal secret is wrapped to key pairs of its own on this Mac
 * (a meta row), so neither the master key nor anything in memory while the vault is open reads a sealed
 * chat; every open and every seal unwraps it behind Touch ID, derives the one chat key and zeroes it.
 *
 * At most one is open, in a private in-memory database the same store, message tree and reply code
 * serve, as for incognito; each id resolves to exactly one store. It is written back whole after every
 * change worth keeping, and closed (written, key zeroed, database freed, and the model server wiped if it
 * saw the chat) when another chat or a new one is opened, by hand, at lock and at quit.
 */
export class SealedChats {
  #held: Held | null = null;
  /** The Touch ID check in progress; a lock aborts it. */
  #asking: AbortController | null = null;

  readonly store = new ChatStore(() => {
    if (!this.#held) throw new AppError('not-found', 'That chat no longer exists');
    return this.#held.db;
  }, 'sealed');

  constructor(private readonly options: SealedOptions) {}

  get openChatId(): Id | null {
    return this.#held?.chatId ?? null;
  }

  hasChat(chatId: Id): boolean {
    return this.#held?.chatId === chatId;
  }

  hasMessage(messageId: Id): boolean {
    return this.#held?.db.prepare('SELECT 1 FROM messages WHERE id = ?').get(messageId) !== undefined;
  }

  hasAttachment(attachmentId: Id): boolean {
    return this.#held?.db.prepare('SELECT 1 FROM attachments WHERE id = ?').get(attachmentId) !== undefined;
  }

  /** Stored sealed, or the one open (which is not stored until its first message). */
  isSealed(chatId: Id): boolean {
    return this.hasChat(chatId) || this.#stored(chatId);
  }

  list(): SealedChatSummary[] {
    const rows = this.#db()
      .prepare('SELECT id, created_at, updated_at FROM sealed_chats ORDER BY updated_at DESC, id DESC')
      .all() as { id: Id; created_at: number; updated_at: number }[];
    return rows.map((row) => ({ id: row.id, createdAt: row.created_at, updatedAt: row.updated_at }));
  }

  info(): SealedInfo {
    const file = readSealKey(this.#db());
    const { count } = this.#db().prepare('SELECT count(*) AS count FROM sealed_chats').get() as { count: number };
    return {
      key: file ? describeKeyFile(file, 'seal') : null,
      chatKey: 'HKDF-SHA256 from the seal secret and the chat’s id',
      chatCipher: 'AES-256-GCM, a new nonce on every save',
      count,
    };
  }

  async open(chatId: Id): Promise<Chat> {
    if (this.hasChat(chatId)) return this.store.getChat(chatId);
    this.close();
    const format = this.#row(chatId).format;
    const { key } = await this.#chatKey(chatId, 'open-sealed', format, false);
    let db: VaultDatabase;
    try {
      const row = this.#row(chatId);
      const plain = openChat(key, chatId, row.format, row.nonce, row.ciphertext);
      try {
        db = openSerializedDatabase(plain);
      } finally {
        plain.fill(0);
      }
    } catch (error) {
      key.fill(0);
      throw error;
    }
    const held = this.#hold(chatId, format, key, db);
    // Its draft went when it last closed, and a reply cut off by a crash ends as stopped, as at unlock.
    this.store.recoverInterrupted();
    this.store.pruneDrafts();
    held.saved = changes(db);
    return this.store.getChat(chatId);
  }

  /** A new chat, sealed from the start and held open; it is stored with its first message. */
  async create(settings: ChatSettings, id: Id = randomUUID()): Promise<Chat> {
    this.close();
    const { key, created } = await this.#chatKey(id, 'seal', SEALED_FORMAT, true);
    let db: VaultDatabase;
    try {
      if (created) writeSealKey(this.#db(), created);
      db = openMemoryDatabase();
    } catch (error) {
      key.fill(0);
      throw error;
    }
    this.#hold(id, SEALED_FORMAT, key, db);
    return this.store.createChat(settings, id);
  }

  /**
   * Moves a vault chat into a sealed one, closed. The blob is written and the chat's rows deleted (and
   * with them its chunks, keyword entries, vectors and recall records) in one transaction, so a crash leaves
   * it in exactly one place; then the WAL is truncated so none of the deleted pages stay in it.
   * `beforeDelete` runs inside that transaction, just before the rows go; throwing from it seals nothing. The
   * model server is wiped after, so the caller must see that no reply, of any chat, is being written.
   */
  async seal(chatId: Id, beforeDelete: () => void): Promise<void> {
    this.#vaultChat(chatId);
    const { key, created } = await this.#chatKey(chatId, 'seal', SEALED_FORMAT, true);
    const db = openMemoryDatabase();
    try {
      const vault = this.#db();
      const { created_at, updated_at } = this.#vaultChat(chatId);
      db.transaction(() => {
        copyChat(vault, db, chatId);
        // Unsealed later, it comes back to the vault searching nothing until the owner turns that on again.
        db.prepare('UPDATE chats SET starred = 0, archived = 0, project_id = NULL, web_search = 0 WHERE id = ?').run(
          chatId,
        );
      })();
      const plain = db.serialize();
      let blob: { nonce: Buffer; ciphertext: Buffer };
      try {
        blob = sealChat(key, chatId, plain);
      } finally {
        plain.fill(0);
      }
      vault.transaction(() => {
        if (created) writeSealKey(vault, created);
        vault
          .prepare(
            'INSERT INTO sealed_chats (id, format, created_at, updated_at, nonce, ciphertext) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(chatId, SEALED_FORMAT, created_at, updated_at, blob.nonce, blob.ciphertext);
        beforeDelete();
        vault.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
      })();
      vault.pragma('wal_checkpoint(TRUNCATE)');
      // It was the vault's until now, so either process may still hold its text.
      this.options.endSpeech();
      this.options.runtime.wipeConversationState();
      this.options.emit('sealed:changed', {
        chatId,
        change: 'created',
        chat: { id: chatId, createdAt: created_at, updatedAt: updated_at },
      });
    } finally {
      key.fill(0);
      db.close();
    }
  }

  /** Moves the open chat back into the vault's tables, ids kept, in one transaction. Returns its message ids. */
  unseal(chatId: Id): Id[] {
    const held = this.#held;
    if (!held || held.chatId !== chatId) throw new AppError('invalid-request', 'Open the sealed chat first');
    const vault = this.#db();
    vault.transaction(() => {
      copyChat(held.db, vault, chatId);
      vault.prepare('DELETE FROM sealed_chats WHERE id = ?').run(chatId);
    })();
    const ids = (held.db.prepare('SELECT id FROM messages ORDER BY seq').all() as { id: Id }[]).map((row) => row.id);
    this.#release(false);
    this.options.emit('sealed:changed', { chatId, change: 'deleted', chat: null });
    return ids;
  }

  /** Needs no Touch ID: the blob is removed unread. The caller ends its reply first. */
  delete(chatId: Id): void {
    const open = this.hasChat(chatId);
    if (open) this.#release(true);
    const { changes: removed } = this.#db().prepare('DELETE FROM sealed_chats WHERE id = ?').run(chatId);
    if (removed === 0 && !open) throw new AppError('not-found', 'That chat no longer exists');
    if (removed > 0) this.options.emit('sealed:changed', { chatId, change: 'deleted', chat: null });
  }

  /** Drops the open chat unwritten: for a new one nothing was sent in, moving out of sealed. */
  discard(chatId: Id): void {
    if (this.hasChat(chatId)) this.#release(true);
  }

  /** Writes the open chat to vault.db if it changed since it was last written, once it has a message. */
  save(): void {
    const held = this.#held;
    if (!held) return;
    const now = changes(held.db);
    if (now === held.saved) return;
    const chat = this.store.findChat(held.chatId);
    if (!chat || chat.activeLeafId === null) return;
    const plain = held.db.serialize();
    let blob: { nonce: Buffer; ciphertext: Buffer };
    try {
      blob = sealChat(held.key, held.chatId, plain, held.format);
    } finally {
      plain.fill(0);
    }
    const existed = this.#stored(held.chatId);
    this.#db()
      .prepare(
        `INSERT INTO sealed_chats (id, format, created_at, updated_at, nonce, ciphertext) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET format = excluded.format, updated_at = excluded.updated_at,
           nonce = excluded.nonce, ciphertext = excluded.ciphertext`,
      )
      .run(held.chatId, held.format, chat.createdAt, chat.updatedAt, blob.nonce, blob.ciphertext);
    held.saved = now;
    this.options.emit('sealed:changed', {
      chatId: held.chatId,
      change: existed ? 'updated' : 'created',
      chat: { id: held.chatId, createdAt: chat.createdAt, updatedAt: chat.updatedAt },
    });
  }

  /** Writes and closes the open chat. It closes even if the write fails, which then throws. */
  close(): void {
    const held = this.#held;
    if (!held) return;
    try {
      this.options.endReply(held.chatId);
      this.save();
    } finally {
      this.#release(true);
    }
  }

  /** Registered with vault.onLock after the replies' hook, so the reply in progress is in what is written. */
  onLock(): void {
    this.#asking?.abort();
    this.close();
  }

  /** For an export: the seal secret behind its own Touch ID check, or null when nothing was ever sealed. */
  exportSecret(): Promise<Buffer | null> {
    return this.#secretFor(
      'export-sealed',
      'Nothing was saved: Touch ID is needed to include your sealed chats in the export.',
    );
  }

  /** The same, so new recovery shares cover sealed chats from the start. */
  recoverySecret(): Promise<Buffer | null> {
    return this.#secretFor(
      'recovery-shares',
      'No shares were made: Touch ID is needed so they can open your sealed chats too.',
    );
  }

  async #secretFor(reason: AuthReason, cancelled: string): Promise<Buffer | null> {
    if (!readSealKey(this.#db())) return null;
    try {
      return (await this.#secret(reason, false)).secret;
    } catch (error) {
      if (error instanceof AppError && error.code === 'cancelled') throw new AppError('cancelled', cancelled);
      throw error;
    }
  }

  #hold(chatId: Id, format: number, key: Buffer, db: VaultDatabase): Held {
    // A file removed from it does not linger in the free pages of the next blob.
    db.pragma('secure_delete = ON');
    const held = { chatId, format, key, db, saved: changes(db), lastSeq: newestSeq(db) };
    this.#held = held;
    return held;
  }

  #release(wipe: boolean): void {
    const held = this.#held;
    if (!held) return;
    this.#held = null;
    const replied = newestSeq(held.db) > held.lastSeq;
    held.db.close();
    held.key.fill(0);
    // llama-server keeps the last prompt and reply even after a slot erase (see wipeConversationState).
    if (wipe && replied) this.options.runtime.wipeConversationState();
  }

  async #chatKey(
    chatId: Id,
    reason: AuthReason,
    format: number,
    create: boolean,
  ): Promise<{ key: Buffer; created: KeyFile | null }> {
    const { secret, created } = await this.#secret(reason, create);
    try {
      return { key: chatKey(secret, chatId, format), created };
    } finally {
      secret.fill(0);
    }
  }

  /**
   * The seal secret behind one Touch ID check: unwrapped by this Mac's seal keys, or, the first time, made,
   * wrapped to new ones and proven to unwrap (that is the check). `created` is that new wrap, for the
   * caller to store with what it seals. Throws if the vault locked meanwhile. The caller zeroes the secret.
   */
  async #secret(reason: AuthReason, create: boolean): Promise<{ secret: Buffer; created: KeyFile | null }> {
    if (this.#asking) throw new AppError('busy', 'Touch ID is already being asked for');
    const { vault } = this.options;
    const session = vault.session;
    const asking = new AbortController();
    this.#asking = asking;
    let secret: Buffer | null = null;
    try {
      const existing = readSealKey(vault.database);
      let created: KeyFile | null = null;
      if (existing) {
        secret = await unwrapMasterKey(existing, vault.provider, asking.signal, 'seal', reason);
      } else {
        if (!create) throw new AppError('corrupt', 'This vault has no key for sealed chats');
        secret = generateMasterKey();
        created = wrapMasterKey(secret, vault.provider.kind, await newKeyPair(vault.provider), 'seal');
        const check = await unwrapMasterKey(created, vault.provider, asking.signal, 'seal', reason);
        const same = timingSafeEqual(check, secret);
        check.fill(0);
        if (!same) throw new AppError('internal', 'The new key for sealed chats did not round-trip');
      }
      if (vault.session !== session || asking.signal.aborted) throw new AppError('locked', 'The vault is locked');
      this.options.onSecret?.(secret);
      return { secret, created };
    } catch (error) {
      secret?.fill(0);
      throw error;
    } finally {
      this.#asking = null;
    }
  }

  #db(): VaultDatabase {
    return this.options.vault.database;
  }

  #stored(chatId: Id): boolean {
    return this.#db().prepare('SELECT 1 FROM sealed_chats WHERE id = ?').get(chatId) !== undefined;
  }

  #row(chatId: Id): SealedRow {
    const row = this.#db()
      .prepare('SELECT format, created_at, updated_at, nonce, ciphertext FROM sealed_chats WHERE id = ?')
      .get(chatId) as SealedRow | undefined;
    if (!row) throw new AppError('not-found', 'That chat no longer exists');
    return row;
  }

  #vaultChat(chatId: Id): { created_at: number; updated_at: number } {
    const row = this.#db().prepare('SELECT created_at, updated_at FROM chats WHERE id = ?').get(chatId) as
      | { created_at: number; updated_at: number }
      | undefined;
    if (!row) throw new AppError('not-found', 'That chat no longer exists');
    return row;
  }
}

function changes(db: VaultDatabase): number {
  return (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
}

function newestSeq(db: VaultDatabase): number {
  return (db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages').get() as { seq: number }).seq;
}

/**
 * One chat's rows between two databases at the same schema version: the chat, its messages oldest first
 * (`seq` is the target's to assign, and keeps siblings in order), its attachments and the record of its web
 * searches. Recall records, chunks and vectors stay behind: they are the vault's index. The chat row names
 * its active leaf before that message exists, so foreign keys are checked when the caller's transaction commits.
 */
function copyChat(from: VaultDatabase, to: VaultDatabase, chatId: Id): void {
  to.pragma('defer_foreign_keys = ON');
  copyRows(from, to, 'chats', chatId, 'id', []);
  copyRows(from, to, 'messages', chatId, 'seq', ['seq']);
  copyRows(from, to, 'attachments', chatId, 'created_at, id', []);
  copyRows(from, to, 'web_searches', chatId, 'sent_at, id', []);
}

function copyRows(
  from: VaultDatabase,
  to: VaultDatabase,
  table: 'chats' | 'messages' | 'attachments' | 'web_searches',
  chatId: Id,
  order: string,
  omit: string[],
): void {
  const columns = (to.pragma(`table_info(${table})`) as { name: string }[])
    .map((column) => column.name)
    .filter((name) => !omit.includes(name));
  const list = columns.map((name) => `"${name}"`).join(', ');
  const key = table === 'chats' ? 'id' : 'chat_id';
  const insert = to.prepare(`INSERT INTO ${table} (${list}) VALUES (${columns.map(() => '?').join(', ')})`);
  const rows = from.prepare(`SELECT ${list} FROM ${table} WHERE ${key} = ? ORDER BY ${order}`).raw();
  for (const row of rows.iterate(chatId) as Iterable<unknown[]>) insert.run(...row);
}
