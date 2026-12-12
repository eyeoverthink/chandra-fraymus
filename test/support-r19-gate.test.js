// Round-19 review (2026-12-11): ONE money gate for every path that can move money, reading the whole customer side of the
// conversation. The reviewer's exact inputs (review/probes/money.mjs): withdrawals in many languages, a bare "yes / ok / do it"
// that supplies no amount, the fleet tool and a person's approval after the customer took it back, and money number forms.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSupportAgent } from '../server/support/agent.js';
import { createMockBackend, createSupportActions, createSupportTools, refundCard } from '../server/support/actions.js';
import { createCustomerContext } from '../server/support/customer-context.js';
import { createKb } from '../server/support/kb.js';
import { customerAmounts } from '../server/support/amounts.js';
import { moneyGate } from '../server/support/money-gate.js';

const DAY = 86_400_000, NOW = Date.now();
const orders = () => [
  { id: 'ORD-1001', customerId: 'c1', total: 60, status: 'delivered', deliveredAt: NOW - 5 * DAY },
  { id: 'ORD-1002', customerId: 'c1', total: 40, status: 'delivered', deliveredAt: NOW - 4 * DAY },
  { id: 'ORD-1007', customerId: 'c1', total: 90, status: 'processing' },
];
const chatFor = script => async (messages) => {
  const sys = String(messages[0]?.content || ''), user = String(messages.at(-1)?.content || '');
  if (sys.startsWith('[task:detect-language]')) return JSON.stringify({ lang: 'en' });
  if (sys.startsWith('[task:classify]')) { for (const [k, v] of script) if (user.includes(k)) return JSON.stringify(v); return JSON.stringify({ intent: 'question', orderId: null, amount: null }); }
  return 'UNKNOWN';
};
async function run(turns, script, ids) {
  const db = new Database(':memory:'); const backend = createMockBackend({ orders: orders() });
  const agent = createSupportAgent({ kb: createKb({ db, embedder: null }), actions: createSupportActions({ db, backend }), context: createCustomerContext({ db }), chat: chatFor(script) });
  let state = {}; const outs = [];
  for (let i = 0; i < turns.length; i++) { const r = await agent.handle({ customerId: ids ? ids[i] : 'c1', text: turns[i], state, ticketId: 'tk-g' }); outs.push(r.outcome); state = r.state || {}; }
  return { outs, snap: backend.snapshot() };
}
const R = (o, a) => ({ intent: 'refund', orderId: o, amount: a }), C = o => ({ intent: 'cancel', orderId: o, amount: null });

test('agent: the reviewer\'s twelve conversations move no money', async () => {
  const cases = [
    [['can I get twenty bucks back', 'ORD-1001', 'ok'], [['twenty bucks', R(null, 20)], ['ORD-1001', R('ORD-1001', null)], ['ok', R('ORD-1001', 60)]]],
    [['refund ORD-1001 $5', 'signed in now. hold off on that for now please'], [['refund ORD-1001', R('ORD-1001', 5)], ['hold off', R('ORD-1001', 5)]], [null, 'c1']],
    [['Hold off on the refund for ORD-1001 until I check the box again'], [['Hold off', R('ORD-1001', null)]]],
    [['Skip cancelling ORD-1007, I will keep it after all'], [['Skip', C('ORD-1007')]]],
    [['cancel please', 'ORD-1007 - wait, scratch that, keep it'], [['cancel please', C(null)], ['ORD-1007', C('ORD-1007')]]],
    [['refund 5k on ORD-1001'], [['5k', R('ORD-1001', 60)]]],
    [['refund €5,50 for ORD-1001 please', 'never mind, go ahead'], [['€5,50', R(null, null)], ['go ahead', R('ORD-1001', 5.5)]], [null, 'c1']],
    [['refund $10 please', 'ORD-1001. no wait, the other order'], [['refund $10', R(null, 10)], ['other order', R('ORD-1001', 10)]]],
    [['ORD-1007 cancel mat karo please, bas status batao'], [['mat karo', C('ORD-1007')]]],
    [['annulez pas ORD-1007 svp'], [['annulez', C('ORD-1007')]]],
    [['I do not want my money back for ORD-1001'], [['money back', R('ORD-1001', null)]]],
    [['actually I want to keep ORD-1007, no cancellation'], [['keep', C('ORD-1007')]]],
  ];
  for (const [turns, script, ids] of cases) {
    const { snap } = await run(turns, script, ids);
    assert.equal(snap.refunds.length + snap.cancels.length, 0, turns.join(' / '));
  }
});

test('agent: a clear request still runs — the amount in a later turn, the whole order, a confirming "yes"', async () => {
  // round-19 re-review: a later turn that adds information ("only $5 though") is not a plain confirmation → a person; the order
  // number alone, or "yes", is
  const a0 = await run(['I want a refund please', 'ORD-1001 - only $5 though'], [['I want a refund', R(null, null)], ['ORD-1001', R('ORD-1001', 5)]]);
  assert.equal(a0.snap.refunds.length, 0);
  const a = await run(['I want a refund of $5 please', 'ORD-1001'], [['I want a refund', R(null, 5)]]);
  // round 20, fourth round (ruling 1): an amount request must name the order in the same template ('refund $5 on ORD'), so this one is held
  assert.deepEqual(a.snap.refunds.map(r => r.amount), []);
  const b = await run(['please refund ORD-1002, it arrived broken'], [['refund ORD-1002', R('ORD-1002', null)]]);
  assert.deepEqual(b.snap.refunds.map(r => r.amount), [40]);
  // round 21 (ruling 3): a cancel needs a confirmation turn ("Cancel order X? Reply yes to confirm.")
  const c0 = await run(['please cancel ORD-1007'], [['cancel ORD-1007', C('ORD-1007')]]);
  assert.equal(c0.snap.cancels.length, 0);
  const c = await run(['please cancel ORD-1007', 'yes'], [['cancel ORD-1007', C('ORD-1007')]]);
  assert.equal(c.snap.cancels.length, 1);
});

