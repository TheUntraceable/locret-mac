import { writeFileSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { AppError } from '../errors';
import { MASTER_KEY_BYTES } from './wrap';

export type VaultDatabase = Database.Database;

/**
 * Append-only: entry i upgrades user_version i to i + 1 inside a transaction.
 * Never edit or reorder an entry that has shipped.
 */
export const MIGRATIONS: readonly ((db: VaultDatabase) => void)[] = [
  (db) => {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
  },
  // Chats, the message tree and attachments. `seq` is an integer key that VACUUM never renumbers, so
  // later tables (an FTS index with content_rowid, embeddings) can point at messages by it.
  (db) => {
    db.exec(`
      CREATE TABLE chats (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        title_is_custom INTEGER NOT NULL DEFAULT 0 CHECK (title_is_custom IN (0, 1)),
        starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        model_id TEXT,
        system_prompt TEXT,
        temperature REAL,
        max_tokens INTEGER,
        context_length INTEGER,
        recall_enabled INTEGER NOT NULL DEFAULT 1 CHECK (recall_enabled IN (0, 1)),
        active_leaf_id TEXT REFERENCES messages (id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX chats_list ON chats (archived, starred, updated_at DESC, id DESC);
      -- Deleting a message looks up chats pointing at it (ON DELETE SET NULL).
      CREATE INDEX chats_active_leaf ON chats (active_leaf_id);

      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES messages (id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        reasoning TEXT,
        status TEXT NOT NULL CHECK (status IN ('complete', 'streaming', 'stopped', 'error')),
        error TEXT,
        stats TEXT CHECK (stats IS NULL OR json_valid(stats)),
        created_at INTEGER NOT NULL,
        -- When this message last became its chat's active leaf; picks the leaf a branch switch lands on.
        activated_at INTEGER
      ) STRICT;
      CREATE INDEX messages_parent ON messages (parent_id);
      CREATE INDEX messages_chat ON messages (chat_id, parent_id);
      CREATE INDEX messages_streaming ON messages (status) WHERE status = 'streaming';

      -- Unsent while message_id is null. The file's bytes come last so reading the other columns never
      -- walks a large blob's overflow pages.
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
        message_id TEXT REFERENCES messages (id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'text', 'pdf')),
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        extracted_chars INTEGER,
        page_count INTEGER,
        created_at INTEGER NOT NULL,
        text TEXT,
        bytes BLOB NOT NULL
      ) STRICT;
      CREATE INDEX attachments_message ON attachments (message_id, position);
      CREATE INDEX attachments_chat ON attachments (chat_id);
    `);
  },
  // Search, recall and memory. Everything derived from a message hangs off messages.seq with ON DELETE
  // CASCADE, so deleting a chat or message deletes its chunks, vectors, keyword entries and the recall
  // records that quoted it. FTS5 'secure-delete' removes a deleted chunk's terms from the index instead of
  // leaving them behind delete markers until the next merge.
  (db) => {
    db.exec(`
      ALTER TABLE chats ADD COLUMN thinking INTEGER CHECK (thinking IN (0, 1));

      -- Plain text of a finished message, in pieces sized for the embedding model.
      CREATE TABLE chunks (
        id INTEGER PRIMARY KEY,
        message_seq INTEGER NOT NULL REFERENCES messages (seq) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        text TEXT NOT NULL,
        UNIQUE (message_seq, position)
      ) STRICT;

      CREATE VIRTUAL TABLE chunks_fts USING fts5(
        text, content = 'chunks', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
      );
      INSERT INTO chunks_fts (chunks_fts, rank) VALUES ('secure-delete', 1);
      CREATE TRIGGER chunks_fts_insert AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts (rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER chunks_fts_delete AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts (chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;

      -- model names the embedding model and dimensions; a vector from any other model is pending again.
      CREATE TABLE chunk_vectors (
        chunk_id INTEGER PRIMARY KEY REFERENCES chunks (id) ON DELETE CASCADE,
        model TEXT NOT NULL,
        vector BLOB NOT NULL
      ) STRICT;

      -- What a reply was shown from other chats, exactly as rendered, so later prompts replay it unchanged.
      CREATE TABLE recalls (
        reply_seq INTEGER NOT NULL REFERENCES messages (seq) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        source_seq INTEGER NOT NULL REFERENCES messages (seq) ON DELETE CASCADE,
        chat_title TEXT NOT NULL,
        snippet TEXT NOT NULL,
        score REAL NOT NULL,
        PRIMARY KEY (reply_seq, position)
      ) STRICT;
      CREATE INDEX recalls_source ON recalls (source_seq);

      -- A memory outlives the chat it was saved in (the user manages the list in Settings); only the link goes.
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL,
        -- Case- and space-folded text: the same memory is never stored twice.
        text_key TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL CHECK (source IN ('user', 'model')),
        chat_id TEXT REFERENCES chats (id) ON DELETE SET NULL,
        message_id TEXT REFERENCES messages (id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX memories_chat ON memories (chat_id);
      CREATE INDEX memories_message ON memories (message_id);
    `);
  },
  // Projects. Every chat already in the vault starts in none (NULL). Deleting a project leaves its chats
  // in none unless they are deleted first; the index serves a project's list and that SET NULL lookup.
  (db) => {
    db.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX projects_name ON projects (name COLLATE NOCASE);

      ALTER TABLE chats ADD COLUMN project_id TEXT REFERENCES projects (id) ON DELETE SET NULL;
      CREATE INDEX chats_project ON chats (project_id, archived, updated_at DESC, id DESC);
    `);
  },
  // Sealed chats: each is its own database, serialized and sealed under a key that only the seal secret
  // (wrapped to keys of its own on this Mac, in meta) derives; see chat/sealed.ts. Nothing else refers to
  // them. The ciphertext comes last so listing never walks its overflow pages.
  (db) => {
    db.exec(`
      CREATE TABLE sealed_chats (
        id TEXT PRIMARY KEY,
        format INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL
      ) STRICT;
      CREATE INDEX sealed_chats_list ON sealed_chats (updated_at DESC, id DESC);
    `);
  },
  // Audio attachments. A CHECK cannot be altered, so the table is rebuilt with the new kind allowed;
  // nothing refers to attachments, and its own references to chats and messages come along unchanged.
  (db) => {
    db.exec(`
      CREATE TABLE attachments_rebuilt (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
        message_id TEXT REFERENCES messages (id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL CHECK (kind IN ('image', 'text', 'pdf', 'audio')),
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        extracted_chars INTEGER,
        page_count INTEGER,
        created_at INTEGER NOT NULL,
        text TEXT,
        bytes BLOB NOT NULL
      ) STRICT;
      INSERT INTO attachments_rebuilt
        (id, chat_id, message_id, position, kind, name, mime_type, size_bytes, extracted_chars, page_count,
         created_at, text, bytes)
        SELECT id, chat_id, message_id, position, kind, name, mime_type, size_bytes, extracted_chars, page_count,
               created_at, text, bytes
        FROM attachments;
      DROP TABLE attachments;
      ALTER TABLE attachments_rebuilt RENAME TO attachments;
      CREATE INDEX attachments_message ON attachments (message_id, position);
      CREATE INDEX attachments_chat ON attachments (chat_id);
    `);
  },
  // Recordings of the owner's voice, which replies are read aloud in. `audio` is a VOICE_FORMAT WAV.
  (db) => {
    db.exec(`
      CREATE TABLE voice_recordings (
        id TEXT PRIMARY KEY,
        transcript TEXT NOT NULL,
        seconds REAL NOT NULL,
        created_at INTEGER NOT NULL,
        chosen INTEGER NOT NULL DEFAULT 0 CHECK (chosen IN (0, 1)),
        audio BLOB NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX voice_recordings_chosen ON voice_recordings (chosen) WHERE chosen = 1;
    `);
  },
  // Web search, a per-chat switch: every chat already in the vault starts with it off. A search's row is written
  // before its query leaves, so what was sent is on record even if no answer came (finished_at stays NULL). Only
  // titles and URLs of the results are kept, never the pages' text. Keyed by ids, not seq, so sealing and
  // unsealing a chat carries its rows.
  (db) => {
    db.exec(`
      ALTER TABLE chats ADD COLUMN web_search INTEGER NOT NULL DEFAULT 0 CHECK (web_search IN (0, 1));

      CREATE TABLE web_searches (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats (id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
        query TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        finished_at INTEGER,
        results TEXT CHECK (results IS NULL OR json_valid(results)),
        error TEXT
      ) STRICT;
      CREATE INDEX web_searches_message ON web_searches (message_id, sent_at);
      CREATE INDEX web_searches_chat ON web_searches (chat_id);
    `);
  },
];

export const SCHEMA_VERSION = MIGRATIONS.length;

// "raw:bin:" makes SQLite3 Multiple Ciphers use the bytes as the key directly and reject any other
// length; SQLCipher's x'..' form silently falls back to a passphrase when malformed.
const RAW_KEY_PREFIX = Buffer.from('raw:bin:');

function withRawKey<T>(masterKey: Buffer, use: (keyArgument: Buffer) => T): T {
  const keyArgument = Buffer.alloc(RAW_KEY_PREFIX.length + MASTER_KEY_BYTES);
  RAW_KEY_PREFIX.copy(keyArgument);
  masterKey.copy(keyArgument, RAW_KEY_PREFIX.length);
  try {
    return use(keyArgument);
  } finally {
    keyArgument.fill(0);
  }
}

function openKeyed(path: string, masterKey: Buffer, options: { create: boolean }): VaultDatabase {
  if (masterKey.length !== MASTER_KEY_BYTES) throw new AppError('internal', 'Master key has the wrong length');
  const db = new Database(path, { fileMustExist: !options.create });
  try {
    db.pragma("cipher = 'sqlcipher'");
    db.pragma('legacy = 4');
    withRawKey(masterKey, (keyArgument) => db.key(keyArgument));
    try {
      // The first statement that reads a page is where a wrong key or a damaged file shows up.
      db.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch {
      throw new AppError('corrupt', 'The vault database could not be decrypted');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openVaultDatabase(path: string, masterKey: Buffer, options: { create: boolean }): VaultDatabase {
  const db = openKeyed(path, masterKey, options);
  try {
    // WAL pages are encrypted by the same codec (covered by tests); temp tables and sorts stay in
    // memory; deleted rows are overwritten rather than left in free pages.
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('temp_store = MEMORY');
    db.pragma('secure_delete = ON');
    db.pragma('foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * A consistent copy of the encrypted database: VACUUM INTO reads one snapshot, WAL included, in a single
 * read transaction, and SQLite3 Multiple Ciphers writes it with the source's cipher and key (tested).
 * The connection is synchronous, so no write on it can land mid-copy; another connection's uncommitted
 * transaction is simply not in the snapshot.
 */
export function snapshotDatabase(db: VaultDatabase, path: string): void {
  // VACUUM INTO accepts an empty file; creating it first keeps it owner-only.
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  db.prepare('VACUUM INTO ?').run(path);
}

/**
 * Re-encrypts the database at `path` from `oldKey` to `newKey`: sqlite3_rekey rewrites every page, free
 * ones included, under the new key in one transaction (tested). Pages are only ever written encrypted.
 */
export function rekeyDatabase(path: string, oldKey: Buffer, newKey: Buffer): void {
  const db = openKeyed(path, oldKey, { create: false });
  try {
    // The rollback journal would hold every page as it was; in memory it never reaches the disk, and a
    // crash mid-rekey only loses this copy, which is a disposable snapshot.
    db.pragma('journal_mode = MEMORY');
    withRawKey(newKey, (keyArgument) => db.rekey(keyArgument));
  } finally {
    db.close();
  }
  const opensWithOldKey = (() => {
    try {
      openKeyed(path, oldKey, { create: false }).close();
      return true;
    } catch {
      return false;
    }
  })();
  if (opensWithOldKey) throw new AppError('internal', 'The re-encrypted database still opens with the old key');
}

/**
 * A private database with the vault's schema that only ever exists in this process's memory: no file,
 * journal in memory, temp store in memory (this build's default too, TEMP_STORE=2). Closing it frees it.
 */
export function openMemoryDatabase(): VaultDatabase {
  return inMemory(new Database(':memory:'));
}

/**
 * The same, starting from bytes `serialize()` produced, migrated forward as any open is. SQLite takes its
 * own copy of the bytes, so the caller may wipe them once this returns.
 */
export function openSerializedDatabase(bytes: Buffer): VaultDatabase {
  return inMemory(new Database(bytes));
}

function inMemory(db: VaultDatabase): VaultDatabase {
  try {
    db.pragma('temp_store = MEMORY');
    db.pragma('foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: VaultDatabase): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    throw new AppError('corrupt', 'This vault was written by a newer version of Locret');
  }
  MIGRATIONS.slice(current).forEach((step, index) => {
    db.transaction(() => {
      step(db);
      db.pragma(`user_version = ${current + index + 1}`);
    })();
  });
}
