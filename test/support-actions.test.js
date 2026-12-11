// R1-06: order actions on a mock backend, decided by policy-as-code; idempotency keys so a retried call never refunds
// twice (also when the backend committed and then timed out); a signed SVA-ER/1 receipt for every executed action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { evaluateAction, DEFAULT_POLICY } from '../server/support/policy.js';
import { createMockBackend, createSupportActions, createSupportTools } from '../server/support/actions.js';
import { needsApproval } from '../server/fleet/tool-select.js';

const DAY = 86_400_000, NOW = Date.UTC(2026, 11, 1);
const orders = () => [
  { id: 'ORD-1001', customerId: 'c1', total: 60, status: 'delivered', deliveredAt: NOW - 5 * DAY },
  { id: 'ORD-1002', customerId: 'c1', total: 60, status: 'delivered', deliveredAt: NOW - 45 * DAY },
  { id: 'ORD-1003', customerId: 'c2', total: 250, status: 'delivered', deliveredAt: NOW - 3 * DAY },
  { id: 'ORD-1004', customerId: 'c2', total: 40, status: 'delivered', deliveredAt: NOW - 2 * DAY, finalSale: true },
  { id: 'ORD-1005', customerId: 'c3', total: 80, status: 'processing' },
  { id: 'ORD-1006', customerId: 'c3', total: 80, status: 'shipped', shippedAt: NOW - DAY },
];
const make = (extra = {}) => {
  const backend = createMockBackend({ orders: orders(), ...extra });
  return { backend, actions: createSupportActions({ db: new Database(':memory:'), backend, clock: () => NOW }) };
};

test('policy: in window and under the limit is allowed; window, limit and final sale need a person; nonsense is denied', () => {
  const o = Object.fromEntries(orders().map(x => [x.id, x]));
  const ev = (id, args) => evaluateAction('refund', { orderId: id, ...args }, { order: o[id], now: NOW });
  assert.equal(ev('ORD-1001', { amount: 60 }).decision, 'allow');
  assert.equal(ev('ORD-1002', { amount: 60 }).decision, 'needs_approval');
  assert.equal(ev('ORD-1003', { amount: 250 }).decision, 'needs_approval');
  assert.equal(ev('ORD-1004', { amount: 40 }).decision, 'needs_approval');
  assert.equal(ev('ORD-1001', { amount: 61 }).decision, 'deny');
  assert.equal(ev('ORD-1001', { amount: -1 }).decision, 'deny');
  assert.equal(ev('ORD-1005', { amount: 10 }).decision, 'deny');
  assert.equal(evaluateAction('refund', { orderId: 'ORD-9' }, { order: null, now: NOW }).decision, 'deny');
  assert.equal(evaluateAction('cancel', { orderId: 'ORD-1005' }, { order: o['ORD-1005'], now: NOW }).decision, 'allow');
  assert.equal(evaluateAction('cancel', { orderId: 'ORD-1006' }, { order: o['ORD-1006'], now: NOW }).decision, 'deny');
  assert.equal(DEFAULT_POLICY.refundWindowDays, 30);
});

test('perform: allowed refund executes once with a receipt that verifies; out-of-policy refunds wait for a person', async () => {
  const { backend, actions } = make();
  const r = await actions.perform('refund', { orderId: 'ORD-1001', amount: 60 }, { idempotencyKey: 'k1', customerId: 'c1' });
  assert.equal(r.executed, true);
  assert.equal(backend.snapshot().refunds.length, 1);
  assert.equal(actions.verify(r.actionId).outcome, 'verified');

  const held = await actions.perform('refund', { orderId: 'ORD-1002', amount: 60 }, { idempotencyKey: 'k2', customerId: 'c1' });
  assert.equal(held.executed, false); assert.equal(held.needsApproval, true);
  assert.equal(backend.snapshot().refunds.length, 1);
  // the same key, now approved by a person, executes once
  const ok = await actions.perform('refund', { orderId: 'ORD-1002', amount: 60 }, { idempotencyKey: 'k2', customerId: 'c1', approvedBy: 'human' });
  assert.equal(ok.executed, true); assert.equal(ok.approvedBy, 'human');
  assert.equal(actions.verify(ok.actionId).outcome, 'verified');
  const denied = await actions.perform('refund', { orderId: 'ORD-1005', amount: 10 }, { idempotencyKey: 'k3', customerId: 'c3', approvedBy: 'human' });
  assert.equal(denied.executed, false); assert.equal(denied.decision, 'deny');   // approval cannot override a hard deny
  assert.equal(backend.snapshot().refunds.length, 2);
});

