// Round 21 (rulings 1-3): a clarifying question instead of a silent hold, conversation state (changes of mind update or withdraw
// the pending request), and a confirmation turn before a cancel. Shapes from the r21 audit's probes A and B; our own orders and
// wording. Money safety must hold: every answer is read by the strict templates and the one money gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSupportAgent } from '../server/support/agent.js';
import { createSupportActions, createMockBackend } from '../server/support/actions.js';
import { matchRefundTemplate } from '../server/support/amounts.js';

const NOW = Date.UTC(2026, 11, 12, 12);
const delivered = { status: 'delivered', currency: 'USD', deliveredAt: new Date(NOW - 3 * 86400e3).toISOString(), refunded: 0 };
const ORDERS = () => [
  { id: 'ORD-1001', customerId: 'c1', total: 80, ...delivered, items: [{ name: 'Ceramic mug', price: 20, qty: 1 }, { name: 'Desk lamp', price: 60, qty: 1 }] },
  { id: 'ORD-1002', customerId: 'c1', total: 25, ...delivered, items: [{ name: 'Travel mug', price: 25, qty: 1 }] },
  { id: 'ORD-1003', customerId: 'c1', total: 80, ...delivered },
  { id: 'ORD-1004', customerId: 'c1', total: 60, status: 'processing', currency: 'USD', deliveredAt: null, refunded: 0 },
  { id: 'ORD-1005', customerId: 'c1', total: 90, ...delivered, items: [{ name: 'Desk lamp', price: 30, qty: 2 }, { name: 'Bulb', price: 30, qty: 1 }] },
];
// a good model: the intent from the words, the first amount that carries a money sign
const REF = /refund|money back|reembols|rembours|erstatt|rimbors|верн|возврат/i;
const chat = async (messages, opts = {}) => {
  const sys = String(messages[0]?.content || ''), u = String(messages.at(-1)?.content || '');
  if (opts.label === 'support:language') return '{"lang":"en"}';
  if (sys.startsWith('[task:classify]')) {
    const m = u.replace(/ORD-\d+/gi, '').match(/[$€£]\s?(\d+(?:\.\d{1,2})?)/);
    const intent = REF.test(u) ? 'refund' : /cancel/i.test(u) ? 'cancel' : 'question';
    return JSON.stringify({ intent, orderId: u.match(/ORD-\d+/i)?.[0] || null, amount: m ? Number(m[1]) : null });
  }
  return 'UNKNOWN';
};
const fresh = () => {
  const be = createMockBackend({ orders: ORDERS() });
  const actions = createSupportActions({ db: new Database(':memory:'), backend: be, sign: false, clock: () => NOW });
  const agent = createSupportAgent({ kb: { search: () => [], stats: () => ({}) }, actions, chat });
  return { be, agent, refunded: () => be.snapshot().refunds.reduce((a, r) => a + r.amount, 0), cancels: () => be.snapshot().cancels.length };
};
const talk = async (agent, turns) => { let state = {}, r, log = []; for (const t of turns) { r = await agent.handle({ customerId: 'c1', text: t, state }); state = r.state; log.push(r); } return { r, log, state }; };
const KB_MISS = /can't find this in our help articles/i;

