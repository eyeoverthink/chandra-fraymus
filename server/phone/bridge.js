/**
 * Phone bridge listener: the phone app (LocalMind) reaches Chandra's phone MCP handler through a second, small HTTP
 * listener, modelled on the NOMAD bridge (server/media/nomad-bridge.js):
 *   - bound ONLY to this PC's tailnet address (100.64.0.0/10) or PHONE_BRIDGE_BIND if that is private; never 0.0.0.0
 *     or ::; port PHONE_BRIDGE_PORT (default 8798); off unless PHONE_BRIDGE=1;
 *   - serves only POST /mcp (query string ignored); every other path or method gets a bare 404;
 *   - bodies are counted as they arrive and refused with 413 past 15 MB, never buffered beyond the limit;
 *   - refusals (not_found, too_large, bad_json, unauthorized) are counted and recorded in the ledger as
 *     'phone.refused' with the reason and the remote address only — never a token or a body.
 * Plain node:http; the handler gets a tiny Express-style response (status/json/end).
 */
import http from 'node:http';
import { classifyHost } from '../fraymus-os/registry.js';
import { tailnetAddress } from '../media/nomad-bridge.js';
import { createPhoneMcpHandler } from './mcp.js';
import { startPhoneProcessor, stopPhoneProcessor } from './process.js';

export const MAX_BODY_BYTES = 15 * 1024 * 1024;
const DEFAULT_PORT = 8798;
const clip = (s, n) => String(s ?? '').slice(0, n);

export function phoneBridgeConfig(env = process.env, { ifaces } = {}) {
  const problems = [];
  const port = Number(env.PHONE_BRIDGE_PORT) || DEFAULT_PORT;
  const bind = env.PHONE_BRIDGE_BIND || tailnetAddress(ifaces);
  if (env.PHONE_BRIDGE !== '1') problems.push('PHONE_BRIDGE is not 1');
  if (!bind) problems.push('no tailnet address on this machine (set PHONE_BRIDGE_BIND)');
  else if (bind === '0.0.0.0' || bind === '::' || !['private', 'local'].includes(classifyHost(bind))) problems.push(`refusing to listen on ${bind}: only a private or tailnet address`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push(`PHONE_BRIDGE_PORT ${clip(env.PHONE_BRIDGE_PORT, 20)} is not a port`);
  return { on: problems.length === 0, bind: bind || null, port, problems };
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
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
      return a;
    },
    end(b) {
      if (!res.headersSent) res.writeHead(code);
      res.end(b);
      return a;
    },
  };
  return a;
}

/** The listener's request handler on a fresh http.Server (not listening). */
export function createPhoneBridgeServer({ handler = createPhoneMcpHandler(), record = defaultRecord } = {}) {
  return http.createServer((req, res) => {
    stats.requests++;
    let refused = false;
    const refuse = (reason) => {
      if (refused) return;
      refused = true;
      stats.refused++;
      const remote = clip(req.socket?.remoteAddress, 64);
      Promise.resolve().then(() => record('phone.refused', { reason, remote }, 'phone'))
        .catch(e => console.error('[phone-bridge] ledger record failed:', e?.message));
    };

    const path = String(req.url || '').split('?')[0];
    if (req.method !== 'POST' || path !== '/mcp') {
      refuse('not_found');
      req.resume();
      res.writeHead(404).end();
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