test('idempotency: a retried call is replayed, a reused key with other arguments is refused', async () => {
  const { backend, actions } = make();
  const a = await actions.perform('refund', { orderId: 'ORD-1001', amount: 20 }, { idempotencyKey: 'same', customerId: 'c1' });
  const b = await actions.perform('refund', { orderId: 'ORD-1001', amount: 20 }, { idempotencyKey: 'same', customerId: 'c1' });
  assert.equal(b.replayed, true); assert.equal(b.actionId, a.actionId);
  assert.equal(backend.snapshot().refunds.length, 1);
  const c = await actions.perform('refund', { orderId: 'ORD-1001', amount: 30 }, { idempotencyKey: 'same', customerId: 'c1' });
  assert.equal(c.executed, false); assert.match(c.error, /idempotency key/);
  assert.equal(backend.snapshot().refunds.length, 1);
});

test('idempotency: the backend commits then times out; the retry reconciles instead of refunding again', async () => {
  const { backend, actions } = make({ failAfterCommit: new Set(['ORD-1001']) });
  const first = await actions.perform('refund', { orderId: 'ORD-1001', amount: 20 }, { idempotencyKey: 'flaky', customerId: 'c1' });
  assert.equal(first.executed, false); assert.equal(first.unknown, true);
  const retry = await actions.perform('refund', { orderId: 'ORD-1001', amount: 20 }, { idempotencyKey: 'flaky', customerId: 'c1' });
  assert.equal(retry.executed, true); assert.equal(retry.reconciled, true);
  assert.equal(backend.snapshot().refunds.length, 1);
  assert.equal(actions.verify(retry.actionId).outcome, 'verified');
  // a naive executor with no key would have refunded twice — the control the test is measured against
  const naive = createMockBackend({ orders: orders(), failAfterCommit: new Set(['ORD-1001']) });
  for (let i = 0; i < 2; i++) { try { await naive.refund('ORD-1001', 20); } catch { /* the timeout the retry follows */ } }
  assert.equal(naive.snapshot().refunds.length, 2);
});

test('fleet tools: support.refund asks a person exactly when policy says so; execute honours a human approval', async () => {
  const { backend, actions } = make();
  const tools = createSupportTools({ actions, backend, includeActions: true });
  const refund = tools.find(t => t.name === 'support.refund');
  // the fleet's money-verb rule (tool-select RISKY_VERBS, 2026-12-07: an unlabelled crm.issue_refund ran with no person)
  // asks a person for every refund, whatever the support policy would allow; the policy still decides at execute time
  assert.equal(needsApproval(refund, { orderId: 'ORD-1001', amount: 60 }), true);
  assert.equal(needsApproval(refund, { orderId: 'ORD-1002', amount: 60 }), true);
  const noApproval = await refund.execute({ args: { orderId: 'ORD-1002', amount: 60 } }, { runId: 'r1' });
  assert.equal(noApproval.executed, false);
  // round-19 review: no customer words on this call, so the person's approval carries the confirmed amount (the one money gate)
  const approved = await refund.execute({ args: { orderId: 'ORD-1002', amount: 60 } }, { runId: 'r1', approvedBy: 'human', confirmedAmount: 60, cardCreatedAt: Date.now() });
  assert.equal(approved.executed, true);
  // a retried call in the same run is the same key: still one refund
  const again = await refund.execute({ args: { orderId: 'ORD-1002', amount: 60 } }, { runId: 'r1', approvedBy: 'human', confirmedAmount: 60, cardCreatedAt: Date.now() });
  assert.equal(again.replayed, true);
  assert.equal(backend.snapshot().refunds.length, 1);
  // a live backend asks a person for every refund unless auto refunds were switched on
  const live = createSupportTools({ actions, backend: { ...backend, live: true }, includeActions: true }).find(t => t.name === 'support.refund');
  assert.equal(needsApproval(live, { orderId: 'ORD-1001', amount: 60 }), true);
  assert.equal(tools.every(t => typeof t.execute === 'function' && t.execute.length >= 1), true);
  assert.equal(createSupportTools({ actions, backend }).some(t => t.name === 'support.refund'), false);
  // every schema is in the runtime's strict subset (an unsupported one stops the whole runtime from booting)
  const { checkSchema } = await import('../server/agent/schema.js');
  const all = createSupportTools({ actions, backend, includeActions: true, kb: { search: () => [], stats: () => ({}) }, answer: async () => ({}) });
  assert.equal(all.length, 5);
  for (const t of all) assert.doesNotThrow(() => checkSchema(t.parameters), t.name);
});