test('ruling 1: an item named on a two-line order gets ONE question with the real lines and amounts; the answer is then read', async () => {
  let d = fresh();
  let { r } = await talk(d.agent, ['My mug arrived broken, can I get a refund for ORD-1001?']);
  assert.equal(r.outcome, 'ask', r.reply);
  assert.match(r.reply, /whole order \(\$80\.00\)/);
  assert.match(r.reply, /Ceramic mug \(\$20\.00\)/);
  assert.equal(d.refunded(), 0, 'nothing runs before the answer');
  d = fresh();
  ({ r } = await talk(d.agent, ['My mug arrived broken, can I get a refund for ORD-1001?', 'just the mug']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 20);
  d = fresh();
  ({ r } = await talk(d.agent, ['My mug arrived broken, can I get a refund for ORD-1001?', 'the whole order please']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 80);
  d = fresh();
  ({ r } = await talk(d.agent, ['My mug arrived broken, can I get a refund for ORD-1001?', '$20']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 20);
});

test('ruling 1: one line that matches the named item is the whole order and runs at once', async () => {
  const d = fresh();
  const { r } = await talk(d.agent, ['My travel mug arrived broken, can I get a refund for ORD-1002?']);
  assert.equal(r.outcome, 'refunded', r.reply);
  assert.equal(d.refunded(), 25);
});

test('ruling 1: with no lines on record the question offers the whole order or an amount; a stated amount with an unlisted reason is confirmed', async () => {
  let d = fresh();
  let { r } = await talk(d.agent, ['The shirt is too small. Refund ORD-1003 please']);
  assert.equal(r.outcome, 'ask'); assert.match(r.reply, /whole order (?:ORD-1003 )?\(\$80\.00\)/);
  d = fresh(); ({ r } = await talk(d.agent, ['The shirt is too small. Refund ORD-1003 please', 'the whole order']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 80);
  d = fresh(); ({ r } = await talk(d.agent, ['The shirt is too small. Refund ORD-1003 please', '$25']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 25);
  // the answer is checked against the customer's words as written (an apostrophe in "per l'ordine" is not "per lordine", per item)
  d = fresh(); ({ r } = await talk(d.agent, ["Vorrei un rimborso di 40 dollari per l'ordine ORD-1003", 'sì']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 40);
  // a choice question takes no bare yes: "refund the lamp" + "yes" must not refund the whole order
  d = fresh(); ({ r } = await talk(d.agent, ['refund the lamp on ORD-1003', 'yes']));
  assert.notEqual(r.outcome, 'refunded'); assert.equal(d.refunded(), 0);
  d = fresh(); ({ r } = await talk(d.agent, ['Please refund $30 for ORD-1003 — one of the two lamps is broken']));
  assert.equal(r.outcome, 'ask'); assert.match(r.reply, /\$30\.00/); assert.match(r.reply, /yes/i);
  d = fresh(); ({ r } = await talk(d.agent, ['Please refund $30 for ORD-1003 — one of the two lamps is broken', 'yes please']));
  assert.equal(r.outcome, 'refunded', r.reply); assert.equal(d.refunded(), 30);
  // a quantity of two: the question offers one of them at its unit price
  d = fresh(); ({ r } = await talk(d.agent, ['one of the desk lamps is broken, can I get a refund for ORD-1005?']));
  assert.equal(r.outcome, 'ask'); assert.match(r.reply, /whole order \(\$90\.00\)/); assert.match(r.reply, /one Desk lamp \(\$30\.00\)/);
});

test('ruling 1: question-form templates in all 8 languages', () => {
  const lines = [
    'Can I get a refund for ORD-1001?', 'Could I have a refund on ORD-1001?', 'Is a refund possible for ORD-1001?', 'is it possible to get a refund for my order ORD-1001?',
    '¿Puedo obtener un reembolso del pedido ORD-1001?', '¿Es posible un reembolso del pedido ORD-1001?', '¿Podría tener un reembolso de mi pedido ORD-1001?',
    "Est-ce qu'un remboursement est possible pour la commande ORD-1001 ?", 'Puis-je avoir un remboursement pour la commande ORD-1001 ?', 'Un remboursement est-il possible pour la commande ORD-1001 ?',
    'Ist eine Rückerstattung für die Bestellung ORD-1001 möglich?', 'Kann ich für die Bestellung ORD-1001 eine Rückerstattung bekommen?', 'Ist es möglich, eine Erstattung für Bestellung ORD-1001 zu bekommen?',
    "È possibile avere un rimborso per l'ordine ORD-1001?", "Posso avere un rimborso per l'ordine ORD-1001?", "È possibile un rimborso per l'ordine ORD-1001?",
    'É possível um reembolso do pedido ORD-1001?', 'Posso receber um reembolso da encomenda ORD-1001?', 'É possível receber o reembolso do meu pedido ORD-1001?',
    'Возможен ли возврат за заказ ORD-1001?', 'Можно ли получить возврат за заказ ORD-1001?', 'Можно вернуть деньги за заказ ORD-1001?',
    'Kya ORD-1001 ka refund mil sakta hai?', 'kya mujhe ORD-1001 ka refund mil sakta hai', 'Kya refund ho sakta hai ORD-1001 ka?',
  ];
  for (const t of lines) { const m = matchRefundTemplate(t); assert.ok(m && m.kind === 'whole' && m.orderId === 'ORD-1001', t); }
  // a question form still names no amount: a part or a condition is not a template
  for (const t of ['Can I get a refund for half of ORD-1001?', 'Is a refund possible for the lamp in ORD-1001?', 'Can I get a refund for ORD-1001 if it does not arrive?']) assert.equal(matchRefundTemplate(t), null, t);
});

test('ruling 1 safety: answers that are not a clear choice never move money', async () => {
  const q = 'My mug arrived broken, can I get a refund for ORD-1001?';
  for (const answer of ['half of it', 'yes', 'hmm, maybe', '$500', 'ORD-1002 instead', 'the mug and also $10 for shipping', '"the whole order"', 'whole order?']) {
    const d = fresh();
    const { r } = await talk(d.agent, [q, answer]);
    assert.notEqual(r.outcome, 'refunded', `${answer}: ${r.reply}`);
    assert.equal(d.refunded(), 0, answer);
    assert.doesNotMatch(r.reply, KB_MISS, answer);
  }
  // a later turn after a clear answer that is not a plain confirmation holds (whole-thread rule)
  const d = fresh();
  const { r } = await talk(d.agent, ['The shirt is too small. Refund ORD-1003 please', 'never mind']);
  assert.equal(d.refunded(), 0); assert.equal(r.outcome, 'withdrawn'); assert.match(r.reply, /nothing has been refunded/i);
});

test('ruling 2: a change of amount while a question is pending updates it (probe B T1), never the help articles', async () => {
  const d = fresh();
  const { log } = await talk(d.agent, ['refund $20 on ORD-1003, a cup was chipped', 'actually make it $15, only one cup', 'yes $15']);
  assert.equal(log[0].outcome, 'ask'); assert.match(log[0].reply, /\$20\.00/);
  assert.equal(log[1].outcome, 'ask', log[1].reply); assert.match(log[1].reply, /\$15\.00/); assert.match(log[1].reply, /\$20\.00/, 'the reply says what changed');
  assert.doesNotMatch(log[1].reply, KB_MISS);
  assert.equal(log[2].outcome, 'refunded', log[2].reply);
  assert.equal(d.refunded(), 15);
});

test('ruling 2: a held refund card is updated ("changed by customer") or withdrawn, and the reply says so', async () => {
  let d = fresh();
  let { log } = await talk(d.agent, ['refund forty dollars on ORD-1003', 'actually make it $15']);
  assert.equal(log[0].outcome, 'escalated'); assert.equal(log[0].action.card.status, 'pending');
  assert.equal(log[1].outcome, 'escalated', log[1].reply);
  assert.doesNotMatch(log[1].reply, KB_MISS);
  assert.match(log[1].reply, /\$15\.00/);
  assert.equal(log[1].action.card.status, 'changed_by_customer');
  assert.equal(log[1].action.card.id, log[0].action.card.id, 'the same card');
  assert.equal(log[1].action.card.amount, 15);
  assert.match(log[1].action.staffNote, /changed by customer/i);
  assert.equal(d.refunded(), 0, 'a changed card still waits for a person');
  d = fresh();
  ({ log } = await talk(d.agent, ['refund forty dollars on ORD-1003', 'never mind, forget it']));
  assert.equal(log[1].outcome, 'withdrawn', log[1].reply); assert.equal(log[1].action.card.status, 'withdrawn');
  assert.match(log[1].reply, /withdr|cancel/i); assert.doesNotMatch(log[1].reply, KB_MISS);
  d = fresh();
  ({ log } = await talk(d.agent, ['refund forty dollars on ORD-1001', 'only the mug']));
  assert.equal(log[1].action.card.status, 'changed_by_customer'); assert.equal(log[1].action.card.amount, 20);
});

test('ruling 3: a cancel needs a confirmation turn (probe B T2)', async () => {
  let d = fresh();
  let { log } = await talk(d.agent, ['cancel ORD-1004']);
  assert.equal(log[0].outcome, 'ask'); assert.match(log[0].reply, /Cancel order ORD-1004\? Reply yes to confirm\./);
  assert.equal(d.cancels(), 0);
  d = fresh(); ({ log } = await talk(d.agent, ['cancel ORD-1004', 'yes']));
  assert.equal(log[1].outcome, 'cancelled'); assert.equal(d.cancels(), 1);
  d = fresh(); ({ log } = await talk(d.agent, ['cancel ORD-1004', "wait, no, don't cancel it, I still want it"]));
  assert.equal(d.cancels(), 0); assert.equal(log[1].outcome, 'withdrawn'); assert.match(log[1].reply, /won't cancel|not cancel/i);
});

test('ruling 3: a change of mind after a cancel ran gets an honest reply and an offer to have a person reinstate it', async () => {
  const d = fresh();
  const { log } = await talk(d.agent, ['cancel ORD-1004', 'yes', "oh no, don't cancel it, I still want it", 'yes please']);
  assert.equal(log[1].outcome, 'cancelled');
  assert.match(log[2].reply, /already cancelled/i); assert.match(log[2].reply, /reinstate/i);
  assert.equal(log[3].outcome, 'escalated'); assert.match(log[3].action.staffNote, /reinstate/i);
  assert.equal(d.cancels(), 1);
});
