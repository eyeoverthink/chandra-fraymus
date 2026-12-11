// Phone inbox: what the phone app saves to Chandra. Saving is idempotent on the save id (the phone's UUID, or one derived
// from the token and the content when the phone sends none), because the phone's offline outbox may resend the same
// save. Saved content is data only; nothing here is ever executed.
import crypto from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MIME_OK = [/^image\/[\w.+-]+$/i, /^audio\/[\w.+-]+$/i, /^application\/pdf$/i, /^text\/plain$/i, /^text\/markdown$/i];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = ['received', 'processed', 'failed'];
export const MAX_ATTEMPTS = 3;

db.exec(`
CREATE TABLE IF NOT EXISTS phone_saves (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT, title TEXT, note TEXT, text TEXT,
  file_path TEXT, file_mime TEXT, file_bytes INTEGER,
  source_app TEXT, captured_at TEXT,
  received_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  notes TEXT, fetched_text TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_phone_saves_token ON phone_saves(token_id, received_at);
CREATE INDEX IF NOT EXISTS idx_phone_saves_status ON phone_saves(status, received_at);
`);
// the fetched page's own title (untrusted) is kept apart from the phone's title; only phone.saves_search returns it
if (!db.prepare('PRAGMA table_info(phone_saves)').all().some(c => c.name === 'page_title')) db.exec('ALTER TABLE phone_saves ADD COLUMN page_title TEXT');

function fail(code, message) { const e = new Error(message); e.code = code; return e; }
const invalid = (m) => fail('phone_save_invalid', m);
const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const absent = (v) => v === undefined || v === null;

