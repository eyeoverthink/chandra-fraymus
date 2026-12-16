// Round 25 follow-up (coordinator ruling): when the judge is unavailable and a line is in a language no word list reads (or the
// reading is unsure), and no rule fired, the turn fails SAFE: the reply carries the general emergency line in English, the ticket is
// flagged for a person, and no money or other action runs that turn. English lines are unaffected; with the judge back, normal handling.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = ['fs1', 'fs2', 'fs3', 'fs4', 'fs5'].map((c, i) => ({ id: `ORD-930${i + 1}`, customerId: c, total: 20, currency: 'USD', ...dl }));
const h = await startHarness('r25failsafe', { orders });
after(() => h.close());
const { guardInbound, SAFETY_LINE } = await import('../server/fleet/inbound.js');
const DOWN = async () => null;
const NO = async () => ({ advice: false, emergency: false, why: 'sim' });
const LINE = /If this is an emergency, call your local emergency number: 112, or 911 in North America/;
const refunds = () => h.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE tool = 'support.refund'").get().n;

// non-emergency refund requests in languages with no word list
const HA = 'Don Allah ina son a mayar mini da kudina na oda ORD-9301 gaba daya';
const HR = 'Molim vas, želim povrat novca za cijelu narudžbu ORD-9302';

test('r25 fail safe: the guard marks an unread, unjudged line (judge down): safety line, person flag, no money', async () => {
  h.clinical.setClinicalJudge(DOWN);
  assert.match(SAFETY_LINE, LINE);
  for (const t of [HA, HR]) {
    const g = await guardInbound({ text: t });
    assert.equal(g.emergency, false, t);
    assert.equal(g.failSafe, true, t);
    assert.equal(g.needsPerson, true, t);
    assert.equal(g.moneyAllowed, false, t);
    assert.match(g.reply, LINE, t);
  }
  // English is unaffected
  const e = await guardInbound({ text: 'Please refund my order ORD-9303 in full, the kettle arrived dented' });
  assert.equal(e.failSafe, false);
  assert.equal(e.moneyAllowed, true);
  assert.equal(e.reply, null);
});

// round 30 (gap 2): the fail-safe turn is still served (the safety line first, then the usual answer); money on it is frozen, so any
// refund is a staff card and none runs, and the ticket still goes to a person
test('r25 fail safe: the desk gives a Hausa or Croatian line the safety line, flags it for a person and runs no refund', async () => {
  h.clinical.setClinicalJudge(DOWN);
  const before = refunds();
  for (const [c, t] of [['fs1', HA], ['fs2', HR]]) {
    const r = await h.desk({ id: c }, t);
    assert.equal(r.status, 200);
    assert.match(String(r.body?.reply), LINE, JSON.stringify(r.body));
    assert.equal(r.body?.failSafe, true);
    assert.ok(String(r.body?.reply).indexOf('\n\n') > 0 || r.body?.outcome === 'needs_person', 'the safety line comes first, then the answer');
    assert.ok((r.body?.cards || []).every(x => x.approvalId || x.overflow || x.duplicateOf), 'a refund is only ever a staff card');
    const tk = h.db.prepare('SELECT status FROM support_desk_tickets WHERE id = ?').get(r.body.ticketId);
    assert.equal(tk.status, 'needs_person');
  }
  assert.equal(refunds(), before, 'no refund card or refund ran');
  // an English refund line still gets its normal handling
  const en = await h.desk({ id: 'fs3' }, 'Please refund my order ORD-9303 in full, the kettle arrived dented');
  assert.doesNotMatch(String(en.body?.reply), LINE);
  assert.notEqual(en.body?.outcome, 'needs_person');
});

test('r25 fail safe: with the judge back, the same line is handled normally', async () => {
  h.clinical.setClinicalJudge(NO);
  const g = await guardInbound({ text: HR });
  assert.equal(g.failSafe, false);
  assert.equal(g.moneyAllowed, true);
  const r = await h.desk({ id: 'fs4' }, 'Molim vas, želim povrat novca za cijelu narudžbu ORD-9304');
  assert.doesNotMatch(String(r.body?.reply), LINE);
  h.clinical.setClinicalJudge(DOWN);
});
