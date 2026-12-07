/**
 * NOMAD bridge (Phase 3, Vaughn's choice 2026-12-01: "grounded bridge") — Project NOMAD's assistant answers through
 * Chandra, from NOMAD's own library, with citations.
 *
 * NOMAD's admin takes ONE Ollama URL (`ai.remoteOllamaUrl`) for chat, embeddings and model management, and cannot send
 * a token (its client key is a fixed "nomad"). So this is an Ollama-shaped proxy on its own small listener:
 *   - bound ONLY to this PC's tailnet address (100.64.0.0/10), never 0.0.0.0, on NOMAD_BRIDGE_PORT (8797);
 *   - every request must start with /k/<secret>/ — the secret lives in data/nomad-bridge-token.txt (created once,
 *     never logged) and goes into NOMAD's URL setting; anything else gets a bare 404;
 *   - a user chat (POST /api/chat or /v1/chat/completions, streaming, no `format`, no tools) is grounded: the last
 *     user message is searched in NOMAD's library (nomad-library-tools.js) and the best page is placed before it with
 *     an instruction to cite it ONLY if it answers the question; then the request goes on to the real Ollama;
 *   - everything else (tags, show, ps, embeddings, NOMAD's title and suggestion calls, which are non-streaming with a
 *     JSON `format`) passes through unchanged;
 *   - model management (pull, push, delete, create, copy, blobs) is REFUSED: since Phase 0 NOMAD shares fraymus-home's
 *     host Ollama with Chandra and the video studio, and NOMAD's model page must not delete their models.
 * No agent, no tools: the bridge can read the library and call the model, nothing else. Grounding fails open — if the
 * library is slow or down the chat still goes through, ungrounded, and the response says so in a header.
 *
 * Off unless NOMAD_BRIDGE=1. Upstream: NOMAD_BRIDGE_UPSTREAM (default fraymus-home's host Ollama).
 */
import http from 'node:http';
import os from 'node:os';
import { Readable } from 'node:stream';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../config.js';
import { classifyHost } from '../fraymus-os/registry.js';
import { kiwixHttpConfig } from './kiwix-http.js';
import { createNomadLibrary } from './nomad-library-tools.js';
import { buildClaimCompiledSystemNote } from './epistemic-grounder.js';

const clip = (s, n) => String(s ?? '').slice(0, n);
const BLOCKED = /^\/api\/(pull|push|delete|create|copy|blobs)(\/|$)/;
const MAX_BODY = 8 * 1024 * 1024;
const GROUND_TIMEOUT_MS = 4_000;

/** This PC's tailnet (CGNAT 100.64.0.0/10) IPv4 address, or null. */
export function tailnetAddress(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces)) for (const a of list || []) {
    if (a.family !== 'IPv4' && a.family !== 4) continue;
    const [p, q] = a.address.split('.').map(Number);
    if (p === 100 && q >= 64 && q <= 127) return a.address;
  }
  return null;
}

export function bridgeConfig(env = process.env, { ifaces } = {}) {
  const problems = [];
  const port = Math.min(65535, Math.max(1024, parseInt(env.NOMAD_BRIDGE_PORT, 10) || 8797));
  const bind = env.NOMAD_BRIDGE_BIND || tailnetAddress(ifaces);
  if (!bind) problems.push('no tailnet address on this machine (set NOMAD_BRIDGE_BIND)');
  else if (bind === '0.0.0.0' || bind === '::' || !['private', 'local'].includes(classifyHost(bind))) problems.push(`refusing to listen on ${bind}: only a private or tailnet address`);
  const upstream = (env.NOMAD_BRIDGE_UPSTREAM || 'http://100.99.98.101:11434').replace(/\/+$/, '');
  try { const u = new URL(upstream); if (!['private', 'local'].includes(classifyHost(u.hostname))) problems.push(`upstream ${u.hostname} is not on this network`); }
  catch { problems.push('NOMAD_BRIDGE_UPSTREAM is not a URL'); }
  return { enabled: env.NOMAD_BRIDGE === '1', port, bind, upstream, tokenFile: env.NOMAD_BRIDGE_TOKEN_FILE || join(DATA_DIR, 'nomad-bridge-token.txt'), problems };
}

/** The bridge secret: read, or created once (32 random bytes, hex). Never printed. */
export function bridgeToken(file) {
  if (existsSync(file)) { const t = readFileSync(file, 'utf8').trim(); if (/^[0-9a-f]{32,}$/.test(t)) return t; }
  const t = randomBytes(32).toString('hex');
  writeFileSync(file, `${t}\n`, { mode: 0o600 });
  return t;
}

/** Is this request a user chat worth grounding? NOMAD's own housekeeping (titles) is non-streaming with a `format`. */
export function shouldGround(path, body, headers = {}) {
  if (!body || !Array.isArray(body.messages)) return false;
  if (path !== '/api/chat' && path !== '/v1/chat/completions') return false;
  const forceGround = String(headers?.['x-fraymus-ground'] || '').trim() === '1';
  if (!forceGround && (body.stream !== true || body.format || body.response_format || (Array.isArray(body.tools) && body.tools.length))) return false;
  const last = [...body.messages].reverse().find(m => m.role === 'user');
  return !!last && typeof last.content === 'string' && last.content.trim().length >= 8;
}

