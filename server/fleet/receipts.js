// Tool-call receipts — every approved or declined action, and every agent run's tool calls, as signed SVA-ER/1
// receipts (@eyeoverthink/sva-gate) that anyone can check offline with Chandra's public key.
//
// Two kinds:
//   approval — minted the moment a person approves or declines a tool call: what was asked (tool + SHA-256 of the
//              arguments), who decided, and, when it ran, the SHA-256 of the result.
//   run      — minted when an agent run ends: one signed Merkle entry per tool call (refusals included), and the
//              deliverable is the SHA-256 of the reply the person saw.
// Receipts hold hashes, never arguments or results, so one can be handed to anyone without leaking what was in it.
// The signing key is Chandra's own (data/keys/receipt-signing-key.json, DPAPI-wrapped on Windows, never logged); only the public key is served.
// A receipt proves what Chandra's process recorded and signed; it cannot prove the process was honest before signing.
//
// Tool calls are collected in memory per run and written once, when the run ends (one INSERT, not one per call);
// calls of a run that is in flight when the server stops are not receipted.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEYS_DIR, ensureKeysDir, sealSecret, shredFile, unsealSecret, writeSecretFile } from '../key-store.js';
import { createHash, randomUUID, sign as edSign, verify as edVerify } from 'node:crypto';
import { mintSvaEr1, verifyAnyReceipt, keypairFromSeedHex, generateEd25519Keypair, canonical } from '@eyeoverthink/sva-gate/receipt';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';

// 2026-12-07 (red-team r3 V2): the seed moved from data/receipts/signing-key.json (readable by every local user and by
// the agent's workspace.read) to data/keys/receipt-signing-key.json: owner-only ACL, and DPAPI-wrapped on Windows.
// The old file is migrated on first use with the same seed (receipts signed before still verify), then deleted.
const LEGACY_KEY_FILE = join(DATA_DIR, 'receipts', 'signing-key.json');
const KEY_NAME = 'receipt-signing-key.json';
const sha = s => createHash('sha256').update(typeof s === 'string' ? s : canonical(s ?? null)).digest('hex');
const now = () => Date.now();

db.exec(`CREATE TABLE IF NOT EXISTS tool_receipts (id TEXT PRIMARY KEY, kind TEXT, run_id TEXT, approval_id TEXT, agent_id TEXT,
  tool_calls INTEGER, approvals INTEGER, refusals INTEGER, decision TEXT, receipt TEXT, deliverable TEXT, created_at INTEGER)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_receipts_run ON tool_receipts(run_id)`);
