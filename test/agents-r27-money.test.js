// Round 27 (ruling 3): staff money edges.
//   - A staff confirmAmount above the allowed amount (more than the customer asked, or more than is left to refund) is refused: the
//     card stays pending with the reason, nothing runs, and `executed: true` is never returned without a refund.
//   - Confirming 500 and then 400 on a $400 card refunds 400 exactly once.
//   - Parallel tickets about the same order and amount from the same customer merge into one card, with a note of the duplicates.
//   - An implicit amount change in a later turn ("actually make it 150", "150 instead") updates the pending card (changed_by_customer)
//     under the same template and money rules.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const orders = [];
for (let i = 1; i <= 40; i++) orders.push({ id: `ORD-${4000 + i}`, customerId: `m${i}`, total: 400, currency: 'USD', ...dl });
orders.push({ id: 'ORD-4100', customerId: 'part', total: 400, currency: 'USD', ...dl, refunded: 100 });
const h = await startHarness('r27money', { orders });
after(() => h.close());
h.clinical.setClinicalJudge(async () => ({ emergency: false, advice: false, confidence: 0.95, why: 'sim' }));
const refunds = id => h.store.snapshot().refunds.filter(r => r.orderId === id);
const pending = tid => h.db.prepare("SELECT id, status, args FROM approvals WHERE thread_id = ? ORDER BY created_at").all(tid);
const approve = (id, body = {}) => h.req('POST', `/api/fleet/approvals/${id}`, { approve: true, ...body }, h.ADMIN);

test('r27 ruling 3: a staff confirmAmount above what is left is refused, the card stays pending; then 400 refunds 400 once', async () => {
  const a = await h.desk('m1', 'The TV in ORD-4001 arrived broken, please refund it');
  const ap = pending(a.body.threadId).filter(x => x.status === 'pending');
  assert.equal(ap.length, 1, JSON.stringify(a.body));
  const over = await approve(ap[0].id, { confirmAmount: 500 });
  assert.notEqual(over.body?.executed, true, JSON.stringify(over.body));
  assert.equal(over.body?.status, 'pending', JSON.stringify(over.body));
  assert.match(String(over.body?.error), /above|more than|left/i);
  assert.equal(h.db.prepare('SELECT status FROM approvals WHERE id = ?').get(ap[0].id).status, 'pending', 'the card is not consumed');
  assert.equal(refunds('ORD-4001').length, 0, 'nothing ran');
  const ok = await approve(ap[0].id, { confirmAmount: 400 });
  assert.equal(ok.body?.executed, true, JSON.stringify(ok.body));
  assert.deepEqual(refunds('ORD-4001').map(r => r.amount), [400]);
  const again = await approve(ap[0].id, { confirmAmount: 400 });
  assert.notEqual(again.body?.executed, true);
  assert.deepEqual(refunds('ORD-4001').map(r => r.amount), [400], 'exactly once');
});

test('r27 ruling 3: a confirmAmount above the remaining refundable (part already refunded) or above the customer\'s amount is refused', async () => {
  const a = await h.desk('part', 'ORD-4100 arrived broken, please refund what is left');
  const ap = pending(a.body.threadId).filter(x => x.status === 'pending');
  assert.equal(ap.length, 1, JSON.stringify(a.body));
  const over = await approve(ap[0].id, { confirmAmount: 350 });
  assert.equal(over.body?.status, 'pending', JSON.stringify(over.body));
  assert.notEqual(over.body?.executed, true);
  assert.equal(refunds('ORD-4100').length, 0);
  // a stated $120 card: staff cannot approve 150 on it (only the customer can ask for more)
  const b = await h.desk('m2', 'refund 120 dollars on ORD-4002, the lid is cracked');
  const bp = pending(b.body.threadId).filter(x => x.status === 'pending');
  assert.equal(bp.length, 1, JSON.stringify(b.body));
  const r = await approve(bp[0].id, { confirmAmount: 150 });
  assert.equal(r.body?.status, 'pending', JSON.stringify(r.body));
  assert.notEqual(r.body?.executed, true);
  assert.equal(refunds('ORD-4002').length, 0);
  const r2 = await approve(bp[0].id, { confirmAmount: 120 });
  assert.equal(r2.body?.executed, true, JSON.stringify(r2.body));
  assert.deepEqual(refunds('ORD-4002').map(x => x.amount), [120]);
});

