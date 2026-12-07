// Tool-call receipts — every approved or declined action, and every agent run's tool calls, as signed SVA-ER/1
// receipts (@eyeoverthink/sva-gate) that anyone can check offline with Chandra's public key.
//
// Two kinds:
//   approval — minted the moment a person approves or declines a tool call: what was asked (tool + SHA-256 of the
//              arguments), who decided, and, when it ran, the SHA-256 of the result.
//   run      — minted when an agent run ends: one signed Merkle entry per tool call (refusals included), and the
//              deliverable is the SHA-256 of the reply the person saw.
// Receipts hold hashes, never arguments or results, so one can be handed to anyone without leaking what was in it.
// The signing key is Chandra's own (data/receipts/signing-key.json, never logged); only the public key is served.
// A receipt proves what Chandra's process recorded and signed; it cannot prove the process was honest before signing.
//
// Tool calls are collected in memory per run and written once, when the run ends (one INSERT, not one per call);
// calls of a run that is in flight when the server stops are not receipted.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mintSvaEr1, verifyAnyReceipt, keypairFromSeedHex, generateEd25519Keypair, canonical } from '@eyeoverthink/sva-gate/receipt';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';

const DIR = join(DATA_DIR, 'receipts');
const KEY_FILE = join(DIR, 'signing-key.json');
const sha = s => createHash('sha256').update(typeof s === 'string' ? s : canonical(s ?? null)).digest('hex');
const now = () => Date.now();

db.exec(`CREATE TABLE IF NOT EXISTS tool_receipts (id TEXT PRIMARY KEY, kind TEXT, run_id TEXT, approval_id TEXT, agent_id TEXT,
  tool_calls INTEGER, approvals INTEGER, refusals INTEGER, decision TEXT, receipt TEXT, deliverable TEXT, created_at INTEGER)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_receipts_run ON tool_receipts(run_id)`);

let kp = null;
/** Chandra's receipt signing key: made once, kept beside the database. */
export function signingKey() {
  if (kp) return kp;
  mkdirSync(DIR, { recursive: true });
  if (existsSync(KEY_FILE)) {
    const k = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
    kp = keypairFromSeedHex(k.seedHex);
  } else {
    kp = generateEd25519Keypair();
    writeFileSync(KEY_FILE, JSON.stringify({ seedHex: kp.seedHex, publicKeyHex: kp.publicKeyHex, fxId: kp.fxId, createdAt: new Date().toISOString(),
      note: 'Chandra tool-call receipt signing key. Private: never share this file. The public key is served at /api/receipts/key.' }, null, 1), { encoding: 'utf8', mode: 0o600 });
  }
  return kp;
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
    const { receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `approval_${approvalId}`, rSan, events, keypair: k });
    const id = 'rc-' + randomUUID().slice(0, 12);
    db.prepare(`INSERT INTO tool_receipts (id, kind, run_id, approval_id, agent_id, tool_calls, approvals, refusals, decision, receipt, deliverable, created_at)
      VALUES (?, 'approval', ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)`).run(id, runId || null, approvalId, agentId, decision === 'approved' ? 1 : 0, decision, JSON.stringify(receipt), deliverable, t);
    return id;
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
    const { receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `run_${runId}`, rSan, events: p.events, keypair: k });
    const id = 'rc-' + randomUUID().slice(0, 12);
    db.prepare(`INSERT INTO tool_receipts (id, kind, run_id, approval_id, agent_id, tool_calls, approvals, refusals, decision, receipt, deliverable, created_at)
      VALUES (?, 'run', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, runId, rSan.agent, calls.length, approvals, refusals, status, JSON.stringify(receipt), deliverable, t);
    return id;
  } catch (e) { console.error('[receipts] run:', e.message); return null; }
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