// V7 (2026-12-07): receipts are chained. Each new row stores the SHA-256 of the previous row's receipt (prev_hash) and
// its own (hash), and the hash is also signed inside the receipt (rSan.prevHash), so deleting or reordering a row is
// detected by verifyChain(). Rows from before the chain have NULL here and still verify one by one.
for (const col of ['prev_hash TEXT', 'hash TEXT', 'seq INTEGER']) {
  try { db.exec(`ALTER TABLE tool_receipts ADD COLUMN ${col}`); } catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_receipts_seq ON tool_receipts(seq)`);

let kp = null;
/** Chandra's receipt signing key: made once (or migrated from the old file), kept in data/keys. */
export function signingKey() {
  if (kp) return kp;
  const file = join(KEYS_DIR, KEY_NAME);
  if (existsSync(file)) {
    const k = JSON.parse(readFileSync(file, 'utf8'));
    const next = keypairFromSeedHex(unsealSecret(k.seed).toString('hex'));
    if (k.publicKeyHex && next.publicKeyHex !== k.publicKeyHex) throw new Error('receipt signing key does not match its stored public key');
    kp = next;
    if (existsSync(LEGACY_KEY_FILE)) shredFile(LEGACY_KEY_FILE);   // an interrupted migration left the old copy
    return kp;
  }
  let seedHex, createdAt = new Date().toISOString(), migratedFrom = null;
  if (existsSync(LEGACY_KEY_FILE)) {
    const old = JSON.parse(readFileSync(LEGACY_KEY_FILE, 'utf8'));
    if (!/^[0-9a-f]{64}$/i.test(old.seedHex || '')) throw new Error('legacy receipt signing key is malformed; left in place');
    seedHex = old.seedHex; createdAt = old.createdAt || createdAt; migratedFrom = 'data/receipts/signing-key.json';
  } else seedHex = generateEd25519Keypair().seedHex;
  const next = keypairFromSeedHex(seedHex);
  writeSecretFile(KEY_NAME, JSON.stringify({ v: 2, publicKeyHex: next.publicKeyHex, fxId: next.fxId, createdAt, ...(migratedFrom ? { migratedFrom, migratedAt: new Date().toISOString() } : {}),
    seed: sealSecret(Buffer.from(seedHex, 'hex')),
    note: 'Chandra tool-call receipt signing key. Private: never share this file. The public key is served at /api/receipts/key.' }, null, 1));
  // read it back through the same path before the old copy goes
  const back = JSON.parse(readFileSync(file, 'utf8'));
  if (unsealSecret(back.seed).toString('hex') !== seedHex.toLowerCase()) throw new Error('receipt signing key did not round-trip; old key left in place');
  if (migratedFrom) shredFile(LEGACY_KEY_FILE);
  kp = next;
  return kp;
}
/** Where the key lives and how it is protected (no secret). */
export function signingKeyInfo() {
  const file = join(KEYS_DIR, KEY_NAME);
  signingKey();
  const k = JSON.parse(readFileSync(file, 'utf8'));
  return { file, protection: k.seed?.protection, publicKeyHex: k.publicKeyHex, migratedFrom: k.migratedFrom || null };
}
export const publicKey = () => ({ publicKeyHex: signingKey().publicKeyHex, fxId: signingKey().fxId, spec: 'sva-er/1', library: '@eyeoverthink/sva-gate 2.0.1' });

const iso = t => new Date(t).toISOString();
const pending = new Map();     // runId -> { agentId, events: [] }

/**
 * A policy event of a run (a clinical-advice block, the privacy seal's count), for the run's receipt. `data` must hold
 * counts, rule ids and hashes only, never the text that was blocked or sealed. Never throws.
 */
export function noteRunEvent(runId, kind, data = {}, agentId = null) {
  try {
    if (!runId || !kind) return;
    const p = pending.get(runId) || { agentId, events: [] };
    if (agentId && !p.agentId) p.agentId = agentId;
    p.events.push({ kind: String(kind), ts: iso(now()), actor: p.agentId || 'chandra', data });
    if (p.events.length <= 500) pending.set(runId, p);
  } catch (e) { console.error('[receipts] event:', e.message); }
}

/** One tool call (or refusal) of a run, by hash. Never throws. */
export function noteToolCall(runId, { tool, args, result, ms = null, refused = null, approvalId = null, approvedBy = null, agentId = null } = {}) {
  try {
    if (!runId || !tool) return;
    const p = pending.get(runId) || { agentId, events: [] };
    if (agentId && !p.agentId) p.agentId = agentId;
    const data = { tool: String(tool), argsSha256: sha(args ?? {}) };
    if (refused) data.refused = String(refused).slice(0, 200);
    else { data.resultSha256 = sha(result ?? null); data.ok = !result?.error; if (ms != null) data.ms = ms; }
    if (approvalId) { data.approvalId = approvalId; data.approvedBy = approvedBy || 'human'; }
    p.events.push({ kind: refused ? 'tool.refused' : 'tool.call', ts: iso(now()), actor: p.agentId || 'chandra', data });
    if (p.events.length <= 500) pending.set(runId, p);
  } catch (e) { console.error('[receipts] note:', e.message); }
}

/** A decision on an approval, minted at once. Never throws; returns the receipt id or null. */
export function receiptForApproval({ approvalId, runId, tool, args, decision, result = null, ms = null, decidedBy = 'operator', decidedVia = null, agentId = null, requestedAt = null }) {
  try {
    const k = signingKey(), t = now();
    const argsSha256 = sha(args ?? {});
    const events = [
      { kind: 'approval.requested', ts: iso(requestedAt || t), actor: agentId || 'chandra', data: { approvalId, runId, tool, argsSha256 } },
      { kind: 'approval.decided', ts: iso(t), actor: decidedBy, data: { approvalId, decision, ...(decidedVia ? { via: decidedVia.via, tokenId: decidedVia.tokenId } : {}) } },
    ];
    const rSan = { approvalId, runId, tool, argsSha256, decision, executed: decision === 'approved' };
    if (decision === 'approved') {
      rSan.resultSha256 = sha(result ?? null); rSan.ok = !result?.error;
      events.push({ kind: 'tool.call', ts: iso(now()), actor: agentId || 'chandra', data: { tool, argsSha256, resultSha256: rSan.resultSha256, ok: rSan.ok, ...(ms != null ? { ms } : {}), approvedBy: 'human' } });
    }
    return appendChainedReceipt({ kind: 'approval', runId: runId || null, approvalId, agentId, toolCalls: decision === 'approved' ? 1 : 0, approvals: 1, refusals: 0, decision, t },
      chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `approval_${approvalId}`, rSan: { ...rSan, chain }, events, keypair: k }));
  } catch (e) { console.error('[receipts] approval:', e.message); return null; }
}

/** When a run ends: one receipt for all its tool calls, bound to the reply. Never throws. */
export function receiptForRun(runId, { status = 'done', reply = '', agentId = null } = {}) {
  try {
    const p = pending.get(runId);
    pending.delete(runId);
    if (!p || !p.events.length) return null;
    const k = signingKey(), t = now();
    const calls = p.events.filter(e => e.kind === 'tool.call'), refusals = p.events.filter(e => e.kind === 'tool.refused').length;
    const approvals = calls.filter(e => e.data.approvalId).length;
    const rSan = { runId, agent: agentId || p.agentId || null, status, toolCalls: calls.length, refusals, approvals, replySha256: sha(String(reply || '')) };
    // policy events (2026-12-07): counts only — how many values the privacy seal replaced, how many replies or requests
    // the clinical guardrail blocked
    const sealed = p.events.filter(e => e.kind === 'privacy.sealed').reduce((n, e) => n + (Number(e.data?.redactions) || 0), 0);
    const blocks = p.events.filter(e => e.kind === 'policy.clinical.blocked').length;
    if (sealed) rSan.redactions = sealed;
    if (blocks) rSan.policyBlocks = blocks;
    return appendChainedReceipt({ kind: 'run', runId, approvalId: null, agentId: rSan.agent, toolCalls: calls.length, approvals, refusals, decision: status, t },
      chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `run_${runId}`, rSan: { ...rSan, chain }, events: p.events, keypair: k }));
  } catch (e) { console.error('[receipts] run:', e.message); return null; }
}

/**
 * An admin-scope write (gauntlet r6 M-1, 2026-12-08): who did it (the token's principal, or which local operator path),
 * the route, a SHA-256 of the request body (never the body: settings and token requests carry secrets), the HTTP status
 * and any non-secret detail the route attached (e.g. a new token's id, name and scopes). Kind 'admin_audit', chained
 * and signed like every receipt. Never throws; returns the receipt id or null.
 */
export function receiptForAdminWrite({ principal, via = null, tokenId = null, method, route, body = null, status, detail = null }) {
  try {
    const k = signingKey(), t = now();
    const who = String(principal || 'unknown').slice(0, 80);
    const rSan = { principal: who, method: String(method || '').toUpperCase(), route: String(route || '').slice(0, 300), bodySha256: sha(body ?? null), status: Number(status) || 0, outcome: Number(status) < 400 ? 'ok' : 'failed' };
    if (via) rSan.via = String(via).slice(0, 40);
    if (tokenId) rSan.tokenId = String(tokenId).slice(0, 80);
    if (detail && typeof detail === 'object') rSan.detail = detail;
    const events = [{ kind: 'admin.write', ts: iso(t), actor: who, data: { method: rSan.method, route: rSan.route, bodySha256: rSan.bodySha256, status: rSan.status, ...(rSan.via ? { via: rSan.via } : {}) } }];
    return appendChainedReceipt({ kind: 'admin_audit', runId: null, approvalId: null, agentId: who, toolCalls: 0, approvals: 0, refusals: rSan.outcome === 'ok' ? 0 : 1, decision: rSan.outcome, t },
      chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `admin_${randomUUID().slice(0, 12)}`, rSan: { ...rSan, chain }, events, keypair: k }));
  } catch (e) { console.error('[receipts] admin audit:', e.message); return null; }
}

/**
 * A REFUSED admin-scope write (gauntlet r7 M-3, 2026-12-08): who tried (a token's principal, else 'anonymous'), how they
 * tried to authenticate (bearer-invalid, bearer-lacks-scope, operator-secret-mismatch, cookie-only, none …), the route,
 * the reason it was refused, a SHA-256 of the body (null when the gate ran before the body was parsed) and how many
 * identical refusals were coalesced into this one (auth.js rate-limits these). Kind 'admin_audit_denied', decision
 * 'denied', chained and signed like every receipt. Never throws; returns the receipt id or null.
 */
export function receiptForAdminDenied({ principal, authMethod = null, tokenId = null, method, route, body = null, rawBody = null, status, reason = null, coalesced = 0, overflow = 0 }) {
  try {
    const k = signingKey(), t = now();
    const who = String(principal || 'anonymous').slice(0, 80);
    // r9 M-1: a refused write's body is hashed as raw bytes (auth.js hashRefusedBody); bodyHashOf says which
    const raw = rawBody && typeof rawBody.sha256 === 'string';
    const rSan = { principal: who, method: String(method || '').toUpperCase(), route: String(route || '').slice(0, 300), bodySha256: raw ? rawBody.sha256 : sha(body ?? null), bodyParsed: body != null, bodyHashOf: raw ? 'raw-bytes' : 'parsed-json', status: Number(status) || 0, outcome: 'denied' };
    if (raw) { rSan.bodyBytes = Number(rawBody.bytes) || 0; if (rawBody.truncated) rSan.bodyTruncated = true; }
    if (authMethod) rSan.authMethod = String(authMethod).slice(0, 40);
    if (tokenId) rSan.tokenId = String(tokenId).slice(0, 80);
    if (reason) rSan.reason = String(reason).slice(0, 300);
    if (coalesced) rSan.coalesced = Number(coalesced) || 0;
    if (overflow) rSan.overflow = Number(overflow) || 0;
    const events = [{ kind: 'admin.denied', ts: iso(t), actor: who, data: { method: rSan.method, route: rSan.route, bodySha256: rSan.bodySha256, status: rSan.status, ...(rSan.authMethod ? { authMethod: rSan.authMethod } : {}), ...(rSan.reason ? { reason: rSan.reason } : {}) } }];
    return appendChainedReceipt({ kind: 'admin_audit_denied', runId: null, approvalId: null, agentId: who, toolCalls: 0, approvals: 0, refusals: 1, decision: 'denied', t },
      chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `admin_denied_${randomUUID().slice(0, 12)}`, rSan: { ...rSan, chain }, events, keypair: k }));
  } catch (e) { console.error('[receipts] admin denied audit:', e.message); return null; }
}

/**
 * Gauntlet r8 M-1 (2026-12-08): the refusals of one caller (principal + auth method + source IP) that were counted but
 * not written one by one (repeats inside a minute, or past the per-caller cap), flushed as one receipt: every route with
 * how many attempts it had in the window, how many of those got no receipt of their own, up to 20 distinct body hashes,
 * the last status and reason. Kind 'admin_audit_denied' (summary: true), decision 'denied'. Never throws.
 */
export function receiptForAdminDeniedSummary({ principal, authMethod = null, tokenId = null, ip = null, windowStart, windowEnd, routes = [], otherRoutes = 0 }) {
  try {
    const k = signingKey(), t = now();
    const who = String(principal || 'anonymous').slice(0, 80);
    const list = routes.slice(0, 50).map(r => ({ method: String(r.method || '').toUpperCase().slice(0, 10), route: String(r.route || '').slice(0, 300), count: Number(r.count) || 0, unrecorded: Number(r.unrecorded) || 0, bodySha256s: (r.bodySha256s || []).slice(0, 20).map(h => String(h).slice(0, 64)), status: Number(r.status) || 0, ...(r.reason ? { reason: String(r.reason).slice(0, 300) } : {}) }));
    const total = list.reduce((n, r) => n + r.count, 0), unrecorded = list.reduce((n, r) => n + r.unrecorded, 0);
    const rSan = { principal: who, summary: true, outcome: 'denied', windowStart: iso(windowStart), windowEnd: iso(windowEnd), total, unrecorded, routes: list, otherRoutes: Number(otherRoutes) || 0 };
    if (authMethod) rSan.authMethod = String(authMethod).slice(0, 40);
    if (tokenId) rSan.tokenId = String(tokenId).slice(0, 80);
    if (ip) rSan.ip = String(ip).slice(0, 64);
    const events = list.map(r => ({ kind: 'admin.denied.summary', ts: iso(t), actor: who, data: { method: r.method, route: r.route, count: r.count, unrecorded: r.unrecorded, status: r.status } }));
    return appendChainedReceipt({ kind: 'admin_audit_denied', runId: null, approvalId: null, agentId: who, toolCalls: 0, approvals: 0, refusals: Math.max(1, unrecorded), decision: 'denied', t },
      chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `admin_denied_sum_${randomUUID().slice(0, 12)}`, rSan: { ...rSan, chain }, events, keypair: k }));
  } catch (e) { console.error('[receipts] admin denied summary:', e.message); return null; }
}

// ── chain (V7) ──────────────────────────────────────────────────────────────────────────────────────────────────────
export const GENESIS_HASH = '0'.repeat(64);
const receiptHash = text => createHash('sha256').update(String(text)).digest('hex');
/**
 * Mint and insert one receipt as the next link: in one transaction, read the newest link, sign { seq, prevHash } into
 * the receipt (rSan.chain, so a row cannot be re-pointed without the key), store prev_hash/hash/seq. Returns the id.
 */
export const appendChainedReceipt = (row, mint) => anchorHead(insertChained(row, mint));
const insertChained = (row, mint) => db.transaction(() => {
  const last = db.prepare('SELECT seq, hash FROM tool_receipts WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1').get();
  const chain = { seq: (last?.seq || 0) + 1, prevHash: last?.hash || GENESIS_HASH };
  const { receipt, deliverable } = mint(chain);
  const text = JSON.stringify(receipt), id = 'rc-' + randomUUID().slice(0, 12);
  db.prepare(`INSERT INTO tool_receipts (id, kind, run_id, approval_id, agent_id, tool_calls, approvals, refusals, decision, receipt, deliverable, created_at, prev_hash, hash, seq)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, row.kind, row.runId, row.approvalId, row.agentId, row.toolCalls, row.approvals, row.refusals, row.decision,
    text, deliverable, row.t, chain.prevHash, receiptHash(text), chain.seq);
  return { id, seq: chain.seq, hash: receiptHash(text) };
}).immediate();

