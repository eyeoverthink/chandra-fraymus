// Signed approvals file: dashboard decisions carried into CI (round 27, ruling 3).
//
// The dashboard (findings.js exportApprovals) writes { body, signature, publicKeyHex, alg }: the body lists two-admin
// public-entry approvals, confirmed accepted risks and false positives, each with the route or finding code hash it was
// given for and the names of who signed off; the signature is Ed25519 over the canonical JSON of the body, made with
// Chandra's identity key (server/fleet/receipts.js). The CLI (`--approvals <file>`) verifies it against a public key it
// trusts (never the key inside the file alone) and applies only entries whose code hash still matches the scan: an
// entry for code that changed counts again, and says so. No database, no network: this module is safe in CI.
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { safeSnippet } from './tier.js';
import { canonicalPrincipal, ONE_LINEAGE } from './principal.js';

export const APPROVALS_SPEC = 'chandra-approvals/1';
export { ONE_LINEAGE };
/** Canonical JSON: sorted object keys, no spaces. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
/** A root-independent key for a finding: rule, file and the (masked) code on its line. */
export function findingKey(f) {
  const code = String(safeSnippet(f.ruleId, f.snippet) || '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(`chandra-finding/1|${f.ruleId}|${f.file}|${code}`).digest('hex').slice(0, 24);
}
const SPKI_ED25519 = '302a300506032b6570032100';
export function verifyApprovals(doc, trustedKeyHex) {
  const key = String(trustedKeyHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return { ok: false, why: 'no trusted public key (64 hex characters): pass --approvals-key, set CHANDRA_APPROVALS_KEY, or run where Chandra\'s key is' };
  if (!doc || typeof doc !== 'object' || !doc.body || typeof doc.signature !== 'string') return { ok: false, why: 'not a signed approvals file ({ body, signature, publicKeyHex })' };
  if (doc.body.spec !== APPROVALS_SPEC) return { ok: false, why: `unknown spec ${JSON.stringify(doc.body.spec)}` };
  if (String(doc.publicKeyHex || '').toLowerCase() !== key) return { ok: false, why: 'the file was signed with a different key than the one trusted here' };
  let ok = false;
  try { ok = cryptoVerify(null, Buffer.from(canonicalJson(doc.body)), createPublicKey({ key: Buffer.from(SPKI_ED25519 + key, 'hex'), format: 'der', type: 'spki' }), Buffer.from(doc.signature, 'hex')); } catch { ok = false; }
  return ok ? { ok: true } : { ok: false, why: 'the signature does not match the body: the file was changed after it was signed' };
}
const twoPeople = (signers) => new Set((signers || []).map(canonicalPrincipal).filter(x => !x.startsWith('shared:'))).size >= 2;
const SHARED_NOTE = 'the shared local identity (the boot token, the operator secret or the page) is not a named person, so CI counts fewer than two people';
/**
 * Round 29 (ruling 3): whether CI applies one exported decision, and why not. The dashboard asks the same question
 * (findings.js view), so a decision CI will not apply reads "confirmed on dashboard; not applied in CI" there too.
 * `e` is { kind, needsTwo, independent, signers, lineage }. Returns { ok, why }.
 */
export function ciDecision(e) {
  const who = (e.signers || []).join(' and ');
  if (e.kind === 'public-entry' || e.needsTwo) {
    if (!twoPeople(e.signers)) return { ok: false, why: `fewer than two different named people signed it (${who || 'nobody'}): ${SHARED_NOTE}` };
    if (e.independent !== true) return { ok: false, why: e.lineage || ONE_LINEAGE };
  }
  return { ok: true, why: null };
}

/**
 * Apply a verified approvals body to a scanRepo() result. Returns { findings, entryResults, counts, entryCounts,
 * applied, changed, notes } with the cleared findings and entry results left out.
 */
export function applyApprovals(result, body, severityOrder = ['critical', 'high', 'medium', 'low']) {
  const notes = []; let applied = 0, changed = 0;
  const entries = result.coverage?.auth?.entries || [];
  const decls = result.coverage?.publicEntries || [];
  const clearedAt = new Set();          // "file:line" of entries a two-admin approval clears
  for (const a of (body.entries || []).filter(x => x.kind === 'public-entry')) {
    const d = decls.find(x => x.id === a.declId) || decls.find(x => x.method === a.method && x.path === a.path);
    if (!d) { notes.push(`approval of ${a.method} ${a.path}: no such declaration in this scan; not applied`); continue; }
    // round 28 (ruling 1): two signers of one administrator lineage are one sign-off; round 29: one rule with the dashboard
    const cd = ciDecision(a);
    if (!cd.ok) { notes.push(`approval of ${a.method} ${a.path} by ${(a.signers || []).join(' and ')}: ${cd.why}; approved on the dashboard, not applied in CI`); continue; }
    if (!d.bind || d.bind !== a.codeHash) { changed++; notes.push(`approval of ${a.method} ${a.path} by ${(a.signers || []).join(' and ')}: code changed since approval (route code hash ${String(d.bind).slice(0, 12)}, approved ${String(a.codeHash).slice(0, 12)}); it counts again`); continue; }
    for (const e of entries) if (e.declared?.id === d.id) clearedAt.add(`${e.file}:${e.line}`);
    applied++;
  }
  const bindAt = new Map(); for (const e of entries) if (e.bind) bindAt.set(`${e.file}:${e.line}`, e.bind);
  const decided = new Map();
  for (const a of (body.entries || []).filter(x => x.kind === 'accepted-risk' || x.kind === 'false-positive')) decided.set(a.key, a);
  const used = new Set();
  const findings = (result.findings || []).filter(f => {
    if (clearedAt.has(`${f.file}:${f.line}`) && /missing-auth$/.test(f.ruleId)) return false;
    const a = decided.get(findingKey(f));
    if (!a) return true;
    const now = f.bind ?? bindAt.get(`${f.file}:${f.line}`) ?? findingKey(f);
    if (a.codeHash !== now) { if (!used.has(a.key)) { changed++; notes.push(`${a.kind} on ${f.ruleId} at ${f.file}:${f.line} by ${(a.signers || []).join(' and ')}: code changed since the decision; it counts again`); } used.add(a.key); return true; }
    // round 29 (ruling 3): a decision CI does not apply is named, never dropped silently
    const cd = ciDecision(a);
    if (!cd.ok) { if (!used.has(a.key)) notes.push(`${a.kind} on ${f.ruleId} at ${f.file}:${f.line} by ${(a.signers || []).join(' and ')}: ${cd.why}; confirmed on the dashboard, not applied in CI, it still counts`); used.add(a.key); return true; }
    if (!used.has(a.key)) applied++;
    used.add(a.key);
    return false;
  });
  // round 29 (ruling 3): decisions for findings this scan does not have, and records CI does not use, are named too
  for (const [k, a] of decided) if (!used.has(k)) notes.push(`${a.kind} on ${a.ruleId} at ${a.file}:${a.line} by ${(a.signers || []).join(' and ')}: this scan has no such finding (the code moved or the finding is gone); nothing to apply`);
  for (const a of (body.entries || []).filter(x => x.kind === 'inventory-confirmation')) notes.push(`inventory confirmation by ${(a.signers || []).join(' and ')}: recorded on the dashboard; CI does not use it (CI counts findings and entry points)`);
  const entryResults = (result.entryResults || []).filter(r => !clearedAt.has(`${r.file}:${r.line}`));
  const zero = () => Object.fromEntries(severityOrder.map(s => [s, 0]));
  const counts = zero(), entryCounts = zero();
  for (const f of findings) if (counts[f.severity] != null) counts[f.severity]++;
  for (const r of entryResults) if (entryCounts[r.severity] != null) entryCounts[r.severity]++;
  return { findings, entryResults, counts, entryCounts, applied, changed, notes };
}
