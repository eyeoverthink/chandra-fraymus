// Starter tests written by the app builder. Tests run with "node --test" (node:test, not jest). Add one test() per
// behaviour the spec asks for, each calling the app over HTTP and asserting the reply.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { signStripePayload, TEST_WEBHOOK_SECRET } from '../src/stripe.js';

const server = createApp();
let base;
before(() => new Promise(resolve => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); })));
after(() => new Promise(resolve => server.close(resolve)));

/** HTTP call: JSON body, optional session cookie; returns { status, json, cookie }. */
async function call(method, path, { body, cookie, raw, headers = {} } = {}) {
  const h = { ...headers, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const res = await fetch(base + path, { method, headers: h, body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, json, text, cookie: setCookie ? setCookie.split(';')[0] : null, setCookie };
}
async function login(username, password = 'correct horse') {
  await call('POST', '/api/register', { body: { username, password } });
  const res = await call('POST', '/api/login', { body: { username, password } });
  assert.equal(res.status, 200);
  return res.cookie;
}

test('register and login set an HttpOnly session cookie; /api/me needs it', async () => {
  const reg = await call('POST', '/api/register', { body: { username: 'starter-admin', password: 'correct horse' } });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.hash, undefined);
  const res = await call('POST', '/api/login', { body: { username: 'starter-admin', password: 'correct horse' } });
  assert.equal(res.status, 200);
  assert.match(res.setCookie, /HttpOnly/);
  assert.equal((await call('GET', '/api/me')).status, 401);
  assert.equal((await call('GET', '/api/me', { cookie: res.cookie })).json.username, 'starter-admin');
  assert.equal((await call('POST', '/api/login', { body: { username: 'starter-admin', password: 'wrong password' } })).status, 401);
});

test('a member gets 403 changing a role', async () => {
  const member = await login('starter-member');
  assert.equal((await call('PUT', '/api/users/starter-member/role', { cookie: member, body: { role: 'admin' } })).status, 403);
});

test('a Stripe webhook needs a valid signature and counts each event id once', async () => {
  const payload = JSON.stringify({ id: 'evt_starter_1', type: 'ping', data: { object: {} } });
  assert.equal((await call('POST', '/webhooks/stripe', { raw: payload, headers: { 'stripe-signature': 't=1,v1=00' } })).status, 400);
  const signed = { 'stripe-signature': signStripePayload(payload, TEST_WEBHOOK_SECRET) };
  assert.deepEqual((await call('POST', '/webhooks/stripe', { raw: payload, headers: signed })).json, { received: true });
  assert.deepEqual((await call('POST', '/webhooks/stripe', { raw: payload, headers: signed })).json, { received: true, duplicate: true });
});

test('GET / serves the React page', async () => {
  const res = await call('GET', '/');
  assert.equal(res.status, 200);
  assert.match(res.text, /<div id="root"><\/div>/);
});
