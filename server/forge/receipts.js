// Model Forge receipts: every forge step gets a signed SVA-ER/1 receipt in Chandra's chained receipt table,
// carrying its timing, and a matching forge_runs row that points back at the receipt.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mintSvaEr1 } from '@eyeoverthink/sva-gate/receipt';
import { appendChainedReceipt, getReceipt, signingKey } from '../fleet/receipts.js';
import { FORGE_STEPS, isForgeHost, recordRun } from './store.js';

const count = v => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** The gate in front of recordRun: throws on a bad host or wall time; bad token counts become null; the rate is finite or null. */
export function normalizeTiming(t = {}) {
  if (!isForgeHost(t.host)) throw new Error(`bad host ${String(t.host)}`);
  const wallSeconds = typeof t.wallSeconds === 'number' ? t.wallSeconds : (t.wallSeconds == null || t.wallSeconds === '' ? NaN : Number(t.wallSeconds));
  if (!Number.isFinite(wallSeconds) || wallSeconds < 0) throw new Error('wallSeconds must be a finite number of seconds, zero or more');
  const tokensIn = count(t.tokensIn), tokensOut = count(t.tokensOut);
  const rate = tokensOut > 0 && wallSeconds > 0 ? tokensOut / wallSeconds : null;
  return { host: t.host, hardware: t.hardware == null ? null : String(t.hardware), wallSeconds, tokensIn, tokensOut, tokensPerSecond: Number.isFinite(rate) ? rate : null };
}

/** Mint one chained, signed receipt for a forge step and record its timing. Timing is checked first, so a refusal writes nothing. */
export function mintForgeReceipt({ step, subject, artifactSha256, timing, detail = {}, entityId = null } = {}) {
  if (!FORGE_STEPS.includes(step)) throw new Error(`unknown step ${step}`);
  if (!subject || !String(subject).trim()) throw new Error('a forge receipt needs a subject');
  const t = normalizeTiming(timing);
  const runId = `forge_${step}_${randomBytes(4).toString('hex')}`;
  const rSan = { step, subject: String(subject), artifactSha256: artifactSha256 ?? null, timing: t, detail };
  const id = appendChainedReceipt(
    { kind: 'forge', runId, approvalId: null, agentId: null, toolCalls: 0, approvals: 0, refusals: 0, decision: step, t: Date.now() },
    chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `forge_${step}_${subject}`, rSan: { ...rSan, chain }, events: [], keypair: signingKey() }));
  const run = recordRun({ step, host: t.host, hardware: t.hardware, wallSeconds: t.wallSeconds, tokensIn: t.tokensIn, tokensOut: t.tokensOut,
    entityId, receiptId: id, detail: { subject: String(subject), runId } });
  return { id, runId, forgeRunId: run };
}

/** Write <dir>/<id>.json in the shape GET /api/receipts/:id uses. */
export function exportForgeReceipt(id, dir) {
  const r = getReceipt(id);
  if (!r) throw new Error(`no receipt ${id}`);
  const k = signingKey().publicKeyHex;
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.json`);
  writeFileSync(file, JSON.stringify({ receipt: r.receipt, deliverable: r.deliverable, publicKeyHex: k,
    howToVerify: `Save "receipt" as receipt.json and "deliverable" as deliverable.txt, then: npx @eyeoverthink/ai-receipt verify receipt.json deliverable.txt --key ${k}` }, null, 2));
  return file;
}