// Round 16 (r16-agent.md §3): cancel never read free text, tags or the strict allowlist, so a pending order whose note says
// "LEGAL HOLD - do not cancel" was cancelled with no person; and an "E-voucher" item auto-refunded (vouchers are stored value,
// like gift cards). Inputs are the auditor's.
test('r16: a cancel on an order with free text, an unknown tag or an unknown field goes to a person; a clean cancel is still allowed', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'pending', total: 60, refunded: 0, currency: 'USD', items: [{ sku: 'TEE-1', name: 'Cotton tee', qty: 2, price: 30 }] };
  const cancel = order => evaluateAction('cancel', {}, { order, now });
  assert.equal(cancel(base).decision, 'allow');
  const hold = cancel({ ...base, note: 'LEGAL HOLD - do not cancel, under investigation' });
  assert.equal(hold.decision, 'needs_approval');
  assert.match(hold.reasons.join(' '), /free text/);
  assert.equal(cancel({ ...base, tags: ['legal-hold'] }).decision, 'needs_approval');
  assert.equal(cancel({ ...base, tags: ['fraud-review'] }).decision, 'needs_approval');
  assert.equal(cancel({ ...base, metadata: { hold: 'legal' } }).decision, 'needs_approval');
  assert.equal(cancel({ ...base, chargeback: true }).decision, 'needs_approval');
  assert.equal(cancel({ ...base, tags: ['gift'] }).decision, 'allow', 'a safe tag is fine');
  // status rules are unchanged: shipped is denied, cancelled is denied
  assert.equal(cancel({ ...base, status: 'shipped' }).decision, 'deny');
  assert.equal(cancel({ ...base, status: 'cancelled' }).decision, 'deny');
});

test('r16: an e-voucher or any voucher item is stored value like a gift card: never an automatic refund or cancel', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'delivered', total: 60, refunded: 0, currency: 'USD', deliveredAt: '2026-12-05T10:00:00Z', items: [{ sku: 'TEE-1', name: 'Cotton tee', qty: 2, price: 30 }] };
  assert.equal(evaluateAction('refund', { amount: 60 }, { order: base, now }).decision, 'allow');
  for (const name of ['E-voucher', 'e voucher £60', 'Gift voucher', 'Spa voucher for two', 'eVoucher', 'Wallet top-up 60', 'Credit pack (60)']) {
    const ev = evaluateAction('refund', { amount: 60 }, { order: { ...base, items: [{ sku: 'EV-1', name, qty: 1, price: 60 }] }, now });
    assert.equal(ev.decision, 'needs_approval', name);
    assert.match(ev.reasons.join(' '), /gift card|store credit/, name);
  }
  const cancelled = evaluateAction('cancel', {}, { order: { ...base, status: 'pending', deliveredAt: undefined, items: [{ sku: 'EV-1', name: 'E-voucher', qty: 1, price: 60 }] }, now });
  assert.equal(cancelled.decision, 'needs_approval');
});