// ── chain head anchor (red-team r4 V-7, 2026-12-07) ───────────────────────────────────────────────────────────────
// The chain alone cannot show that its NEWEST rows were deleted. After every append the head (seq, hash, receipt id,
// time) is signed with the receipt key and written OUTSIDE the database to data/keys/receipt-chain-head.json (owner-only
// ACL via key-store), and the same line goes to the server log. verifyChain() compares the database with that anchor:
// a head below the anchored seq, or a row at the anchored seq with another hash, is reported. Restoring an OLDER signed
// anchor together with deleting rows is only visible against the log lines, which is why each append logs the head.
const ANCHOR_NAME = 'receipt-chain-head.json';
const anchorPayload = a => Buffer.from(canonical({ v: 1, seq: a.seq, hash: a.hash, id: a.id, at: a.at }));
function writeAnchor(head) {
  const k = signingKey();
  const a = { v: 1, seq: head.seq, hash: head.hash, id: head.id, at: new Date().toISOString() };
  a.sig = edSign(null, anchorPayload(a), k.privateKey).toString('hex');
  a.publicKeyHex = k.publicKeyHex;
  // into data/keys, whose owner-only ACL the new file inherits (no icacls per append); write then rename
  const file = join(ensureKeysDir(), ANCHOR_NAME), tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(a, null, 1)); renameSync(tmp, file);
  console.log(`[receipts] chain head seq=${a.seq} hash=${a.hash} id=${a.id} at=${a.at}`);
  return a;
}
function anchorHead(r) {
  try { writeAnchor(r); } catch (e) { console.error(`[receipts] CHAIN HEAD ANCHOR NOT WRITTEN (seq ${r.seq}): ${e.message}`); }
  return r.id;
}
/** The signed head anchor, checked against the receipt key; { present:false } when there is none. */
export function readAnchor() {
  const file = join(KEYS_DIR, ANCHOR_NAME);
  if (!existsSync(file)) return { present: false };
  let a; try { a = JSON.parse(readFileSync(file, 'utf8')); } catch { return { present: true, valid: false, why: 'unreadable' }; }
  let valid = false;
  try { valid = a.publicKeyHex === signingKey().publicKeyHex && edVerify(null, anchorPayload(a), signingKey().publicKey, Buffer.from(String(a.sig), 'hex')); } catch { valid = false; }
  return { present: true, valid, seq: a.seq, hash: a.hash, id: a.id, at: a.at };
}

