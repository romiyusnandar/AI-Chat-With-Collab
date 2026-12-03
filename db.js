// db.js — SQLite data layer for direct AI chat & runtime settings
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'app.db');

function openDatabase(filePath) {
  try {
    const BetterSqlite3 = require('better-sqlite3');
    return new BetterSqlite3(filePath);
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(filePath);
    raw.pragma = (str) => raw.exec(`PRAGMA ${str}`);
    raw.transaction = (fn) => (...args) => {
      raw.exec('BEGIN');
      try {
        const res = fn(...args);
        raw.exec('COMMIT');
        return res;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    };
    return raw;
  }
}

const db = openDatabase(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Migrate legacy character-based `chats` table if present
function migrateIfNeeded() {
  const chatsTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chats'").get();
  if (chatsTable) {
    const cols = db.prepare('PRAGMA table_info(chats)').all().map(c => c.name);
    if (cols.includes('character_id')) {
      db.pragma('foreign_keys = OFF');
      db.exec(`
        BEGIN TRANSACTION;
        CREATE TABLE chats_new (
          id            TEXT PRIMARY KEY,
          title         TEXT,
          system_prompt TEXT DEFAULT '',
          created_at    TEXT NOT NULL,
          updated_at    TEXT NOT NULL
        );
        INSERT INTO chats_new (id, title, system_prompt, created_at, updated_at)
        SELECT id, title, '', created_at, updated_at FROM chats;

        CREATE TABLE messages_new (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id        TEXT NOT NULL REFERENCES chats_new(id) ON DELETE CASCADE,
          role           TEXT NOT NULL,
          content        TEXT NOT NULL,
          reasoning      TEXT DEFAULT '',
          tokens_per_sec REAL DEFAULT NULL,
          created_at     TEXT NOT NULL
        );
        INSERT INTO messages_new (id, chat_id, role, content, created_at)
        SELECT id, chat_id, role, content, created_at FROM messages;

        DROP TABLE IF EXISTS messages;
        DROP TABLE IF EXISTS chats;
        ALTER TABLE chats_new RENAME TO chats;
        ALTER TABLE messages_new RENAME TO messages;
        COMMIT;
      `);
      db.pragma('foreign_keys = ON');
    } else if (!cols.includes('system_prompt')) {
      db.exec("ALTER TABLE chats ADD COLUMN system_prompt TEXT DEFAULT ''");
    }
  }

  const msgsTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages'").get();
  if (msgsTable) {
    const mcols = db.prepare('PRAGMA table_info(messages)').all().map(c => c.name);
    if (!mcols.includes('reasoning')) {
      db.exec("ALTER TABLE messages ADD COLUMN reasoning TEXT DEFAULT ''");
    }
    if (!mcols.includes('tokens_per_sec')) {
      db.exec('ALTER TABLE messages ADD COLUMN tokens_per_sec REAL DEFAULT NULL');
    }
    if (!mcols.includes('tool_calls')) {
      db.exec("ALTER TABLE messages ADD COLUMN tool_calls TEXT DEFAULT ''");
    }
  }
}

migrateIfNeeded();

db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    id            TEXT PRIMARY KEY,
    title         TEXT,
    system_prompt TEXT DEFAULT '',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chats_updated ON chats(updated_at DESC);

  CREATE TABLE IF NOT EXISTS messages (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id        TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role           TEXT NOT NULL,
    content        TEXT NOT NULL,
    reasoning      TEXT DEFAULT '',
    tool_calls     TEXT DEFAULT '',
    tokens_per_sec REAL DEFAULT NULL,
    created_at     TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id);

  CREATE TABLE IF NOT EXISTS settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

const now = () => new Date().toISOString();

const Chats = {
  list(query = '') {
    const q = (query || '').trim();
    if (q) {
      return db.prepare(`
        SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS message_count
        FROM chats c
        WHERE c.title LIKE ?
        ORDER BY c.updated_at DESC
      `).all(`%${q}%`);
    }
    return db.prepare(`
      SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.id) AS message_count
      FROM chats c
      ORDER BY c.updated_at DESC
    `).all();
  },
  get: (id) => db.prepare('SELECT * FROM chats WHERE id = ?').get(id),
  create({ id, title = 'Obrolan baru', system_prompt = '' }) {
    const ts = now();
    db.prepare(`
      INSERT INTO chats (id, title, system_prompt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, title, system_prompt, ts, ts);
    return this.get(id);
  },
  update(id, fields = {}) {
    const existing = this.get(id);
    if (!existing) return null;
    const title = fields.title !== undefined ? String(fields.title).trim() : existing.title;
    const system_prompt = fields.system_prompt !== undefined ? String(fields.system_prompt) : existing.system_prompt;
    db.prepare('UPDATE chats SET title = ?, system_prompt = ?, updated_at = ? WHERE id = ?')
      .run(title || 'Obrolan baru', system_prompt, now(), id);
    return this.get(id);
  },
  setTitle: (id, title) => db.prepare('UPDATE chats SET title = ?, updated_at = ? WHERE id = ?').run(title, now(), id),
  touch: (id) => db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), id),
  remove: (id) => db.prepare('DELETE FROM chats WHERE id = ?').run(id),
};

const Messages = {
  listByChat: (chatId) => db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id ASC').all(chatId),
  get: (id) => db.prepare('SELECT * FROM messages WHERE id = ?').get(id),
  add(chatId, role, content, { reasoning = '', toolCalls = '', tokensPerSec = null } = {}) {
    const serializedTools = Array.isArray(toolCalls)
      ? (toolCalls.length ? JSON.stringify(toolCalls) : '')
      : (toolCalls || '');
    const info = db.prepare(`
      INSERT INTO messages (chat_id, role, content, reasoning, tool_calls, tokens_per_sec, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(chatId, role, content, reasoning || '', serializedTools, tokensPerSec, now());
    Chats.touch(chatId);
    return Number(info.lastInsertRowid);
  },
  updateContent(id, content) {
    db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, id);
    return this.get(id);
  },
  remove: (id) => db.prepare('DELETE FROM messages WHERE id = ?').run(id),
  removeFrom(chatId, messageIdInclusive) {
    db.prepare('DELETE FROM messages WHERE chat_id = ? AND id >= ?').run(chatId, messageIdInclusive);
    Chats.touch(chatId);
  },
  removeAfter(chatId, messageIdExclusive) {
    db.prepare('DELETE FROM messages WHERE chat_id = ? AND id > ?').run(chatId, messageIdExclusive);
    Chats.touch(chatId);
  },
  lastByChat(chatId) {
    return db.prepare('SELECT * FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId);
  },
};

const Settings = {
  getAll() {
    const rows = db.prepare('SELECT key, value FROM settings').all();
    const out = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  },
  setMany(obj) {
    const ts = now();
    const stmt = db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    const tx = db.transaction((entries) => {
      for (const [k, v] of entries) {
        if (v === undefined || v === null) continue;
        stmt.run(k, String(v), ts);
      }
    });
    tx(Object.entries(obj || {}));
    return this.getAll();
  },
};

module.exports = { db, Chats, Messages, Settings, now };
