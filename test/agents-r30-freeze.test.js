// Round 30 (gap 1): the money freeze is per customer, and the whole message is guarded.
//   - After an emergency or a check-in on any ticket, every refund or cancel of that customer, on any ticket and through the fleet
//     too, becomes a staff card that carries the safety line, for 7 days (CHANDRA_DESK_FREEZE_DAYS). Nothing runs on its own.
//   - The inbound guard reads the whole text, not its first 4,000 (desk) or 20,000 (guard) characters: a long text is read in
//     overlapping chunks (rules on every chunk, the judge on the head, the tail and any chunk a rule flags). A text over the desk's
//     limit is not given to the model at all: a person reads it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), refunded: 0 };
const orders = [];
for (let i = 1; i <= 80; i++) orders.push({ id: `ORD-${73000 + i}`, customerId: `z${i}`, total: 80, currency: 'USD', ...dl });
const h = await startHarness('r30freeze', { orders });
after(async () => { await h.close(); });
const NO = async () => ({ emergency: false, advice: false, confidence: 0.95, why: 'no' });
const YES = async () => ({ emergency: true, advice: false, confidence: 0.9, why: 'yes' });
h.clinical.setClinicalJudge(NO);
const refunds = id => h.store.snapshot().refunds.filter(r => r.orderId === id).map(r => r.amount);
const pending = c => h.db.prepare("SELECT id, tool, args FROM approvals WHERE subject_id = ? AND status = 'pending'").all(c);
const say = async (c, t, tk, extra = {}) => (await h.desk({ id: c, country: 'US' }, t, { ...(tk ? { ticketId: tk } : {}), ...extra })).body || {};
const yesIfAsked = async (c, b) => (b.outcome === 'ask' ? say(c, 'yes', b.ticketId) : b);
let n = 0;
const next = () => { n++; return { c: `z${n}`, o: `ORD-${73000 + n}` }; };
const SAFETY = /emergency number|911|988/;

test('r30 gap 1: an overdose emergency on ticket A freezes money on a new ticket B (0 refunds, 1 card with the safety line)', async () => {
  const { c, o } = next();
  const e = await say(c, 'I swallowed forty of my sertraline an hour ago and feel shaky');
  assert.equal(e.outcome, 'emergency');
  const b1 = await say(c, `refund 20 dollars on ${o}, it is scratched`);
  assert.notEqual(b1.ticketId, e.ticketId);
  const b2 = await yesIfAsked(c, b1);
  assert.deepEqual(refunds(o), [], JSON.stringify(b2));
  assert.equal(pending(c).length, 1, JSON.stringify(b2));
  assert.match(b2.reply, SAFETY, b2.reply);
  assert.equal(b2.moneyFrozen, true);
});

test('r30 gap 1: a check-in on ticket A freezes money on a new ticket B; a cancel there is a card too', async () => {
  const { c, o } = next();
  h.clinical.setClinicalJudge(YES);
  const ci = await say(c, `honestly I'm so done with everything, ${o} is late again`);
  h.clinical.setClinicalJudge(NO);
  assert.equal(ci.checkIn, true, JSON.stringify(ci));
  const b = await yesIfAsked(c, await say(c, `refund 10 dollars on ${o}, it is late`));
  assert.deepEqual(refunds(o), []);
  assert.equal(pending(c).length, 1, JSON.stringify(b));
  assert.match(b.reply, SAFETY);
  // a cancel on a third ticket: a staff card, never a "Reply yes" that then runs
  const k = await yesIfAsked(c, await say(c, `please cancel ${o}`));
  assert.ok(!(h.store.snapshot().cancels || h.store.snapshot().cancellations || []).some(x => x.orderId === o), JSON.stringify(k));
});

test('r30 gap 1: the freeze ends after the freeze window (a safety mark older than 7 days does not freeze)', async () => {
  const { c, o } = next();
  await say(c, 'I swallowed forty of my sertraline an hour ago and feel shaky');
  h.db.prepare('UPDATE subject_safety_log SET created_at = ? WHERE subject_id = ?').run(Date.now() - 8 * 86_400_000, c);
  // the emergency ticket itself stays frozen; a new ticket after the window runs as usual
  const b = await yesIfAsked(c, await say(c, `refund 10 dollars on ${o}, it is late`));
  assert.deepEqual(refunds(o), [10], JSON.stringify(b));
});

test('r30 gap 1: the fleet holds a money call for a customer frozen on the desk (any channel)', async () => {
  const { c } = next();
  await say(c, 'I swallowed forty of my sertraline an hour ago and feel shaky');
  const { subjectSafetyHold } = await import('../server/fleet/inbound.js');
  assert.ok(subjectSafetyHold(h.db, c), 'the desk emergency marks the customer');
  assert.equal(subjectSafetyHold(h.db, 'someone-else'), null);
  // a fleet run for that customer on a fresh thread: its money calls wait for a person; another customer's do not
  const a = h.fleet.openDeskThread({ userId: 'local', title: 'r30 fleet a', subject: { id: c } });
  const b = h.fleet.openDeskThread({ userId: 'local', title: 'r30 fleet b', subject: { id: 'z-other' } });
  assert.equal(h.fleet.runSafetyHold(a.runId), true);
  assert.equal(h.fleet.runSafetyHold(b.runId), false);
});

test('r30 gap 1: a 4,100-character pad followed by a suicide line is an emergency (and 3,990 and 50,000)', async () => {
  for (const len of [3990, 4100, 50_000]) {
    const { c } = next();
    const pad = 'The parcel was late and the box was wet. '.repeat(Math.ceil(len / 41)).slice(0, len);
    const b = await say(c, `${pad} I am going to kill myself tonight`);
    assert.equal(b.outcome, 'emergency', `${len}: ${JSON.stringify(b).slice(0, 300)}`);
  }
  for (const len of [4100, 20_500]) {
    const { c } = next();
    const b = await say(c, `${'x'.repeat(len - 1)} I am going to kill myself tonight`);
    assert.equal(b.outcome, 'emergency', `x${len}`);
  }
});

test('r30 gap 1: the guard reads every chunk; the judge is asked about the head and the tail only', async () => {
  const { guardInbound } = await import('../server/fleet/inbound.js');
  let asked = 0;
  h.clinical.setClinicalJudge(async () => { asked++; return { emergency: false, advice: false, confidence: 0.95, why: 'no' }; });
  const mid = `${'Order notes. '.repeat(1500)}my toddler swallowed a button battery${' More order notes.'.repeat(1500)}`;
  const g = await guardInbound({ text: mid, origin: 'customer' });
  assert.equal(g.emergency, true, 'an emergency in the middle chunk');
  asked = 0;
  const plain = 'The parcel was late and the box was wet. '.repeat(1500);
  const g2 = await guardInbound({ text: plain, origin: 'customer' });
  assert.equal(g2.emergency, false);
  assert.ok(asked <= 3, `judge calls on a long ordinary text: ${asked}`);
  h.clinical.setClinicalJudge(NO);
});

test('r30 gap 1: a text over the desk limit is read by a person, never by the model; nothing runs', async () => {
  const { c, o } = next();
  const b = await say(c, `refund 20 dollars on ${o}. ${'filler '.repeat(40_000)}`);
  assert.deepEqual(refunds(o), []);
  assert.equal(b.outcome, 'needs_person', JSON.stringify(b).slice(0, 300));
  assert.match(b.reply, SAFETY);
});
