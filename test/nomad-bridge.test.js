import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bridgeConfig, bridgeToken, tailnetAddress, shouldGround, groundMessages, createBridgeHandler } from '../server/media/nomad-bridge.js';

const TOKEN = 'a'.repeat(64);
// a stand-in Ollama: records what it was sent, streams a chat answer in two NDJSON chunks
function upstream() {
  const got = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; }); req.on('end', () => {
      got.push({ method: req.method, url: req.url, body: b ? JSON.parse(b) : null });
      if (req.url === '/api/tags') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"models":[{"name":"llama3.1:8b"}]}'); }
      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write('{"message":{"content":"Take "},"done":false}\n');
        setTimeout(() => res.end('{"message":{"content":"two."},"done":true}\n'), 20);
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, got, url: `http://127.0.0.1:${server.address().port}` })));
}
const bridge = (handler) => new Promise(r => { const s = http.createServer((q, a) => handler(q, a)); s.listen(0, '127.0.0.1', () => r({ s, base: `http://127.0.0.1:${s.address().port}` })); });
const library = (best, { fail = false } = {}) => ({ calls: 0, async search() { this.calls++; if (fail) throw new Error('library down'); return { best }; } });
const BEST = { cite: 'NHS\' Medicines A to Z, "How and when to take paracetamol for adults - NHS" (Project NOMAD offline library)', path: 'nhs/x', text: 'Adults can take two 500mg tablets, 4 times in 24 hours.' };

test('pure parts: what gets grounded, where the note goes, where it may listen', () => {
  const chat = { model: 'm', stream: true, messages: [{ role: 'system', content: 'You are NOMAD' }, { role: 'user', content: 'how much paracetamol can I take?' }] };
  assert.equal(shouldGround('/api/chat', chat), true);
  assert.equal(shouldGround('/api/chat', { ...chat, stream: false }), false, 'non-streaming = NOMAD housekeeping');
  assert.equal(shouldGround('/api/chat', { ...chat, format: { type: 'object' } }), false, 'a title call carries a format');
  assert.equal(shouldGround('/api/chat', { ...chat, messages: [{ role: 'user', content: 'hi' }] }), false, 'too short to look up');
  assert.equal(shouldGround('/api/embed', chat), false);
  const g = groundMessages(chat.messages, BEST);
  assert.deepEqual(g.messages.map(m => m.role), ['system', 'system', 'user'], 'the library note sits right before the question');
  assert.match(g.messages[1].content, /Only|only if|If this reference answers/i);
  assert.match(g.messages[1].content, /Source: NHS/);
  assert.equal(groundMessages(chat.messages, null).grounded, null);

  assert.equal(tailnetAddress({ eth: [{ family: 'IPv4', address: '10.0.0.161' }], ts: [{ family: 'IPv4', address: '100.88.1.2' }] }), '100.88.1.2');
  assert.equal(tailnetAddress({ eth: [{ family: 'IPv4', address: '100.200.0.1' }] }), null, '100.200 is not tailnet space');
  assert.match(bridgeConfig({ NOMAD_BRIDGE_BIND: '0.0.0.0' }).problems.join(), /refusing to listen on 0\.0\.0\.0/);
  assert.match(bridgeConfig({ NOMAD_BRIDGE_BIND: '8.8.8.8' }).problems.join(), /only a private or tailnet/);
  assert.match(bridgeConfig({ NOMAD_BRIDGE_BIND: '100.88.1.2', NOMAD_BRIDGE_UPSTREAM: 'http://1.1.1.1:11434' }).problems.join(), /not on this network/);
  assert.deepEqual(bridgeConfig({ NOMAD_BRIDGE_BIND: '100.88.1.2' }).problems, []);
  assert.equal(bridgeConfig({}).enabled, false, 'off unless NOMAD_BRIDGE=1');

  const dir = mkdtempSync(join(tmpdir(), 'bridge-token-'));
  try {
    const f = join(dir, 't.txt'), t = bridgeToken(f);
    assert.match(t, /^[0-9a-f]{64}$/); assert.equal(bridgeToken(f), t, 'created once, then reused');
    assert.equal(readFileSync(f, 'utf8').trim(), t);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the bridge: secret path, refused model management, passthrough, grounded streaming chat', async () => {
  const up = await upstream(), lib = library(BEST);
  const { s, base } = await bridge(createBridgeHandler({ token: TOKEN, upstream: up.url, library: lib }));
  const k = `${base}/k/${TOKEN}`;
  try {
    assert.equal((await fetch(`${base}/api/tags`)).status, 404, 'no secret: nothing');
    assert.equal((await fetch(`${base}/k/${'b'.repeat(64)}/api/tags`)).status, 404, 'wrong secret: nothing');
    for (const p of ['/api/delete', '/api/pull', '/api/create', '/api/copy']) {
      const r = await fetch(`${k}${p}`, { method: p === '/api/delete' ? 'DELETE' : 'POST', body: '{"model":"qwen3:14b"}' });
      assert.equal(r.status, 403, p);
    }
    assert.ok(!up.got.some(g => /delete|pull|create|copy/.test(g.url)), 'nothing destructive reached Ollama');
    assert.deepEqual(await (await fetch(`${k}/api/tags`)).json(), { models: [{ name: 'llama3.1:8b' }] });

    const chat = { model: 'llama3.1:8b', stream: true, messages: [{ role: 'user', content: 'How much paracetamol can an adult take?' }] };
    const r = await fetch(`${k}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chat) });
    assert.match(decodeURIComponent(r.headers.get('x-chandra-grounding')), /^grounded: NHS/);
    assert.equal((await r.text()).trim().split('\n').length, 2, 'the answer streams back as Ollama sent it');
    const sent = up.got.find(g => g.url === '/api/chat').body;
    assert.deepEqual(sent.messages.map(m => m.role), ['system', 'user']);
    assert.match(sent.messages[0].content, /two 500mg tablets/);

    // NOMAD's title call: untouched, library not asked
    const before = lib.calls;
    await (await fetch(`${k}/api/chat`, { method: 'POST', body: JSON.stringify({ ...chat, stream: false, format: { type: 'object' } }) })).text();
    assert.equal(lib.calls, before);
    assert.deepEqual(up.got.at(-1).body.messages.map(m => m.role), ['user']);
  } finally { s.close(); up.server.close(); }
});

test('grounding fails open: a library that is down never blocks the chat', async () => {
  const up = await upstream();
  const { s, base } = await bridge(createBridgeHandler({ token: TOKEN, upstream: up.url, library: library(null, { fail: true }) }));
  try {
    const r = await fetch(`${base}/k/${TOKEN}/api/chat`, { method: 'POST', body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'what is a bowline knot?' }] }) });
    assert.equal(r.status, 200);
    assert.match(decodeURIComponent(r.headers.get('x-chandra-grounding')), /library unavailable: library down/);
    assert.equal(up.got.at(-1).body.messages.length, 1, 'the chat went on, ungrounded');
    await r.text();
  } finally { s.close(); up.server.close(); }
});
