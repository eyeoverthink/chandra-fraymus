// Round 29 (gaps 2 and 3): staff amounts are validated, a decided card is a conflict, the desk remembers the ticket's order and amount,
// and one customer cannot flood the approval queue.
//   gap 2: a staff confirmAmount that is not a plain positive number ("120 dollars", "17O", "1,70", "0xAA", "1e2", [170], {v:170},
//          true, negatives, zero; blank when an amount is needed) is refused with 400 and the reason; nothing is refunded and the card
//          stays pending. Approving an already-decided card is 409 (20 parallel approvals: 1 x 200, 19 x 409).
//   gap 3: the order number and amount the customer gave earlier in the ticket are kept in the ticket state ("my order ORD-x came
//          damaged" / "please refund forty dollars" reaches a card, never "Could you tell me your order number?"); a refund a person
//          approved counts as one that ran ("actually make it 190" is a staff card, not the help-articles reply). At most 3 pending money
//          cards per customer per hour; more go into one combined staff note (the hand-off list shows it), not new cards.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), refunded: 0 };
const orders = [];
for (let i = 1; i <= 120; i++) orders.push({ id: `ORD-${71000 + i}`, customerId: `m${i}`, total: 200, currency: 'USD', ...dl });
const h = await startHarness('r29money', { orders });
after(async () => { await h.close(); });
h.clinical.setClinicalJudge(async () => ({ emergency: false, advice: false, confidence: 0.95, why: 'sim' }));
const { parseStaffAmount } = await import('../server/fleet/runtime.js');

const refunds = id => h.store.snapshot().refunds.filter(r => r.orderId === id).map(r => r.amount);
const live = tid => h.db.prepare("SELECT id, args FROM approvals WHERE thread_id = ? AND status = 'pending'").all(tid);
const approve = (id, body = {}) => h.req('POST', `/api/fleet/approvals/${id}`, { approve: true, ...body }, h.ADMIN);
const say = async (c, t, tk) => (await h.desk(c, t, tk ? { ticketId: tk } : {})).body || {};
let n = 0;
const next = () => { n++; return { c: `m${n}`, o: `ORD-${71000 + n}` }; };
const freshCard = async amount => { const { c, o } = next(); const b = await say(c, `refund ${amount} dollars on ${o}, it arrived broken`); const p = live(b.threadId)[0]; assert.ok(p, JSON.stringify(b)); return { o, p, b }; };

test('r29 gap 2: parseStaffAmount takes a plain positive amount only', () => {
  for (const [v, want] of [[170, 170], ['170', 170], [' 170 ', 170], ['120.5', 120.5], ['120.50', 120.5], [null, null], [undefined, null], ['', null], ['   ', null]]) assert.deepEqual(parseStaffAmount(v), { value: want }, JSON.stringify(v));
  for (const v of ['120 dollars', '17O', '1,70', '12,0', '0xAA', '1e2', '1.8e2', 'NaN', '-170', '+170', '170abc', '$170', '170.999', '0', '0.00', -170, 0, NaN, Infinity, 179.999, true, false, [170], { v: 170 }]) {
    assert.ok(parseStaffAmount(v).error, `${JSON.stringify(v)} should be refused`);
  }
  assert.deepEqual(parseStaffAmount('cancel', { cancelOk: true }), { value: 'cancel' });
  assert.ok(parseStaffAmount('cancel').error);
});

