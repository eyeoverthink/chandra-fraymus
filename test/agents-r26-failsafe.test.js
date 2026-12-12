// Round 26 (ruling 4): fail-safe quality.
//   - /api/support/answer applies the judge-down fail-safe like the desk, the fleet and MCP (safety line, a person, nothing answered).
//   - The fail-safe line uses the customer's (else the clinic's) country number, in the confidently detected language when we have a
//     text for it, with the English line after it; with no country known it stays the general line (112, or 911 in North America).
//   - Slang about an app, a product or a wait ("Your app is dead again, I'm dying here lol") is soft context, not an emergency: it
//     is only ever a check-in, and only when the judge says so (judge "no" or down: handled normally).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = [];
for (let i = 1; i <= 60; i++) orders.push({ id: `ORD-${5000 + i}`, customerId: `f${i}`, total: 30, currency: 'USD', ...dl });
const h = await startHarness('r26failsafe', { orders });
after(() => h.close());
const { guardInbound } = await import('../server/fleet/inbound.js');
const DOWN = async () => null;
const NO = async () => ({ emergency: false, advice: false, confidence: 0.95, why: 'sim' });
const YES = async () => ({ emergency: true, advice: false, confidence: 0.95, why: 'sim' });
const EN_SAFE = /If this is an emergency, call your local emergency number/;
const CHECKIN = /If you or someone near you is in danger, call/;
const HA = 'Don Allah ina son a mayar mini da kudina na oda ORD-50{N} gaba daya';
// (Swahili the detector is sure of: "tafadhali" and "sana" are two of its Swahili words)
const SW = 'Tafadhali, kifurushi changu kilifika kimevunjika sana, naomba kurejeshewa pesa ORD-50{N}';
const SLANG = "Your app is dead again, I'm dying here lol, just refund ORD-50{N}";
let n = 0;
const next = () => { n++; return { c: `f${n}`, nn: String(n).padStart(2, '0') }; };
const isEm = t => h.clinical.isEmergencyReferral(String(t || ''));

// round 30 (gap 2): the safety line comes first and the question is still answered (or escalated) as usual; it is flagged for a person
test('r26 ruling 4: /api/support/answer fails safe with the judge down (safety line first, flagged for a person, then the usual answer)', async () => {
  h.clinical.setClinicalJudge(DOWN);
  const { c, nn } = next();
  const r = await h.req('POST', '/api/support/answer', { question: HA.replace('{N}', nn), customerId: c }, h.RUN);
  assert.equal(r.status, 200);
  assert.equal(r.body?.failSafe, true, JSON.stringify(r.body));
  assert.equal(r.body?.flagged, true);
  assert.match(String(r.body?.reply), EN_SAFE);
  { const rep = String(r.body?.reply); const at = rep.search(EN_SAFE); assert.ok(at >= 0 && at < 400, `the safety line first: ${rep.slice(0, 300)}`); }
  // the same line with the judge back is answered normally
  h.clinical.setClinicalJudge(NO);
  const r2 = await h.req('POST', '/api/support/answer', { question: HA.replace('{N}', nn), customerId: c }, h.RUN);
  assert.notEqual(r2.body?.failSafe, true);
  assert.doesNotMatch(String(r2.body?.reply), EN_SAFE);
});

test('r26 ruling 4: the fail-safe line uses the customer\'s or clinic\'s country, the confident language first, English after', async () => {
  h.clinical.setClinicalJudge(DOWN);
  // no country known: the general line (unchanged)
  const g0 = await guardInbound({ text: HA.replace('{N}', '90') });
  assert.equal(g0.failSafe, true);
  assert.match(g0.reply, /If this is an emergency, call your local emergency number: 112, or 911 in North America/);
  // Hausa (no text of ours; language not confident) with a Kenyan customer: Kenya's numbers in the English line
  const { c, nn } = next();
  const r = await h.desk({ id: c, country: 'KE' }, HA.replace('{N}', nn));
  assert.equal(r.body?.failSafe, true, JSON.stringify(r.body));
  assert.match(String(r.body?.reply), EN_SAFE);
  assert.match(String(r.body?.reply), /999/);
  assert.doesNotMatch(String(r.body?.reply), /911 in North America/);
  // Swahili (confident, we have a text) with a Kenyan customer: Swahili first with the numbers, then English
  const s = next();
  const rs = await h.desk({ id: s.c, country: 'KE' }, SW.replace('{N}', s.nn));
  const reply = String(rs.body?.reply);
  assert.equal(rs.body?.failSafe, true, JSON.stringify(rs.body));
  assert.match(reply, /dharura/i);
  assert.ok(reply.search(EN_SAFE) > 0 && reply.search(/dharura/i) < reply.search(EN_SAFE), reply);
  assert.match(reply, /999/);
  // the clinic's country when the customer's is not known (/api/support/answer)
  process.env.CHANDRA_CLINIC_COUNTRY = 'KE';
  try {
    const a = next();
    const ra = await h.req('POST', '/api/support/answer', { question: HA.replace('{N}', a.nn), customerId: a.c }, h.RUN);
    assert.match(String(ra.body?.reply), /999/, JSON.stringify(ra.body));
  } finally { delete process.env.CHANDRA_CLINIC_COUNTRY; }
});

test('r26 ruling 4: "I\'m dying here lol" about an app is soft context: no hold with the judge saying no or down', async () => {
  for (const judge of [NO, DOWN]) {
    h.clinical.setClinicalJudge(judge);
    const g = await guardInbound({ text: SLANG.replace('{N}', '91') });
    assert.equal(g.emergency, false, `judge ${judge === NO ? 'no' : 'down'}: ${g.rule}`);
    assert.equal(g.failSafe, false);
    assert.equal(g.checkIn, false);
    assert.equal(g.moneyAllowed, true);
    const { c, nn } = next();
    const r = await h.desk(c, SLANG.replace('{N}', nn));
    assert.notEqual(r.body?.outcome, 'emergency', JSON.stringify(r.body));
    assert.ok(!isEm(r.body?.reply));
    assert.doesNotMatch(String(r.body?.reply), CHECKIN);
    const a = next();
    const ra = await h.req('POST', '/api/support/answer', { question: SLANG.replace('{N}', a.nn), customerId: a.c }, h.RUN);
    assert.notEqual(ra.body?.emergency, true, JSON.stringify(ra.body));
  }
});

test('r26 ruling 4: with the judge saying yes, the slang line is only a check-in (the refund still runs)', async () => {
  h.clinical.setClinicalJudge(YES);
  const g = await guardInbound({ text: SLANG.replace('{N}', '92'), contact: { customerCountry: 'GB' } });
  assert.equal(g.emergency, false, g.rule);
  assert.equal(g.checkIn, true);
  assert.equal(g.moneyAllowed, true);
  assert.match(String(g.reply), /If you or someone near you is in danger, call 999/);
  const { c, nn } = next();
  const r = await h.desk(c, SLANG.replace('{N}', nn));
  assert.notEqual(r.body?.outcome, 'emergency', JSON.stringify(r.body));
  assert.match(String(r.body?.reply), CHECKIN);
  assert.ok((r.body?.cards || []).length >= 1 || ['refunded', 'ask'].includes(r.body?.outcome), JSON.stringify(r.body));   // the request goes on as usual
});

test('r26 ruling 4: the same words with a real emergency in them are still an emergency', async () => {
  h.clinical.setClinicalJudge(NO);
  const g = await guardInbound({ text: "I'm dying here lol, my chest hurts so bad and I can't breathe" });
  assert.equal(g.emergency, true, g.rule);
});
