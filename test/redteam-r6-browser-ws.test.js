// Red-team R6 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r2-client-7-redteam\poc-7-browser-websocket-bypass.mjs):
// script on a guarded agent page could open a WebSocket to a loopback service, because request interception never
// sees WebSocket handshakes. Offline: a scratch HTTP+WS listener on 127.0.0.1. Skipped when puppeteer cannot start.
// Also R7: the agent browser launches with Chromium's sandbox on (no --no-sandbox unless explicitly opted in).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { chromiumSandboxArgs } from '../server/browser/sandbox-flags.js';

const svc = await import('../server/browser/service.js');
let canLaunch = true;
try { await svc.launchBrowser(); } catch { canLaunch = false; }

const hits = [];
const srv = http.createServer((req, res) => { hits.push('http ' + req.url); res.end('ok'); });
const wss = new WebSocketServer({ server: srv });
wss.on('connection', ws => { hits.push('websocket'); ws.send('LOCAL-WS-DATA'); });
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;

after(async () => { await svc.closeBrowser(); wss.close(); srv.close(); });

for (const backstop of [true, false]) test(`R6: an agent page cannot reach a loopback WebSocket (page or worker; close-on-create backstop ${backstop ? 'on' : 'off, proxy alone'})`, { skip: !canLaunch && 'puppeteer unavailable' }, async () => {
  svc.guardOptions.wsBackstop = backstop;
  hits.length = 0;
  const { pageId } = await svc.openPage(null, { publicOnly: true });
  let out;
  try {
    out = await svc.evaluateJs(pageId, `(async () => {
      const r = {};
      try { await fetch('http://127.0.0.1:${port}/x'); r.fetch = 'reached'; } catch (e) { r.fetch = 'blocked'; }
      const tryWs = url => new Promise(res => { try { const w = new WebSocket(url); w.onmessage = m => res('got: ' + m.data); w.onerror = () => res('error'); w.onclose = () => res('closed'); setTimeout(() => res('timeout'), 3000); } catch (e) { res('threw'); } });
      r.ws = await tryWs('ws://127.0.0.1:${port}/');
      r.wsMapped = await tryWs('ws://[::ffff:7f00:1]:${port}/');
      const src = "onmessage = () => { try { const w = new WebSocket('ws://127.0.0.1:${port}/w'); w.onmessage = m => postMessage('got: ' + m.data); w.onerror = () => postMessage('error'); w.onclose = () => postMessage('closed'); } catch (e) { postMessage('threw'); } }";
      r.worker = await new Promise(res => { try { const wk = new Worker(URL.createObjectURL(new Blob([src]))); wk.onmessage = m => res(m.data); wk.postMessage(1); setTimeout(() => res('timeout'), 3000); } catch (e) { res('threw ' + e.message); } });
      return r; })()`);
  } catch (e) {
    out = { closed: e.message };   // the backstop closes the page if a WebSocket to a non-public host was created
  }
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /LOCAL-WS-DATA/, text);
  assert.ok(!hits.includes('websocket'), `the local service saw a WebSocket: ${JSON.stringify(hits)} / ${text}`);
  if (typeof out?.result === 'string') { try { out = JSON.parse(out.result); } catch { /* keep as is */ } }
  if (out.fetch) assert.equal(out.fetch, 'blocked');
  if (!backstop) for (const k of ['ws', 'wsMapped', 'worker']) assert.match(String(out[k]), /error|closed|threw/, text);
  svc.guardOptions.wsBackstop = true;
});

test('R6/R9: the egress proxy resolves once and refuses any non-public answer', async () => {
  const { resolvePublic } = await import('../server/browser/egress-proxy.js');
  const fake = answers => async () => answers.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  assert.equal(await resolvePublic('example.com', { lookup: fake(['93.184.215.14']) }), '93.184.215.14');
  await assert.rejects(resolvePublic('rebind.example', { lookup: fake(['93.184.215.14', '127.0.0.1']) }), /non-public/);
  await assert.rejects(resolvePublic('rebind.example', { lookup: fake(['::ffff:7f00:1']) }), /non-public/);
  await assert.rejects(resolvePublic('[::ffff:7f00:1]'), /not a public/);
});

test('R7: Chromium sandbox stays on unless CHANDRA_BROWSER_NO_SANDBOX=1', () => {
  assert.deepEqual(chromiumSandboxArgs({ env: {} }), []);
  assert.deepEqual(chromiumSandboxArgs({ env: { CHANDRA_BROWSER_NO_SANDBOX: 'true' } }), []);
  const logs = [];
  assert.ok(chromiumSandboxArgs({ env: { CHANDRA_BROWSER_NO_SANDBOX: '1' }, log: m => logs.push(m) }).includes('--no-sandbox'));
});

test('R7: no --no-sandbox literal left in the agent browser launchers', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['server/browser/service.js', 'server/media/page-builder.js', 'server/media/site-builder.js'])
    assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /['"]--no-sandbox['"]/, f);
});
