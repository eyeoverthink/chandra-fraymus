// A JSON document signed with Chandra's receipt key (server/fleet/receipts.js) as an SVA-ER/1 receipt (2026-12-07, R1-07).
//
// The body is written as canonical JSON (sorted keys, no spaces), so `sha256sum body.json` equals the bodySha256 inside
// the signed deliverable. Each entry of the document (a finding, a file, a model…) is one signed Merkle entry, derived
// from the body by the caller's entries() function, so a verifier can recompute them from the body and compare.
// The receipt checks offline with: npx @eyeoverthink/ai-receipt verify receipt.json deliverable.txt --key <public key>
// What it proves: this Chandra signed this exact body. Not that the body's claims are true.
import { createHash } from 'node:crypto';
import { mintSvaEr1, canonical } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, verifyReceipt, publicKey } from '../fleet/receipts.js';

export { canonical };
export const sha256Hex = b => createHash('sha256').update(b).digest('hex');
export const shaOf = v => sha256Hex(canonical(v ?? null));

/** Sign `body` with `entries` ([{kind, data}]); returns { bodyText, receipt, deliverable }. */
export function signDocument({ spec, id, body, entries, signedAt = new Date().toISOString() }) {
  const bodyText = canonical(body);
  const rSan = { spec, id, bodySha256: sha256Hex(bodyText), entries: entries.length, signedAt };
  const events = entries.map(e => ({ kind: e.kind, ts: signedAt, actor: 'chandra', data: e.data }));
  const { receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `${spec}_${id}`, rSan, events, keypair: signingKey(), issuedAt: signedAt });
  return { bodyText, receipt, deliverable, publicKey: publicKey() };
}

/** Check a signed document: the receipt is intact and Chandra's, the body is the one signed, every entry matches. */
export function verifyDocument({ spec, body, receipt, deliverable, entries }) {
  const checks = [];
  const add = (name, ok, detail = null) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  let r;
  try { r = verifyReceipt(receipt, deliverable); } catch (e) { r = { outcome: 'error', reason: e.message }; }
  add('receipt verifies with Chandra\'s key', r.outcome === 'verified' && r.deliverable === 'verified', r.outcome !== 'verified' ? `${r.outcome}${r.reason ? `: ${r.reason}` : ''}` : null);
  let d = null;
  try { d = JSON.parse(String(deliverable)); } catch (e) { add('deliverable is JSON', false, e.message); }
  if (d) {
    add('deliverable names the document type', d.spec === spec, d.spec);
    add('body is the one that was signed', d.bodySha256 === shaOf(body));
    const signed = (receipt?.entries || []).filter(e => e.kind !== 'mission.complete');
    let want = [];
    try { want = entries(body); } catch (e) { add('entries can be read from the body', false, e.message); }
    add('entry count matches', signed.length === want.length && d.entries === want.length, `${signed.length} signed, ${want.length} in body`);
    const strip = data => { const { missionId, ...rest } = data || {}; return rest; };
    const bad = want.findIndex((w, i) => !signed[i] || signed[i].kind !== w.kind || canonical(strip(signed[i].data)) !== canonical(w.data));
    add('every entry matches the body', bad === -1 && signed.length === want.length, bad >= 0 ? `entry ${bad + 1} (${want[bad]?.kind}) differs` : null);
  }
  return { ok: checks.every(c => c.ok), checks };
}