/**
 * Walk the chain oldest → newest. Detects a deleted row (seq gap / prev_hash that names no row), a reordered or
 * re-pointed row (prev_hash ≠ previous hash, or ≠ the signed rSan.chain), and an edited row (hash or signature).
 * Rows from before the chain (no seq) are not part of it; check those one by one with verifyReceipt. A deleted
 * NEWEST row cannot be seen from the chain alone: the signed head anchor in data/keys (and the log line of every append)
 * is that copy kept elsewhere, and is compared here (r4 V-7).
 */
export function verifyChain({ signatures = true } = {}) {
  const rows = db.prepare('SELECT id, seq, prev_hash, hash, receipt, deliverable FROM tool_receipts WHERE seq IS NOT NULL ORDER BY seq ASC').all();
  const problems = [];
  let prev = null;
  for (const r of rows) {
    const where = `${r.id} (seq ${r.seq})`;
    const expectSeq = prev ? prev.seq + 1 : r.seq;
    if (prev && r.seq !== expectSeq) problems.push(`${where}: seq jumps from ${prev.seq} — ${r.seq - prev.seq - 1} receipt(s) missing`);
    const expectPrev = prev ? prev.hash : (r.seq === 1 ? GENESIS_HASH : r.prev_hash);
    if (r.prev_hash !== expectPrev) problems.push(`${where}: prev_hash does not match the receipt before it (deleted or reordered)`);
    if (receiptHash(r.receipt) !== r.hash) problems.push(`${where}: receipt text does not match its stored hash (edited)`);
    let signed = null;
    try { signed = JSON.parse(r.deliverable)?.chain; } catch {}
    if (!signed || signed.seq !== r.seq || signed.prevHash !== r.prev_hash) problems.push(`${where}: signed chain link does not match the row`);
    if (signatures) {
      const v = verifyReceipt(JSON.parse(r.receipt), r.deliverable);
      if (v.outcome !== 'verified') problems.push(`${where}: signature check ${v.outcome}`);
    }
    if (!prev && r.seq !== 1) problems.push(`${where}: chain starts at seq ${r.seq}, not 1 — the first receipt(s) are missing`);
    prev = r;
  }
  // r4 V-7: the anchor kept outside the database catches a deleted newest row (and a rewritten anchored row)
  let anchor = readAnchor();
  if (!anchor.present && prev) { try { writeAnchor({ seq: prev.seq, hash: prev.hash, id: prev.id }); anchor = { ...readAnchor(), created: true }; } catch (e) { anchor = { present: false, error: e.message }; } }
  if (anchor.present) {
    if (!anchor.valid) problems.push('chain head anchor (data/keys/receipt-chain-head.json) is not signed by this Chandra\'s receipt key');
    else if (!prev || anchor.seq > prev.seq) problems.push(`chain head is seq ${prev?.seq ?? 0} but the anchor says seq ${anchor.seq} (${anchor.at}): the newest ${anchor.seq - (prev?.seq ?? 0)} receipt(s) were deleted`);
    else {
      const at = rows.find(r => r.seq === anchor.seq);
      if (!at || at.hash !== anchor.hash) problems.push(`the receipt at anchored seq ${anchor.seq} does not have the anchored hash (rewritten)`);
      else if (anchor.seq < prev.seq) anchor.behind = prev.seq - anchor.seq;   // an anchor write failed after a commit; see the log
    }
  }
  return { ok: problems.length === 0, length: rows.length, head: prev ? { id: prev.id, seq: prev.seq, hash: prev.hash } : null, anchor, problems };
}