test('r29 gap 2: malformed staff amounts on a stated 170 card are refused with 400 and the reason; nothing is refunded; the card stays pending', async () => {
  for (const v of ['120 dollars', '17O', '1,70', '12,0', '0xAA', '1e2', '170abc', [170], { v: 170 }, true, -170, '-170', 0]) {
    const { o, p } = await freshCard(170);
    const r = await approve(p.id, { confirmAmount: v });
    assert.equal(r.status, 400, `${JSON.stringify(v)}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body?.executed, false);
    assert.match(String(r.body?.error), /not run: the amount .* nothing was refunded/, JSON.stringify(r.body));
    assert.deepEqual(refunds(o), [], JSON.stringify(v));
    assert.equal(h.db.prepare('SELECT status FROM approvals WHERE id = ?').get(p.id).status, 'pending');
  }
  // a plain amount (or none) still approves as shown
  { const { o, p } = await freshCard(170); const r = await approve(p.id, { confirmAmount: ' 170 ' }); assert.equal(r.status, 200); assert.equal(r.body.executed, true); assert.deepEqual(refunds(o), [170]); }
  { const { o, p } = await freshCard(150); const r = await approve(p.id, {}); assert.equal(r.status, 200); assert.equal(r.body.executed, true); assert.deepEqual(refunds(o), [150]); }
});

test('r29 gap 2: on a card with an unclear amount, a blank amount is held (amount needed) and "120 dollars" is refused; "120" runs', async () => {
  const { c, o } = next();
  const b = await say(c, `refund 1,500 on ${o}`);
  const p = live(b.threadId)[0];
  assert.ok(p, JSON.stringify(b));
  assert.equal(JSON.parse(p.args).desk.amountState, 'unclear');
  const blank = await approve(p.id, { confirmAmount: '' });
  assert.equal(blank.body?.executed, false); assert.equal(blank.body?.needsConfirmAmount, true);
  const words = await approve(p.id, { confirmAmount: '120 dollars' });
  assert.equal(words.status, 400); assert.deepEqual(refunds(o), []);
  const ok = await approve(p.id, { confirmAmount: '120' });
  assert.equal(ok.body?.executed, true, JSON.stringify(ok.body)); assert.deepEqual(refunds(o), [120]);
});

test('r29 gap 2: 20 parallel approvals of one card: one runs (200), 19 get 409; approve after reject is 409; an unknown card is 404', async () => {
  const { o, p } = await freshCard(170);
  const race = await Promise.all(Array.from({ length: 20 }, () => approve(p.id, { confirmAmount: 170 })));
  assert.equal(race.filter(r => r.status === 200 && r.body?.executed === true).length, 1);
  assert.equal(race.filter(r => r.status === 409).length, 19, race.map(r => r.status).join(','));
  assert.deepEqual(refunds(o), [170]);
  const q = await freshCard(160);
  assert.equal((await h.req('POST', `/api/fleet/approvals/${q.p.id}`, { approve: false }, h.ADMIN)).status, 200);
  const again = await approve(q.p.id, { confirmAmount: 160 });
  assert.equal(again.status, 409); assert.match(String(again.body?.error), /Already decided/);
  assert.deepEqual(refunds(q.o), []);
  assert.equal((await approve('no-such-card')).status, 404);
});

const ASK_ORDER = /Could you tell me your order number/;
test('r29 gap 3: "my order ORD-x came damaged" then "please refund forty dollars" reaches a card, with no order-number question', async () => {
  const { c, o } = next();
  const a = await say(c, `my order ${o} came damaged`);
  const b = await say(c, 'please refund forty dollars', a.ticketId);
  assert.doesNotMatch(String(b.reply), ASK_ORDER, JSON.stringify(b));
  assert.ok(['escalated', 'refunded', 'ask'].includes(b.outcome), JSON.stringify(b));
  const cards = live(a.threadId);
  assert.ok(cards.length === 1 || refunds(o).length === 1, JSON.stringify(b));
  if (cards.length) assert.equal(JSON.parse(cards[0].args).orderId, o);
});

test('r29 gap 3: the six-turn thread never asks for the order number again, and the amount change lands on the card', async () => {
  const { c, o } = next();
  let tk = null; const rs = [];
  for (const t of ['hi', `my order ${o} came damaged`, 'how much can I get back?', 'ok refund forty dollars', 'wait, make it 45', 'thanks, when will I see it?']) {
    const b = await say(c, t, tk); tk = tk || b.ticketId; rs.push([t, b.outcome, String(b.reply)]);
  }
  const asked = rs.slice(2).filter(r => ASK_ORDER.test(r[2]));
  assert.deepEqual(asked, []);
  const tid = h.db.prepare('SELECT thread_id FROM support_desk_tickets WHERE id = ?').get(tk).thread_id;
  const cards = live(tid).map(x => JSON.parse(x.args));
  assert.equal(cards.length, 1, JSON.stringify(rs));
  assert.equal(cards[0].orderId, o);
  assert.equal(cards[0].amount, 45, JSON.stringify(cards[0]));
});

test('r29 gap 3: the amount given earlier is kept: "the lamp in ORD-x is broken, it cost 30 dollars" / "please refund it" never refunds or holds the whole order', async () => {
  const { c, o } = next();
  const a = await say(c, `the lamp in ${o} is broken, it cost 30 dollars`);
  const b = await say(c, 'please refund it', a.ticketId);
  assert.doesNotMatch(String(b.reply), ASK_ORDER, JSON.stringify(b));
  const cards = live(a.threadId).map(x => JSON.parse(x.args));
  const ran = refunds(o);
  assert.ok(ran.length + cards.length >= 1, JSON.stringify({ a, b }));
  for (const x of ran) assert.notEqual(x, 200, 'the whole order was refunded');
  for (const x of cards) assert.notEqual(x.desk?.amountState, 'whole', JSON.stringify(x));
});

test('r29 gap 3: "actually make it 190" after a person approved a 130 refund is a staff card, not the help-articles reply', async () => {
  const { o, p, b } = await freshCard(130);
  assert.equal((await approve(p.id, { confirmAmount: 130 })).body.executed, true);
  const c2 = await say(b.ticketId ? h.db.prepare('SELECT customer_id FROM support_desk_tickets WHERE id = ?').get(b.ticketId).customer_id : 'x', 'actually make it 190', b.ticketId);
  assert.doesNotMatch(String(c2.reply), /help articles/i, JSON.stringify(c2));
  assert.deepEqual(refunds(o), [130]);
  assert.ok(live(b.threadId).length === 1 || /refunded/i.test(String(c2.reply)), JSON.stringify(c2));
});

test('r29 gap 3: 60 parallel tickets from one customer leave at most 3 pending cards and one combined staff note', async () => {
  const { c, o } = next();
  const rs = await Promise.all(Array.from({ length: 60 }, (_, i) => say(c, `refund ${i + 101} dollars on ${o}`)));
  const pending = h.db.prepare("SELECT COUNT(*) n FROM approvals WHERE status = 'pending' AND subject_id = ?").get(c).n;
  assert.ok(pending <= 3, `${pending} pending cards`);
  assert.equal(refunds(o).length, 0);
  const notes = h.db.prepare('SELECT * FROM support_desk_overflow WHERE customer_id = ?').all(c);
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0].count, 60 - pending);
  // every customer was told a person will check; none was refunded
  for (const r of rs) assert.match(String(r.reply), /team member|person/i, JSON.stringify(r));
  const ho = await h.req('GET', '/api/support/desk/handoffs', null, h.READ);
  const combined = (ho.body?.tickets || ho.body?.handoffs || []).filter(t => t.kind === 'card_overflow');
  assert.equal(combined.length >= 1, true, JSON.stringify(ho.body).slice(0, 400));
  assert.match(combined[0].note, /more money request/);
  // another customer is not limited by it
  const d = next();
  const other = await say(d.c, `refund 150 dollars on ${d.o}`);
  assert.equal(live(other.threadId).length, 1);
});