function validate(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid('item must be an object');
  // the id is optional (derived later from token + content); a present one must be a UUID, never silently replaced
  if (!absent(item.id) && (typeof item.id !== 'string' || !UUID_RE.test(item.id))) throw invalid('id must be a UUID');
  let kind = item.kind;
  const inferred = absent(kind);
  if (inferred) {
    if (!absent(item.file) && !absent(item.url)) throw invalid('kind is needed when both url and file are given');
    kind = !absent(item.file) ? 'file' : !absent(item.url) ? 'link' : 'note';
  }
  if (!['link', 'note', 'file'].includes(kind)) throw invalid('kind must be link, note or file');
  const out = {
    id: absent(item.id) ? null : item.id.toLowerCase(), kind, url: null, title: clip(item.title, 300), note: clip(item.note, 20000),
    text: null, source_app: clip(item.source_app, 200), captured_at: clip(item.captured_at, 64), file: null,
  };
  if (kind === 'link' && inferred && !absent(item.text) && String(item.text).trim()) {
    // a shared page with text and no kind: the text is the phone's note about the link
    out.note = clip(out.note ? `${out.note}\n\n${item.text}` : String(item.text), 20000);
  }
  if (kind === 'link') {
    const url = clip(item.url, 2048);
    let u; try { u = new URL(url); } catch { throw invalid('link needs an http(s) url'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw invalid('link needs an http(s) url');
    out.url = url;
  } else if (kind === 'note') {
    const text = clip(item.text, 20000);
    if (!text || !text.trim()) throw invalid('note needs text');
    out.text = text;
  } else {
    const f = item.file;
    if (!f || typeof f !== 'object') throw invalid('file needs { name, mime, base64 }');
    const mime = String(f.mime || '').toLowerCase().split(';')[0].trim();   // "text/plain; charset=utf-8" is text/plain
    if (mime === 'image/svg+xml' || !MIME_OK.some(re => re.test(mime))) throw invalid('file type not allowed');
    if (typeof f.base64 !== 'string' || !f.base64) throw invalid('file needs base64 data');
    // reject on the encoded size first, so an oversized upload is never decoded
    if (f.base64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4) throw invalid('file is over 10 MB');
    const bytes = Buffer.from(f.base64, 'base64');
    if (bytes.length > MAX_FILE_BYTES) throw invalid('file is over 10 MB');
    if (!bytes.length) throw invalid('file is empty');
    const base = String(f.name || 'file').split(/[\\/]/).pop();
    const name = base.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
    out.file = { name, mime, bytes };
  }
  return out;
}

function hashOf(v) {
  const canon = {
    id: v.id, kind: v.kind, url: v.url, title: v.title, note: v.note, text: v.text,
    source_app: v.source_app, captured_at: v.captured_at,
    file: v.file ? { name: v.file.name, mime: v.file.mime, sha256: sha256(v.file.bytes) } : null,
  };
  return sha256(JSON.stringify(canon));
}

/**
 * The id of a save sent without one: a v8-format UUID from the first 16 bytes of sha256(token id + the content), so a
 * resend of the same content from the same phone is the same save. captured_at and source_app are left out: a queued
 * save resent later must still match.
 */
export function derivePhoneSaveId(tokenId, v) {
  const canon = JSON.stringify([v.kind, v.url, v.title, v.note, v.text, v.file ? sha256(v.file.bytes) : null]);
  const b = crypto.createHash('sha256').update(`${tokenId}\n${canon}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;   // version 8 (custom)
  b[8] = (b[8] & 0x3f) | 0x80;   // RFC 9562 variant
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const receipt = (r, duplicate) => ({ id: r.id, receivedAt: r.received_at, status: r.status, duplicate });

export function savePhoneItem(tokenId, item) {
  if (!tokenId || typeof tokenId !== 'string') throw invalid('token id required');
  const v = validate(item);
  const derived = v.id === null;
  if (derived) v.id = derivePhoneSaveId(tokenId, v);
  const hash = hashOf(v);
  const existing = db.prepare('SELECT * FROM phone_saves WHERE id = ?').get(v.id);
  if (existing) {
    // a derived id already covers the content: the same phone resending it gets the original receipt
    if (existing.token_id === tokenId && (derived || existing.content_hash === hash)) return receipt(existing, true);
    throw fail('phone_save_conflict', 'that id was already saved with different content');
  }
  let filePath = null, fileBytes = null, fileMime = null;
  if (v.file) {
    const dir = resolve(DATA_DIR, 'phone', 'files');
    mkdirSync(dir, { recursive: true });
    filePath = join(dir, `${v.id}-${v.file.name}`);
    writeFileSync(filePath, v.file.bytes, { mode: 0o600 });
    fileBytes = v.file.bytes.length; fileMime = v.file.mime;
  }
  const receivedAt = Date.now();
  db.prepare(`INSERT INTO phone_saves (id, token_id, kind, url, title, note, text, file_path, file_mime, file_bytes,
      source_app, captured_at, received_at, content_hash, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'received')`)
    .run(v.id, tokenId, v.kind, v.url, v.title, v.note, v.text, filePath, fileMime, fileBytes,
      v.source_app, v.captured_at, receivedAt, hash);
  return receipt({ id: v.id, received_at: receivedAt, status: 'received' }, false);
}

export function listPhoneSaves({ tokenId, limit = 20 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  const rows = tokenId
    ? db.prepare('SELECT * FROM phone_saves WHERE token_id = ? ORDER BY received_at DESC, rowid DESC LIMIT ?').all(tokenId, n)
    : db.prepare('SELECT * FROM phone_saves ORDER BY received_at DESC, rowid DESC LIMIT ?').all(n);
  // the phone's own id/kind/url/title, plus how processing went. Never the page title or fetched text, and not the note:
  // it may be model-written after reading the page, so it is returned only by the untrusted phone.saves_search.
  return rows.map(r => ({
    id: r.id, kind: r.kind, url: r.url, title: r.title, status: r.status, notes: r.notes, receivedAt: r.received_at,
  }));
}

export function getPhoneSave(id) {
  return db.prepare('SELECT * FROM phone_saves WHERE id = ?').get(String(id || '').toLowerCase()) || null;
}

export function updatePhoneSave(id, { status, notes, pageTitle, fetchedText } = {}) {
  const row = getPhoneSave(id);
  if (!row) throw invalid('no such save');
  if (status !== undefined && !STATUSES.includes(status)) throw invalid('status must be received, processed or failed');
  const sets = [], args = [];
  if (status !== undefined) {
    sets.push('status = ?'); args.push(status);
    if (status === 'failed') sets.push('attempts = attempts + 1');
  }
  if (notes !== undefined) { sets.push('notes = ?'); args.push(clip(notes, 20000)); }
  if (pageTitle !== undefined) { sets.push('page_title = ?'); args.push(clip(pageTitle, 300)); }
  if (fetchedText !== undefined) { sets.push('fetched_text = ?'); args.push(clip(fetchedText, 200000)); }
  if (sets.length) db.prepare(`UPDATE phone_saves SET ${sets.join(', ')} WHERE id = ?`).run(...args, row.id);
  return getPhoneSave(row.id);
}

export function nextUnprocessed(limit = 5) {
  const n = Math.max(1, Math.min(100, Number(limit) || 5));
  return db.prepare(`SELECT * FROM phone_saves WHERE status = 'received' OR (status = 'failed' AND attempts < ?)
    ORDER BY received_at ASC, rowid ASC LIMIT ?`).all(MAX_ATTEMPTS, n);
}
