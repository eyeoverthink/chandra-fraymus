// Security engagements: what a client authorised Chandra to test, for how long, and who authorised it (2026-12-07, R1-07).
//
// An engagement is a client, a list of targets (exact hosts, *.wildcard subdomains, IPv4 CIDR ranges, URL prefixes),
// exclusions that always win, and a time window. The person who authorised it is the AUTHENTICATED identity of the
// request (req.principal, set by mcp/auth.js) — never a body field, because a caller-written name in a signed record
// would be signed as fact. An unauthenticated loopback operator is recorded as 'local-operator', authenticated: false.
// The client's own contact is kept as a stated field, marked unverified. The authorisation is signed at once with
// Chandra's receipt key (an SVA-ER/1 receipt, checkable offline).
//
// checkTarget() decides; guardedRequest() checks BEFORE it opens any connection, and never follows a redirect (a
// redirect may leave scope). Host names are matched as names and never resolved, so a CIDR rule covers IP targets only.
// Every decision is logged (security_scope_events) and goes into the evidence pack.
// Who may authorise a scope is Vaughn's call (PLAN.md R1-07 needsVaughn); today: a token with the admin scope, or the
// local operator on loopback.
import { randomUUID } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { db } from '../db.js';
import { signDocument } from './signed-doc.js';

db.exec(`CREATE TABLE IF NOT EXISTS security_engagements (id TEXT PRIMARY KEY, client TEXT NOT NULL, title TEXT, targets TEXT NOT NULL, exclude TEXT NOT NULL,
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, status TEXT NOT NULL, authorised_by TEXT NOT NULL, authenticated INTEGER NOT NULL, via TEXT, token_id TEXT,
  client_contact TEXT, notes TEXT, authorisation TEXT, revoked_at INTEGER, revoked_by TEXT, created_at INTEGER NOT NULL)`);
db.exec(`CREATE TABLE IF NOT EXISTS security_scope_events (id INTEGER PRIMARY KEY AUTOINCREMENT, engagement_id TEXT NOT NULL, at INTEGER NOT NULL,
  target TEXT NOT NULL, allowed INTEGER NOT NULL, reason TEXT, purpose TEXT)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_scope_events_eng ON security_scope_events(engagement_id)`);

export const MAX_WINDOW_MS = 90 * 24 * 3_600_000;
export const MAX_TARGETS = 200;
const MIN_PREFIX = 8;     // a CIDR wider than /8 is refused as too wide to be a real authorisation

const clip = (s, n) => String(s ?? '').slice(0, n);
const toMs = v => (v == null || v === '' ? NaN : typeof v === 'number' ? v : /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v)));
const ipNum = ip => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** A target as typed → { kind: 'host' | 'ip' | 'url', host, scheme?, port?, path? } or null. */
export function parseTarget(input) {
  const s = String(input ?? '').trim();
  if (!s || s.length > 2048) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let u; try { u = new URL(s); } catch (_) { return null; }
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    return { kind: 'url', host, scheme: u.protocol.slice(0, -1), port: u.port || (u.protocol === 'https:' ? '443' : '80'), path: u.pathname || '/' };
  }
  const host = s.toLowerCase().replace(/\.$/, '');
  if (isIPv4(host)) return { kind: 'ip', host };
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) return null;
  return { kind: 'host', host };
}

/** A scope rule as typed → { kind: 'host' | 'wildcard' | 'cidr' | 'url', … }; throws with a reason. */
export function parseRule(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (!s) throw err('empty target');
  const cidr = s.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (cidr) {
    const bits = Number(cidr[2]);
    if (!isIPv4(cidr[1]) || bits > 32) throw err(`not a CIDR range: ${input}`);
    if (bits < MIN_PREFIX) throw err(`range too wide to authorise: ${input} (narrower than /${MIN_PREFIX} only)`);
    const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
    return { kind: 'cidr', text: s, base: (ipNum(cidr[1]) & mask) >>> 0, mask };
  }
  if (s.startsWith('*.')) {
    const t = parseTarget(s.slice(2));
    if (!t || t.kind !== 'host' || !t.host.includes('.')) throw err(`not a wildcard host: ${input}`);
    return { kind: 'wildcard', text: s, host: t.host };
  }
  const t = parseTarget(input);
  if (!t) throw err(`not a host, IPv4 address, CIDR range or http(s) URL: ${input}`);
  if (t.kind === 'url') { const path = t.path.endsWith('/') ? t.path : t.path + '/'; return { kind: 'url', text: `${t.scheme}://${t.host}:${t.port}${path}`, ...t, path }; }
  return { kind: t.kind === 'ip' ? 'ip' : 'host', text: t.host, host: t.host };
}

