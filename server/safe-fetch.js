// Public-only HTTP(S) fetch for server-side tools (red-team r3 V3, 2026-12-07).
//
// Hermes fetchPublic checked the URL, then called fetch() with redirect:'follow' and checked res.url only AFTER the
// request had been sent: a public URL answering 307 made the server replay the same method and body to
// 127.0.0.1:8787, where Node's fetch (no Origin, no Sec-Fetch-Site) passed as the local operator and reached admin
// routes. fetch() also resolved the name a second time after the DNS check (a rebinding window). The fleet http_get
// tool had no host check at all.
//
// publicFetch():
//   - follows redirects itself (at most 5 hops), checking EVERY hop before any byte is sent to it;
//   - resolves each hop's name once (resolvePublic from the browser egress proxy) and connects to that checked
//     address (the connection's lookup is pinned), while TLS still verifies the certificate for the hostname;
//   - 303, and 301/302 after a non-GET, become a body-less GET (as browsers do); a 307/308 that would replay a body
//     or a non-GET method to ANOTHER origin is refused, never replayed; Authorization and Cookie headers are dropped
//     when a redirect leaves the origin;
//   - reads at most maxBytes and decodes gzip/deflate/br.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { resolvePublic } from './browser/egress-proxy.js';
import { classifyHost } from './fraymus-os/registry.js';

export const MAX_HOPS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function pinnedLookup(address) {
  const family = net.isIP(address);
  return (_host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (opts?.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

function oneRequest(u, address, { method, headers, body, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method, headers, lookup: pinnedLookup(address), servername: net.isIP(u.hostname.replace(/^\[|\]$/g, '')) ? undefined : u.hostname,
      timeout: timeoutMs, agent: false,
    }, res => {
      if (REDIRECTS.has(res.statusCode) && res.headers.location) { res.resume(); return resolve({ res, redirect: res.headers.location }); }
      const enc = String(res.headers['content-encoding'] || '').toLowerCase().trim();
      let stream = res;
      if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      const chunks = []; let n = 0, truncated = false, done = false;
      const finish = () => { if (done) return; done = true; resolve({ res, buffer: Buffer.concat(chunks).subarray(0, maxBytes), bytes: n, truncated }); };
      stream.on('data', c => {
        n += c.length;
        if (n > maxBytes) { truncated = true; chunks.push(c); finish(); res.destroy(); return; }
        chunks.push(c);
      });
      stream.on('end', finish);
      stream.on('error', e => (done ? null : (done = true, reject(e))));
      res.on('aborted', () => (done ? null : (done = true, reject(new Error('response aborted')))));
    });
    req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    if (body != null) req.end(body); else req.end();
  });
}

/**
 * Fetch a public http(s) URL. → { status, ok, url, headers, buffer, text, bytes, truncated, hops }. Throws when the
 * URL or any redirect hop is not public, when a body would be replayed across origins, or after MAX_HOPS redirects.
 */
// resolveHost(hostname) → address replaces resolvePublic: a seam for tests only (they map a fake public name to a local
// server). Tool code never passes it, and no tool argument reaches it.
export async function publicFetch(raw, { method = 'GET', headers = {}, body, timeoutMs = 15_000, maxBytes = 2_000_000, maxHops = MAX_HOPS, lookup, resolveHost } = {}) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error(`not a URL: ${String(raw).slice(0, 80)}`); }
  method = String(method || 'GET').toUpperCase();
  let hdrs = Object.fromEntries(Object.entries(headers || {}).filter(([, v]) => v != null).map(([k, v]) => [k.toLowerCase(), String(v)]));
  if (body != null && typeof body !== 'string' && !Buffer.isBuffer(body)) body = String(body);
  const hops = [];
  const deadline = Date.now() + timeoutMs;
  for (let hop = 0; ; hop++) {
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('only http(s) URLs are allowed');
    if (u.username || u.password) throw new Error('URLs with credentials are not allowed');
    if (!resolveHost && classifyHost(u.hostname) !== 'public') throw new Error(`${u.hostname} is not a public host — Hermes tools do not reach local or private addresses`);
    const address = resolveHost ?await resolveHost(u.hostname) : await resolvePublic(u.hostname, lookup ? { lookup } : undefined);
    hops.push({ url: u.href, address });
    const left = Math.max(1_000, deadline - Date.now());
    const h = { ...hdrs, host: u.host };
    if (body != null) h['content-length'] = String(Buffer.byteLength(body));
    if (!h['accept-encoding']) h['accept-encoding'] = 'gzip, deflate, br';
    const r = await oneRequest(u, address, { method, headers: h, body, timeoutMs: left, maxBytes });
    if (!r.redirect) {
      const text = r.buffer.toString('utf8');
      return { status: r.res.statusCode, ok: r.res.statusCode >= 200 && r.res.statusCode < 300, url: u.href, headers: { ...r.res.headers }, buffer: r.buffer, text, bytes: r.bytes, truncated: r.truncated, hops };
    }
    if (hop + 1 > maxHops) throw new Error(`too many redirects (more than ${maxHops})`);
    let next;
    try { next = new URL(r.redirect, u); } catch { throw new Error('redirect to an invalid URL'); }
    const crossOrigin = next.origin !== u.origin;
    const status = r.res.statusCode;
    if (status === 303 || ((status === 301 || status === 302) && method !== 'GET' && method !== 'HEAD')) {
      method = method === 'HEAD' ? 'HEAD' : 'GET'; body = undefined;
      delete hdrs['content-type']; delete hdrs['content-length'];
    } else if (crossOrigin && (body != null || !['GET', 'HEAD'].includes(method))) {
      throw new Error(`refused: a ${status} redirect would replay a ${method} request${body != null ? ' and its body' : ''} to another origin (${next.origin})`);
    }
    if (crossOrigin) { delete hdrs.authorization; delete hdrs.cookie; delete hdrs['proxy-authorization']; }
    u = next;
  }
}