/** Verify a receipt against Chandra's own key (pinned): ok only when intact AND signed by this Chandra. */
export function verifyReceipt(receipt, deliverable = null) {
  return verifyAnyReceipt(receipt, { deliverable, expectedPublicKeys: [signingKey().publicKeyHex] });
}

const view = (r, full = false) => r && {
  id: r.id, kind: r.kind, runId: r.run_id, approvalId: r.approval_id, agentId: r.agent_id, toolCalls: r.tool_calls, approvals: r.approvals, refusals: r.refusals,
  decision: r.decision, createdAt: r.created_at, ...(full ? { receipt: JSON.parse(r.receipt), deliverable: r.deliverable } : {}),
};
export const getReceipt = id => view(db.prepare('SELECT * FROM tool_receipts WHERE id = ?').get(String(id)), true);
export function listReceipts({ limit = 20, kind = null, runId = null } = {}) {
  const n = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
  const where = [], args = [];
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  if (runId) { where.push('run_id = ?'); args.push(String(runId)); }
  return db.prepare(`SELECT * FROM tool_receipts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`).all(...args, n).map(r => view(r));
}

/** Totals for the case study, plus a re-verification of the newest receipts with the pinned key. */
export function receiptStats({ sample = 25 } = {}) {
  const t = db.prepare(`SELECT kind, COUNT(*) n, SUM(tool_calls) calls, SUM(approvals) appr, SUM(refusals) refs,
    SUM(CASE WHEN decision = 'rejected' THEN 1 ELSE 0 END) declined, MIN(created_at) first FROM tool_receipts GROUP BY kind`).all();
  const by = Object.fromEntries(t.map(r => [r.kind, r]));
  const rows = db.prepare('SELECT receipt, deliverable FROM tool_receipts ORDER BY created_at DESC LIMIT ?').all(Math.min(200, sample));
  const verified = rows.filter(r => verifyReceipt(JSON.parse(r.receipt), r.deliverable).outcome === 'verified').length;
  return {
    key: publicKey(),
    runs: { receipts: by.run?.n || 0, toolCalls: by.run?.calls || 0, refusals: by.run?.refs || 0, approvedCalls: by.run?.appr || 0 },
    approvals: { receipts: by.approval?.n || 0, approved: (by.approval?.n || 0) - (by.approval?.declined || 0), declined: by.approval?.declined || 0 },
    since: Math.min(by.run?.first || Infinity, by.approval?.first || Infinity) === Infinity ? null : Math.min(by.run?.first || Infinity, by.approval?.first || Infinity),
    selfCheck: { checked: rows.length, verified },
    inFlight: pending.size,
  };
}

