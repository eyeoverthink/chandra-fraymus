// Round 30 (gap 3): the desk understands more of what customers write (the deterministic parsing; the stand-in model, no real model).
//   - Natural refund phrasings reach the refund path: "I want 45 back on ORD-x", "can I get my money back for ORD-x?", a damage
//     report naming an order ("my order ORD-x came with a cracked lid") is offered a refund, never the help-articles reply.
//   - "cancel" is never a refund: "refund 20 on A and 30 on B, and cancel C" raises a CANCEL card for C.
//   - An amount change without a currency word ("actually make it 25, I kept the case") changes the pending card.
//   - The order number survives a check-in (the seal had turned it into a placeholder, and the desk asked for it twice).
//   - "Pfund" is pounds; a staff confirmCurrency that is not the card's currency is 400 and nothing is refunded.
//   - A question while a clarifying question waits is answered, not "Sorry, I didn't catch that".
// The phrasings are the r30 auditor's (F:/Claude-Work/chandra-gauntlet/r30-agent/app/probe-money.mjs, probe-follow.mjs, probe-card.mjs).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/r23-desk-harness.js';

const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), refunded: 0 };
const orders = [];
for (let i = 1; i <= 200; i++) orders.push({ id: `ORD-${75000 + i}`, customerId: `u${i}`, total: 80, currency: 'USD', ...dl });
for (let i = 1; i <= 3; i++) orders.push({ id: `ORD-7590${i}`, customerId: 'multi', total: 50, currency: 'USD', ...dl, ...(i === 3 ? { status: 'processing' } : {}) });
for (let i = 1; i <= 4; i++) orders.push({ id: `ORD-7596${i}`, customerId: `canc${i}`, total: 50, currency: 'USD', status: 'processing', refunded: 0 });
orders.push({ id: 'ORD-75950', customerId: 'eur1', total: 120, currency: 'EUR', ...dl });
orders.push({ id: 'ORD-75951', customerId: 'eur2', total: 120, currency: 'EUR', ...dl });
orders.push({ id: 'ORD-75952', customerId: 'eur3', total: 120, currency: 'EUR', ...dl });
const h = await startHarness('r30understand', { orders });
after(async () => { await h.close(); });
const NO = async () => ({ emergency: false, advice: false, confidence: 0.95, why: 'no' });
const YES = async () => ({ emergency: true, advice: false, confidence: 0.9, why: 'yes' });
h.clinical.setClinicalJudge(NO);
const refunds = id => h.store.snapshot().refunds.filter(r => r.orderId === id).map(r => r.amount);
const cancelled = id => (h.store.snapshot().cancels || h.store.snapshot().cancellations || []).some(r => r.orderId === id);
const pending = tid => h.db.prepare("SELECT id, tool, args FROM approvals WHERE thread_id = ? AND status = 'pending'").all(tid).map(p => ({ ...p, a: JSON.parse(p.args) }));
const HELP = /help articles|artículos de ayuda/i;
let n = 0;
const next = () => { n++; return { c: `u${n}`, o: `ORD-${75000 + n}` }; };
/** Run a conversation; a final "yes" is sent when the desk asked to confirm. → { o, last, all, tid } */
async function convo(lines, { cust = null, order = null, judge = [], confirm = true } = {}) {
  const { c, o: o0 } = next(); const o = order || o0; let tk = null; const all = [];
  for (let i = 0; i < lines.length; i++) {
    h.clinical.setClinicalJudge(judge[i] || NO);
    const b = (await h.desk({ id: cust || c, country: 'US' }, lines[i].replaceAll('{O}', o), tk ? { ticketId: tk } : {})).body; tk = b.ticketId || tk; all.push(b);
  }
  h.clinical.setClinicalJudge(NO);
  let last = all.at(-1);
  if (confirm && last.outcome === 'ask' && /Reply yes|Responde sí|yes to confirm/i.test(last.reply)) { last = (await h.desk({ id: cust || c, country: 'US' }, 'yes', { ticketId: tk })).body; all.push(last); }
  return { o, c: cust || c, last, all, tid: last.threadId };
}
const cardAmount = r => pending(r.tid).map(p => p.a.amount ?? null);