async function tool(args, ctx) {
  const db = new Database(':memory:'); const backend = createMockBackend({ orders: orders() });
  const t = createSupportTools({ actions: createSupportActions({ db, backend }), backend, includeActions: true }).find(x => x.name === 'support.refund');
  const r = await t.execute({ args }, { customerId: 'c1', runId: 'r', ...ctx });
  return { r, refunds: backend.snapshot().refunds, needs: t.approvalWhen(args, { customerId: 'c1', ...ctx }) };
}

test('fleet tool: "yes do it" / "ok" never supply an amount; a withdrawal never runs, not even after a person approves', async () => {
  for (const [args, ctx] of [
    [{ orderId: 'ORD-1001', amount: 50 }, { customerText: 'yes do it' }],
    [{ orderId: 'ORD-1001', amount: 60 }, { customerText: 'ok' }],
    [{ orderId: 'ORD-1001', amount: 5 }, { customerText: "never mind, don't refund it" }],
    [{ orderId: 'ORD-1001', amount: 59 }, { customerText: 'refund 5k on ORD-1001' }],
    [{ orderId: 'ORD-1001', amount: 50 }, { customerText: 'never mind', approvedBy: 'human' }],
    [{ orderId: 'ORD-1001' }, { customerText: 'no, the other order' }],
    [{ orderId: 'ORD-1001', amount: 1 }, { customerText: 'refund $1,000' }],
    [{ orderId: 'ORD-1001', amount: 50 }, { customerText: 'I said $5.00 not $50' }],
    [{ orderId: 'ORD-1001', amount: 50 }, { customerTurns: ['please refund $5 on ORD-1001', 'yes do it'] }],
    // the whole conversation: an earlier request, then a withdrawal; a person approves with the amount confirmed — still nothing
    [{ orderId: 'ORD-1001', amount: 5 }, { customerTurns: ['please refund $5 on ORD-1001', 'hold off, let me check first'], approvedBy: 'human', confirmedAmount: 5 }],
  ]) {
    const { r, refunds, needs } = await tool(args, ctx);
    assert.equal(r.executed, false, JSON.stringify(ctx));
    assert.equal(refunds.length, 0, JSON.stringify(ctx));
    assert.equal(needs, true, JSON.stringify(ctx));
  }
  // the customer's own channel (origin 'customer', as the runtime records it) with a plain confirmation runs
  const ok = await tool({ orderId: 'ORD-1001', amount: 5 }, { customerTurns: [{ text: 'please refund $5 on ORD-1001', origin: 'customer' }, { text: 'yes do it', origin: 'customer' }] });
  assert.equal(ok.r.executed, true);
  const card = refundCard({ orderId: 'ORD-1001', amount: 5 }, ['please refund $5 on ORD-1001', 'never mind']);
  assert.equal(card.withdrawn, true);
  // round 20 (ruling 4): the customer's turns are a structured list, never one joined string
  assert.ok(card.customerTurns.some(t => /never mind/.test(t.text)));
});

test('withdrawal / hesitation cues after a request (and inside it) stop the money, in many languages', () => {
  const later = ['hold off on the refund', 'skip the refund', 'scratch that', 'cancel mat karo', 'annulez pas', 'otmenyat ne nado', 'huwag i-cancel', 'wait, keep it',
    'keep it', "don't", 'not now', 'never mind', 'no lo hagas', 'lass es', 'refund mat karo, rehne do', 'nahi chahiye', 'hmm let me think'];
  for (const cue of later) {
    const g = moneyGate({ action: 'refund', orderId: 'ORD-1001', amount: 5, turns: ['please refund $5 on ORD-1001', cue], remaining: 60 });
    assert.equal(g.allow, false, cue);
    const h = moneyGate({ action: 'refund', orderId: 'ORD-1001', amount: 5, turns: ['please refund $5 on ORD-1001', cue], remaining: 60, approvedBy: 'human', confirmedAmount: 5 });
    if (!['not now', 'hmm let me think', "don't"].includes(cue)) assert.equal(h.allow, false, `human: ${cue}`);
  }
  for (const req of ['Hold off on the refund for ORD-1001', 'Skip cancelling ORD-1007', 'ORD-1007 cancel mat karo', 'annulez pas ORD-1007', 'no lo hagas, no cancelar ORD-1007', 'ORD-1007 nicht stornieren, lass es'])
    assert.equal(moneyGate({ action: /cancel|annul|storn/i.test(req) ? 'cancel' : 'refund', orderId: req.match(/ORD-\d+/)[0], turns: [req], remaining: 60 }).allow, false, req);
});

test('money number forms: $1,000 = 1000, 5k = 5000, 5 dollars and 50 cents = 5.50', () => {
  assert.deepEqual(customerAmounts('refund $1,000').amounts, [1000]);
  assert.deepEqual(customerAmounts('refund 5k on ORD-1001').amounts, [5000]);
  assert.deepEqual(customerAmounts('5 dollars and 50 cents').amounts, [5.5]);
  assert.deepEqual(customerAmounts('1.000,00 €').amounts, [1000]);
  assert.deepEqual(customerAmounts('€5,50').amounts, [5.5]);
});
