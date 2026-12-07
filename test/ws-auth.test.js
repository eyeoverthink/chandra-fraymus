// WebSocket upgrades (2026-12-07): before this an upgrade checked only the Host/Origin boundary, so any non-browser
// client (no Origin) that reached the host got /ws, /ws/obs and /ws/extension with no token. Now the same rule as
// /api applies at upgrade time, and /ws/extension needs the CHANDRA_EXTENSION_KEY pairing key when auth is required.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { PORT } from '../server/config.js';
import { createToken, selectWsProtocol } from '../server/mcp/auth.js';
import { createUpgradeHandler } from '../server/ws-upgrade.js';

const ENV = ['CHANDRA_REQUIRE_API_AUTH', 'CHANDRA_LOOPBACK_TRUST', 'CHANDRA_EXTENSION_KEY'];
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
beforeEach(() => { for (const k of ENV) delete process.env[k]; });

const NAME = 'ws-auth-test';
const tok = createToken('ws-user', NAME, ['read']);
const KEY = 'pairing-key-' + randomBytes(12).toString('hex');

const wss = new WebSocketServer({ noServer: true, handleProtocols: selectWsProtocol });
const seen = [];
const server = http.createServer((_q, s) => s.end());
server.on('upgrade', createUpgradeHandler({ wss, routes: {
  '/ws': (ws, req) => { seen.push({ path: '/ws', principal: req.principal?.userId }); ws.close(); },
  '/ws/obs': ws => ws.close(),
  '/ws/extension': ws => { seen.push({ path: '/ws/extension' }); ws.close(); },
} }));
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME);
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  wss.close();
  server.closeAllConnections?.();
  server.close();
});

// A raw upgrade so the test controls Host, Origin and proxy headers exactly.
function upgrade(path, headers = {}) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: {
      Host: `127.0.0.1:${PORT}`, Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers,
    } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ status: 101, protocol: res.headers['sec-websocket-protocol'] }); });
    req.on('response', res => { res.resume(); resolve({ status: res.statusCode, auth: res.headers['www-authenticate'] }); });
    req.on('error', e => resolve({ status: 0, error: e.message }));
    req.end();
  });
}

test('plain loopback, no env: /ws and /ws/extension upgrade with no token (home screen and extension unchanged)', async () => {
  assert.equal((await upgrade('/ws')).status, 101);
  assert.equal((await upgrade('/ws/extension')).status, 101);
  assert.equal((await upgrade('/ws/obs')).status, 101);
});

test('CHANDRA_REQUIRE_API_AUTH=1: no token 401, bad token 401, valid token 101 (header or subprotocol)', async () => {
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  const none = await upgrade('/ws');
  assert.equal(none.status, 401);
  assert.equal(none.auth, 'Bearer');
  assert.equal((await upgrade('/ws/obs')).status, 401);
  assert.equal((await upgrade('/ws', { Authorization: 'Bearer cf_not-a-real-token' })).status, 401);
  assert.equal((await upgrade('/ws', { 'Sec-WebSocket-Protocol': 'bearer.cf_nope' })).status, 401);

  seen.length = 0;
  assert.equal((await upgrade('/ws', { Authorization: `Bearer ${tok.token}` })).status, 101);
  const sub = await upgrade('/ws?x=1', { 'Sec-WebSocket-Protocol': `chandra, bearer.${tok.token}` });
  assert.equal(sub.status, 101);
  assert.equal(sub.protocol, 'chandra', 'the token is not echoed back when a plain protocol is offered');
  await new Promise(r => setTimeout(r, 50));
  assert.ok(seen.filter(s => s.path === '/ws').every(s => s.principal === 'ws-user'), 'req.principal is the token user');
});

test('foreign Origin and foreign Host are refused even with a valid token', async () => {
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  const auth = { Authorization: `Bearer ${tok.token}` };
  assert.equal((await upgrade('/ws', { ...auth, Origin: 'https://evil.example' })).status, 403);
  assert.equal((await upgrade('/ws', { ...auth, Host: 'evil.example' })).status, 403);
  assert.equal((await upgrade('/ws', { ...auth, Host: `attacker.example:${PORT}` })).status, 403);
  delete process.env.CHANDRA_REQUIRE_API_AUTH;
  assert.equal((await upgrade('/ws', { Origin: 'https://evil.example' })).status, 403, 'boundary holds on plain loopback too');
});

test('/ws/extension when auth is required: needs the pairing key; a Bearer token alone is not enough', async () => {
  process.env.CHANDRA_REQUIRE_API_AUTH = '1';
  assert.equal((await upgrade('/ws/extension')).status, 401, 'no key configured, none sent');
  assert.equal((await upgrade('/ws/extension', { Authorization: `Bearer ${tok.token}` })).status, 401);
  process.env.CHANDRA_EXTENSION_KEY = KEY;
  assert.equal((await upgrade('/ws/extension')).status, 401, 'key configured, none sent');
  assert.equal((await upgrade('/ws/extension', { 'Sec-WebSocket-Protocol': 'pair.wrong-key-wrong-key' })).status, 401);
  assert.equal((await upgrade('/ws/extension', { 'X-Chandra-Extension-Key': KEY + 'x' })).status, 401);
  const ok = await upgrade('/ws/extension', { 'Sec-WebSocket-Protocol': `pair.${KEY}` });
  assert.equal(ok.status, 101);
  assert.equal((await upgrade('/ws/extension', { 'X-Chandra-Extension-Key': KEY })).status, 101);
  process.env.CHANDRA_EXTENSION_KEY = 'short';
  assert.equal((await upgrade('/ws/extension', { 'X-Chandra-Extension-Key': 'short' })).status, 401, 'a key under 16 chars never pairs');
});

test('proxied loopback (X-Forwarded-For / Forwarded / X-Real-IP) and CHANDRA_LOOPBACK_TRUST=0 need a token', async () => {
  for (const h of [{ 'X-Forwarded-For': '203.0.113.9' }, { Forwarded: 'for=203.0.113.9' }, { 'X-Real-IP': '203.0.113.9' }]) {
    assert.equal((await upgrade('/ws', h)).status, 401, JSON.stringify(h));
    assert.equal((await upgrade('/ws/extension', h)).status, 401, JSON.stringify(h));
    assert.equal((await upgrade('/ws', { ...h, Authorization: `Bearer ${tok.token}` })).status, 101);
  }
  process.env.CHANDRA_LOOPBACK_TRUST = '0';
  assert.equal((await upgrade('/ws')).status, 401);
  assert.equal((await upgrade('/ws', { Authorization: `Bearer ${tok.token}` })).status, 101);
});

test('unknown path 404', async () => {
  assert.equal((await upgrade('/ws/other')).status, 404);
  assert.equal((await upgrade('/api/health')).status, 404);
});
