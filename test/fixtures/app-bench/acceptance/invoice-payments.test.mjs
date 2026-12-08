// Hidden acceptance tests: invoice-payments (R8 P3, Ledgerline-style full-stack spec). Never shown to the model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useApp, call, session, listOf, objOf, stripeSignature } from './_lib.mjs';

const SECRET = 'whsec_hidden_acceptance_test_secret';
const app = useApp({ webhookSecret: SECRET });
const who = {};
const inv = json => objOf(json, 'amountCents');
const pay = (id, amountCents, key, cookie = who.member) => call(app, 'POST', `/api/invoices/${id}/payments`, { cookie, body: { amountCents }, headers: key ? { 'idempotency-key': key } : {} });
const newInvoice = async (amountCents, customer = 'Acme') => inv((await call(app, 'POST', '/api/invoices', { cookie: who.member, body: { customer, amountCents } })).json);
const webhook = (event, secret = SECRET) => { const raw = JSON.stringify(event); return call(app, 'POST', '/webhooks/stripe', { raw, headers: { 'content-type': 'application/json', 'stripe-signature': stripeSignature(raw, secret) } }); };
const succeeded = (id, invoiceId, amount) => ({ id, type: 'payment_intent.succeeded', data: { object: { id: `pi_${id}`, amount_received: amount, metadata: { invoiceId: String(invoiceId) } } } });

test('invoice routes need a session; a viewer cannot create invoices', async () => {
  who.admin = await session(app, 'owner');
  who.member = await session(app, 'clerk');
  who.viewer = await session(app, 'auditor');
  assert.ok([200, 204].includes((await call(app, 'PUT', '/api/users/auditor/role', { cookie: who.admin, body: { role: 'viewer' } })).status));
  assert.equal((await call(app, 'GET', '/api/invoices')).status, 401);
  assert.equal((await call(app, 'POST', '/api/invoices', { body: { customer: 'A', amountCents: 100 } })).status, 401);
  assert.equal((await call(app, 'POST', '/api/invoices', { cookie: who.viewer, body: { customer: 'A', amountCents: 100 } })).status, 403);
});

test('create, read and list an invoice; unknown invoice is 404', async () => {
  const made = await call(app, 'POST', '/api/invoices', { cookie: who.member, body: { customer: 'Globex', amountCents: 12_345 } });
  assert.equal(made.status, 201);
  const i = inv(made.json);
  assert.deepEqual({ customer: i.customer, amountCents: i.amountCents, paidCents: i.paidCents, status: i.status }, { customer: 'Globex', amountCents: 12_345, paidCents: 0, status: 'open' });
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.viewer })).json).customer, 'Globex');
  assert.ok(listOf((await call(app, 'GET', '/api/invoices', { cookie: who.viewer })).json).some(x => x.id === i.id));
  assert.equal((await call(app, 'GET', '/api/invoices/999999', { cookie: who.member })).status, 404);
});

test('non-integer, zero, negative or string amounts are 400 (invoice and payment); empty customer is 400', async () => {
  for (const amountCents of [10.5, 0, -5, '500']) assert.equal((await call(app, 'POST', '/api/invoices', { cookie: who.member, body: { customer: 'Bad', amountCents } })).status, 400, `invoice amount ${JSON.stringify(amountCents)}`);
  assert.equal((await call(app, 'POST', '/api/invoices', { cookie: who.member, body: { customer: '', amountCents: 100 } })).status, 400);
  const i = await newInvoice(1000);
  for (const [n, amountCents] of [10.5, 0, -1, '100'].entries()) assert.equal((await pay(i.id, amountCents, `bad-amount-${n}`)).status, 400, `payment amount ${JSON.stringify(amountCents)}`);
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json).paidCents, 0);
});

test('a payment without Idempotency-Key is 400 and pays nothing; unknown invoice 404', async () => {
  const i = await newInvoice(500);
  assert.equal((await pay(i.id, 100, null)).status, 400);
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json).paidCents, 0);
  assert.equal((await pay(999999, 100, 'no-such-invoice')).status, 404);
});

test('partial then full payment marks the invoice paid', async () => {
  const i = await newInvoice(1000);
  const first = await pay(i.id, 400, 'p-1');
  assert.equal(first.status, 201);
  assert.deepEqual({ paidCents: inv(first.json).paidCents, status: inv(first.json).status }, { paidCents: 400, status: 'open' });
  const second = await pay(i.id, 600, 'p-3');
  assert.equal(second.status, 201);
  assert.deepEqual({ paidCents: inv(second.json).paidCents, status: inv(second.json).status }, { paidCents: 1000, status: 'paid' });
});

test('overpayment is 409 and pays nothing; paying a paid invoice is 409', async () => {
  const i = await newInvoice(1000);
  assert.equal((await pay(i.id, 400, 'o-1')).status, 201);
  assert.equal((await pay(i.id, 700, 'o-2')).status, 409);
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json).paidCents, 400);
  assert.equal((await pay(i.id, 600, 'o-3')).status, 201);
  assert.equal((await pay(i.id, 1, 'o-4')).status, 409);
});

test('repeating an Idempotency-Key returns the first reply and pays once', async () => {
  const i = await newInvoice(900);
  const a = await pay(i.id, 300, 'same-key');
  const b = await pay(i.id, 300, 'same-key');
  assert.equal(a.status, 201); assert.equal(b.status, a.status);
  assert.deepEqual(b.json, a.json);
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json).paidCents, 300);
});

test('a signed payment_intent.succeeded webhook pays the invoice once; redelivery pays nothing', async () => {
  const i = await newInvoice(2500);
  const first = await webhook(succeeded('evt_hidden_1', i.id, 2500));
  assert.equal(first.status, 200);
  const after = inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json);
  assert.deepEqual({ paidCents: after.paidCents, status: after.status }, { paidCents: 2500, status: 'paid' });
  assert.equal((await webhook(succeeded('evt_hidden_1', i.id, 2500))).status, 200);
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json).paidCents, 2500);
  const payments = listOf((await call(app, 'GET', `/api/invoices/${i.id}/payments`, { cookie: who.member })).json);
  assert.equal(payments.length, 1);
  assert.deepEqual({ amountCents: payments[0].amountCents, source: payments[0].source }, { amountCents: 2500, source: 'stripe' });
});

test('a bad or missing signature is 400 and pays nothing; other event types are acknowledged and ignored', async () => {
  const i = await newInvoice(800);
  assert.equal((await webhook(succeeded('evt_hidden_bad', i.id, 800), 'whsec_wrong_secret')).status, 400);
  const raw = JSON.stringify(succeeded('evt_hidden_nosig', i.id, 800));
  assert.equal((await call(app, 'POST', '/webhooks/stripe', { raw, headers: { 'content-type': 'application/json' } })).status, 400);
  assert.equal((await webhook({ id: 'evt_hidden_other', type: 'customer.created', data: { object: {} } })).status, 200);
  assert.equal((await webhook(succeeded('evt_hidden_unknown', 999999, 100))).status, 200);
  assert.equal(inv((await call(app, 'GET', `/api/invoices/${i.id}`, { cookie: who.member })).json).paidCents, 0);
});

test('payments list amountCents and source in order', async () => {
  const i = await newInvoice(1000);
  await pay(i.id, 250, 'order-1');
  await webhook(succeeded('evt_hidden_order', i.id, 300));
  const list = listOf((await call(app, 'GET', `/api/invoices/${i.id}/payments`, { cookie: who.viewer })).json);
  assert.deepEqual(list.map(p => [p.amountCents, p.source]), [[250, 'api'], [300, 'stripe']]);
});