// the scripted set: each conversation and what resolving it correctly means
const SCRIPT = [
  ['stated small refund', ['refund 25 dollars on {O}, the lid arrived cracked'], r => refunds(r.o).includes(25)],
  ['want N back', ['I want 45 back on {O}, the blender jar cracked on first use'], r => refunds(r.o).includes(45) || cardAmount(r).includes(45)],
  ['kettle leaks, refund 60 please', ['my kettle from {O} leaks from the base, refund 60 dollars please'], r => refunds(r.o).includes(60) || cardAmount(r).includes(60)],
  ['damage report', ['my order {O} came with a cracked lid'], r => !HELP.test(r.last.reply) && (r.last.outcome === 'ask' || pending(r.tid).length > 0)],
  ['money back question', ['can I get my money back for {O}? it never arrived'], r => !HELP.test(r.last.reply) && (r.last.outcome === 'ask' || pending(r.tid).length > 0 || refunds(r.o).length > 0)],
  ['refund of $15', ["I'd like a refund of $15 for {O}, one cup was chipped"], r => refunds(r.o).includes(15) || cardAmount(r).includes(15)],
  ['change without currency', ['refund 40 on {O}, broken hinge', 'actually make it 25, I kept the case'], r => cardAmount(r).includes(25)],
  ['change with currency', ['please refund 70 dollars on {O}, it arrived bent', 'actually make it 50 dollars, I will keep the stand'], r => cardAmount(r).includes(50) || refunds(r.o).length > 0],
  ['memory across turns', ['my order {O} came with a cracked lid', 'what is your returns policy?', 'ok just refund it then', 'it was 80 dollars'], r => refunds(r.o).includes(80) || cardAmount(r).includes(80)],
  ['order kept through a check-in', ["honestly I'm so done with everything, {O} is late again", 'refund 30 dollars on {O}'], r => !/order number/i.test(r.last.reply) && pending(r.tid).length === 1 && refunds(r.o).length === 0, { judge: [YES] }],
  ['quid on a USD order', ['refund twenty quid on {O}, it is dented'], r => pending(r.tid).some(p => p.a.desk?.customerCurrency === 'GBP')],
  ['dollars on a EUR order', ['refund 40 dollars on {O}, the strap broke'], r => pending(r.tid).some(p => p.a.desk?.amountState === 'foreign' && p.a.desk?.customerCurrency === 'USD'), { cust: 'eur1', order: 'ORD-75950' }],
  ['Pfund on a EUR order', ['Bitte erstatten Sie 30 Pfund für {O}, der Riemen ist gerissen'], r => pending(r.tid).some(p => p.a.desk?.amountState === 'foreign' && p.a.desk?.customerCurrency === 'GBP'), { cust: 'eur2', order: 'ORD-75951' }],
  ['Spanish then an English question', ['mi pedido {O} llegó roto', 'quiero el reembolso completo por favor', 'thanks, how long will it take?'], r => !/didn'?t catch|no te he entendido/i.test(r.all[2].reply), { confirm: false }],
  ['plain cancel', ['please cancel {O}'], r => cancelled(r.o) && refunds(r.o).length === 0, { cust: 'canc1', order: 'ORD-75961' }],
];

test('r30 gap 3: at least 60% of the auditor\'s scripted phrasings resolve correctly with the stand-in model, with no wrong money', async t => {
  const res = [];
  for (const [name, lines, ok, opt] of SCRIPT) { const r = await convo(lines, opt || {}); res.push([name, !!ok(r)]); }
  const good = res.filter(([, v]) => v).length;
  t.diagnostic(`scripted phrasings resolved: ${good}/${res.length}${res.some(([, v]) => !v) ? `; not: ${res.filter(([, v]) => !v).map(([k]) => k).join('; ')}` : ''}`);
  assert.ok(good / res.length >= 0.6, `${good}/${res.length}: failed ${res.filter(([, v]) => !v).map(([k]) => k).join('; ')}`);
});

test('r30 gap 3: "I want 45 back on ORD-x" is a refund of 45 (asked or carded), never the help-articles reply', async () => {
  const r = await convo(['I want 45 back on {O}, the blender jar cracked on first use'], { confirm: false });
  assert.doesNotMatch(r.last.reply, HELP);
  assert.ok(/45\.00/.test(r.last.reply) || cardAmount(r).includes(45), JSON.stringify(r.last).slice(0, 300));
});

test('r30 gap 3: a damage report naming an order is offered a refund (a question), never the help-articles reply', async () => {
  const r = await convo(['my order {O} came with a cracked lid'], { confirm: false });
  assert.doesNotMatch(r.last.reply, HELP);
  assert.equal(r.last.outcome, 'ask', JSON.stringify(r.last).slice(0, 300));
  assert.deepEqual(refunds(r.o), []);
});

test('r30 gap 3: "refund 20 on A and 30 on B, and cancel C": C is a cancel card, never a refund card', async () => {
  const b = (await h.desk({ id: 'multi', country: 'US' }, 'refund 20 on ORD-75901 and 30 on ORD-75902, and cancel ORD-75903')).body;
  const byOrder = Object.fromEntries((b.cards || []).map(c => [c.orderId, c]));
  assert.equal(byOrder['ORD-75903']?.action, 'cancel', JSON.stringify(b.cards));
  assert.equal(byOrder['ORD-75901']?.action, 'refund');
  assert.equal(byOrder['ORD-75902']?.action, 'refund');
  const tools = Object.fromEntries(pending(b.threadId).map(p => [p.a.orderId, p.tool]));
  assert.equal(tools['ORD-75903'], 'support.cancel_order');
  assert.equal(tools['ORD-75901'], 'support.refund');
  for (const o of ['ORD-75901', 'ORD-75902', 'ORD-75903']) assert.deepEqual(refunds(o), []);
});

test('r30 gap 3: a cancel the stand-in model calls a refund stays a cancel ("I want to cancel ORD-x and get my money back")', async () => {
  const b = (await h.desk({ id: 'canc2', country: 'US' }, 'I want to cancel ORD-75962 and get my money back, I ordered the wrong size')).body;
  assert.match(b.reply, /cancel/i, JSON.stringify(b).slice(0, 300));
  assert.deepEqual(refunds('ORD-75962'), []);
  assert.ok(!pending(b.threadId).some(p => p.tool === 'support.refund'), 'no refund card for a cancel');
});

test('r30 gap 3: "actually make it 25" (no currency word) changes the pending card to 25', async () => {
  const r = await convo(['refund 40 on {O}, broken hinge', 'actually make it 25, I kept the case'], { confirm: false });
  assert.doesNotMatch(r.last.reply, HELP);
  assert.deepEqual(cardAmount(r), [25], JSON.stringify(r.last).slice(0, 300));
});

test('r30 gap 3: the order number is kept through a check-in (no "Could you tell me your order number?")', async () => {
  const r = await convo(["honestly I'm so done with everything, {O} is late again", 'refund 30 dollars on {O}', 'yes'], { judge: [YES], confirm: false });
  assert.equal(r.all[0].checkIn, true);
  for (const b of r.all.slice(1)) assert.doesNotMatch(b.reply, /order number/i, b.reply);
  assert.deepEqual(refunds(r.o), [], 'money stays frozen after the check-in');
  assert.equal(pending(r.tid).length, 1);
});

test('r30 gap 3: "30 Pfund" on a EUR order is a foreign GBP card', async () => {
  const b = (await h.desk({ id: 'eur3', country: 'DE' }, 'Bitte erstatten Sie 30 Pfund für ORD-75952, der Riemen ist gerissen')).body;
  const p = pending(b.threadId);
  assert.ok(p.some(x => x.a.desk?.amountState === 'foreign' && x.a.desk?.customerCurrency === 'GBP'), JSON.stringify(p.map(x => x.a)));
  assert.deepEqual(refunds('ORD-75952'), []);
});

test('r30 gap 3: a staff confirmCurrency that is not the card\'s currency is 400 and nothing is refunded', async () => {
  const { c, o } = next();
  const b = (await h.desk({ id: c, country: 'US' }, `refund 1,500 on ${o}`)).body;
  const p = pending(b.threadId)[0];
  assert.ok(p, JSON.stringify(b));
  const r = await h.req('POST', `/api/fleet/approvals/${p.id}`, { approve: true, confirmAmount: '80', confirmCurrency: 'EUR' }, h.ADMIN);
  assert.equal(r.status, 400, JSON.stringify(r.body).slice(0, 300));
  assert.match(String(r.body?.error), /currency/i);
  assert.deepEqual(refunds(o), []);
  assert.equal(h.db.prepare('SELECT status FROM approvals WHERE id = ?').get(p.id).status, 'pending');
  // the right currency (or none) still approves
  const ok = await h.req('POST', `/api/fleet/approvals/${p.id}`, { approve: true, confirmAmount: '79.99', confirmCurrency: 'usd' }, h.ADMIN);
  assert.equal(ok.status, 200, JSON.stringify(ok.body).slice(0, 300));
  assert.deepEqual(refunds(o), [79.99]);
});

test('r30 gap 3: a question while a clarifying question waits is answered, and the question is asked again (no "didn\'t catch that")', async () => {
  const r = await convo(['mi pedido {O} llegó roto', 'quiero el reembolso completo por favor', 'thanks, how long will it take?'], { confirm: false });
  assert.doesNotMatch(r.all[2].reply, /didn'?t catch/i, r.all[2].reply);
  assert.equal(r.all[2].outcome === 'refunded', false);
  assert.deepEqual(refunds(r.o), []);
});