/** Does one rule cover a parsed target? */
export function ruleCovers(rule, t) {
  if (!t) return false;
  switch (rule.kind) {
    case 'host': case 'ip': return t.host === rule.host;
    case 'wildcard': return t.host.endsWith('.' + rule.host);
    case 'cidr': return isIPv4(t.host) && ((ipNum(t.host) & rule.mask) >>> 0) === rule.base;
    case 'url': {
      if (t.kind !== 'url' || t.host !== rule.host || t.scheme !== rule.scheme || t.port !== rule.port) return false;
      const p = t.path.endsWith('/') ? t.path : t.path + '/';
      return p.startsWith(rule.path);
    }
    default: return false;
  }
}

function row(id) { return db.prepare('SELECT * FROM security_engagements WHERE id = ?').get(String(id)); }
const view = (r, full = false) => r && {
  id: r.id, client: r.client, title: r.title, targets: JSON.parse(r.targets), exclude: JSON.parse(r.exclude),
  startsAt: r.starts_at, endsAt: r.ends_at, status: r.status, authorisedBy: r.authorised_by, authenticated: !!r.authenticated, via: r.via, tokenId: r.token_id,
  clientContact: r.client_contact ? { value: r.client_contact, verified: false } : null, notes: r.notes, revokedAt: r.revoked_at, revokedBy: r.revoked_by,
  createdAt: r.created_at, ...(full ? { authorisation: r.authorisation ? JSON.parse(r.authorisation) : null } : {}),
};
export const getEngagement = (id, { full = false } = {}) => view(row(id), full);
export function listEngagements({ limit = 50 } = {}) {
  const n = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  return db.prepare('SELECT * FROM security_engagements ORDER BY created_at DESC LIMIT ?').all(n).map(r => view(r));
}

/** Who is authorising: the authenticated principal, else the loopback operator. Never a caller-written name. */
function actor(principal) {
  return principal?.userId
    ? { by: String(principal.userId), authenticated: 1, via: principal.via || null, tokenId: principal.tokenId || null }
    : { by: 'local-operator', authenticated: 0, via: 'loopback-unauthenticated', tokenId: null };
}