export function installReceiptRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  app.get('/api/receipts/key', route((req, res) => res.json(publicKey())));
  app.get('/api/receipts/stats', route((req, res) => res.json(receiptStats())));
  app.get('/api/receipts/chain', route((req, res) => res.json(verifyChain({ signatures: req.query.signatures !== '0' }))));
  app.get('/api/receipts', route((req, res) => res.json({ receipts: listReceipts({ limit: req.query.limit, kind: req.query.kind, runId: req.query.runId }) })));
  app.post('/api/receipts/verify', route((req, res) => {
    const { receipt, deliverable = null } = req.body || {};
    if (!receipt || typeof receipt !== 'object') return res.status(400).json({ error: 'send { receipt, deliverable? }' });
    res.json(verifyReceipt(receipt, deliverable));
  }));
  app.get('/api/receipts/:id', route((req, res) => {
    const r = getReceipt(req.params.id);
    if (!r) return res.status(404).json({ error: 'no such receipt' });
    res.json({ ...r, check: verifyReceipt(r.receipt, r.deliverable),
      howToVerify: `Save "receipt" as receipt.json and "deliverable" as deliverable.txt, then: npx @eyeoverthink/ai-receipt verify receipt.json deliverable.txt --key ${signingKey().publicKeyHex}` });
  }));
}

export function createReceiptTools() {
  return [{
    name: 'receipts.status', group: 'skill', risk: 'safe',
    description: 'Signed receipts of what Chandra\'s agents did: how many tool calls and human approvals are covered by Ed25519-signed SVA-ER/1 receipts, the public key to check them with, and the newest receipts. Give a receipt id to see it and whether it verifies.',
    parameters: { type: 'object', properties: { id: { type: 'string', description: 'A receipt id (rc-…) to show' } } },
    execute: async ({ args = {} } = {}) => {
      if (args.id) { const r = getReceipt(args.id); return r ? { ...r, check: verifyReceipt(r.receipt, r.deliverable) } : { error: 'no such receipt' }; }
      return { ...receiptStats(), newest: listReceipts({ limit: 5 }) };
    },
  }];
}
