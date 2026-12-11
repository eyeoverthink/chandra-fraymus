/**
 * Phone bridge listener: the phone app (LocalMind) reaches Chandra's phone MCP handler through a second, small HTTP
 * listener, modelled on the NOMAD bridge (server/media/nomad-bridge.js):
 *   - bound ONLY to this PC's tailnet address (100.64.0.0/10) or PHONE_BRIDGE_BIND if that is private; never 0.0.0.0
 *     or ::; port PHONE_BRIDGE_PORT (default 8798); off unless PHONE_BRIDGE=1;
 *   - the bind must be an IP literal: 100.64.0.0/10, RFC 1918, loopback or IPv6 ULA (fc00::/7), never an unspecified
 *     address in any spelling, and (loopback aside) an address this machine actually has;
 *   - serves only POST /mcp (query string ignored); every other path or method gets a bare 404;
 *   - the phone token is checked on the headers before any body is read: no valid phone token is a 401 and the
 *     request is dropped unread (the MCP handler checks again);
 *   - bodies are counted as they arrive and refused with 413 past 15 MB, never buffered beyond the limit;
 *   - refusals (not_found, too_large, bad_json, unauthorized) are counted and recorded in the ledger as
 *     'phone.refused' with the reason and the remote address only — never a token or a body; one row per reason and
 *     remote per minute, the rest of that minute counted into a summary row (createRefusalLog).
 * Plain node:http; the handler gets a tiny Express-style response (status/json/end).
 */
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { verifyPhoneToken } from '../mcp/auth.js';
import { tailnetAddress } from '../media/nomad-bridge.js';
import { createPhoneMcpHandler } from './mcp.js';
import { startPhoneProcessor, stopPhoneProcessor } from './process.js';

export const MAX_BODY_BYTES = 15 * 1024 * 1024;
const DEFAULT_PORT = 8798;
const clip = (s, n) => String(s ?? '').slice(0, n);