/** The messages with the library's best page placed before the last user message, and what was used. */
export function groundMessages(messages, best, { claimCompiled = false } = {}) {
  if (!best?.text) return { messages, grounded: null };
  const i = messages.map(m => m.role).lastIndexOf('user');
  const note = {
    role: 'system',
    content: claimCompiled
      ? buildClaimCompiledSystemNote(best)
      : `Reference from the offline library (Project NOMAD), ${best.cite}:\n<<<\n${clip(best.text, 4000)}\n>>>\n` +
        `If this reference answers the user's question, answer from it and end with the line "Source: ${best.cite}". ` +
        `If it does not answer the question, answer as you normally would and do not mention it.`,
  };
  return { messages: [...messages.slice(0, i), note, ...messages.slice(i)], grounded: { cite: best.cite, path: best.path, claimCompiled } };
}

const stats = { requests: 0, chats: 0, grounded: 0, ungrounded: 0, blocked: 0, rejected: 0, errors: 0, lastGrounded: null, lastError: null, startedAt: null };
let server = null, cfg = null;

export function createBridgeHandler({ token, upstream, library, fetchImpl = fetch }) {
  const prefix = `/k/${token}`;
  const tokenOk = seg => { const a = Buffer.from(seg), b = Buffer.from(token); return a.length === b.length && timingSafeEqual(a, b); };
  return async (req, res) => {
    stats.requests++;
    const m = req.url.match(/^\/k\/([^/?#]+)(\/[^?#]*)?(\?.*)?$/);
    if (!m || !tokenOk(m[1])) { stats.rejected++; res.writeHead(404).end(); return; }
    const path = m[2] || '/', query = m[3] || '';
    if (BLOCKED.test(path)) { stats.blocked++; res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: `${path} is not allowed through the Chandra bridge: models on the shared Ollama are managed on fraymus-home` })); return; }
    // body (bounded)
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > MAX_BODY) { res.writeHead(413).end(); return; } chunks.push(c); }
    let body = Buffer.concat(chunks), grounding = 'passthrough';
    if (req.method === 'POST' && body.length) {
      let json = null; try { json = JSON.parse(body.toString('utf8')); } catch { /* not JSON: pass through */ }
      if (json && shouldGround(path, json, req.headers)) {
        stats.chats++;
        const last = [...json.messages].reverse().find(x => x.role === 'user').content;
        try {
          const r = await Promise.race([library.search({ query: clip(last, 200), readChars: 2500 }), new Promise((_, rej) => setTimeout(() => rej(new Error('library timeout')), GROUND_TIMEOUT_MS))]);
          const claimCompiled = String(req.headers?.['x-fraymus-claim-compile'] || '').trim() === '1';
          const g = groundMessages(json.messages, r.best, { claimCompiled });
          if (g.grounded) { json.messages = g.messages; body = Buffer.from(JSON.stringify(json)); stats.grounded++; stats.lastGrounded = { ...g.grounded, at: new Date().toISOString() }; grounding = `grounded: ${g.grounded.cite}`; }
          else { stats.ungrounded++; grounding = 'no library page'; }
        } catch (e) { stats.ungrounded++; grounding = `library unavailable: ${clip(e.message, 80)}`; }
      }
    }
    // on to the real Ollama; the response streams back as it comes
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    try {
      const up = await fetchImpl(`${upstream}${path}${query}`, { method: req.method, headers: { 'Content-Type': req.headers['content-type'] || 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body, signal: ac.signal });
      const headers = { 'X-Chandra-Grounding': encodeURIComponent(grounding) };
      for (const h of ['content-type', 'cache-control']) { const v = up.headers.get(h); if (v) headers[h] = v; }
      res.writeHead(up.status, headers);
      if (up.body && req.method !== 'HEAD') Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res); else res.end();
    } catch (e) {
      if (ac.signal.aborted) return;
      stats.errors++; stats.lastError = { message: clip(e.message, 160), at: new Date().toISOString() };
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `upstream Ollama unreachable: ${clip(e.message, 120)}` }));
    }
  };
}

export function startNomadBridge(env = process.env) {
  cfg = bridgeConfig(env);
  if (!cfg.enabled) return { started: false, reason: 'NOMAD_BRIDGE is not 1' };
  if (cfg.problems.length) { console.error('[nomad-bridge] not started:', cfg.problems.join('; ')); return { started: false, reason: cfg.problems.join('; ') }; }
  if (server) return { started: true, already: true };
  const token = bridgeToken(cfg.tokenFile);
  const handler = createBridgeHandler({ token, upstream: cfg.upstream, library: createNomadLibrary(kiwixHttpConfig(env)) });
  server = http.createServer((req, res) => handler(req, res).catch(e => { stats.errors++; stats.lastError = { message: clip(e.message, 160), at: new Date().toISOString() }; if (!res.headersSent) res.writeHead(500); res.end(); }));
  server.requestTimeout = 0; // a streamed answer may take minutes
  server.on('error', e => { console.error('[nomad-bridge] listener error:', e.message); server = null; });
  server.listen(cfg.port, cfg.bind, () => { stats.startedAt = new Date().toISOString(); console.log(`[nomad-bridge] listening on ${cfg.bind}:${cfg.port} (URL for NOMAD: see ${cfg.tokenFile})`); });
  return { started: true, bind: cfg.bind, port: cfg.port };
}

export function stopNomadBridge() {
  if (!server) return { stopped: false };
  server.close(); server.closeAllConnections?.(); server = null;
  return { stopped: true };
}

export function getNomadBridgeStatus() {
  const c = cfg || bridgeConfig();
  return { enabled: c.enabled, running: !!server, bind: c.bind, port: c.port, upstream: c.upstream, problems: c.problems,
    // the full URL carries the secret: shown with the secret replaced; the file holds the real one
    nomadUrl: c.bind ? `http://${c.bind}:${c.port}/k/<secret from ${c.tokenFile}>` : null, ...stats };
}

export function installNomadBridgeRoutes(app) {
  app.get('/api/nomad-bridge', (_req, res) => res.json(getNomadBridgeStatus()));
}
