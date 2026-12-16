import { createHash, randomBytes, randomUUID, timingSafeEqual, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { IS_LOOPBACK_BIND, LOCAL_ORIGINS, PRODUCTION } from '../config.js';
import { db } from '../db.js';
import { isLoopbackRemote } from '../local-http.js';
import { IGNORABLE, nameSkeleton, isNamedPrincipal } from '../security/principal.js';
import { receiptForAdminWrite, receiptForAdminDenied, receiptForAdminDeniedSummary, signingKey } from '../fleet/receipts.js';
import { OPERATOR_HEADER, INTERNAL_HEADER, operatorSecretMatches, internalSecretMatches, uiCookieMatches, uiHeaderMatches, pathKeyMatches, sandboxedRunsActive, uiPairingRequired } from '../local-operator.js';

export const SCOPES = ['read', 'run', 'admin'];
const now = () => Date.now();
const sha = s => createHash('sha256').update(s).digest('hex');

const cleanScopes = s => {
  const list = (Array.isArray(s) ? s : String(s || 'read run').split(/[\s,]+/)).filter(x => SCOPES.includes(x));
  if (!list.length) throw new Error(`scopes must include one of: ${SCOPES.join(', ')}`);
  return [...new Set(list)];
};

const eq = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Round 27 (ruling 1): every token and OAuth client records who minted it (`minted_by`, the minter's user id) and the
 * chain of minters above that (`minted_chain`, JSON: the minter, the minter's minter, ...), so a second sign-off can be
 * refused when one person's token came from the other. The columns are added on first use, whatever order the
 * migrations and this module load in. Tokens from before this rule have no minter on record.
 */
let tokenColsReady = false;
function ensureTokenCols() {
  if (tokenColsReady) return;
  try {
    for (const t of ['access_tokens', 'oauth_clients']) for (const col of ['minted_by TEXT', 'minted_chain TEXT']) {
      try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${col}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS access_redeem_links (id TEXT PRIMARY KEY, person TEXT NOT NULL, name TEXT, scopes TEXT NOT NULL, ttl_sec INTEGER,
      minted_by TEXT, minted_chain TEXT, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, used_token_id TEXT, created_at INTEGER NOT NULL)`);
    tokenColsReady = true;
  } catch (e) { if (!/no such table/i.test(e.message)) throw e; }
}
export const MINT_CHAIN_MAX = 16;
const chainJson = (c) => (Array.isArray(c) && c.length ? JSON.stringify(c.slice(0, MINT_CHAIN_MAX).map(x => String(x).slice(0, 120))) : null);
const chainOf = (j) => { try { const a = JSON.parse(j || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

export function createToken(userId, name, scopes, ttlSec, kind = 'pat', clientId, { mintedBy = null, mintedChain = null } = {}) {
  ensureTokenCols();
  const token = `cf_${randomBytes(32).toString('base64url')}`;
  const id = randomUUID();
  db.prepare('INSERT INTO access_tokens (id, user_id, name, kind, client_id, hash, scopes, expires_at, created_at, minted_by, minted_chain) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId || 'local', String(name || 'token').slice(0, 60), kind, clientId || null,
      sha(token), cleanScopes(scopes).join(' '), ttlSec ? now() + ttlSec * 1000 : null, now(), mintedBy == null ? null : String(mintedBy).slice(0, 120), chainJson(mintedChain));
  return { id, token };
}

/**
 * Lifetime of a new personal access token, in seconds (red-team r3, 2026-12-07). Before, a PAT never expired unless
 * ttlDays was given, and ttlDays:"abc" became NaN — which also meant never. Now: no value → 90 days; a whole or
 * decimal number of days from 1/24 (an hour) to 365; anything else is refused.
 */
export const DEFAULT_PAT_TTL_DAYS = 90;
export function patTtlSeconds(ttlDays) {
  if (ttlDays === undefined || ttlDays === null || ttlDays === '') return DEFAULT_PAT_TTL_DAYS * 86400;
  const n = typeof ttlDays === 'number' ? ttlDays : (typeof ttlDays === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(ttlDays) ? Number(ttlDays) : NaN);
  if (!Number.isFinite(n) || n < 1 / 24 || n > 365) throw new Error('ttlDays must be a number of days between 1/24 and 365');
  return Math.round(n * 86400);
}

export function createClient(userId, name, scopes, { mintedBy = null, mintedChain = null } = {}) {
  ensureTokenCols();
  const clientId = `cfc_${randomBytes(9).toString('hex')}`;
  const secret = `cfs_${randomBytes(32).toString('base64url')}`;
  db.prepare('INSERT INTO oauth_clients (client_id, user_id, name, secret_hash, scopes, created_at, minted_by, minted_chain) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(clientId, userId || 'local', String(name || 'client').slice(0, 60), sha(secret), cleanScopes(scopes).join(' '), now(), mintedBy == null ? null : String(mintedBy).slice(0, 120), chainJson(mintedChain));
  return { clientId, clientSecret: secret };
}

export function verifyBearer(header) {
  const tok = String(header || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok) return null;
  for (const [envName, envVal] of [['MCP_ADMIN_TOKEN', process.env.MCP_ADMIN_TOKEN], ['CHANDRA_API_TOKEN', process.env.CHANDRA_API_TOKEN]]) {
    if (envVal && envVal.length >= 24 && eq(tok, envVal)) {
      return { userId: process.env.MCP_ADMIN_USER || 'local', scopes: [...SCOPES], via: envName.toLowerCase(), mintedBy: null, mintChain: [] };
    }
  }
  ensureTokenCols();
  const row = db.prepare('SELECT id, user_id, name, kind, scopes, expires_at, minted_by, minted_chain FROM access_tokens WHERE hash = ?').get(sha(tok));
  if (!row || row.kind === 'phone' || (row.expires_at && row.expires_at < now())) return null;   // phone tokens are for the phone bridge only
  db.prepare('UPDATE access_tokens SET last_used = ? WHERE id = ?').run(now(), row.id);
  // round 27 (ruling 1): who minted this token, and the minters above them
  return { userId: row.user_id, scopes: row.scopes.split(' '), via: row.name, tokenId: row.id, mintedBy: row.minted_by ?? null, mintChain: chainOf(row.minted_chain) };
}

/** A token for one phone (phone bridge). Only verifyPhoneToken accepts it; verifyBearer refuses it. Scopes are unused: kind decides. */
export function createPhoneToken(userId, name, ttlDays = 365) {
  const days = Number(ttlDays);
  if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new Error('ttlDays must be a number of days above 0 and up to 3650');
  const { id, token } = createToken(userId, name, ['read'], Math.max(1, Math.round(days * 86400)), 'phone');
  const row = db.prepare('SELECT name, expires_at FROM access_tokens WHERE id = ?').get(id);
  return { id, token, name: row.name, expiresAt: row.expires_at };
}

/** The phone a Bearer header belongs to, or null (not a phone token, unknown, expired or revoked). */
export function verifyPhoneToken(header) {
  const tok = String(header || '').replace(/^Bearer\s+/i, '').trim();
  if (!tok) return null;
  const row = db.prepare("SELECT id, user_id, name, expires_at FROM access_tokens WHERE hash = ? AND kind = 'phone'").get(sha(tok));
  if (!row || (row.expires_at && row.expires_at < now())) return null;
  db.prepare('UPDATE access_tokens SET last_used = ? WHERE id = ?').run(now(), row.id);
  return { userId: row.user_id, tokenId: row.id, name: row.name };
}

export const can = (p, scope) => p.scopes.includes('admin') || p.scopes.includes(scope);

// A same-host reverse proxy or tunnel (nginx, cloudflared, tailscale serve) connects from 127.0.0.1, so a loopback
// socket alone does not mean the local operator. A request carrying any of these headers came through a proxy.
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip'];

/**
 * True when the request is the local operator on this machine: a loopback socket, no proxy headers, and
 * CHANDRA_LOOPBACK_TRUST is not '0'. Only then may a request skip the Bearer token.
 */
export function loopbackTrusted(req) {
  if (process.env.CHANDRA_LOOPBACK_TRUST === '0') return false;
  if (!isLoopbackRemote(req)) return false;
  const h = req?.headers || {};
  return !PROXY_HEADERS.some(name => h[name] != null);
}

/**
 * Red-team R2 (2026-12-07): loopback trust is for the operator, not for every page the operator's browser renders.
 * An unauthenticated loopback admin write is refused when it visibly came from a browser context that is not
 * Chandra's own page: an opaque origin (`Origin: null`, e.g. a sandboxed /sites page) or any Sec-Fetch-Site other
 * than same-origin (cross-site, same-site — another local port — or none). Non-browser clients (CLI, scripts) send
 * neither header and keep working; the home screen fetches relative /api URLs, so it sends same-origin (also through
 * the Vite dev proxy, which forwards the browser's headers). Returns the reason, or null when the write may pass.
 */
export function untrustedBrowserWrite(req) {
  if (SAFE_METHODS.has(String(req?.method || '').toUpperCase())) return null;
  const h = req?.headers || {};
  if (h.origin != null && String(h.origin).trim().toLowerCase() === 'null') return 'opaque origin';
  const site = h['sec-fetch-site'];
  if (site != null && String(site).toLowerCase() !== 'same-origin') return `Sec-Fetch-Site: ${String(site).slice(0, 20)}`;
  return null;
}

/**
 * Red-team r5 R5-1 (2026-12-07): may this unauthenticated, trusted-loopback request do an ADMIN write? Returns the
 * reason it may not, or null. It may when it carries this boot's operator secret (X-Chandra-Operator, local CLI
 * tooling), or when it is Chandra's own page in a browser (Sec-Fetch-Site: same-origin, no opaque origin) and no
 * sandboxed child is running. A bare request (no secret, no browser headers) is no longer the admin operator: a
 * model-written test under `node --permission --allow-net` sends exactly that. Read and run scope are not affected.
 */
export function localAdminWriteProblem(req) {
  if (SAFE_METHODS.has(String(req?.method || '').toUpperCase())) return null;
  const h = req?.headers || {};
  const given = h[OPERATOR_HEADER];
  if (given != null) return operatorSecretMatches(String(given)) ? null : 'the X-Chandra-Operator secret does not match this boot';
  const why = untrustedBrowserWrite(req);
  if (why) return why;
  if (String(h['sec-fetch-site'] ?? '').toLowerCase() !== 'same-origin') return 'no Sec-Fetch-Site: same-origin and no X-Chandra-Operator secret';
  // r6 H-2: the header is forgeable by any local process; the HttpOnly SameSite=Strict page cookie is what marks
  // Chandra's own page (server/local-operator.js). An Origin, when sent, must be one of ours (localBoundary checks too).
  if (!uiCookieMatches(req)) return "no Chandra page cookie (reload Chandra's page; Sec-Fetch-Site alone is forgeable)";
  // r6 review I-3: a cookie reaches every port on 127.0.0.1, so another local web server the browser visits sees it.
  // The X-Chandra-UI header token is held in Chandra's own page (origin-scoped storage, port included) and sent by it.
  if (!uiHeaderMatches(req)) return "no X-Chandra-UI page token (the cookie alone is readable by any local port's server; reload Chandra's page)";
  if (h.origin != null && !LOCAL_ORIGINS.has(String(h.origin))) return 'Origin is not one of this server\'s';
  if (sandboxedRunsActive() > 0) return 'a sandboxed app test is running; browser admin writes wait for it, or send the X-Chandra-Operator secret';
  return null;
}

/**
 * Gauntlet r6 H-1 (2026-12-08): while a sandboxed app test runs, a tokenless loopback WRITE (any non-safe method) must
 * show it is not that child: this boot's operator secret, the server's own X-Chandra-Internal self-call header, a
 * path-scoped job key (e.g. the Make studio's Python TTS child, STUDIO_TTS_TOKEN), or Chandra's page (cookie + X-Chandra-UI
 * + Sec-Fetch-Site: same-origin; nothing is issued during the window). The child has none of these (its env is
 * scrubbed, data/keys is outside its --allow-fs-read, and it has no network in the first place).
 * r6 review I-1: reads (GET/HEAD/OPTIONS) and WebSocket upgrades are NOT gated: the window used to 403 every tokenless
 * local client (the extension socket, Vite panels, other sessions' scripts, headless /sites renders) for minutes.
 * Returns the reason, or null when the request may pass. A request with a valid token never gets here.
 */
export function sandboxWindowProblem(req) {
  if (sandboxedRunsActive() === 0) return null;
  if (SAFE_METHODS.has(String(req?.method || '').toUpperCase())) return null;
  const h = req?.headers || {};
  if (h[OPERATOR_HEADER] != null && operatorSecretMatches(String(h[OPERATOR_HEADER]))) return null;
  if (h[INTERNAL_HEADER] != null && internalSecretMatches(String(h[INTERNAL_HEADER]))) return null;
  if (pathKeyMatches(req)) return null;
  if (uiCookieMatches(req) && uiHeaderMatches(req) && String(h['sec-fetch-site'] ?? '').toLowerCase() === 'same-origin') return null;
  return 'a sandboxed app test is running: writes without a token must carry the operator secret or come from Chandra\'s page';
}

/** Who an admin write is credited to: the token's principal, else the local operator and the path it used. */
export function adminActor(req) {
  // round 27 (ruling 1): with who minted the token and the minters above them (`mintChain`: [minter, its minter, ...])
  if (req?.principal) return { principal: req.principal.userId || 'local', via: req.principal.via || 'token', tokenId: req.principal.tokenId || null, mintChain: (req.principal.mintChain?.length ? req.principal.mintChain : [req.principal.mintedBy]).filter(x => x != null && x !== '') };
  const h = req?.headers || {};
  if (h[OPERATOR_HEADER] != null && operatorSecretMatches(String(h[OPERATOR_HEADER]))) return { principal: 'local-operator', via: 'operator-secret', tokenId: null };
  return { principal: 'local-operator', via: pageVia(req), tokenId: null };
}
/**
 * Gauntlet r7 M-3: label a tokenless request by what it proved, not by the cookie alone (probe P1: a curl that fetched
 * /api/ui/session with pairing off was recorded as 'browser-page').
 *   browser-page          cookie + X-Chandra-UI + Sec-Fetch-Site: same-origin, and pairing is on (the cookie needed the secret)
 *   browser-page-unpaired the same page credentials with pairing off: any local process could have fetched them
 *   cookie-only           the cookie without the page token or without same-origin (refused by localAdminWriteProblem)
 *   loopback              none of these
 */
export function pageVia(req) {
  if (!uiCookieMatches(req)) return 'loopback';
  const page = uiHeaderMatches(req) && String(req?.headers?.['sec-fetch-site'] ?? '').toLowerCase() === 'same-origin';
  if (!page) return 'cookie-only';
  return uiPairingRequired() ? 'browser-page' : 'browser-page-unpaired';
}
/** How a refused request tried to authenticate (r7 M-3), for the denied-audit receipt. */
function deniedAuth(req) {
  const h = req?.headers || {};
  if (req?.principal) return { principal: req.principal.userId || 'unknown', authMethod: 'bearer', tokenId: req.principal.tokenId || null };
  if (h.authorization) {
    const p = verifyBearer(h.authorization);
    return p ? { principal: p.userId || 'unknown', authMethod: 'bearer-lacks-scope', tokenId: p.tokenId || null } : { principal: 'anonymous', authMethod: 'bearer-invalid', tokenId: null };
  }
  if (h[OPERATOR_HEADER] != null) return { principal: 'anonymous', authMethod: operatorSecretMatches(String(h[OPERATOR_HEADER])) ? 'operator-secret' : 'operator-secret-mismatch', tokenId: null };
  const via = pageVia(req);
  return { principal: 'anonymous', authMethod: via === 'loopback' ? 'none' : via, tokenId: null };
}
// r7 M-3: refused admin writes are audited, but coalesced so a flood of 403s cannot flood the chain.
// r8 M-1 (2026-12-08): the r7 version had one GLOBAL cap of 30 receipts a minute, so 30 decoy routes left the real
// attempts with no record; repeats were written only if the same key fired again; and every counter lived in memory.
// Now, per caller (principal + auth method + source IP) and route:
//   - the first refusal of a caller+route in a minute gets its own receipt, while that caller has had fewer than
//     DENIED_CALLER_MAX such receipts this minute (and all callers fewer than DENIED_GLOBAL_MAX);
//   - everything else is COUNTED in the denied_audit_pending table (count, unwritten count, up to 20 body hashes),
//     which survives a restart;
//   - an unref'd timer (every DENIED_FLUSH_MS), the next refusal of the same key after its minute, and shutdown flush
//     the counted refusals as one summary receipt per caller naming every route and its count. Nothing is dropped.
const DENIED_WINDOW_MS = 60_000, DENIED_CALLER_MAX = 30, DENIED_GLOBAL_MAX = 300, DENIED_PENDING_MAX = 5000, DENIED_FLUSH_MS = 10_000;
const DENIED_FULL_KEY = '*table-full*';
try {
  db.exec(`CREATE TABLE IF NOT EXISTS denied_audit_pending (
    key TEXT PRIMARY KEY, caller TEXT NOT NULL, principal TEXT, auth_method TEXT, token_id TEXT, ip TEXT, method TEXT, route TEXT,
    window_start INTEGER NOT NULL, count INTEGER NOT NULL, unrecorded INTEGER NOT NULL, written INTEGER NOT NULL,
    hashes TEXT NOT NULL DEFAULT '[]', status INTEGER, reason TEXT, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_denied_pending_caller ON denied_audit_pending(caller, written, window_start);
    CREATE INDEX IF NOT EXISTS idx_denied_pending_window ON denied_audit_pending(window_start);`);
} catch (e) { console.error(`[auth] denied audit table: ${e.message}`); }
const bodyHash = body => createHash('sha256').update(JSON.stringify(body ?? null) ?? 'null').digest('hex');
// Gauntlet r9 M-1 (2026-12-08): /api auth runs BEFORE express.json (server/app.js), so a refused write's req.body was
// never parsed and every denied receipt carried sha256("null"). A refused write is never handed to a parser, so its raw
// bytes are read here, at refusal time, straight from the stream (up to DENIED_BODY_MAX bytes or DENIED_BODY_WAIT_MS,
// whichever comes first) and hashed. Allowed requests are not touched: their stream reaches the parser unread.
export const DENIED_BODY_MAX = 1024 * 1024, DENIED_BODY_WAIT_MS = 3000;
/**
 * SHA-256 of a refused request's raw body: { sha256, bytes, truncated } (truncated: the limit, the wait or an error
 * ended the read; the hash covers the bytes read). null when the body was already parsed (req.body set) or req is not
 * a stream (unit tests hand in plain objects). Never rejects.
 */
export function hashRefusedBody(req, { max = DENIED_BODY_MAX, waitMs = DENIED_BODY_WAIT_MS } = {}) {
  return new Promise(resolve => {
    if (!req || req.body !== undefined || typeof req.on !== 'function') return resolve(null);
    const h = createHash('sha256');
    if (req.readableEnded) return resolve({ sha256: h.digest('hex'), bytes: 0, truncated: false });
    let bytes = 0, done = false, timer = null;
    const finish = truncated => {
      if (done) return;
      done = true; clearTimeout(timer);
      req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('close', onClose);
      if (truncated) req.pause?.();
      resolve({ sha256: h.digest('hex'), bytes, truncated });
    };
    const onData = chunk => {
      const c = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const room = max - bytes;
      if (c.length > room) { if (room > 0) { h.update(c.subarray(0, room)); bytes += room; } return finish(true); }
      h.update(c); bytes += c.length;
    };
    const onEnd = () => finish(false), onError = () => finish(true), onClose = () => finish(!req.complete);
    timer = setTimeout(() => finish(true), waitMs);
    timer.unref?.();
    req.on('data', onData); req.once('end', onEnd); req.once('error', onError); req.once('close', onClose);
  });
}
const callerIp = req => String(req?.ip || req?.socket?.remoteAddress || 'unknown').slice(0, 64);
/** Test hook: forget the coalescing state (the pending counters too). */
export function resetDeniedAuditWindow() { try { db.prepare('DELETE FROM denied_audit_pending').run(); } catch (e) { console.error(`[auth] denied reset: ${e.message}`); } }
/**
 * Append an 'admin_audit_denied' chained receipt for a refused admin write (status 401/403): principal, auth method,
 * route, reason and a SHA-256 of the body. Returns { id } when a receipt was written, { coalesced: true } when it was
 * counted (and will be flushed in a summary receipt), null for safe methods. Never throws.
 */
export function auditAdminDenied(req, status, reason, { now = Date.now(), rawBody = null } = {}) {
  try {
    if (SAFE_METHODS.has(String(req?.method || '').toUpperCase())) return null;
    const who = deniedAuth(req), method = String(req?.method || '').toUpperCase(), ip = callerIp(req);
    const route = String((req?.baseUrl || '') + (req?.path || req?.url || '')).split('?')[0].slice(0, 300);
    const caller = `${who.principal}|${who.authMethod}|${ip}`;
    let key = `${caller}|${method} ${route}`;
    const why = String(reason || '').slice(0, 300), hash = rawBody?.sha256 || bodyHash(req?.body);   // r9 M-1: the raw bytes when the parser never ran
    let row = db.prepare('SELECT * FROM denied_audit_pending WHERE key = ?').get(key);
    if (row && now - row.window_start < DENIED_WINDOW_MS) { countInto(row, hash, status, why, now); return { coalesced: true }; }
    const fresh = now - DENIED_WINDOW_MS;
    const callerWritten = db.prepare('SELECT COUNT(*) n FROM denied_audit_pending WHERE caller = ? AND written = 1 AND window_start > ?').get(caller, fresh).n;
    const allWritten = db.prepare('SELECT COUNT(*) n FROM denied_audit_pending WHERE written = 1 AND window_start > ?').get(fresh).n;
    const immediate = callerWritten < DENIED_CALLER_MAX && allWritten < DENIED_GLOBAL_MAX;
    if (row && !immediate) { flushRows([row], now); row = null; }   // its minute is over: summarise it before a new one starts
    const carry = row?.unrecorded || 0;
    if (row) db.prepare('DELETE FROM denied_audit_pending WHERE key = ?').run(key);
    if (!immediate && db.prepare('SELECT COUNT(*) n FROM denied_audit_pending').get().n >= DENIED_PENDING_MAX) {
      key = DENIED_FULL_KEY;   // the table is full: count into one catch-all row rather than drop
      const full = db.prepare('SELECT * FROM denied_audit_pending WHERE key = ?').get(key);
      if (full) { countInto(full, hash, status, why, now); return { coalesced: true, overflow: true }; }
    }
    const full = key === DENIED_FULL_KEY;
    db.prepare(`INSERT INTO denied_audit_pending (key, caller, principal, auth_method, token_id, ip, method, route, window_start, count, unrecorded, written, hashes, status, reason, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(key, full ? DENIED_FULL_KEY : caller, full ? 'many' : who.principal, full ? 'many' : who.authMethod, full ? null : who.tokenId,
      full ? 'many' : ip, full ? '*' : method, full ? '(pending table full: many routes)' : route, now, immediate ? 0 : 1, immediate ? 1 : 0, JSON.stringify([hash]), Number(status) || 0, why, now);
    if (!immediate) return { coalesced: true, overflow: true };
    const id = receiptForAdminDenied({ ...who, method, route, body: req?.body ?? null, rawBody, status, reason: why, coalesced: carry, overflow: 0 });
    if (!id) db.prepare('UPDATE denied_audit_pending SET unrecorded = unrecorded + 1, written = 0 WHERE key = ?').run(key);   // keep it counted
    return id ? { id } : null;
  } catch (e) { console.error(`[auth] denied audit: ${e.message}`); return null; }
}
function countInto(row, hash, status, reason, now) {
  let hashes = []; try { hashes = JSON.parse(row.hashes); } catch { hashes = []; }
  if (!hashes.includes(hash) && hashes.length < 20) hashes.push(hash);
  db.prepare('UPDATE denied_audit_pending SET count = count + 1, unrecorded = unrecorded + 1, hashes = ?, status = ?, reason = ?, updated_at = ? WHERE key = ?')
    .run(JSON.stringify(hashes), Number(status) || 0, reason, now, row.key);
}
/** Write one summary receipt per caller for these rows (those with unwritten refusals), then remove them. */
function flushRows(rows, now) {
  let written = 0;
  const byCaller = new Map();
  for (const r of rows) {
    if (!r.unrecorded) { db.prepare('DELETE FROM denied_audit_pending WHERE key = ? AND window_start = ?').run(r.key, r.window_start); continue; }
    if (!byCaller.has(r.caller)) byCaller.set(r.caller, []);
    byCaller.get(r.caller).push(r);
  }
  for (const list of byCaller.values()) {
    list.sort((a, b) => b.unrecorded - a.unrecorded || b.count - a.count);
    const first = list[0], shown = list.slice(0, 50);
    const id = receiptForAdminDeniedSummary({
      principal: first.principal, authMethod: first.auth_method, tokenId: first.token_id, ip: first.ip,
      windowStart: Math.min(...list.map(r => r.window_start)), windowEnd: now,
      routes: shown.map(r => { let h = []; try { h = JSON.parse(r.hashes); } catch { h = []; } return { method: r.method, route: r.route, count: r.count, unrecorded: r.unrecorded, bodySha256s: h, status: r.status, reason: r.reason }; }),
      otherRoutes: list.length - shown.length,
    });
    if (!id) continue;   // keep the rows; the next flush tries again
    written++;
    const del = db.prepare('DELETE FROM denied_audit_pending WHERE key = ? AND window_start = ?');
    for (const r of list) del.run(r.key, r.window_start);
  }
  return written;
}
/**
 * Flush counted refusals as summary receipts: rows whose minute is over, or every row with unwritten refusals when
 * `all` (shutdown). Returns how many summary receipts were written. Never throws.
 */
export function flushDeniedAudit({ now = Date.now(), all = false } = {}) {
  try {
    const rows = all ? db.prepare('SELECT * FROM denied_audit_pending WHERE unrecorded > 0 OR window_start <= ?').all(now - DENIED_WINDOW_MS)
      : db.prepare('SELECT * FROM denied_audit_pending WHERE window_start <= ?').all(now - DENIED_WINDOW_MS);
    return rows.length ? flushRows(rows, now) : 0;
  } catch (e) { if (!/not open/i.test(e.message)) console.error(`[auth] denied audit flush: ${e.message}`); return 0; }
}
// counted refusals left by a previous run (crash or restart) are flushed at boot; then every DENIED_FLUSH_MS
flushDeniedAudit();
const deniedFlushTimer = setInterval(() => flushDeniedAudit(), DENIED_FLUSH_MS);
deniedFlushTimer.unref?.();
/** Refuse an admin write: read and hash the refused body (r9 M-1), audit it (r7 M-3), then answer. */
function refuseAdmin(req, res, status, reason, body, headers = null) {
  const send = () => {
    if (res.headersSent) return;
    if (headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.status(status).json(body);
  };
  if (SAFE_METHODS.has(String(req?.method || '').toUpperCase())) return send();
  // no unread stream (body already parsed, or not a stream): audit and answer synchronously, as before
  if (!req || req.body !== undefined || typeof req.on !== 'function') { auditAdminDenied(req, status, reason); return send(); }
  return hashRefusedBody(req).then(rawBody => {
    if (rawBody?.truncated && !res.headersSent) res.setHeader('Connection', 'close');   // the unread rest is not parsed as a next request
    auditAdminDenied(req, status, reason, { rawBody });
    send();
  });
}
/**
 * Gauntlet r6 M-1 (2026-12-08): token create/revoke, OAuth clients, settings, MCP import and every other admin-scope
 * write append an 'admin_audit' receipt (server/fleet/receipts.js) when the response finishes: principal, route, body
 * hash, status, and res.locals.auditDetail if the route set one. Safe methods are never audited. Never throws.
 */
export function auditAdminWrite(req, res) {
  if (SAFE_METHODS.has(String(req?.method || '').toUpperCase()) || typeof res?.once !== 'function') return;
  res.locals ||= {};
  if (res.locals.adminAuditHooked) return;
  res.locals.adminAuditHooked = true;
  const actor = adminActor(req), route = (req.baseUrl || '') + (req.path || ''), method = req.method;
  res.once('finish', () => {
    try { receiptForAdminWrite({ ...actor, method, route, body: req.body ?? null, status: res.statusCode, detail: res.locals?.auditDetail || null }); }
    catch (e) { console.error(`[auth] admin audit: ${e.message}`); }
  });
}

/** The one rule for "must this request carry a token?", shared by /api and WebSocket upgrades. */
export function authRequired(req) {
  return process.env.CHANDRA_REQUIRE_API_AUTH === '1'
    || (PRODUCTION && !IS_LOOPBACK_BIND)
    || !loopbackTrusted(req);
}

/**
 * Fail-closed Bearer auth middleware for network-exposed deployments (PRODUCTION on non-loopback HOST,
 * any non-loopback client socket, a proxied loopback request, CHANDRA_LOOPBACK_TRUST=0, or CHANDRA_REQUIRE_API_AUTH=1).
 * A trusted loopback request with no token passes as before; one that does send a valid token (with the scope)
 * gets req.principal, so the approver recorded downstream is the token's user.
 */
export function requireApiAuth({ requiredScope = null } = {}) {
  return (req, res, nextHandler) => {
    // r6 M-1: every admin-scope write that gets past this gate leaves a chained signed receipt naming who did it
    const next = (...args) => { if (requiredScope === 'admin' && !args.length) auditAdminWrite(req, res); return nextHandler(...args); };
    if (!authRequired(req)) {
      if (req.headers.authorization) {
        const p = verifyBearer(req.headers.authorization);
        if (p && (!requiredScope || can(p, requiredScope))) req.principal = p;
      }
      // r7 M-3: a refused admin write leaves a (coalesced) admin_audit_denied receipt
      const refuse = (status, reason, body) => (requiredScope === 'admin' ? refuseAdmin(req, res, status, reason, body) : res.status(status).json(body));
      if (!req.principal) {
        const busy = sandboxWindowProblem(req);
        if (busy) return refuse(403, busy, { error: `${busy}. Send a Bearer token, or X-Chandra-Operator from data/keys/operator-secret.txt.` });
      }
      if (!req.principal && requiredScope === 'admin') {
        const why = localAdminWriteProblem(req);
        if (why) return refuse(403, why, { error: `Admin writes without a token must come from Chandra's own page or carry the local operator secret (${why}). Send a Bearer token with the admin scope, or X-Chandra-Operator from data/keys/operator-secret.txt.` });
      }
      return next();
    }
    const principal = verifyBearer(req.headers.authorization);
    if (!principal) {
      if (requiredScope === 'admin') return refuseAdmin(req, res, 401, 'no valid Bearer token', { error: 'Authentication required' }, { 'WWW-Authenticate': 'Bearer' });
      return res.status(401).setHeader('WWW-Authenticate', 'Bearer').json({ error: 'Authentication required' });
    }
    if (requiredScope && !can(principal, requiredScope)) {
      if (requiredScope === 'admin') return refuseAdmin(req, res, 403, `token lacks the "${requiredScope}" scope`, { error: `Token lacks the "${requiredScope}" scope` });
      return res.status(403).json({ error: `Token lacks the "${requiredScope}" scope` });
    }
    req.principal = principal;
    next();
  };
}

/** Subprotocol entries a browser can use to carry credentials on a WebSocket (it cannot set Authorization). */
export const WS_BEARER_PREFIX = 'bearer.';
export const WS_PAIR_PREFIX = 'pair.';

const wsProtocols = req => String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim()).filter(Boolean);

/** Bearer principal for an upgrade: the Authorization header, else a `bearer.<token>` Sec-WebSocket-Protocol entry. */
export function wsBearer(req) {
  if (req.headers.authorization) return verifyBearer(req.headers.authorization);
  const entry = wsProtocols(req).find(p => p.startsWith(WS_BEARER_PREFIX));
  return entry ? verifyBearer(entry.slice(WS_BEARER_PREFIX.length)) : null;
}

/** Extension pairing key (CHANDRA_EXTENSION_KEY): X-Chandra-Extension-Key header or a `pair.<key>` subprotocol, constant-time. */
export function extensionKeyOk(req) {
  const key = process.env.CHANDRA_EXTENSION_KEY || '';
  if (key.length < 16) return false; // unset or too short: no extension may pair while auth is required
  const entry = wsProtocols(req).find(p => p.startsWith(WS_PAIR_PREFIX));
  const given = String(req.headers['x-chandra-extension-key'] || (entry ? entry.slice(WS_PAIR_PREFIX.length) : ''));
  return !!given && eq(sha(given), sha(key));
}

/**
 * Decide a WebSocket upgrade: { ok: true, principal } or { ok: false, status }. Same rule as requireApiAuth;
 * /ws/extension needs the pairing key (not a Bearer token) whenever auth is required.
 */
export function authorizeUpgrade(req, pathname) {
  if (!authRequired(req)) return { ok: true, principal: wsBearer(req) || null };   // r6 review I-1: upgrades are not gated by the sandbox window
  if (pathname === '/ws/extension') return extensionKeyOk(req) ? { ok: true, principal: null } : { ok: false, status: 401 };
  const principal = wsBearer(req);
  return principal ? { ok: true, principal } : { ok: false, status: 401 };
}

/** The subprotocol to echo: a non-credential one if offered, so a token is not reflected back needlessly. */
export function selectWsProtocol(protocols) {
  const list = [...protocols];
  return list.find(p => !p.startsWith(WS_BEARER_PREFIX) && !p.startsWith(WS_PAIR_PREFIX)) || list[0] || false;
}

/**
 * Writes that need the 'admin' scope on /api (2026-12-07). Before this any valid token — a read-only PAT included —
 * could approve a waiting tool call, rewrite agents, settings or MCP servers. Patterns are matched against the full
 * path, case-insensitively, because Express routes match case-insensitively and with or without a trailing slash.
 * Safe methods are always 'read' (the /api/access GETs keep their own admin gate in installAccessRoutes).
 * The MCP tool table in server/mcp/server.js uses the same split (approvals, agents, MCP servers, automations = admin).
 */
export const ADMIN_API_ROUTES = [
  // r11 D6: triaging a scan finding (accepting a risk, calling it false) and starting a scan of a host folder
  /^\/api\/security\/findings(\/|$)/i,
  // approvals: a human's yes runs a held tool call
  /^\/api\/fleet\/approvals(\/|$)/i,
  /^\/api\/fraymus-os\/approvals(\/|$)/i,
  /^\/api\/agent\/runs\/[^/]+\/approve\/?$/i,
  /^\/api\/cast\/approve\/?$/i,
  /^\/api\/intelligence\/self-modification\/code\/[^/]+\/(approve|reject)\/?$/i,
  /^\/api\/intelligence\/self-modification\/triage\/?$/i,   // expires accepted Ouroboros proposals
  // agent create / update / delete
  /^\/api\/fleet\/agents(\/|$)/i,
  /^\/api\/agents(\/|$)/i,
  /^\/api\/fleet\/forge(\/|$)/i,
  // tokens and OAuth clients
  /^\/api\/access(\/|$)/i,
  // settings, config, keys, policy
  /^\/api\/settings(\/|$)/i,
  /^\/api\/config-mgr(\/|$)/i,
  /^\/api\/streaming\/keys(\/|$)/i,
  /^\/api\/gateway\/rate-limiter\/configure\/?$/i,
  /^\/api\/integrity\/strix\/policy\/?$/i,
  // MCP server config and standing scheduled automations
  /^\/api\/mcp(\/|$)/i,
  /^\/api\/automations(\/|$)/i,
  // site deploys and CMS publish: they put content on a host (2026-12-07)
  /^\/api\/sites\/deploy(\/|$)/i,
  /^\/api\/sites\/cms\/[^/]+\/publish(\/|$)/i,
  // CMS import (replaces a whole site), deletes, release rollback and share links (round-3 site audit D5, 2026-12-07).
  // A RegExp with .methods applies to those methods only: PUT on an item stays 'run' (staff edits), DELETE is admin.
  /^\/api\/sites\/cms\/?$/i,
  Object.assign(/^\/api\/sites\/cms\/[^/]+\/[^/]+\/[^/]+\/?$/i, { methods: ['DELETE'] }),
  Object.assign(/^\/api\/sites\/cms\/[^/]+\/pages\/[^/]+\/sections\/[^/]+\/?$/i, { methods: ['DELETE'] }),
  /^\/api\/sites\/cms\/[^/]+\/releases\/[^/]+\/rollback\/?$/i,
  /^\/api\/sites\/cms\/[^/]+\/shares(\/|$)/i,
  // approving an app build runs model-written code and `npm test` on the host (round-3 audit, 2026-12-07)
  /^\/api\/agent\/apps\/[^/]+\/(approve|cancel)\/?$/i,
  // red-team R3 (2026-12-07): writes that run host commands or read secrets are not 'run'
  /^\/api\/hermes\/execute\/?$/i,              // vps_command (ssh), db_query (any SELECT on chandra.db: tokens, messages)
  /^\/api\/fraymus\/motor(\/|$)/i,             // Motor execute/dispatch: shell, GitHub and VPS nodes
  /^\/api\/tts(\/|$)/i,                        // local speech engines (PowerShell / Python processes)
  /^\/api\/voice(\/|$)/i,
  /^\/api\/extension\/[^/]+\/eval\/?$/i,       // JavaScript in the owner's own signed-in browser tabs
  /^\/api\/desktop(\/|$)/i,                    // desktop control sessions
  // Agency Frame policy mutations (shared membership / privacy UX) — not run-scoped
  /^\/api\/agency-frame\/session(\/|$)/i,
  // Agency Frame P1 OS overlay start/stop/dock/capture policy — admin
  /^\/api\/agency-frame\/overlay(\/|$)/i,
  /^\/api\/db-optimize(\/|$)/i,                // caller SQL (explain), schema changes, retention deletes, vacuum
  /^\/api\/(integrity|perspective)\/plasmid\/restore\/?$/i,   // overwrite state from a caller-named file
  /^\/api\/resilience\/backups(\/|$)/i,        // full database copies
  /^\/api\/fraymus-os\/skills\/[^/]+\/enable\/?$/i,          // a standing new capability for every agent
  /^\/api\/cast\/persona\/?$/i,             // makes a named person (Persona Forge); the owner's call
  /^\/api\/cast\/colab\/import\/?$/i,          // reads a caller-named folder, scp/ssh to the worker
  // red-team r3 V5 (2026-12-07): sending, publishing and deploying act outside Chandra; restore reads a caller path
  /^\/api\/email\/drafts\/[^/]+\/send\/?$/i,   // sends mail from the owner's account
  /^\/api\/commerce\/publish\/?$/i,            // creates products on the Shopify store
  /^\/api\/distribution\/publish\/?$/i,        // old name of the drafts route; kept admin in case it ever posts
  /^\/api\/workflows\/[^/]+\/(deploy|undeploy)\/?$/i,   // exposes a workflow as a public /api/run endpoint
  /^\/api\/chain\/runs\/[^/]+\/execute\/?$/i,  // executes a reviewed chain's actions
  /^\/api\/carbon\/restore\/?$/i,              // restores state from a caller-named file (also a file-exists oracle)
  // red-team r4 V-2 (2026-12-07): the overlay route built an ffmpeg filtergraph from caller text (file read + write)
  /^\/api\/video\/overlay-text\/?$/i,
  // red-team r5 R5-3 (2026-12-07): a signed package approval and confirming an invented fact (it clears the publish gate)
  /^\/api\/studio\/create\/[^/]+\/approve\/?$/i,
  /^\/api\/sites\/cms\/[^/]+\/review\/confirm\/?$/i,
  // round 21: the owner controls that clear publish checks (emergency number, form addresses, English for now, claims)
  /^\/api\/sites\/cms\/[^/]+\/settings(\/|$)/i,
  /^\/api\/sites\/cms\/[^/]+\/review\/claim\/?$/i,
  // red-team r5 R5-4: plasmid backup/verify read files and return their size and SHA-256
  /^\/api\/integrity\/plasmid\/(backup|auto-backup|verify)\/?$/i,
  // Model Forge (2026-12-07): minting a forge receipt signs a claim with Chandra's receipt key and joins the chain
  /^\/api\/forge\/receipts\/?$/i,
  // Viral Engine (2026-12-07): settings choose what the radar fetches and how drafts are judged; every write is admin
  /^\/api\/viral(\/|$)/i,
  // R8 (2026-12-08): the pool relay sends a local tool's prompts to the pool's machines and spends their card time
  /^\/api\/intelligence\/model-pool\/relay(\/|$)/i,
];

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The scope an /api request needs: read for safe methods, admin for ADMIN_API_ROUTES writes, run for every other write. */
export function apiScopeFor(method, path) {
  const m = String(method || '').toUpperCase();
  if (SAFE_METHODS.has(m)) return 'read';
  const p = String(path || '').replace(/\/{2,}/g, '/');
  return ADMIN_API_ROUTES.some(re => (!re.methods || re.methods.includes(m)) && re.test(p)) ? 'admin' : 'run';
}

/** requireApiAuth with the scope chosen per request by apiScopeFor. Unauthenticated loopback stays open as before. */
// round 27 (ruling 1): redeeming a one-time link needs no token (the signed, single-use code is the credential); a
// token sent with it is read, so a person who redeems while signed in keeps their own provenance
export const REDEEM_PATH = /^\/api\/access\/redeem\/?$/i;
export function requireScopedApiAuth() {
  return (req, res, next) => {
    const full = (req.baseUrl || '') + req.path;
    if (String(req.method).toUpperCase() === 'POST' && REDEEM_PATH.test(full)) {
      if (req.headers.authorization) { const p = verifyBearer(req.headers.authorization); if (p) req.principal = p; }
      return next();
    }
    return requireApiAuth({ requiredScope: apiScopeFor(req.method, full) })(req, res, next);
  };
}

const failures = new Map();
const throttled = ip => { const f = failures.get(ip); return !!f && f.n >= 10 && now() - f.t < 60_000; };
const fail = ip => { const f = failures.get(ip); failures.set(ip, { n: f && now() - f.t < 60_000 ? f.n + 1 : 1, t: now() }); };

export function installOAuthRoutes(app) {
  const issuer = req => process.env.PUBLIC_URL || `${req.protocol}://${req.headers.host}`;

  app.get('/.well-known/oauth-authorization-server', (req, res) => res.json({
    issuer: issuer(req),
    token_endpoint: `${issuer(req)}/oauth/token`,
    grant_types_supported: ['client_credentials'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    scopes_supported: [...SCOPES],
    response_types_supported: [],
  }));

  app.get('/.well-known/oauth-protected-resource', (req, res) => res.json({
    resource: `${issuer(req)}/mcp`,
    authorization_servers: [issuer(req)],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ['header'],
  }));

  app.post('/oauth/token', (req, res) => {
    const err = (code, error) => res.status(code).setHeader('Cache-Control', 'no-store').json({ error });
    if (throttled(req.ip)) return err(429, 'too_many_attempts');
    const b = req.body || {};
    if (b.grant_type !== 'client_credentials') return err(400, 'unsupported_grant_type');

    let id = b.client_id, secret = b.client_secret;
    const basic = /^Basic\s+(\S.*)$/i.exec(String(req.headers.authorization || ''));
    if (basic) {
      const [i, ...s] = Buffer.from(basic[1], 'base64').toString().split(':');
      id = decodeURIComponent(i);
      secret = decodeURIComponent(s.join(':'));
    }

    const c = id ? db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').get(String(id)) : null;
    if (!c || !secret || !eq(sha(String(secret)), c.secret_hash)) { fail(req.ip); return err(401, 'invalid_client'); }

    const allowed = c.scopes.split(' ');
    const asked = b.scope ? String(b.scope).split(/\s+/).filter(Boolean) : allowed;
    if (asked.some(s => !allowed.includes(s))) return err(400, 'invalid_scope');

    // round 27 (ruling 1): a token from a client carries the client's minter
    const { token } = createToken(c.user_id, `oauth:${c.name}`, asked, 3600, 'oauth', c.client_id, { mintedBy: c.minted_by ?? null, mintedChain: chainOf(c.minted_chain) });
    res.setHeader('Cache-Control', 'no-store').json({ access_token: token, token_type: 'Bearer', expires_in: 3600, scope: asked.join(' ') });
  });
}

/**
 * Round 26 (ruling 1): the people tokens are minted for. Every token used to carry the user 'local', so two NAMED
 * admins (the two-admin rules of the findings store) could not exist on a stock install. An admin now names the person
 * a token or OAuth client is for; the name becomes its user id. A name is refused when it is a shared identity ('local',
 * 'admin', ...: 400) or when its confusable skeleton (server/security/principal.js: case folded, capital I with l, 0 with
 * O, 1 with l, rn with m, look-alike letters) matches an existing person spelled differently (409). The same exact name
 * again gets another token for that person. Tokens minted without a name stay 'local', as before.
 */
export function knownPeople() {
  const out = new Set();
  for (const t of ['access_tokens', 'oauth_clients']) for (const r of db.prepare(`SELECT DISTINCT user_id FROM ${t}`).all()) if (r.user_id && isNamedPrincipal(r.user_id)) out.add(r.user_id);
  if (process.env.MCP_ADMIN_USER && isNamedPrincipal(process.env.MCP_ADMIN_USER)) out.add(process.env.MCP_ADMIN_USER);
  return [...out];
}
const exactName = (p) => String(p ?? '').replace(IGNORABLE, '').normalize('NFKC').trim();
/**
 * Round 27 (ruling 1): no impersonation. A token for an EXISTING person is never finished by an admin alone (409, with
 * the redeem-link route to use instead); only that person may mint more for themselves. A brand-new person may be
 * created by an admin, and the token records who created it. `minter` is the user id of the caller.
 */
export function personProblem(person, { minter = null } = {}) {
  if (person === undefined || person === null || person === '') return null;
  if (typeof person !== 'string') return { status: 400, error: 'person must be a name (text)' };
  const exact = exactName(person);
  if (exact.length < 2 || exact.length > 80 || /[\u0000-\u001f\u007f]/.test(exact)) return { status: 400, error: 'person must be a name of 2 to 80 characters' };
  if (!isNamedPrincipal(exact)) return { status: 400, error: `"${exact.slice(0, 40)}" is a shared identity, not a person: name the person this token is for` };
  const sk = nameSkeleton(exact);
  const people = knownPeople();
  if (people.some(p => exactName(p) === exact)) {
    if (minter && isNamedPrincipal(minter) && exactName(minter) === exact) return null;   // the person, for themselves
    return { status: 409, redeem: true, error: `"${exact.slice(0, 40)}" is an existing person: an admin cannot finish a token for someone else. Create a one-time redeem link (POST /api/access/redeem-links { person, scopes }) and give it to ${exact.slice(0, 40)}, who redeems it (POST /api/access/redeem { code }), signed in with their own token if they have one` };
  }
  const clash = people.find(p => exactName(p) !== exact && nameSkeleton(p) === sk);
  if (clash) return { status: 409, error: `"${exact.slice(0, 40)}" reads the same as the existing person "${clash.slice(0, 40)}" (same letters once case, look-alike characters of any script and punctuation at the ends are folded): use that exact name for the same person, or a clearly different name for someone else` };
  return null;
}
const personOf = (b) => (b && typeof b.person === 'string' && b.person.trim() ? exactName(b.person) : null);

// ── round 27 (ruling 1): one-time redeem links ─────────────────────────────────────────────────────────────────────
// A link is `<payload>.<signature>`: the payload (base64url JSON: link id, person, expiry) is signed with Chandra's
// Ed25519 key (server/fleet/receipts.js), and only its SHA-256 is stored. It is good once, for 24 hours. Redeemed while
// signed in as that same person, the new token is the person's own (minted by them, above their current token's
// chain); redeemed by anyone else, it stays minted by the admin who made the link, so the admin gains nothing by
// redeeming it.
export const REDEEM_TTL_MS = 24 * 3600_000;
const b64u = (b) => Buffer.from(b).toString('base64url');
function signRedeem(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${b64u(cryptoSign(null, Buffer.from(body), signingKey().privateKey))}`;
}
function readRedeem(code) {
  const m = /^([A-Za-z0-9_-]{10,600})\.([A-Za-z0-9_-]{40,200})$/.exec(String(code || '').trim());
  if (!m) return null;
  let ok = false;
  try { ok = cryptoVerify(null, Buffer.from(m[1]), signingKey().publicKey, Buffer.from(m[2], 'base64url')); } catch { ok = false; }
  if (!ok) return null;
  try { const p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); return p && p.v === 1 && typeof p.id === 'string' ? p : null; } catch { return null; }
}
/** Who mints, as stored on the new token: the caller's user id and the chain of minters above it. */
function minterOf(req) {
  const a = adminActor(req);
  return { mintedBy: a.principal, mintedChain: [a.principal, ...(a.mintChain || [])].slice(0, MINT_CHAIN_MAX) };
}

export function installAccessRoutes(app) {
  const adminGate = requireApiAuth({ requiredScope: 'admin' });
  const person = (uid) => (uid && isNamedPrincipal(uid) ? uid : null);

  app.get('/api/access', adminGate, (_req, res) => {
    ensureTokenCols();
    res.json({
      tokens: db.prepare("SELECT id, user_id, name, kind, scopes, expires_at, created_at, last_used, minted_by FROM access_tokens WHERE (kind = 'pat' OR expires_at > ?) ORDER BY created_at DESC").all(now())
        .map(({ user_id: u, minted_by: m, ...t }) => ({ ...t, person: person(u), mintedBy: m ?? null })),
      clients: db.prepare('SELECT client_id, user_id, name, scopes, created_at, minted_by FROM oauth_clients ORDER BY created_at DESC').all().map(({ user_id: u, minted_by: m, ...c }) => ({ ...c, person: person(u), mintedBy: m ?? null })),
      envAdminToken: !!(process.env.MCP_ADMIN_TOKEN || process.env.CHANDRA_API_TOKEN),
    });
  });

  app.post('/api/access/tokens', adminGate, (req, res) => {
    try {
      const b = req.body || {};
      const mint = minterOf(req);
      const bad = personProblem(b.person, { minter: mint.mintedBy });
      if (bad) return res.status(bad.status).json({ error: bad.error, ...(bad.redeem ? { redeemLinks: '/api/access/redeem-links' } : {}) });
      const who = personOf(b);
      const made = createToken(who || 'local', b.name, b.scopes, patTtlSeconds(b.ttlDays), 'pat', null, mint);
      res.locals.auditDetail = { action: 'token.create', id: made.id, name: String(b.name || 'token').slice(0, 60), scopes: cleanScopes(b.scopes), person: who, mintedBy: mint.mintedBy, ...(who ? { createdBy: mint.mintedBy } : {}) };   // never the token
      res.json({ ...made, person: who, mintedBy: mint.mintedBy });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/access/clients', adminGate, (req, res) => {
    try {
      const b = req.body || {};
      const mint = minterOf(req);
      const bad = personProblem(b.person, { minter: mint.mintedBy });
      if (bad) return res.status(bad.status).json({ error: bad.error, ...(bad.redeem ? { redeemLinks: '/api/access/redeem-links' } : {}) });
      const who = personOf(b);
      const made = createClient(who || 'local', b.name, b.scopes, mint);
      res.locals.auditDetail = { action: 'client.create', clientId: made.clientId, name: String(b.name || 'client').slice(0, 60), scopes: cleanScopes(b.scopes), person: who, mintedBy: mint.mintedBy };   // never the secret
      res.json({ ...made, person: who, mintedBy: mint.mintedBy });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // round 27 (ruling 1): a one-time link for an EXISTING person; the admin never sees the token
  app.post('/api/access/redeem-links', adminGate, (req, res) => {
    try {
      ensureTokenCols();
      const b = req.body || {};
      const who = personOf(b);
      if (!who || !isNamedPrincipal(who)) return res.status(400).json({ error: 'send { person, scopes, name?, ttlDays? }: the exact name of an existing person' });
      const people = knownPeople();
      if (!people.some(p => exactName(p) === who)) {
        const look = people.find(p => nameSkeleton(p) === nameSkeleton(who));
        if (look) return res.status(409).json({ error: `"${who.slice(0, 40)}" reads the same as the existing person "${look.slice(0, 40)}": use that exact name` });
        return res.status(400).json({ error: `"${who.slice(0, 40)}" is not a person yet: create them directly (POST /api/access/tokens { person })` });
      }
      const scopes = cleanScopes(b.scopes), ttl = patTtlSeconds(b.ttlDays), mint = minterOf(req);
      const id = `rl_${randomBytes(9).toString('hex')}`, exp = now() + REDEEM_TTL_MS;
      const code = signRedeem({ v: 1, id, person: who, exp, n: randomBytes(12).toString('base64url') });
      db.prepare('INSERT INTO access_redeem_links (id, person, name, scopes, ttl_sec, minted_by, minted_chain, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, who, String(b.name || 'token').slice(0, 60), scopes.join(' '), ttl, mint.mintedBy, chainJson(mint.mintedChain), sha(code), exp, now());
      res.locals.auditDetail = { action: 'redeem-link.create', link: id, person: who, scopes, by: mint.mintedBy, expiresAt: new Date(exp).toISOString() };   // never the code
      res.status(201).json({ id, person: who, scopes, code, redeem: '/api/access/redeem', expiresAt: new Date(exp).toISOString(), note: `Give this code to ${who} only. It works once, for 24 hours. Redeemed while signed in as ${who}, the token is theirs; redeemed by anyone else, it is recorded as minted by ${mint.mintedBy}.` });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  // round 27 (ruling 1): the person redeems the link. The code is the credential (requireScopedApiAuth lets this one
  // route through without a token); a token sent with it, if it is that person's, makes the new token their own.
  app.post('/api/access/redeem', (req, res) => {
    const ip = req.ip;
    if (throttled(ip)) return res.status(429).json({ error: 'too many attempts' });
    ensureTokenCols();
    const p = readRedeem(req.body?.code);
    const row = p ? db.prepare('SELECT * FROM access_redeem_links WHERE id = ?').get(p.id) : null;
    if (!p || !row || row.code_hash !== sha(String(req.body.code).trim())) { fail(ip); return res.status(403).json({ error: 'not a valid redeem code' }); }
    if (row.used_at) return res.status(409).json({ error: 'this redeem code was already used' });
    if (row.expires_at < now()) return res.status(410).json({ error: 'this redeem code has expired (24 hours): ask for a new one' });
    const self = req.principal && isNamedPrincipal(req.principal.userId) && exactName(req.principal.userId) === row.person;
    const mint = self ? { mintedBy: row.person, mintedChain: [row.person, ...(req.principal.mintChain || [])].slice(0, MINT_CHAIN_MAX) } : { mintedBy: row.minted_by, mintedChain: chainOf(row.minted_chain) };
    const claimed = db.prepare('UPDATE access_redeem_links SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now(), row.id);
    if (!Number(claimed.changes)) return res.status(409).json({ error: 'this redeem code was already used' });
    const made = createToken(row.person, row.name, row.scopes.split(' '), row.ttl_sec || patTtlSeconds(), 'pat', null, mint);
    db.prepare('UPDATE access_redeem_links SET used_token_id = ? WHERE id = ?').run(made.id, row.id);
    try {
      receiptForAdminWrite({ principal: row.person, via: self ? 'redeem-link (signed in as the person)' : 'redeem-link', tokenId: made.id, method: 'POST', route: '/api/access/redeem', body: { link: row.id }, status: 200,
        detail: { action: 'token.redeem', link: row.id, person: row.person, invitedBy: row.minted_by, mintedBy: mint.mintedBy, ownProvenance: !!self } });
    } catch (e) { console.error(`[auth] redeem audit: ${e.message}`); }
    res.json({ id: made.id, token: made.token, person: row.person, mintedBy: mint.mintedBy, scopes: row.scopes.split(' ') });
  });

  app.delete('/api/access/tokens/:id', adminGate, (req, res) => {
    res.locals.auditDetail = { action: 'token.revoke', id: String(req.params.id).slice(0, 80) };
    res.json({ ok: Number(db.prepare("DELETE FROM access_tokens WHERE id = ?").run(req.params.id).changes) > 0 });
  });

  app.delete('/api/access/clients/:id', adminGate, (req, res) => {
    const id = req.params.id;
    res.locals.auditDetail = { action: 'client.revoke', clientId: String(id).slice(0, 80) };
    const r = db.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(id);
    if (Number(r.changes)) db.prepare('DELETE FROM access_tokens WHERE client_id = ?').run(id);
    res.json({ ok: Number(r.changes) > 0 });
  });
}
