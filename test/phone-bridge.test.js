// The phone listener: tailnet-only, POST /mcp only, 15 MB body cap, refusals counted and recorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createPhoneToken } from '../server/mcp/auth.js';
import { createPhoneMcpHandler } from '../server/phone/mcp.js';
import { phoneBridgeConfig, createPhoneBridgeServer, createRefusalLog, getPhoneBridgeStatus, startPhoneBridge, stopPhoneBridge, BRIDGE_TIMEOUTS } from '../server/phone/bridge.js';

const TAIL = {
  tailscale: [{ family: 'IPv4', address: '100.101.102.103' }],
  eth: [{ family: 'IPv4', address: '192.168.1.5' }, { family: 'IPv6', address: 'fd12:3456::5' }],
  lo: [{ family: 'IPv4', address: '127.0.0.1' }, { family: 'IPv6', address: '::1' }],
};
const ALLOW = () => ({ tokenId: 'test-token', userId: 'local' });
const GOOD = (h) => (h === 'Bearer good' ? ALLOW() : null);
const NONE = { lo: [{ family: 'IPv4', address: '127.0.0.1' }] };

async function listen(server) {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

test('config: off by default; refuses 0.0.0.0, :: and public binds; default port 8798', () => {
  const off = phoneBridgeConfig({}, { ifaces: TAIL });
  assert.equal(off.on, false);
  assert.equal(off.port, 8798);
  assert.ok(off.problems.some(p => /PHONE_BRIDGE/.test(p)));

  const on = phoneBridgeConfig({ PHONE_BRIDGE: '1' }, { ifaces: TAIL });
  assert.deepEqual(on, { on: true, bind: '100.101.102.103', port: 8798, problems: [] });

  assert.equal(phoneBridgeConfig({ PHONE_BRIDGE: '1', PHONE_BRIDGE_PORT: '9001' }, { ifaces: TAIL }).port, 9001);
  assert.equal(phoneBridgeConfig({ PHONE_BRIDGE: '1', PHONE_BRIDGE_BIND: '192.168.1.5' }, { ifaces: TAIL }).on, true);

  // private IP literals this machine has, and loopback
  for (const bind of ['192.168.1.5', 'fd12:3456::5', '[fd12:3456::5]', '127.0.0.1', '::1', '[::1]']) {
    const c = phoneBridgeConfig({ PHONE_BRIDGE: '1', PHONE_BRIDGE_BIND: bind }, { ifaces: TAIL });
    assert.equal(c.on, true, `${bind}: ${c.problems}`);
  }
  assert.equal(phoneBridgeConfig({ PHONE_BRIDGE: '1', PHONE_BRIDGE_BIND: '[::1]' }, { ifaces: TAIL }).bind, '::1');
  // unspecified in every spelling, hostnames, public, link-local, zone ids, and private addresses this machine lacks
  for (const bind of ['0.0.0.0', '::', '::0', '0::0', '[::]', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '[::ffff:0:0]',
    '8.8.8.8', '1.1.1.1', '2001:4860:4860::8888', 'fe80::1', 'fe80::1%eth0', '::ffff:192.168.1.5', '169.254.1.1',
    'chandra.local', 'fraymus-home.lan', 'fraymus-home', 'localhost', '10.0.0.9', '192.168.1.6', 'fd12:3456::6', '100.64.0.1']) {
    const c = phoneBridgeConfig({ PHONE_BRIDGE: '1', PHONE_BRIDGE_BIND: bind }, { ifaces: TAIL });
    assert.equal(c.on, false, bind);
    assert.ok(c.problems.some(p => p.includes(bind)), bind);
  }
  const none = phoneBridgeConfig({ PHONE_BRIDGE: '1' }, { ifaces: NONE });
  assert.equal(none.on, false);
  assert.ok(none.problems.some(p => /tailnet/.test(p)));
});

test('only POST /mcp; anything else is a bare 404 with no body', async () => {
  let reached = 0;
  const handler = async (_req, res) => { reached++; res.status(200).json({ ok: true }); };
  const s = await listen(createPhoneBridgeServer({ handler, record: () => {}, verify: ALLOW }));
  try {
    for (const [method, path] of [['GET', '/mcp'], ['POST', '/api/fleet/approvals/x'], ['GET', '/'], ['POST', '/mcp/'], ['PUT', '/mcp']]) {
      const r = await fetch(s.base + path, { method, ...(method !== 'GET' ? { body: '{}' } : {}) });
      assert.equal(r.status, 404, `${method} ${path}`);
      assert.equal(await r.text(), '', `${method} ${path}`);
    }
    assert.equal(reached, 0);
    const ok = await fetch(s.base + '/mcp?x=1', { method: 'POST', body: '{"a":1}' });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/json');
    assert.deepEqual(await ok.json(), { ok: true });
    assert.equal(reached, 1);
  } finally { await s.close(); }
});

test('bodies over 15 MB are refused with 413 before parsing', async () => {
  let reached = 0;
  const handler = async (_req, res) => { reached++; res.status(200).json({}); };
  const s = await listen(createPhoneBridgeServer({ handler, record: () => {}, verify: ALLOW }));
  try {
    const big = Buffer.alloc(15 * 1024 * 1024 + 10, 0x61);
    let status;
    try { status = (await fetch(s.base + '/mcp', { method: 'POST', body: big })).status; }
    catch { status = 'reset'; }   // the server may destroy the socket before the client finishes sending
    assert.ok(status === 413 || status === 'reset', String(status));
    assert.equal(reached, 0);
    // chunked (no Content-Length): counted as it arrives, refused once past the limit, never parsed
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    const chunked = await new Promise((resolve) => {
      const req = http.request(s.base + '/mcp', { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', () => resolve('reset'));
      let sent = 0;
      const pump = () => { while (sent < 20) { sent++; if (!req.write(chunk)) { req.once('drain', pump); return; } } req.end(); };
      pump();
    });
    assert.ok(chunked === 413 || chunked === 'reset', String(chunked));
    assert.equal(reached, 0);
    // exactly 15 MB of valid JSON is still accepted
    const pad = 15 * 1024 * 1024 - 20;
    const ok = await fetch(s.base + '/mcp', { method: 'POST', body: `{"p":"${'a'.repeat(pad)}"}` });
    assert.equal(ok.status, 200);
    assert.equal(reached, 1);
  } finally { await s.close(); }
});

test('refusals are counted and recorded (ledger "phone.refused" with reason and remote address)', async () => {
  const records = [];
  const record = (kind, data, source) => { records.push({ kind, data, source }); };
  const handler = async (req, res) => {
    if (req.headers.authorization !== 'Bearer good') return res.status(401).json({ error: 'unauthorized' });
    return res.status(200).json({ ok: true });
  };
  const before = getPhoneBridgeStatus().refused;
  const s = await listen(createPhoneBridgeServer({ handler, record, verify: GOOD }));
  try {
    const r404 = await fetch(s.base + '/nope');
    assert.equal(r404.status, 404);
    const r401 = await fetch(s.base + '/mcp', { method: 'POST', body: '{"jsonrpc":"2.0"}', headers: { authorization: 'Bearer secret-token-value' } });
    assert.equal(r401.status, 401);
    assert.deepEqual(await r401.json(), { error: 'unauthorized' });
    const r400 = await fetch(s.base + '/mcp', { method: 'POST', body: '{not json', headers: { authorization: 'Bearer good' } });
    assert.equal(r400.status, 400);
    assert.deepEqual(await r400.json(), { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    try { await fetch(s.base + '/mcp', { method: 'POST', body: Buffer.alloc(15 * 1024 * 1024 + 1), headers: { authorization: 'Bearer good' } }); } catch { /* reset is fine */ }
    const fine = await fetch(s.base + '/mcp', { method: 'POST', body: '{}', headers: { authorization: 'Bearer good' } });
    assert.equal(fine.status, 200);
    await new Promise(r => setTimeout(r, 50));
  } finally { await s.close(); }
  assert.deepEqual(records.map(r => r.data.reason), ['not_found', 'unauthorized', 'bad_json', 'too_large']);
  for (const r of records) {
    assert.equal(r.kind, 'phone.refused');
    assert.equal(r.source, 'phone');
    assert.match(r.data.remote, /127\.0\.0\.1/);
    assert.deepEqual(Object.keys(r.data).sort(), ['reason', 'remote']);
  }
  assert.ok(!JSON.stringify(records).includes('secret-token-value'));
  assert.equal(getPhoneBridgeStatus().refused - before, 4);
});

test('auth before body: no valid phone token is a 401 and the body is never read or parsed', async () => {
  let reached = 0;
  const records = [];
  const handler = async (_req, res) => { reached++; res.status(200).json({}); };
  const srv = createPhoneBridgeServer({ handler, record: (k, d) => records.push(d), verify: GOOD });
  const s = await listen(srv);
  try {
    // no token + garbage body -> 401, not 400
    const g = await fetch(s.base + '/mcp', { method: 'POST', body: '{garbage' });
    assert.equal(g.status, 401);
    assert.deepEqual(await g.json(), { error: 'unauthorized' });
    // wrong token + garbage -> 401
    const w = await fetch(s.base + '/mcp', { method: 'POST', body: '{garbage', headers: { authorization: 'Bearer wrong' } });
    assert.equal(w.status, 401);
    // no token + a declared 20 MB body: answered 401 after a few bytes, the socket closes, the rest is never sent
    const t0 = Date.now();
    const out = await new Promise((resolve) => {
      const req = http.request(s.base + '/mcp', { method: 'POST', headers: { 'content-length': String(20 * 1024 * 1024) } }, (res) => {
        let text = '';
        res.on('data', c => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, text, connection: res.headers.connection }));
        res.on('error', () => resolve({ status: res.statusCode, text, connection: res.headers.connection }));
      });
      req.on('error', () => {});   // the server closes the socket on our unsent body
      req.write(Buffer.alloc(1024, 0x61));   // only 1 KB of the declared 20 MB
    });
    assert.equal(out.status, 401);
    assert.deepEqual(JSON.parse(out.text), { error: 'unauthorized' });
    assert.equal(out.connection, 'close');
    assert.ok(Date.now() - t0 < 2000, 'answered without waiting for the body');
    assert.equal(reached, 0);
    await new Promise(r => setTimeout(r, 20));
    // three refusals, same reason and remote, within a minute: one ledger row now, the rest counted into one summary
    assert.deepEqual(records.map(d => d.reason), ['unauthorized']);
    srv.flushRefusals(true);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(records.length, 2);
    assert.equal(records[1].reason, 'unauthorized');
    assert.equal(records[1].count, 2);
    assert.match(records[1].remote, /127\.0\.0\.1/);
  } finally { await s.close(); }
});

test('a handler answering twice does not crash; the listener keeps serving', async () => {
  const handler = async (_req, res) => { res.status(200).json({ first: true }); res.status(500).json({ second: true }); res.end('x'); };
  const s = await listen(createPhoneBridgeServer({ handler, record: () => {}, verify: ALLOW }));
  try {
    for (let i = 0; i < 2; i++) {
      const r = await fetch(s.base + '/mcp', { method: 'POST', body: '{}' });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { first: true });
    }
  } finally { await s.close(); }
});

test('timeouts and connection cap are set on the listener', () => {
  const srv = createPhoneBridgeServer({ handler: async () => {}, record: () => {}, verify: ALLOW });
  assert.deepEqual(BRIDGE_TIMEOUTS, { requestTimeout: 60_000, headersTimeout: 15_000, maxConnections: 16, timeout: 120_000 });
  assert.equal(srv.requestTimeout, 60_000);
  assert.equal(srv.headersTimeout, 15_000);
  assert.equal(srv.maxConnections, 16);
  assert.equal(srv.timeout, 120_000);
});

test('start/stop are idempotent and off unless PHONE_BRIDGE=1', () => {
  assert.equal(startPhoneBridge({}).started, false);
  assert.equal(stopPhoneBridge().stopped, false);
  const st = getPhoneBridgeStatus();
  for (const k of ['on', 'bind', 'port', 'requests', 'refused', 'startedAt']) assert.ok(k in st, k);
});

test('end to end: real phone token, real handler — initialize, initialized, tools/list, idempotent phone.save', async () => {
  const phone = createPhoneToken('local', `bridge-e2e-${randomUUID().slice(0, 8)}`);
  const s = await listen(createPhoneBridgeServer({ handler: createPhoneMcpHandler(), record: () => {} }));
  const post = (body) => fetch(s.base + '/mcp', { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${phone.token}`, 'content-type': 'application/json' } });
  try {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    assert.equal(init.status, 200);
    assert.equal((await init.json()).result.serverInfo.name, 'chandra-phone');

    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202);
    assert.equal(await note.text(), '');

    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual((await list.json()).result.tools.map(t => t.name).sort(),
      ['phone.approvals', 'phone.ask', 'phone.results', 'phone.save', 'phone.saves']);

    const id = randomUUID();
    const args = { id, kind: 'note', text: 'bridge end-to-end note' };
    const first = await (await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'phone.save', arguments: args } })).json();
    assert.equal(JSON.parse(first.result.content[0].text).duplicate, false);
    const second = await (await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'phone.save', arguments: args } })).json();
    const r2 = JSON.parse(second.result.content[0].text);
    assert.equal(r2.duplicate, true);
    assert.equal(r2.id, id);
  } finally { await s.close(); }
});

test('refusal log: one row per reason + remote per minute, then a summary with the count (finding 7)', async () => {
  const rows = [];
  let t = 1_000_000;
  const log = createRefusalLog((kind, data, source) => rows.push({ kind, data, source }), { windowMs: 60_000, now: () => t, maxKeys: 3 });
  const settle = () => new Promise(r => setTimeout(r, 5));
  for (let i = 0; i < 50; i++) log.refused('unauthorized', '100.1.1.1');
  log.refused('not_found', '100.1.1.1');
  log.refused('unauthorized', '100.2.2.2');
  await settle();
  assert.deepEqual(rows.map(r => [r.data.reason, r.data.remote]), [['unauthorized', '100.1.1.1'], ['not_found', '100.1.1.1'], ['unauthorized', '100.2.2.2']]);
  assert.ok(rows.every(r => r.kind === 'phone.refused' && r.source === 'phone'));
  t += 30_000; log.flush(); await settle();
  assert.equal(rows.length, 3, 'nothing is summarised before its minute is over');
  t += 31_000; log.refused('unauthorized', '100.1.1.1'); await settle();
  // the old minute's 49 extra refusals are summarised, and a new minute starts with its own row
  assert.deepEqual(rows[3].data, { reason: 'unauthorized', remote: '100.1.1.1', count: 49, windowStart: 1_000_000, windowEnd: t });
  assert.deepEqual(rows[4].data, { reason: 'unauthorized', remote: '100.1.1.1' });
  // windows with nothing extra end without a summary; a full table counts into one catch-all row
  log.flush(true); await settle();
  assert.equal(rows.length, 5);
  for (const ip of ['10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5']) log.refused('bad_json', ip);
  await settle();
  assert.deepEqual(rows.slice(5).map(r => r.data.remote), ['10.0.0.1', '10.0.0.2', '10.0.0.3', 'many']);
  log.flush(true); await settle();
  assert.deepEqual(rows.at(-1).data, { reason: 'bad_json', remote: 'many', count: 1, windowStart: t, windowEnd: t });
});
