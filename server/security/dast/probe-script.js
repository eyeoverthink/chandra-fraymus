// Sandboxed dynamic verification (DAST), part 3: the probe program that runs INSIDE the app's container (2026-12-12).
//
// Why inside: the container has --network none, so nothing can be published to the host and the host cannot reach
// the app at all. A network namespace with no network still has its own loopback, so a second process in the SAME
// container (docker exec) reaches the app on 127.0.0.1:<port> while nothing outside does. The probe is this file's
// text, sent to `node --input-type=module -` on stdin (nothing is written into the container), run as the same
// unprivileged user. It waits for the app's port, sends each planned request with a 5 s timeout, and prints one JSON
// line per request: status, whether a redirect points at a login page, and at most BODY_CAP bytes of the body
// (base64) for the host's PHI check, which hashes and drops it. It prints no headers and stores nothing.
import { BODY_CAP } from './plan.js';

/** The probe program for a plan: { port, readyPath, readyMs, probes: [{ id, method, path, headers, body }] }. */
export function probeScript({ port, readyPath = null, readyMs = 30_000, probes = [] }) {
  const plan = JSON.stringify({ port, readyPath, readyMs, cap: BODY_CAP, probes: probes.map(p => ({ id: p.id, method: p.method, path: p.path, headers: p.headers || {}, body: p.body ?? null })) });
  // The plan is embedded as a JSON string literal parsed at run time: no plan value is ever spliced into code.
  return `import net from 'node:net';
import http from 'node:http';
const plan = JSON.parse(${JSON.stringify(plan)});
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const LOGIN = /log-?in|sign-?in|auth|sso|oauth/i;
function tcp() { return new Promise(res => { const s = net.connect({ host: '127.0.0.1', port: plan.port }); s.setTimeout(1000); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); s.once('timeout', () => { s.destroy(); res(false); }); }); }
function send(p, timeoutMs = 5000) {
  return new Promise(res => {
    const t0 = Date.now();
    let done = false;
    const finish = (o) => { if (!done) { done = true; res({ ...o, ms: Date.now() - t0 }); } };
    const headers = { ...p.headers, host: '127.0.0.1:' + plan.port, connection: 'close' };
    if (p.body != null) headers['content-length'] = Buffer.byteLength(p.body);
    const req = http.request({ host: '127.0.0.1', port: plan.port, method: p.method, path: p.path, headers, timeout: timeoutMs }, (r) => {
      const chunks = []; let got = 0, total = 0;
      r.on('data', (c) => { total += c.length; if (got < plan.cap) { const part = c.subarray(0, plan.cap - got); chunks.push(part); got += part.length; } });
      r.on('end', () => finish({ status: r.statusCode, login: r.statusCode >= 300 && r.statusCode < 400 && LOGIN.test(String(r.headers.location || '')), b64: Buffer.concat(chunks).toString('base64'), bytes: total, truncated: total > got }));
      r.on('error', () => finish({ status: r.statusCode, error: 'the answer broke off', b64: Buffer.concat(chunks).toString('base64'), bytes: total, truncated: true }));
    });
    req.on('timeout', () => { req.destroy(); finish({ status: null, error: 'timeout' }); });
    req.on('error', (e) => finish({ status: null, error: String(e && e.code || 'request failed') }));
    if (p.body != null) req.write(p.body);
    req.end();
  });
}
const t0 = Date.now();
let ready = false;
while (Date.now() - t0 < plan.readyMs) {
  if (await tcp()) {
    if (!plan.readyPath) { ready = true; break; }
    const r = await send({ method: 'GET', path: plan.readyPath, headers: {} }, 2000);
    if (Number.isInteger(r.status)) { ready = true; break; }
  }
  await sleep(250);
}
out({ type: ready ? 'ready' : 'not-ready', ms: Date.now() - t0 });
if (ready) {
  for (const p of plan.probes) { const r = await send(p); out({ type: 'probe', id: p.id, ...r }); }
}
out({ type: 'done' });
`;
}

/** Parse the probe's stdout: { ready, readyMs, done, answers: { id: raw } }. Lines that are not probe JSON are ignored. */
export function parseProbeOutput(text) {
  const res = { ready: false, readyMs: null, done: false, answers: {} };
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'ready') { res.ready = true; res.readyMs = o.ms; }
    else if (o.type === 'not-ready') { res.ready = false; res.readyMs = o.ms; }
    else if (o.type === 'done') res.done = true;
    else if (o.type === 'probe' && typeof o.id === 'string' && /^p\d{1,6}$/.test(o.id)) res.answers[o.id] = o;
  }
  return res;
}
