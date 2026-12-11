// Local SQLite store. Everything stays in DATA_DIR on your server.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { DATA_DIR } from './config.js';
import { matchExclusion } from './exclusions.js';

fs.mkdirSync(DATA_DIR, { recursive: true });
export const db = new Database(path.join(DATA_DIR, 'messages.db'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS chats (
  id          TEXT PRIMARY KEY,          -- "wa:<jid>" or "dc:<channel id>"
  source      TEXT NOT NULL,             -- whatsapp | discord
  external_id TEXT NOT NULL,
  alt_ids     TEXT,                      -- JSON list (WhatsApp LID / phone forms)
  name        TEXT,
  kind        TEXT,                      -- dm | group | channel | thread
  guild_id    TEXT,
  guild_name  TEXT,
  parent_name TEXT,
  is_excluded INTEGER NOT NULL DEFAULT 0,
  excluded_by TEXT,
  last_ts     INTEGER,
  updated_at  INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id          TEXT PRIMARY KEY,          -- "wa:<jid>:<msg id>" or "dc:<msg id>"
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  source      TEXT NOT NULL,
  ts          INTEGER NOT NULL,          -- unix ms
  sender_id   TEXT,
  sender_name TEXT,
  from_me     INTEGER NOT NULL DEFAULT 0,
  kind        TEXT,                      -- text | image | audio | ...
  text        TEXT,
  reply_to    TEXT,
  edited      INTEGER NOT NULL DEFAULT 0,
  deleted     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_id, ts);
CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts);
CREATE TABLE IF NOT EXISTS contacts (
  source TEXT NOT NULL, id TEXT NOT NULL, name TEXT, notify TEXT,
  PRIMARY KEY (source, id)
);
CREATE TABLE IF NOT EXISTS lid_map (lid TEXT PRIMARY KEY, pn TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text, sender_name, content='messages', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, sender_name) VALUES (new.rowid, new.text, new.sender_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, sender_name) VALUES ('delete', old.rowid, old.text, old.sender_name);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text, sender_name ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, sender_name) VALUES ('delete', old.rowid, old.text, old.sender_name);
  INSERT INTO messages_fts(rowid, text, sender_name) VALUES (new.rowid, new.text, new.sender_name);
END;
`);

const now = () => Date.now();

const getChatStmt = db.prepare('SELECT * FROM chats WHERE id = ?');
const insertChatStmt = db.prepare(`
  INSERT INTO chats (id, source, external_id, alt_ids, name, kind, guild_id, guild_name, parent_name, updated_at)
  VALUES (@id, @source, @external_id, @alt_ids, @name, @kind, @guild_id, @guild_name, @parent_name, @updated_at)
  ON CONFLICT(id) DO UPDATE SET
    alt_ids     = COALESCE(excluded.alt_ids, chats.alt_ids),
    name        = COALESCE(excluded.name, chats.name),
    kind        = COALESCE(excluded.kind, chats.kind),
    guild_id    = COALESCE(excluded.guild_id, chats.guild_id),
    guild_name  = COALESCE(excluded.guild_name, chats.guild_name),
    parent_name = COALESCE(excluded.parent_name, chats.parent_name),
    updated_at  = excluded.updated_at
`);
const setExcludedStmt = db.prepare('UPDATE chats SET is_excluded = ?, excluded_by = ? WHERE id = ?');
const purgeChatStmt = db.prepare('DELETE FROM messages WHERE chat_id = ?');

function rowToMatchable(row) {
  return {
    source: row.source,
    external_id: row.external_id,
    alt_ids: row.alt_ids ? JSON.parse(row.alt_ids) : [],
    name: row.name,
    guild_id: row.guild_id,
    guild_name: row.guild_name
  };
}

/**
 * Creates or updates a chat, re-checks the exclusion rules, and deletes the
 * stored messages of a chat that has just become excluded.
 * @returns {{ id: string, excluded: boolean }}
 */
export const upsertChat = db.transaction(chat => {
  const id = chat.id;
  const prev = getChatStmt.get(id);
  const altIds = chat.alt_ids
    ? JSON.stringify([...new Set([...(prev?.alt_ids ? JSON.parse(prev.alt_ids) : []), ...chat.alt_ids])])
    : null;
  insertChatStmt.run({
    id,
    source: chat.source,
    external_id: chat.external_id,
    alt_ids: altIds,
    name: chat.name ?? null,
    kind: chat.kind ?? null,
    guild_id: chat.guild_id ?? null,
    guild_name: chat.guild_name ?? null,
    parent_name: chat.parent_name ?? null,
    updated_at: now()
  });
  return applyExclusion(getChatStmt.get(id));
});

function applyExclusion(row) {
  const rule = matchExclusion(rowToMatchable(row));
  const excluded = rule ? 1 : 0;
  if (excluded !== row.is_excluded || (rule || null) !== row.excluded_by) setExcludedStmt.run(excluded, rule, row.id);
  if (excluded) purgeChatStmt.run(row.id);
  return { id: row.id, excluded: !!excluded };
}

/** Re-applies the rules to every chat (after config.yaml changes). */
export const reapplyExclusions = db.transaction(() => {
  let excluded = 0;
  for (const row of db.prepare('SELECT * FROM chats').all()) {
    if (applyExclusion(row).excluded) excluded++;
  }
  return excluded;
});

export function isChatExcluded(id) {
  return !!getChatStmt.get(id)?.is_excluded;
}

const upsertMessageStmt = db.prepare(`
  INSERT INTO messages (id, chat_id, source, ts, sender_id, sender_name, from_me, kind, text, reply_to, edited, deleted)
  VALUES (@id, @chat_id, @source, @ts, @sender_id, @sender_name, @from_me, @kind, @text, @reply_to, @edited, 0)
  ON CONFLICT(id) DO UPDATE SET
    text        = COALESCE(excluded.text, messages.text),
    sender_name = COALESCE(excluded.sender_name, messages.sender_name),
    kind        = COALESCE(excluded.kind, messages.kind),
    edited      = MAX(messages.edited, excluded.edited)
`);
const bumpChatTsStmt = db.prepare('UPDATE chats SET last_ts = MAX(COALESCE(last_ts, 0), ?) WHERE id = ?');

/** Stores a message, unless its chat is excluded. Returns true if stored. */
export const insertMessage = db.transaction(msg => {
  const chat = getChatStmt.get(msg.chat_id);
  if (!chat || chat.is_excluded) return false;
  upsertMessageStmt.run({
    sender_id: null, sender_name: null, from_me: 0, kind: 'text', text: null, reply_to: null, edited: 0,
    ...msg,
    from_me: msg.from_me ? 1 : 0,
    edited: msg.edited ? 1 : 0
  });
  bumpChatTsStmt.run(msg.ts, msg.chat_id);
  return true;
});

export function insertMessages(list) {
  let n = 0;
  db.transaction(() => { for (const m of list) if (insertMessage(m)) n++; })();
  return n;
}

export const editMessageText = (id, text) =>
  db.prepare('UPDATE messages SET text = ?, edited = 1 WHERE id = ?').run(text, id).changes;
export const markDeleted = id =>
  db.prepare('UPDATE messages SET deleted = 1 WHERE id = ?').run(id).changes;

export function kvGet(key) {
  return db.prepare('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
}
export function kvSet(key, value) {
  db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
