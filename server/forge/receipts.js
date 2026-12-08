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

export const MAX_HARDWARE_CHARS = 100;
export const MAX_DETAIL_BYTES = 16 * 1024;

/** A refusal of the caller's input (the route answers 400). Anything else thrown while minting is a server fault (500). */
export class ForgeValidationError extends Error {
  constructor(message) { super(message); this.name = 'ForgeValidationError'; this.validation = true; }
}
const invalid = m => { throw new ForgeValidationError(m); };

/** The gate in front of recordRun: throws on a bad host, wall time or hardware; bad token counts become null; the rate is finite or null. */
export function normalizeTiming(t = {}) {
  if (!isForgeHost(t.host)) invalid(`bad host ${String(t.host).slice(0, 80)}`);
  const wallSeconds = typeof t.wallSeconds === 'number' ? t.wallSeconds : (t.wallSeconds == null || t.wallSeconds === '' ? NaN : Number(t.wallSeconds));
  if (!Number.isFinite(wallSeconds) || wallSeconds < 0) invalid('wallSeconds must be a finite number of seconds, zero or more');
  const hardware = t.hardware == null ? null : String(t.hardware);
  if (hardware != null && hardware.length > MAX_HARDWARE_CHARS) invalid(`hardware must be ${MAX_HARDWARE_CHARS} characters at most`);
  const tokensIn = count(t.tokensIn), tokensOut = count(t.tokensOut);
  const rate = tokensOut > 0 && wallSeconds > 0 ? tokensOut / wallSeconds : null;
  return { host: t.host, hardware, wallSeconds, tokensIn, tokensOut, tokensPerSecond: Number.isFinite(rate) ? rate : null };
}

/**
 * Mint one chained, signed receipt for a forge step and record its timing. Input is checked first, so a refusal writes nothing.
 * Once the receipt is minted it is never reported as a failure: if the forge_runs row cannot be written, the result says so
 * in runRecordError (forgeRunId null) and the receipt stands. `deps` is a test seam (recordRun, appendChainedReceipt).
 */
export function mintForgeReceipt({ step, subject, artifactSha256, timing, detail = {}, entityId = null } = {}, deps = {}) {
  const { recordRun: record = recordRun, appendChainedReceipt: append = appendChainedReceipt } = deps;
  if (!FORGE_STEPS.includes(step)) invalid(`unknown step ${String(step).slice(0, 40)}`);
  if (!subject || !String(subject).trim()) invalid('a forge receipt needs a subject');
  const t = normalizeTiming(timing);
  let detailJson;
  try { detailJson = JSON.stringify(detail ?? {}); } catch (e) { invalid(`detail is not JSON (${e.message})`); }
  if (Buffer.byteLength(detailJson ?? '', 'utf8') > MAX_DETAIL_BYTES) invalid(`detail must be ${MAX_DETAIL_BYTES / 1024} KB of JSON at most`);
  const runId = `forge_${step}_${randomBytes(4).toString('hex')}`;
  const rSan = { step, subject: String(subject), artifactSha256: artifactSha256 ?? null, timing: t, detail };
  const id = append(
    { kind: 'forge', runId, approvalId: null, agentId: null, toolCalls: 0, approvals: 0, refusals: 0, decision: step, t: Date.now() },
    chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `forge_${step}_${subject}`, rSan: { ...rSan, chain }, events: [], keypair: signingKey() }));
  try {
    const run = record({ step, host: t.host, hardware: t.hardware, wallSeconds: t.wallSeconds, tokensIn: t.tokensIn, tokensOut: t.tokensOut,
      entityId, receiptId: id, detail: { subject: String(subject), runId } });
    return { id, runId, forgeRunId: run };
  } catch (e) {
    const runRecordError = String(e?.message || e).slice(0, 300);
    console.error(`[forge] receipt ${id} minted but its forge_runs row was not written: ${runRecordError}`);
    return { id, runId, forgeRunId: null, runRecordError };
  }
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