/** An IP literal as { v, bytes }, or null (hostnames, zone ids and anything else are not IP literals). */
export function ipBytes(addr) {
  let a = String(addr ?? '');   // no trimming: the exact string is what listen() would get
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  if (!a || a.includes('%')) return null;
  const v = net.isIP(a);
  if (v === 4) return { v: 4, bytes: a.split('.').map(Number) };
  if (v !== 6) return null;
  let h;
  try { h = new URL(`http://[${a}]`).hostname.slice(1, -1); } catch { return null; }   // normalises; mapped v4 becomes hex
  const halves = h.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const groups = [...left, ...Array(halves.length > 1 ? 8 - left.length - right.length : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const bytes = [];
  for (const g of groups) { const n = parseInt(g, 16); bytes.push(n >> 8, n & 0xff); }
  return { v: 6, bytes };
}

const sameIp = (x, y) => x.v === y.v && x.bytes.every((b, i) => b === y.bytes[i]);

/** Why this bind is refused, or null when it is a private IP literal this machine has. */
export function bindProblem(bind, ifaces = os.networkInterfaces()) {
  const ip = ipBytes(bind);
  const no = (why) => `refusing to listen on ${bind}: ${why}`;
  if (!ip) return no('not an IP address (a private or tailnet IP literal is required)');
  const b = ip.bytes;
  const zero = (from, to) => b.slice(from, to).every(x => x === 0);
  if (zero(0, b.length) || (ip.v === 6 && zero(0, 10) && b[10] === 0xff && b[11] === 0xff && zero(12, 16))) return no('unspecified address (every interface)');
  const loopback = ip.v === 4 ? b[0] === 127 : (zero(0, 15) && b[15] === 1);
  const priv = ip.v === 4
    ? (b[0] === 100 && b[1] >= 64 && b[1] <= 127) || b[0] === 10 || (b[0] === 172 && b[1] >= 16 && b[1] <= 31) || (b[0] === 192 && b[1] === 168)
    : (b[0] & 0xfe) === 0xfc;
  if (!loopback && !priv) return no('only a tailnet, private (RFC 1918 / ULA) or loopback address');
  if (loopback) return null;
  for (const list of Object.values(ifaces || {})) for (const a of list || []) {
    const mine = ipBytes(a.address);
    if (mine && sameIp(mine, ip)) return null;
  }
  return no('this machine has no such address');
}

export function phoneBridgeConfig(env = process.env, { ifaces = os.networkInterfaces() } = {}) {
  const problems = [];
  const port = Number(env.PHONE_BRIDGE_PORT) || DEFAULT_PORT;
  const bind = env.PHONE_BRIDGE_BIND || tailnetAddress(ifaces);
  if (env.PHONE_BRIDGE !== '1') problems.push('PHONE_BRIDGE is not 1');
  if (!bind) problems.push('no tailnet address on this machine (set PHONE_BRIDGE_BIND)');
  else { const p = bindProblem(bind, ifaces); if (p) problems.push(p); }
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PHONE_BRIDGE_PORT ${clip(env.PHONE_BRIDGE_PORT, 20)} is not a port`);
  const ip = bind ? ipBytes(bind) : null;
  return { on: problems.length === 0, bind: ip && bind.startsWith('[') ? bind.slice(1, -1) : (bind || null), port, problems };
}

const stats = { requests: 0, refused: 0, startedAt: null, lastError: null };
let server = null, cfg = null;

async function defaultRecord(kind, data, source) { return (await import('../fraymus-tools.js')).ledger.record(kind, data, source); }

function adaptResponse(res, onStatus) {
  let code = 200;
  const a = {
    get headersSent() { return res.headersSent; },
    status(c) { code = c; onStatus(c); return a; },
    setHeader(k, v) { res.setHeader(k, v); return a; },
    json(obj) {
      if (res.writableEnded) return a;   // a second answer is ignored
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
      return a;
    },
    end(b) {
      if (res.writableEnded) return a;
      if (!res.headersSent) res.writeHead(code);
      res.end(b);
      return a;
    },
  };
  return a;
}

/**
 * Refusals coalesced like the main server's denied-write audit (receiptForAdminDeniedSummary in server/mcp/auth.js):
 * the first refusal for a reason + remote address in a minute is one ledger row { reason, remote }; the rest of that
 * minute are only counted, and written as one summary row { reason, remote, count, windowStart, windowEnd } when the
 * minute is over (on the next refusal, the flush timer, or close). A full table counts into one row per reason with
 * remote 'many', so a flood from many addresses cannot grow memory.
 */
export function createRefusalLog(record, { windowMs = 60_000, now = Date.now, maxKeys = 500 } = {}) {
  const windows = new Map();
  const write = (data) => Promise.resolve().then(() => record('phone.refused', data, 'phone'))
    .catch(e => console.error('[phone-bridge] ledger record failed:', e?.message));
  const close = (key, w, end) => {
    windows.delete(key);
    if (w.extra) write({ reason: w.reason, remote: w.remote, count: w.extra, windowStart: w.start, windowEnd: end });
  };
  function flush(all = false) {
    const t = now();
    for (const [key, w] of [...windows]) if (all || t - w.start >= windowMs) close(key, w, t);
  }
  function refused(reason, remote) {
    const t = now();
    let key = `${reason}|${remote}`;
    let w = windows.get(key);
    if (w && t - w.start < windowMs) { w.extra++; return; }
    if (w) close(key, w, t);
    if (windows.size >= maxKeys) flush();
    if ([...windows.keys()].filter(k => !k.endsWith('|many')).length >= maxKeys) {
      key = `${reason}|many`; remote = 'many';
      w = windows.get(key);
      if (w && t - w.start < windowMs) { w.extra++; return; }
      if (w) close(key, w, t);
    }
    windows.set(key, { reason, remote, start: t, extra: 0 });
    write({ reason, remote });
  }
  return { refused, flush };
}

/** The listener's request handler on a fresh http.Server (not listening). */
export const BRIDGE_TIMEOUTS = { requestTimeout: 60_000, headersTimeout: 15_000, maxConnections: 16, timeout: 120_000 };

export function createPhoneBridgeServer({ handler = createPhoneMcpHandler(), record = defaultRecord, verify = verifyPhoneToken } = {}) {
  const refusals = createRefusalLog(record);
  const flushTimer = setInterval(() => refusals.flush(), 60_000);
  flushTimer.unref?.();
  const srv = http.createServer((req, res) => {
    stats.requests++;
    let refused = false;
    const refuse = (reason) => {
      if (refused) return;
      refused = true;
      stats.refused++;
      refusals.refused(reason, clip(req.socket?.remoteAddress, 64));
    };

    const path = String(req.url || '').split('?')[0];
    if (req.method !== 'POST' || path !== '/mcp') {
      refuse('not_found');
      res.writeHead(404, { Connection: 'close' });
      res.end(() => req.destroy());   // the body (if any) is never read
      return;
    }

    // the phone token is checked on the headers, before a single body byte is read
    let principal = null;
    try { principal = verify(req.headers.authorization); } catch { principal = null; }
    if (!principal || !principal.tokenId) {
      refuse('unauthorized');
      res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ error: 'unauthorized' }), () => req.destroy());
      return;
    }

    const tooLarge = () => {
      refuse('too_large');
      if (!res.headersSent) res.writeHead(413, { Connection: 'close' });
      res.end(() => req.destroy());
    };
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) { tooLarge(); return; }

    const chunks = []; let size = 0, over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { over = true; chunks.length = 0; req.pause(); tooLarge(); return; }
      chunks.push(c);
    });
    req.on('error', () => { over = true; });
    req.on('end', async () => {
      if (over) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
      catch {
        refuse('bad_json');
        res.writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      const ares = adaptResponse(res, (c) => { if (c === 401) refuse('unauthorized'); });
      try { await handler(req, ares, body); }
      catch (e) {
        stats.lastError = { message: clip(e?.message, 160), at: new Date().toISOString() };
        console.error('[phone-bridge] handler error:', clip(e?.message, 160));
        if (!res.headersSent) res.writeHead(500);
        res.end();
        return;
      }
      if (!res.writableEnded) res.end();
    });
  });
  srv.requestTimeout = BRIDGE_TIMEOUTS.requestTimeout;   // the whole request must arrive within 60 s
  srv.headersTimeout = BRIDGE_TIMEOUTS.headersTimeout;
  srv.maxConnections = BRIDGE_TIMEOUTS.maxConnections;
  srv.timeout = BRIDGE_TIMEOUTS.timeout;                 // idle socket
  srv.flushRefusals = (all = false) => refusals.flush(all);
  srv.on('close', () => { clearInterval(flushTimer); refusals.flush(true); });
  return srv;
}

export function startPhoneBridge(env = process.env) {
  cfg = phoneBridgeConfig(env);
  if (env.PHONE_BRIDGE !== '1') return { started: false, reason: 'PHONE_BRIDGE is not 1' };
  if (cfg.problems.length) { console.error('[phone-bridge] not started:', cfg.problems.join('; ')); return { started: false, reason: cfg.problems.join('; ') }; }
  if (server) return { started: true, already: true };
  const s = createPhoneBridgeServer();
  server = s;
  s.on('error', (e) => {
    console.error('[phone-bridge] listener error:', e.message);
    stats.lastError = { message: clip(e.message, 160), at: new Date().toISOString() };
    if (server === s) { server = null; stopPhoneProcessor(); }
  });
  s.listen(cfg.port, cfg.bind, () => { stats.startedAt = new Date().toISOString(); console.log(`[phone-bridge] listening on ${cfg.bind}:${cfg.port} (POST /mcp)`); });
  startPhoneProcessor();
  return { started: true, bind: cfg.bind, port: cfg.port };
}

export function stopPhoneBridge() {
  stopPhoneProcessor();
  if (!server) return { stopped: false };
  server.close(); server.closeAllConnections?.(); server = null;
  stats.startedAt = null;
  return { stopped: true };
}

export function getPhoneBridgeStatus() {
  const c = cfg || phoneBridgeConfig();
  return { on: c.on, running: !!server, bind: c.bind, port: c.port, problems: c.problems, ...stats };
}
