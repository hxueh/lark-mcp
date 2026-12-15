// SQLite storage (built into Node) + helpers for tokens and encryption.
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(path.join(config.dataDir, 'lark-mcp.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  -- Connectors (Claude, ChatGPT...) registered through dynamic client registration.
  CREATE TABLE IF NOT EXISTS clients (
    client_id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
  -- A login in progress: the connector's request, waiting for the user to sign in to Feishu/Lark.
  CREATE TABLE IF NOT EXISTS pending (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, params TEXT NOT NULL,
    brand TEXT, upstream_verifier TEXT, created_at INTEGER NOT NULL);
  -- People who signed in. Their Feishu/Lark tokens are stored encrypted.
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, brand TEXT NOT NULL, open_id TEXT NOT NULL, name TEXT, tenant_key TEXT,
    access_token TEXT NOT NULL, access_expires_at INTEGER NOT NULL,
    refresh_token TEXT, refresh_expires_at INTEGER, scope TEXT, updated_at INTEGER NOT NULL);
  -- Codes and tokens this server issues to connectors (stored as SHA-256 hashes only).
  CREATE TABLE IF NOT EXISTS grants (
    hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL,
    data TEXT, expires_at INTEGER NOT NULL);
`);
// Added later: the user's other ids and emails (JSON list), checked against allowed_users.
if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'ids')) {
  db.exec('ALTER TABLE users ADD COLUMN ids TEXT');
}

export const now = () => Math.floor(Date.now() / 1000);
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s) => createHash('sha256').update(s).digest('base64url');

export function encrypt(plain) {
  if (plain == null) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.encryptionKey, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function decrypt(stored) {
  if (stored == null) return null;
  const buf = Buffer.from(stored, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', config.encryptionKey, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

// Issue a code/token: returns the raw value; only its hash is stored.
export function issueGrant(kind, clientId, userId, ttlSec, data = null) {
  const value = randomToken();
  db.prepare('INSERT INTO grants (hash, kind, client_id, user_id, data, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sha256(value), kind, clientId, userId, data && JSON.stringify(data), now() + ttlSec);
  return value;
}

export function findGrant(kind, value) {
  const row = db.prepare('SELECT * FROM grants WHERE hash = ? AND kind = ?').get(sha256(value), kind);
  if (!row || row.expires_at < now()) return null;
  return { ...row, data: row.data ? JSON.parse(row.data) : null };
}

export function deleteGrant(value) {
  db.prepare('DELETE FROM grants WHERE hash = ?').run(sha256(value));
}

export function cleanupExpired() {
  db.prepare('DELETE FROM grants WHERE expires_at < ?').run(now());
  db.prepare('DELETE FROM pending WHERE created_at < ?').run(now() - 900);
  // Connectors registered over a week ago that no one is signed in with.
  db.prepare('DELETE FROM clients WHERE created_at < ? AND client_id NOT IN (SELECT client_id FROM grants)').run(now() - 7 * 86400);
}
