// Public-only egress proxy for agent browser pages (red-team R6 + R9, 2026-12-07).
//
// Request interception (the CDP Fetch domain) never sees WebSocket handshakes, and CDP request blocking does not
// stop them either (measured: the handshake still reached a loopback service). So agent pages live in their own
// browser context whose every connection — navigation, subresources, fetch/XHR, WebSocket (ws and wss are tunnelled
// with CONNECT), workers — goes through this proxy, with '<-loopback>' so Chromium does not bypass it for localhost.
//
// For each connection the proxy resolves the host ONCE, refuses unless every resolved address is public
// (classifyHost), and connects to the address it checked. That also closes the DNS-rebinding window (R9) for agent
// pages: Chromium never resolves the name itself, so a second answer pointing at 127.0.0.1 is never used.
// The proxy listens on 127.0.0.1 only and forwards only to public addresses.
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { classifyHost } from '../fraymus-os/registry.js';

/** Resolve and check a host. → the address to connect to, or throws. Literal IPs are checked as they are. */
export async function resolvePublic(hostname, { lookup = dns.lookup } = {}) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (classifyHost(host) !== 'public') throw new Error(`${host} is not a public address`);
  if (net.isIP(host)) return host;
  const addrs = await lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error(`${host} did not resolve`);
  const bad = addrs.find(a => classifyHost(a.address) !== 'public');
  if (bad) throw new Error(`${host} resolves to a non-public address (${bad.address})`);
  return addrs[0].address;
}

function splitHostPort(authority, defPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority) || /^([^:]+)(?::(\d+))?$/.exec(authority);
  if (!m) return null;
  const port = Number(m[2] || defPort);
  return Number.isInteger(port) && port > 0 && port < 65536 ? { host: m[1], port } : null;
}

export function startEgressProxy({ lookup, log = (m) => console.error('browser egress:', m) } = {}) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    // plain-http proxying: req.url is absolute
    let u;
    try { u = new URL(req.url); } catch { res.writeHead(400).end(); return; }
    if (u.protocol !== 'http:') { res.writeHead(400).end(); return; }
    let addr;
    try { addr = await resolvePublic(u.hostname, { lookup }); }
    catch (e) { log(e.message); res.writeHead(403, { 'content-type': 'text/plain' }).end('blocked: not a public address'); return; }
    const headers = { ...req.headers };
    delete headers['proxy-connection']; delete headers['proxy-authorization'];
    const up = http.request({ host: addr, port: Number(u.port || 80), method: req.method, path: u.pathname + u.search, headers, setHost: false },
      upRes => { res.writeHead(upRes.statusCode || 502, upRes.headers); upRes.pipe(res); });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
    req.pipe(up);
  });
  server.on('connect', async (req, client, head) => {
    sockets.add(client); client.on('close', () => sockets.delete(client)); client.on('error', () => {});
    const hp = splitHostPort(String(req.url || ''), 443);
    if (!hp) { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    let addr;
    try { addr = await resolvePublic(hp.host, { lookup }); }
    catch (e) { log(e.message); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const up = net.connect(hp.port, addr, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(client); client.pipe(up);
    });
    sockets.add(up); up.on('close', () => sockets.delete(up));
    up.on('error', () => client.destroy());
  });
  // a WebSocket upgrade sent as a plain proxied request (not CONNECT) is refused outright
  server.on('upgrade', (_req, socket) => { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve({
        port: server.address().port,
        close: () => { for (const s of sockets) s.destroy(); return new Promise(r => server.close(() => r())); },
      });
    });
  });
}