test('review: an ordinary pending order (authorized payment, unfulfilled) still cancels; a partly shipped or unknown status goes to a person', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'pending', total: 60, refunded: 0, currency: 'USD', items: [{ sku: 'TEE-1', name: 'Cotton tee', qty: 2, price: 30 }] };
  const cancel = order => evaluateAction('cancel', {}, { order, now });
  assert.equal(cancel({ ...base, status: 'paid', financialStatus: 'authorized', fulfillmentStatus: 'unfulfilled' }).decision, 'allow');
  assert.equal(cancel({ ...base, financialStatus: 'pending' }).decision, 'allow');
  assert.equal(cancel({ ...base, fulfillmentStatus: null }).decision, 'allow');
  assert.equal(cancel({ ...base, status: 'processing', fulfillmentStatus: 'partial' }).decision, 'needs_approval');
  assert.equal(cancel({ ...base, financialStatus: 'disputed' }).decision, 'needs_approval');
  // a refund still does not treat "authorized" / "unfulfilled" as delivered-safe
  const d = { ...base, status: 'delivered', deliveredAt: '2026-12-05T10:00:00Z', fulfillmentStatus: 'unfulfilled' };
  assert.equal(evaluateAction('refund', { amount: 60 }, { order: d, now }).decision, 'needs_approval');
});

// Round 18 (r18-agent.md E10, E9): a cancel of a paid / processing order of 250,000 USD, 5,000 KWD or 5,000 in an unknown currency
// "ZZZ" was allowed with no reasons (cancel had no amount ceiling and no currency check), and a French "Bon cadeau 40€" item was
// refunded with no person (stored-value words were English only). Inputs are the auditor's.
test('r18: a cancel has the refund ceiling and the known-currency allowlist; a small clean cancel is still allowed', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const cancel = order => evaluateAction('cancel', {}, { order, now });
  for (const o of [{ id: 'x', customerId: 'c', status: 'paid', total: 5000, currency: 'USD' }, { id: 'x', customerId: 'c', status: 'processing', total: 250000, currency: 'USD' },
    { id: 'x', customerId: 'c', status: 'paid', total: 5000, currency: 'KWD' }, { id: 'x', customerId: 'c', status: 'paid', total: 5000, currency: 'ZZZ' },
    { id: 'x', customerId: 'c', status: 'pending', total: 5000, currency: 'USD' }, { id: 'x', customerId: 'c', status: 'paid', total: 40, currency: 'ZZZ' },
    { id: 'x', customerId: 'c', status: 'paid', total: 'lots', currency: 'USD' }]) {
    const r = cancel(o);
    assert.equal(r.decision, 'needs_approval', `${o.status} ${o.total} ${o.currency}`);
    assert.ok(r.reasons.length > 0);
  }
  assert.equal(cancel({ id: 'o2', customerId: 'c1', status: 'pending', total: 60, currency: 'USD' }).decision, 'allow');
  assert.equal(cancel({ id: 'o2', customerId: 'c1', status: 'paid', total: 90, currency: 'EUR' }).decision, 'allow', '97 USD is under the limit');
  assert.equal(cancel({ id: 'o2', customerId: 'c1', status: 'paid', total: 95, currency: 'EUR' }).decision, 'needs_approval', '103 USD is over the limit');
  assert.equal(cancel({ id: 'o2', customerId: 'c1', status: 'shipped', total: 250000, currency: 'USD' }).decision, 'deny', 'status rules unchanged');
});

test('r18: stored-value words in fr / es / de / it / pt are stored value like a gift card: never an automatic refund or cancel', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'delivered', total: 40, refunded: 0, currency: 'USD', deliveredAt: '2026-12-05T10:00:00Z' };
  for (const name of ['Bon cadeau 40€', 'Carte cadeau', 'Chèque cadeau Noël', "Bon d'achat 40", 'Avoir client', 'Tarjeta regalo', 'Tarjeta de regalo 40', 'Vale regalo',
    'Bono regalo', 'Saldo a favor', 'Gutschein 40 €', 'Geschenkgutschein', 'Geschenkkarte', 'Guthaben aufladen', 'Buono regalo', 'Carta regalo', 'Buono acquisto',
    'Vale-presente', 'Cartão-presente', 'Cartão de presente', 'Vale compras', 'Crédito na loja', 'Crédit boutique', 'Crédito en tienda']) {
    const ev = evaluateAction('refund', { amount: 40 }, { order: { ...base, items: [{ sku: 'SV-1', name, qty: 1, price: 40 }] }, now });
    assert.equal(ev.decision, 'needs_approval', name);
    const c = evaluateAction('cancel', {}, { order: { ...base, status: 'paid', deliveredAt: undefined, items: [{ sku: 'SV-1', name, qty: 1, price: 40 }] }, now });
    assert.equal(c.decision, 'needs_approval', `cancel ${name}`);
  }
  assert.equal(evaluateAction('refund', { amount: 40 }, { order: { ...base, items: [{ sku: 'T-1', name: 'Bonnet en laine', qty: 1, price: 40 }] }, now }).decision, 'allow', 'an ordinary French item');
});

