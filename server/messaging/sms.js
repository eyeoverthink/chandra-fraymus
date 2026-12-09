/**
 * Text messages (round-6 audit 2026-12-08: Solace's manifest named `sms.send`, but no such tool was registered).
 *
 * A pluggable provider sends; today a Twilio-style adapter (POST {base}/2010-04-01/Accounts/{sid}/Messages.json,
 * form-encoded To / From / Body, HTTP basic auth). Credentials come from the environment (TWILIO_ACCOUNT_SID,
 * TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER; TWILIO_API_BASE for a test double) or from data/keys/sms-twilio.json
 * ({ accountSid, from, authToken: <sealSecret output> }, written with key-store.js). With no credentials nothing is sent:
 * the message is queued in `sms_outbox` and the call reports `sent: false, queued: true`; flush() sends the queue once
 * credentials exist (each queued message was already approved by a person).
 *
 * The tool `sms.send` is risk 'approval' (every text waits for a staff member's yes; on a private run the approval card
 * shows the real number and words, and only that execution is unsealed — fleet/runtime.js), and the sender refuses a
 * call without that yes. Each sent / queued / failed message gets a signed SVA-ER/1 receipt holding hashes of the number
 * and the text (keyed HMACs, r9 M-2), never the text. The outbox keeps the number and text only until the message is sent, and sealed
 * (AES-256-GCM under a key-store data key, r8 M-4) while it does; the masked number (last 4 digits) is kept for display.
 */
import { createHmac, hkdfSync, randomUUID, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { mintSvaEr1 } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, verifyReceipt } from '../fleet/receipts.js';

// Gauntlet r9 M-2 (2026-12-08): to_sha / body_sha were a plain SHA-256 of the number and the words, stored next to the
// masked number (country code + last 4 digits) and copied into receipts meant to be shared. A US number fell to a
// brute force of 10^6 candidates in 0.7 s. They are now HMAC-SHA256 under a hash key derived (HKDF) from the outbox data
// key, which lives only in the key store (DPAPI-wrapped). Stored as 'h1:<hex>'; receipts carry toHmac256 / bodyHmac256.
// Without the key nothing can be brute-forced; with it, the same number still gives the same value (lookups work).
export const HMAC_PREFIX = 'h1:';
export const HASH_UNAVAILABLE = 'none';
/** The hash key (32 bytes) for a given outbox data key. */
export const smsHashKey = outboxKey => Buffer.from(hkdfSync('sha256', outboxKey, Buffer.alloc(0), Buffer.from('chandra sms receipt hmac v1'), 32));
/** 'h1:' + HMAC-SHA256(hashKey, value), or HASH_UNAVAILABLE with no key. */
export function smsHmac(hashKey, value) {
  if (!hashKey) return HASH_UNAVAILABLE;
  return HMAC_PREFIX + createHmac('sha256', hashKey).update(String(value)).digest('hex');
}
export const SMS_MAX = 1600;
/** A queued text older than this is expired: its number and words are cleared and it is never sent (review I3). */
export const QUEUE_TTL_MS = 24 * 3600_000;