/** Record and sign an engagement. Throws (status 400) with the reason when it is not a usable authorisation. */
export function createEngagement(input = {}, { principal = null, now = Date.now() } = {}) {
  const client = clip(input.client, 200).trim();
  if (!client) throw err('client is required');
  const targets = Array.isArray(input.targets) ? input.targets : [];
  if (!targets.length) throw err('at least one target is required');
  if (targets.length > MAX_TARGETS) throw err(`at most ${MAX_TARGETS} targets`);
  const rules = targets.map(parseRule), excl = (Array.isArray(input.exclude) ? input.exclude : []).slice(0, MAX_TARGETS).map(parseRule);
  const startsAt = toMs(input.startsAt), endsAt = toMs(input.endsAt);
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || endsAt <= startsAt) throw err('a window is required: startsAt before endsAt');
  if (endsAt - startsAt > MAX_WINDOW_MS) throw err('the window is longer than 90 days');
  if (endsAt <= now) throw err('the window has already ended');
  const a = actor(principal), id = 'eng-' + randomUUID().slice(0, 12);
  const record = { id, client, title: clip(input.title, 200) || null, targets: rules.map(r => r.text), exclude: excl.map(r => r.text),
    startsAt, endsAt, authorisedBy: a.by, authenticated: !!a.authenticated, via: a.via, tokenId: a.tokenId,
    clientContact: input.clientContact ? { value: clip(input.clientContact, 200), verified: false } : null, createdAt: now };
  const signed = signDocument({ spec: 'chandra-engagement/1', id, body: record, entries: [{ kind: 'engagement.authorised', data: { engagementId: id, authorisedBy: a.by, authenticated: !!a.authenticated } }] });
  db.prepare(`INSERT INTO security_engagements (id, client, title, targets, exclude, starts_at, ends_at, status, authorised_by, authenticated, via, token_id, client_contact, notes, authorisation, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, client, record.title, JSON.stringify(record.targets), JSON.stringify(record.exclude), startsAt, endsAt,
    a.by, a.authenticated, a.via, a.tokenId, record.clientContact?.value || null, clip(input.notes, 2000) || null,
    JSON.stringify({ body: record, receipt: signed.receipt, deliverable: signed.deliverable }), now);
  return getEngagement(id);
}

export function revokeEngagement(id, { principal = null, now = Date.now() } = {}) {
  const r = row(id);
  if (!r) throw err('no such engagement', 404);
  db.prepare(`UPDATE security_engagements SET status = 'revoked', revoked_at = ?, revoked_by = ? WHERE id = ?`).run(now, actor(principal).by, r.id);
  return getEngagement(r.id);
}

/** Is this target in the engagement's scope right now? Logged either way. */
export function checkTarget(engagementId, target, { now = Date.now(), purpose = 'check', log = true } = {}) {
  const decide = () => {
    const r = row(engagementId);
    if (!r) return { allowed: false, reason: 'no such engagement' };
    if (r.status === 'revoked') return { allowed: false, reason: 'engagement revoked' };
    if (now < r.starts_at) return { allowed: false, reason: 'engagement window not started' };
    if (now >= r.ends_at) return { allowed: false, reason: 'engagement window expired' };
    const t = parseTarget(target);
    if (!t) return { allowed: false, reason: 'not a host, IPv4 address or http(s) URL' };
    const ex = JSON.parse(r.exclude).map(parseRule).find(x => ruleCovers(x, t));
    if (ex) return { allowed: false, reason: `excluded by ${ex.text}` };
    const hit = JSON.parse(r.targets).map(parseRule).find(x => ruleCovers(x, t));
    return hit ? { allowed: true, reason: `in scope by ${hit.text}` } : { allowed: false, reason: 'out of scope' };
  };
  const d = decide();
  if (log && row(engagementId)) {
    try { db.prepare('INSERT INTO security_scope_events (engagement_id, at, target, allowed, reason, purpose) VALUES (?, ?, ?, ?, ?, ?)').run(String(engagementId), now, clip(target, 500), d.allowed ? 1 : 0, d.reason, clip(purpose, 80)); }
    catch (e) { console.error('[security] scope log:', e.message); }
  }
  return { engagementId: String(engagementId), target: clip(target, 500), ...d };
}

export function scopeEvents(engagementId, { limit = 1000 } = {}) {
  return db.prepare('SELECT at, target, allowed, reason, purpose FROM security_scope_events WHERE engagement_id = ? ORDER BY id ASC LIMIT ?')
    .all(String(engagementId), Math.min(10_000, Math.max(1, parseInt(limit, 10) || 1000))).map(e => ({ ...e, allowed: !!e.allowed }));
}

/**
 * The only way a security tool should reach a client target: scope is checked first, and a refused target never
 * reaches fetchImpl. Redirects are returned, not followed. 15 s timeout by default.
 */
export async function guardedRequest(engagementId, url, { fetchImpl = fetch, method = 'GET', headers = {}, body = undefined, timeoutMs = 15_000, now = Date.now(), purpose = 'request' } = {}) {
  const t = parseTarget(url);
  if (!t || t.kind !== 'url') throw err('guardedRequest needs an http(s) URL');
  const d = checkTarget(engagementId, url, { now, purpose });
  if (!d.allowed) throw Object.assign(err(`refused before sending: ${d.reason}`, 403), { scope: d });
  return fetchImpl(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(Math.min(120_000, Math.max(1000, timeoutMs))) });
}