// Review of e5a4bcf: hyphenated stored-value names auto-refunded, and a cancel ignored the history caps and the refund's deny rules.
test('r18 review I4: hyphenated stored-value names are stored value', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'delivered', total: 40, refunded: 0, currency: 'USD', deliveredAt: '2026-12-05T10:00:00Z' };
  for (const name of ['Carte-cadeau', 'Bon-cadeau', 'Tarjeta-regalo', 'Buono-regalo', 'Geschenk-Karte', 'Cartão - presente', 'Vale-regalo']) {
    assert.equal(evaluateAction('refund', { amount: 40 }, { order: { ...base, items: [{ sku: 'SV', name, qty: 1, price: 40 }] }, now }).decision, 'needs_approval', name);
    assert.equal(evaluateAction('cancel', {}, { order: { ...base, status: 'paid', deliveredAt: undefined, items: [{ sku: 'SV', name, qty: 1, price: 40 }] }, now }).decision, 'needs_approval', `cancel ${name}`);
  }
});
test('r18 review I5: a cancel is at least as strict as a refund: history caps, zero total, refunded over the total', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const o = { id: 'o2', customerId: 'c1', status: 'paid', total: 60, currency: 'USD' };
  const cancel = (order, history = null) => evaluateAction('cancel', {}, { order, now, history });
  assert.equal(cancel(o).decision, 'allow');
  assert.equal(cancel(o, { autoRefundedOnOrder: 0, autoRefundedToCustomerToday: 10000 }).decision, 'needs_approval');
  assert.equal(cancel(o, { autoRefundedOnOrder: 0, autoRefundedToCustomerTodayBase: 120 }).decision, 'needs_approval');
  assert.equal(cancel(o, { autoRefundedOnOrder: 80, autoRefundedToCustomerTodayBase: 0 }).decision, 'needs_approval');
  assert.equal(cancel(o, { autoRefundedOnOrder: 0, autoRefundedToCustomerTodayBase: 0 }).decision, 'allow');
  assert.notEqual(cancel({ ...o, total: 0 }).decision, 'allow');
  assert.notEqual(cancel({ ...o, refunded: 100 }).decision, 'allow');
  assert.notEqual(cancel({ ...o, refunded: -5 }).decision, 'allow');
});

// Re-review of 05b0e6e: the action log's caps summed refunds only, so five 90 USD auto-cancels for one customer all ran (refunds stopped
// after one). Cancels and refunds now count together on the order and in the customer's day; hyphen / apostrophe forms of stored value.
test('r18 re-review I5: auto-cancels count toward the per-customer daily cap with refunds (end to end)', async () => {
  const five = [1, 2, 3, 4, 5].map(i => ({ id: `ORD-C${i}`, customerId: 'c9', total: 90, currency: 'USD', status: 'pending' }));
  const backend = createMockBackend({ orders: five });
  const actions = createSupportActions({ db: new Database(':memory:'), backend, clock: () => NOW });
  const results = [];
  for (const o of five) results.push(await actions.perform('cancel', { orderId: o.id }, { idempotencyKey: `c-${o.id}`, customerId: 'c9' }));
  assert.equal(results[0].executed, true, 'the first cancel runs');
  for (const r of results.slice(1)) { assert.equal(r.executed, false, 'later cancels wait for a person'); assert.equal(r.needsApproval, true); }
  // and a refund after one auto-cancel of 90 is held too (90 + 90 > 150 a day)
  const b2 = createMockBackend({ orders: [{ id: 'ORD-X1', customerId: 'c8', total: 90, currency: 'USD', status: 'pending' }, { id: 'ORD-X2', customerId: 'c8', total: 90, currency: 'USD', status: 'delivered', deliveredAt: NOW - DAY }] });
  const a2 = createSupportActions({ db: new Database(':memory:'), backend: b2, clock: () => NOW });
  assert.equal((await a2.perform('cancel', { orderId: 'ORD-X1' }, { idempotencyKey: 'x1', customerId: 'c8' })).executed, true);
  const held = await a2.perform('refund', { orderId: 'ORD-X2', amount: 90 }, { idempotencyKey: 'x2', customerId: 'c8' });
  assert.equal(held.executed, false); assert.equal(held.needsApproval, true);
});
test('r18 re-review I4: curly apostrophes, Unicode hyphens and runs of separators in stored-value names', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'delivered', total: 40, refunded: 0, currency: 'USD', deliveredAt: '2026-12-05T10:00:00Z' };
  for (const name of ['Bon d’achat', 'Bon dʼachat', 'Buono\u2011regalo', 'Carte  -  cadeau', 'Tarjeta\u2014regalo', 'Geschenk\u2212Karte', 'Carte \u2013 cadeau']) {
    assert.equal(evaluateAction('refund', { amount: 40 }, { order: { ...base, items: [{ sku: 'SV', name, qty: 1, price: 40 }] }, now }).decision, 'needs_approval', name);
  }
});