/** A phone number in E.164 (+15551234567), or null. A 10-digit number is read as US/Canada (+1). */
export function normalizePhone(raw) {
  const s = String(raw || '').trim();
  if (!s || /[^\d\s().+\-]/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (s.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}
const mask = e164 => (e164 ? `${e164.slice(0, 2)}•••${e164.slice(-4)}` : null);

// Gauntlet r8 M-4 (2026-12-08): a queued text's number and words sat in sms_outbox in plain text for up to 24 hours.
// They are now sealed at rest with AES-256-GCM under a per-install data key; the data key itself lives in
// data/keys/sms-outbox-key.json wrapped by the key store (sealSecret: DPAPI on Windows, refused if DPAPI fails unless
// CHANDRA_ALLOW_PLAIN_KEYS=1). The row id and column name are the AAD, so a sealed value cannot be moved to another row.
// Only the sender unseals, at send time. The table keeps hashes and the masked number (last 4 digits) for display.
const SEALED = 'enc1:';
const OUTBOX_KEY_FILE = 'sms-outbox-key.json';
let outboxKeyCache = null;
/** The outbox data key (32 bytes): unsealed once per process from the key store, made on first use. Throws if unavailable. */
export async function loadOutboxKey({ keysDir = null } = {}) {
  if (outboxKeyCache && !keysDir) return outboxKeyCache;
  const ks = await import('../key-store.js');
  const dir = keysDir || ks.KEYS_DIR;
  const file = join(dir, OUTBOX_KEY_FILE);
  let key;
  if (existsSync(file)) key = Buffer.from(ks.unsealSecret(JSON.parse(readFileSync(file, 'utf8')).key));   // { v, purpose, key: sealSecret(...) }
  else {
    key = randomBytes(32);
    const sealed = JSON.stringify({ v: 1, purpose: 'sms outbox at rest', key: ks.sealSecret(key) });
    if (keysDir) { mkdirSync(keysDir, { recursive: true }); writeFileSync(file, sealed, { mode: 0o600, flag: 'wx' }); }
    else ks.writeSecretFile(OUTBOX_KEY_FILE, sealed);
  }
  if (key.length !== 32) throw new Error('the SMS outbox key is not 32 bytes');
  if (!keysDir) outboxKeyCache = key;
  return key;
}
export function sealField(key, id, field, value) {
  if (value == null) return null;
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`sms_outbox:${id}:${field}`));
  const ct = Buffer.concat([c.update(String(value), 'utf8'), c.final()]);
  return SEALED + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function openField(key, id, field, stored) {
  if (stored == null) return null;
  const s = String(stored);
  if (!s.startsWith(SEALED)) throw new Error('outbox field is not sealed');
  const b = Buffer.from(s.slice(SEALED.length), 'base64');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(Buffer.from(`sms_outbox:${id}:${field}`));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

/** Twilio credentials from the environment; null when they are not all set. */
export function smsCredentials({ env = process.env } = {}) {
  const sid = env.TWILIO_ACCOUNT_SID, token = env.TWILIO_AUTH_TOKEN, from = env.TWILIO_FROM_NUMBER;
  return sid && token && from ? { accountSid: sid, authToken: token, from, baseUrl: env.TWILIO_API_BASE || null, source: 'env' } : null;
}
/** Credentials from the environment, else data/keys/sms-twilio.json ({ accountSid, from, authToken: sealSecret(...) }). */
export async function loadSmsCredentials({ env = process.env, keysDir = null } = {}) {
  const fromEnv = smsCredentials({ env });
  if (fromEnv) return fromEnv;
  try {
    const dir = keysDir || (await import('../secret-paths.js')).KEYS_DIR;
    const file = dir ? join(dir, 'sms-twilio.json') : null;
    if (!file || !existsSync(file)) return null;
    const k = JSON.parse(readFileSync(file, 'utf8'));
    const token = typeof k.authToken === 'string' ? k.authToken : (await import('../key-store.js')).unsealSecret(k.authToken).toString('utf8');
    return k.accountSid && token && k.from ? { accountSid: k.accountSid, authToken: token, from: k.from, baseUrl: k.baseUrl || null, source: 'key-store' } : null;
  } catch (e) { console.error('[sms] key store:', e.message); return null; }
}

/** Twilio-style adapter. `fetchImpl` for tests; `baseUrl` points it at a test double. */
export function twilioProvider({ accountSid, authToken, from, baseUrl = null, fetchImpl = null, timeoutMs = 15_000 }) {
  const base = String(baseUrl || 'https://api.twilio.com').replace(/\/+$/, '');
  return {
    name: 'twilio', from,
    async send({ to, body }) {
      const url = `${base}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
      const res = await (fetchImpl || fetch)(url, {
        method: 'POST', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: to, From: from, Body: body }).toString(),
      });
      let j = {}; try { j = await res.json(); } catch { j = {}; }
      if (!res.ok) throw Object.assign(new Error(`provider refused (${res.status}${j.message ? `: ${String(j.message).slice(0, 160)}` : ''})`), { status: res.status });
      return { providerRef: j.sid || null, status: j.status || 'queued' };
    },
  };
}

export function createSmsSender({ db, provider = undefined, credentials = undefined, clock = () => Date.now(), sign = true, fetchImpl = null, outboxKey = undefined, keysDir = null } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS sms_outbox (id TEXT PRIMARY KEY, to_number TEXT, to_masked TEXT, to_sha TEXT NOT NULL, body TEXT, body_sha TEXT NOT NULL,
    status TEXT NOT NULL, provider TEXT, provider_ref TEXT, error TEXT, run_id TEXT, approved_by TEXT, created_at INTEGER NOT NULL, sent_at INTEGER, receipt TEXT, deliverable TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_sms_outbox_status ON sms_outbox(status, created_at)');

  // r8 M-4: the data key (given for tests, else the key store). null when it cannot be had: then nothing is queued.
  let keyPromise = null, migrated = false;
  async function key() {
    if (outboxKey === undefined) keyPromise ??= loadOutboxKey({ keysDir }).catch(e => { console.error('[sms] outbox key:', e.message); keyPromise = null; return null; });
    const k = outboxKey !== undefined ? outboxKey : await keyPromise;   // a given key (tests) runs the migrations too
    // rows queued before r8 held the number and words in plain text: seal them once the key is available
    if (k && !migrated) {
      migrated = true;
      // r9 M-2: rows written before r9 carry a plain SHA-256 of the number and words. Where the number / words are still
      // here (queued rows) the hash is recomputed as an HMAC; otherwise (sent, failed, expired) it is dropped, because a
      // plain hash next to the masked number is exactly the side channel. Receipts already signed are left as they were.
      const hk = smsHashKey(k);
      const keyed = v => v == null || String(v).startsWith(HMAC_PREFIX) || v === HASH_UNAVAILABLE || v === 'dropped';
      const plainOf = (r, f) => { const v = r[f]; if (v == null) return null; if (!String(v).startsWith(SEALED)) return String(v); try { return openField(k, r.id, f, v); } catch { return null; } };
      const upH = db.prepare('UPDATE sms_outbox SET to_sha = ?, body_sha = ? WHERE id = ?');
      for (const r of db.prepare('SELECT id, to_number, body, to_sha, body_sha FROM sms_outbox').all()) {
        if (keyed(r.to_sha) && keyed(r.body_sha)) continue;
        const redo = (cur, f) => { if (keyed(cur)) return cur; const p = plainOf(r, f); return p == null ? 'dropped' : smsHmac(hk, p); };
        upH.run(redo(r.to_sha, 'to_number'), redo(r.body_sha, 'body'), r.id);
      }
      const legacy = db.prepare(`SELECT id, to_number, body FROM sms_outbox WHERE (to_number IS NOT NULL AND to_number NOT LIKE '${SEALED}%') OR (body IS NOT NULL AND body NOT LIKE '${SEALED}%')`).all();
      const up = db.prepare('UPDATE sms_outbox SET to_number = ?, body = ? WHERE id = ?');
      for (const r of legacy) {
        const to = r.to_number == null || String(r.to_number).startsWith(SEALED) ? r.to_number : sealField(k, r.id, 'to_number', r.to_number);
        const body = r.body == null || String(r.body).startsWith(SEALED) ? r.body : sealField(k, r.id, 'body', r.body);
        up.run(to, body, r.id);
      }
    }
    return k;
  }
  /** A stored row with its number and words unsealed (in memory only, for the provider). */
  async function opened(r) {
    const k = await key();
    if (!k) throw new Error('the SMS outbox key is unavailable, so the queued text cannot be read');
    return { ...r, to_number: openField(k, r.id, 'to_number', r.to_number), body: openField(k, r.id, 'body', r.body) };
  }

  // the provider: given, else built from credentials (given, or env / key store at send time)
  async function currentProvider() {
    if (provider !== undefined) return provider;
    const c = credentials !== undefined ? credentials : await loadSmsCredentials();
    return c ? twilioProvider({ ...c, fetchImpl }) : null;
  }

  function mint(id, kind, row) {
    if (!sign) return { receipt: null, deliverable: null };
    try {
      const iso = new Date(clock()).toISOString();
      const rSan = { smsId: id, kind, toHmac256: row.to_sha, bodyHmac256: row.body_sha, provider: row.provider || null, providerRef: row.provider_ref || null, approvedBy: row.approved_by || null, runId: row.run_id || null };
      const r = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `sms_${id}_${kind}`, rSan, events: [
        ...(row.approved_by ? [{ kind: 'approval.decided', ts: iso, actor: row.approved_by, data: { decision: 'approved' } }] : []),
        { kind: `sms.${kind}`, ts: iso, actor: 'sms-sender', data: { toHmac256: row.to_sha, provider: row.provider || null } }], keypair: signingKey() });
      return { receipt: JSON.stringify(r.receipt), deliverable: r.deliverable };
    } catch (e) { console.error('[sms] receipt:', e.message); return { receipt: null, deliverable: null }; }
  }
  const get = id => db.prepare('SELECT * FROM sms_outbox WHERE id = ?').get(id);
  /** Expire queued texts older than QUEUE_TTL_MS: status 'expired', number and words cleared. Returns how many. */
  function expire() {
    return db.prepare("UPDATE sms_outbox SET status = 'expired', to_number = NULL, body = NULL, error = 'expired: not sent within 24 hours of approval' WHERE status = 'queued' AND created_at < ?")
      .run(clock() - QUEUE_TTL_MS).changes;
  }
  const view = r => r && ({ id: r.id, to: r.to_masked, status: r.status, provider: r.provider, providerRef: r.provider_ref, error: r.error, createdAt: r.created_at, sentAt: r.sent_at, signed: !!r.receipt });

  async function deliver(row, p) {
    try {
      const out = await p.send({ to: row.to_number, body: row.body });
      const done = { ...row, status: 'sent', provider: p.name, provider_ref: out.providerRef };
      const rc = mint(row.id, 'sent', done);
      // sent: the number and the words leave the outbox (the hashes and the receipt stay)
      db.prepare("UPDATE sms_outbox SET status = 'sent', provider = ?, provider_ref = ?, error = NULL, sent_at = ?, to_number = NULL, body = NULL, receipt = ?, deliverable = ? WHERE id = ?")
        .run(p.name, out.providerRef, clock(), rc.receipt, rc.deliverable, row.id);
      return { sent: true, queued: false, id: row.id, to: row.to_masked, provider: p.name, providerRef: out.providerRef };
    } catch (e) {
      const msg = String(e.message || e).slice(0, 300);
      const rc = mint(row.id, 'failed', { ...row, provider: p.name });
      db.prepare("UPDATE sms_outbox SET status = 'failed', provider = ?, error = ?, to_number = NULL, body = NULL, receipt = ?, deliverable = ? WHERE id = ?").run(p.name, msg, rc.receipt, rc.deliverable, row.id);
      return { sent: false, queued: false, failed: true, id: row.id, to: row.to_masked, error: `the text was not sent: ${msg}` };
    }
  }

  /** Send (or queue) one text. Needs approvedBy 'human'. Never throws. */
  async function send({ to, body, runId = null, approvedBy = null } = {}) {
    expire();
    if (approvedBy !== 'human') return { sent: false, needsApproval: true, error: 'a text is sent only after a staff member approves it; nothing was sent' };
    const e164 = normalizePhone(to);
    if (!e164) return { sent: false, error: 'that is not a phone number this can text (use +<country code><number>, or a 10-digit US number)' };
    const text = String(body || '').trim();
    if (!text) return { sent: false, error: 'the message is empty' };
    if (text.length > SMS_MAX) return { sent: false, error: `the message is longer than ${SMS_MAX} characters` };
    if (/⟦[A-Z_]+_\d+⟧/.test(text) || /⟦/.test(String(to))) return { sent: false, error: 'the message still holds a sealed placeholder; nothing was sent' };
    const id = 'sms-' + randomUUID().slice(0, 12);
    const [k, p] = await Promise.all([key(), currentProvider()]);
    const hk = k ? smsHashKey(k) : null;   // r9 M-2: keyed hashes only; with no key, no hash at all
    const row = { id, to_number: e164, to_masked: mask(e164), to_sha: smsHmac(hk, e164), body: text, body_sha: smsHmac(hk, text), status: 'queued', provider: null, provider_ref: null, run_id: runId, approved_by: 'human' };
    // r8 M-4: stored sealed; with no key the words are never stored, so a text with no provider cannot be queued
    if (!k && !p) return { sent: false, error: 'the SMS outbox key store is unavailable and no SMS provider is configured, so the text could not be queued safely; nothing was sent or stored' };
    db.prepare(`INSERT INTO sms_outbox (id, to_number, to_masked, to_sha, body, body_sha, status, run_id, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 'human', ?)`)
      .run(id, k ? sealField(k, id, 'to_number', e164) : null, row.to_masked, row.to_sha, k ? sealField(k, id, 'body', text) : null, row.body_sha, runId, clock());
    if (!p) {
      const rc = mint(id, 'queued', row);
      db.prepare('UPDATE sms_outbox SET receipt = ?, deliverable = ? WHERE id = ?').run(rc.receipt, rc.deliverable, id);
      return { sent: false, queued: true, id, to: row.to_masked, reason: 'no SMS provider credentials are configured, so the text was queued and NOT sent; it goes out if credentials are added and the outbox is flushed (with a person\'s approval) within 24 hours, otherwise it expires and its number and words are deleted' };
    }
    return deliver(row, p);
  }

  /** Send every queued text younger than 24 hours (each was approved when it was queued; older ones are expired, never
   *  sent: a person approves the text again). Needs approvedBy 'human' (the flush itself is a send). */
  async function flush({ limit = 50, approvedBy = null } = {}) {
    if (approvedBy !== 'human') return { sent: 0, needsApproval: true, error: 'flushing the outbox sends texts; a staff member approves it first' };
    const expired = expire();
    const p = await currentProvider();
    if (!p) return { sent: 0, expired, queued: db.prepare("SELECT COUNT(*) AS n FROM sms_outbox WHERE status = 'queued'").get().n, reason: 'no SMS provider credentials' };
    await key();   // seals any pre-r8 plain-text rows before they are read

    const rows = db.prepare("SELECT * FROM sms_outbox WHERE status = 'queued' AND created_at >= ? ORDER BY created_at LIMIT ?").all(clock() - QUEUE_TTL_MS, limit);
    let sent = 0;
    for (const r of rows) {
      let open;
      try { open = await opened(r); } catch (e) {
        // a sealed text that cannot be unsealed is never sent; its sealed fields are cleared and the failure recorded
        const msg = `the queued text could not be unsealed: ${String(e.message || e).slice(0, 200)}`;
        const rc = mint(r.id, 'failed', { ...r, provider: p.name });
        db.prepare("UPDATE sms_outbox SET status = 'failed', provider = ?, error = ?, to_number = NULL, body = NULL, receipt = ?, deliverable = ? WHERE id = ?").run(p.name, msg, rc.receipt, rc.deliverable, r.id);
        continue;
      }
      if ((await deliver(open, p)).sent) sent++;
    }
    return { sent, failed: rows.length - sent, expired };
  }
  const list = ({ limit = 50 } = {}) => (expire(), 0) || db.prepare('SELECT * FROM sms_outbox ORDER BY created_at DESC, rowid DESC LIMIT ?').all(Math.min(500, Math.max(1, limit))).map(view);
  function verify(id) { const r = get(id); if (!r?.receipt) return { outcome: 'no_receipt' }; return verifyReceipt(JSON.parse(r.receipt), r.deliverable); }
  return { send, flush, expire, list, verify, get: id => view(get(id)) };
}

let shared = null;
async function defaultSender() {
  if (!shared) shared = createSmsSender({ db: (await import('../db.js')).db });
  return shared;
}

/** The fleet tool `sms.send`. */
export function createSmsTools({ sender = null } = {}) {
  return [{
    name: 'sms.send', group: 'sms', risk: 'approval', network: 'external', untrusted: false,
    description: 'Send a text message (SMS) to a phone number. A staff member approves every text first. With no SMS account configured the text is queued and not sent, and the result says so.',
    parameters: { type: 'object', properties: { to: { type: 'string', maxLength: 40, description: 'Phone number (as written in the conversation; placeholders kept)' }, body: { type: 'string', maxLength: SMS_MAX, description: 'The text to send' } }, required: ['to', 'body'], additionalProperties: false },
    execute: async ({ args }, ctx) => (sender || await defaultSender()).send({ to: args.to, body: args.body, runId: ctx?.runId || null, approvedBy: ctx?.approvedBy === 'human' ? 'human' : null }),
  }, {
    // review I3: nothing could send the queue. Flushing sends texts, so it waits for a person like every send.
    name: 'sms.flush_outbox', group: 'sms', risk: 'approval', network: 'external', untrusted: false,
    description: 'Send the texts that were approved but queued because no SMS account was configured. Only texts queued in the last 24 hours go out; older ones have expired. A staff member approves the flush.',
    parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false },
    execute: async ({ args }, ctx) => (sender || await defaultSender()).flush({ limit: args.limit || 50, approvedBy: ctx?.approvedBy === 'human' ? 'human' : null }),
  }];
}
