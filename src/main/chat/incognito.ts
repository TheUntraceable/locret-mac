import type { Chat, ChatSettings, Id } from '../../shared/types';
import { AppError } from '../errors';
import { openMemoryDatabase, type VaultDatabase } from '../vault/database';
import { ChatStore } from './store';

/**
 * The incognito chat, when there is one: at most one at a time, in a private in-memory database with the
 * vault's schema, so the same store, message tree and reply code serve it while nothing of it can reach
 * vault.db, its WAL or any other file. Leaving it, locking and quitting close that database, freeing it.
 *
 * Every request names a chat, message or attachment id, and each id resolves to exactly one store: the
 * incognito one if it holds the id, else the vault's. A store only ever links rows inside itself (an
 * attachment of the other store is simply not found), so nothing can be carried from one to the other.
 */
export class IncognitoChats {
  #db: VaultDatabase | null = null;

  readonly store = new ChatStore(() => {
    if (!this.#db) throw new AppError('not-found', 'That chat no longer exists');
    return this.#db;
  }, 'incognito');

  /** Whether an incognito chat is held, and with it a database in memory. */
  get held(): boolean {
    return this.#db !== null;
  }

  get chatId(): Id | null {
    const row = this.#db?.prepare('SELECT id FROM chats').get() as { id: Id } | undefined;
    return row?.id ?? null;
  }

  /** Replaces any incognito chat already held; the caller ends that chat's reply first. */
  create(settings: ChatSettings, id?: Id): Chat {
    this.discard();
    this.#db = openMemoryDatabase();
    return this.store.createChat(settings, id);
  }

  discard(): void {
    this.#db?.close();
    this.#db = null;
  }

  hasChat(chatId: Id): boolean {
    return this.#has('chats', chatId);
  }

  hasMessage(messageId: Id): boolean {
    return this.#has('messages', messageId);
  }

  hasAttachment(attachmentId: Id): boolean {
    return this.#has('attachments', attachmentId);
  }

  #has(table: 'chats' | 'messages' | 'attachments', id: Id): boolean {
    return this.#db?.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) !== undefined;
  }
}
