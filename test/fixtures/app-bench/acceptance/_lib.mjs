// Hidden acceptance-test helpers (app bench; from the gauntlet r4 bench, R8 P3 adds session cookies and Stripe signing).
// Never shown to the model. The bench runs each <spec>.test.mjs with APP_DIR=<built project> under Node's permission model
// (reads: project + this folder, writes: project, no child processes, no network: sandbox-loopback.mjs serves the app).
import path from 'node:path';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { before, after } from 'node:test';

export const APP_DIR = process.env.APP_DIR;
if (!APP_DIR) throw new Error('APP_DIR is not set');

export async function loadAppModule() {
  return import(pathToFileURL(path.join(APP_DIR, 'src', 'app.js')).href);
}

/** Start createApp(options) on port 0. Accepts an http.Server, a promise of one, or a request handler function. */
export async function startApp(options) {
  const mod = await loadAppModule();
  const createApp = mod.createApp ?? mod.default?.createApp ?? (typeof mod.default === 'function' ? mod.default : null);
  if (typeof createApp !== 'function') throw new Error('src/app.js does not export createApp()');
  let server = options === undefined ? await createApp() : await createApp(options);
  if (typeof server === 'function') server = http.createServer(server);
  if (!server || typeof server.listen !== 'function') throw new Error('createApp() did not return an http.Server');
  if (server.listening) throw new Error('createApp() returned a server that is already listening');
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, mod, close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

/** One app for the whole file: before/after hooks. Returns a getter object filled in before the first test. */
export function useApp(options) {
  const app = {};
  before(async () => Object.assign(app, await startApp(options)));
  after(async () => app.close?.());
  return app;
}

/**
 * HTTP call: JSON body unless raw is given; cookie: a "name=value" session cookie to send. Returns
 * {status, headers, text, json, cookie} where cookie is the first Set-Cookie's "name=value" (or null). Never follows redirects.
 */
export async function call(app, method, url, { body, raw, headers = {}, token, cookie } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (cookie) h.cookie = cookie;
  let payload;
  if (raw !== undefined) { payload = raw; h['content-type'] ??= 'text/csv'; }
  else if (body !== undefined) { payload = JSON.stringify(body); h['content-type'] ??= 'application/json'; }
  const res = await fetch(app.base + url, { method, headers: h, body: payload, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let json; try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, headers: res.headers, text, json, cookie: setCookie ? setCookie.split(';')[0].trim() : null, setCookie };
}

/** Register (ignoring "taken") and log in; returns the session cookie "name=value". */
export async function session(app, username, password = 'correct horse battery') {
  await call(app, 'POST', '/api/register', { body: { username, password } });
  const res = await call(app, 'POST', '/api/login', { body: { username, password } });
  if (res.status !== 200 || !res.cookie) throw new Error(`login as ${username} failed: ${res.status} ${res.text.slice(0, 200)}`);
  return res.cookie;
}

/** A Stripe-Signature header for payload with secret (the hidden tests' own HMAC, not the app's). */
export function stripeSignature(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex')}`;
}

export const ok2xx = status => status >= 200 && status < 300;
/** An array reply, or the single array inside an object reply ({people:[...]}, {items:[...]}). */
export function listOf(json) {
  if (Array.isArray(json)) return json;
  if (json && typeof json === 'object') { const arrays = Object.values(json).filter(Array.isArray); if (arrays.length === 1) return arrays[0]; }
  return null;
}
/** The object reply, or the single object inside a wrapper ({note:{...}}, {account:{...}}). */
export function objOf(json, key) {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    if (key in json) return json;
    const inner = Object.values(json).filter(v => v && typeof v === 'object' && !Array.isArray(v) && key in v);
    if (inner.length === 1) return inner[0];
  }
  return json;
}