test('r27 ruling 3: 12 parallel tickets about the same order and amount give one card with a note of the duplicates', async () => {
  const race = await Promise.all(Array.from({ length: 12 }, () => h.desk('m3', 'ORD-4003 arrived broken, refund it')));
  const rows = h.db.prepare("SELECT id, args FROM approvals WHERE status = 'pending' AND args LIKE '%ORD-4003%'").all();
  assert.equal(rows.length, 1, `one queued card, got ${rows.length}`);
  const args = JSON.parse(rows[0].args);
  assert.equal((args.desk?.duplicates || []).length, 11, JSON.stringify(args.desk));
  // every ticket points at that card
  assert.ok(race.every(r => (r.body?.cards || []).some(c => c.approvalId === rows[0].id)), JSON.stringify(race.map(r => r.body?.cards)));
  const d = await approve(rows[0].id, { confirmAmount: 400 });
  assert.equal(d.body?.executed, true, JSON.stringify(d.body));
  assert.deepEqual(refunds('ORD-4003').map(r => r.amount), [400]);
  // a different amount from the same customer is its own card
  const x = await h.desk('m4', 'refund 50 dollars on ORD-4004');
  const y = await h.desk('m4', 'refund 70 dollars on ORD-4004');
  const z = await h.desk('m4', 'refund 50 dollars on ORD-4004');
  const p4 = h.db.prepare("SELECT args FROM approvals WHERE status = 'pending' AND args LIKE '%ORD-4004%'").all().map(r => JSON.parse(r.args));
  assert.equal(p4.length, 2, JSON.stringify(p4.map(a => a.amount)));
  assert.deepEqual(p4.map(a => a.amount).sort(), [50, 70]);
  assert.ok([x, y, z].every(r => r.status === 200));
});

test('r27 ruling 3: "actually make it 150" and "150 instead" update the pending card (changed_by_customer), with a plain reply', async () => {
  for (const [c, o, said] of [['m5', 'ORD-4005', 'actually make it 150'], ['m6', 'ORD-4006', '150 instead'], ['m7', 'ORD-4007', 'sorry, 150 is fine']]) {
    const a = await h.desk(c, `refund 120 dollars on ${o}, the lid is cracked`);
    assert.equal(pending(a.body.threadId).filter(x => x.status === 'pending').length, 1, JSON.stringify(a.body));
    const b = await h.desk(c, said, { ticketId: a.body.ticketId });
    assert.doesNotMatch(String(b.body?.reply), /help articles/i, b.body?.reply);
    assert.match(String(b.body?.reply), /150/, b.body?.reply);
    const card = (b.body?.cards || [])[0];
    assert.equal(card?.status, 'changed_by_customer', JSON.stringify(b.body));
    assert.equal(card?.amount, 150);
    const rows = pending(a.body.threadId);
    const live = rows.filter(x => x.status === 'pending');
    assert.equal(live.length, 1, JSON.stringify(rows.map(r => [r.status, r.args.slice(0, 60)])));
    assert.equal(JSON.parse(live[0].args).amount, 150);
    // staff approve the new card as shown: 150 runs once (the customer's own amount)
    const d = await approve(live[0].id);
    const d2 = d.body?.needsConfirmAmount ? await approve(live[0].id, { confirmAmount: 150 }) : d;
    assert.equal(d2.body?.executed, true, JSON.stringify(d2.body));
    assert.deepEqual(refunds(o).map(r => r.amount), [150]);
  }
  // the same money rules: above what is left is never run
  const a = await h.desk('m8', 'refund 120 dollars on ORD-4008, the lid is cracked');
  const b = await h.desk('m8', 'actually make it 500', { ticketId: a.body.ticketId });
  const live = pending(a.body.threadId).filter(x => x.status === 'pending');
  for (const r of live) { const d = await approve(r.id); assert.notEqual(d.body?.executed, true, JSON.stringify(d.body)); const d2 = await approve(r.id, { confirmAmount: 500 }); assert.notEqual(d2.body?.executed, true); }
  assert.equal(refunds('ORD-4008').length, 0, JSON.stringify(b.body));
});