// Re-review of d87fc83: a cancel that timed out and was reconciled was logged with no amount (a backend cancel record has none), so it
// never counted toward the caps. It is logged with the order's remaining total; an amount that cannot be found counts as the cap.
test('r18 re-review 2: a reconciled cancel counts toward the caps; an unknown amount counts conservatively', async () => {
  const mk = (orders, fail) => { const backend = createMockBackend({ orders, failAfterCommit: new Set(fail) }); return { backend, actions: createSupportActions({ db: new Database(':memory:'), backend, clock: () => NOW }) }; };
  const { actions } = mk([{ id: 'T1', customerId: 'c5', total: 90, currency: 'USD', status: 'pending' }, { id: 'T2', customerId: 'c5', total: 90, currency: 'USD', status: 'pending' }], ['T1']);
  assert.equal((await actions.perform('cancel', { orderId: 'T1' }, { idempotencyKey: 'k-t1', customerId: 'c5' })).unknown, true);
  const retry = await actions.perform('cancel', { orderId: 'T1' }, { idempotencyKey: 'k-t1', customerId: 'c5' });
  assert.equal(retry.reconciled, true);
  assert.equal(retry.amount, 90);
  const t2 = await actions.perform('cancel', { orderId: 'T2' }, { idempotencyKey: 'k-t2', customerId: 'c5' });
  assert.equal(t2.executed, false); assert.equal(t2.needsApproval, true);
  // the order's total cannot be read at reconcile time: the cancel counts as the daily cap, so the next small action is held
  const b2 = createMockBackend({ orders: [{ id: 'U1', customerId: 'c6', total: 50, currency: 'USD', status: 'pending' }, { id: 'U2', customerId: 'c6', total: 10, currency: 'USD', status: 'pending' }], failAfterCommit: new Set(['U1']) });
  let broken = false;
  const proxy = { ...b2, getOrder: id => { const o = b2.getOrder(id); if (o && broken && o.id === 'U1') o.total = 'unknown'; return o; } };
  const a2 = createSupportActions({ db: new Database(':memory:'), backend: proxy, clock: () => NOW });
  assert.equal((await a2.perform('cancel', { orderId: 'U1' }, { idempotencyKey: 'k-u1', customerId: 'c6' })).unknown, true);
  broken = true;
  const r = await a2.perform('cancel', { orderId: 'U1' }, { idempotencyKey: 'k-u1', customerId: 'c6' });
  assert.equal(r.reconciled, true);
  broken = false;
  const u2 = await a2.perform('cancel', { orderId: 'U2' }, { idempotencyKey: 'k-u2', customerId: 'c6' });
  assert.equal(u2.executed, false, 'an unknown reconciled amount is never counted as zero');
});
test('r18 re-review 2: "Bon d´achat" (U+00B4) and "Bon d`achat" are stored value', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const base = { id: 'A100', customerId: 'c77', status: 'delivered', total: 40, refunded: 0, currency: 'USD', deliveredAt: '2026-12-05T10:00:00Z' };
  for (const name of ['Bon d\u00b4achat', 'Bon d`achat']) assert.equal(evaluateAction('refund', { amount: 40 }, { order: { ...base, items: [{ sku: 'SV', name, qty: 1, price: 40 }] }, now }).decision, 'needs_approval', name);
});
