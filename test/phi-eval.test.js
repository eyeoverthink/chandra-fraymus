// The PHI seal (server/privacy/phi-seal.js) on 220 synthetic intake records, test/fixtures/phi-eval.jsonl: names in any
// case (with and without the run's subject), relatives, other patients named inside tool results (calendar slots,
// records, events), DOBs, phones, emails, SSNs with dashes / spaces / full-width digits, insurance and member ids
// without an "id" keyword, street addresses, medications (generic, brand, Spanish) and diagnoses. Every declared
// identifier must be gone from what would be sent to the model. Round-3 audit 2026-12-07 found the lower-case name,
// "Insurance ABC1234567", hydroxychloroquine, a spouse's and a daughter's name and another patient's name leaking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

const rows = readFileSync(new URL('./fixtures/phi-eval.jsonl', import.meta.url), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fold = s => [...String(s)].map(ch => { const f = ch.normalize('NFKC'); return f.length === ch.length ? f : ch; }).join('');
/** Does `value` still appear in `sent`? Whole word, any case; digit ids however they are punctuated or written. */
function leaks(sent, { type, value }) {
  const text = fold(sent);
  if (new RegExp(`(?<![\\p{L}\\p{N}])${esc(fold(value))}(?![\\p{L}\\p{N}])`, 'iu').test(text)) return true;
  const digits = fold(value).replace(/\D/g, '');
  if (['PHONE', 'SSN', 'MRN', 'DOB'].includes(type) && digits.length >= 7) return new RegExp(`(?<!\\d)${digits}(?!\\d)`).test(text.replace(/(?<=\d)[\s.\-()/－]+(?=\d)/g, ''));
  return false;
}

const results = rows.map(r => {
  const seal = createPhiSeal({ mode: r.mode, subject: r.subject });
  const sent = JSON.stringify(seal.sealMessages(r.messages));
  const leaked = r.identifiers.filter(id => leaks(sent, id));
  const reply = seal.unsealText(sent);
  return { id: r.id, leaked, audit: seal.audit(seal.sealMessages(r.messages)), roundTrip: r.messages.every(m => !m.content || reply.includes(JSON.stringify(m.content).slice(1, -1).slice(0, 12))) };
});
const total = rows.reduce((n, r) => n + r.identifiers.length, 0);
const leakCount = results.reduce((n, r) => n + r.leaked.length, 0);
console.log(`phi eval: ${rows.length} records, ${total} declared identifiers, ${leakCount} leaked`);
for (const r of results.filter(r => r.leaked.length)) console.log(`  ${r.id}: ${r.leaked.map(l => `${l.type}`).join(', ')}`);

test('the eval set has at least 200 records', () => { assert.ok(rows.length >= 200); });

test('no declared identifier reaches the outgoing prompt', () => {
  assert.equal(leakCount, 0, results.filter(r => r.leaked.length).map(r => `${r.id}: ${r.leaked.map(l => l.type).join(',')}`).join(' | '));
});

test('the seal\'s own audit finds nothing left, and the placeholders unseal back', () => {
  assert.ok(results.every(r => r.audit.clean), results.filter(r => !r.audit.clean).map(r => r.id).join(', '));
  assert.ok(results.every(r => r.roundTrip));
});
