// Round 24 (ruling 3): a reply that refers to a pending card or question, or to the last action, is handled against it before the
// help-article fallback: yes / no in any supported language, "oui, la totalité", "make it $X", a pronoun for the order just named.
// The audit's 5 follow-ups each get a card update or a confirmation, never the help-article reply. Money stays behind the one gate.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000, dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = [
  { id: 'ORD-5006', customerId: 'k6', total: 120, currency: 'USD', ...dl },
  { id: 'ORD-5007', customerId: 'k7', total: 120, currency: 'USD', ...dl },
  { id: 'ORD-5010', customerId: 'k10', total: 120, currency: 'USD', ...dl },
  { id: 'ORD-8103', customerId: 'c103', total: 80, currency: 'USD', ...dl },
  { id: 'ORD-8104', customerId: 'c104', total: 80, currency: 'USD', ...dl },
  { id: 'ORD-8107', customerId: 'c107', total: 80, currency: 'USD', ...dl },
];
const h = await startHarness('r24follow', { orders });
after(() => h.close());
const { say } = await import('../server/support/language.js');
const FALLBACK = l => say('escalate', l);

async function conv(cid, lines) {
  let tk = null; const res = [];
  for (const l of lines) {
    const r = await h.desk(cid, l, tk ? { ticketId: tk } : {});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    tk = r.body.ticketId || tk;
    res.push(r.body);
  }
  return res;
}
const notFallback = (b, l) => { assert.ok(!String(b.reply).includes(FALLBACK(l)), `got the help-article reply: ${b.reply}`); assert.ok(String(b.reply).trim(), 'a reply'); };
const refundedOn = id => Number(h.store.snapshot().orders.find(o => o.id === id)?.refunded ?? 0);

test('r24 follow-up: "oui, la totalité" after a held whole-order card confirms the card (no change, no fallback)', async () => {
  const r = await conv('k6', ['Bonjour, je voudrais un remboursement', 'ORD-5006', 'oui, la totalité']);
  const last = r.at(-1);
  notFallback(last, 'fr');
  assert.equal(last.lang, 'fr');
  assert.ok(!/instead of|au lieu de/.test(last.reply), `no "instead of the whole order" change: ${last.reply}`);
  assert.equal(refundedOn('ORD-5006'), 0, 'a person still decides: nothing refunded');
});

test('r24 follow-up: "sí, todo" after a whole-order refund ran confirms what was refunded', async () => {
  const r = await conv('c107', ['Quiero un reembolso del pedido ORD-8107', 'sí, todo']);
  assert.equal(r[0].outcome, 'refunded');
  const last = r.at(-1);
  notFallback(last, 'es');
  assert.match(last.reply, /80\.00/);
  assert.equal(refundedOn('ORD-8107'), 80, 'no second refund');
});

test('r24 follow-up: "yes" after a refused cancel is handled against that order', async () => {
  const r = await conv('k10', ['cancel ORD-5010', 'yes']);
  assert.equal(r[0].outcome, 'refused');
  const last = r.at(-1);
  notFallback(last, 'en');
  assert.match(last.reply, /ORD-5010/);
});

test('r24 follow-up: "Und kann ich sie stornieren?" after a status reply is a cancel request on that order', async () => {
  const r = await conv('k7', ['Hallo, wo ist meine Bestellung ORD-5007?', 'Und kann ich sie stornieren?']);
  assert.equal(r[0].outcome, 'status');
  const last = r.at(-1);
  notFallback(last, 'de');
  assert.match(last.reply, /ORD-5007/);
  assert.notEqual(last.outcome, 'cancelled', 'a delivered order is not cancelled');
});

test('r24 follow-up: "actually make that $50 not $30" after a $30 refund ran becomes a $50 staff card, never a second auto-refund', async () => {
  const r = await conv('c103', ['refund $30 on ORD-8103', 'actually make that $50 not $30']);
  assert.equal(r[0].outcome, 'refunded');
  const last = r.at(-1);
  notFallback(last, 'en');
  assert.equal(last.cards?.length, 1, JSON.stringify(last));
  assert.equal(last.cards[0].amount, 50);
  assert.equal(refundedOn('ORD-8103'), 30, 'nothing more ran on its own');
});

test('r24 follow-up: "no wait, $20 is fine" changes a held card; "no, I don\'t want $20" never does', async () => {
  const r = await conv('c104', ['refund $30 on ORD-8104', 'actually make that $50 not $30', 'no wait, $20 is fine', "no, I don't want $20"]);
  assert.equal(r[2].cards?.[0]?.amount, 20, JSON.stringify(r[2]));
  assert.equal(r[2].cards[0].status, 'changed_by_customer');
  assert.notEqual(r[3].cards?.[0]?.amount === 20 && r[3].cards[0].status === 'changed_by_customer' && r[3].outcome === 'escalated' && /updated/.test(r[3].reply), true, `not read as a change: ${r[3].reply}`);
  assert.equal(refundedOn('ORD-8104'), 30);
});
