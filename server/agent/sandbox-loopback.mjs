// In-process loopback for model-written tests that run with NO network (gauntlet r6 security H-1, 2026-12-08).
//
// The app builder runs a project's tests as `node --permission` WITHOUT --allow-net, so Node itself refuses every socket:
// no listen, no connect, no DNS, no fetch to Chandra's loopback API or to the internet. That refusal is enforced in
// Node's core (the permission model), not here, so nothing in this file is a security boundary and a test that tampers
// with it only breaks its own tests.
//
// What this file does: the apps under test are HTTP servers whose tests do `server.listen(0)` and then `fetch` or
// `http.request` their own port. Preloaded with --import, it makes `listen` register the server in memory under a fake
// port and connects requests for 127.0.0.1/localhost/[::1]:<that port> straight to the server through an in-memory
// stream pair. Requests to any other host or port fall through to Node, which refuses them (ERR_ACCESS_DENIED).
import net from 'node:net';
import http from 'node:http';
import { duplexPair } from 'node:stream';

const servers = new Map();           // fake port -> net.Server
const SHIM = Symbol('chandra.sandboxLoopback');
let nextPort = 41_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0', '']);

function pickPort(wanted) {
  const n = Number(wanted);
  if (Number.isInteger(n) && n > 0 && n < 65_536) {
    if (servers.has(n)) throw Object.assign(new Error(`listen EADDRINUSE: address already in use :::${n}`), { code: 'EADDRINUSE', errno: -4091, syscall: 'listen', port: n });
    return n;
  }
  while (servers.has(nextPort)) nextPort++;
  return nextPort++;
}

const origListen = net.Server.prototype.listen;
const origAddress = net.Server.prototype.address;
const origClose = net.Server.prototype.close;
const listeningDesc = Object.getOwnPropertyDescriptor(net.Server.prototype, 'listening');

net.Server.prototype.listen = function listen(...args) {
  const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
  let wanted = args[0];
  if (wanted && typeof wanted === 'object') wanted = wanted.port;
  if (typeof wanted === 'string' && !/^\d+$/.test(wanted)) return origListen.apply(this, cb ? [...args, cb] : args);  // a pipe path: Node decides
  let port;
  try { port = pickPort(wanted); }
  catch (error) { process.nextTick(() => this.emit('error', error)); return this; }
  this[SHIM] = { port, sockets: new Set() };
  servers.set(port, this);
  if (cb) this.once('listening', cb);
  process.nextTick(() => this.emit('listening'));
  return this;
};
net.Server.prototype.address = function address() {
  return this[SHIM] ? { address: '127.0.0.1', family: 'IPv4', port: this[SHIM].port } : origAddress.call(this);
};
Object.defineProperty(net.Server.prototype, 'listening', {
  configurable: true, enumerable: listeningDesc?.enumerable ?? false,
  get() { return this[SHIM] ? servers.get(this[SHIM].port) === this : listeningDesc.get.call(this); },
});
net.Server.prototype.close = function close(cb) {
  const state = this[SHIM];
  if (!state) return origClose.call(this, cb);
  const open = servers.get(state.port) === this;
  if (open) servers.delete(state.port);
  for (const s of state.sockets) s.destroy();
  state.sockets.clear();
  process.nextTick(() => {
    if (!open) { const e = Object.assign(new Error('Server is not running.'), { code: 'ERR_SERVER_NOT_RUNNING' }); if (cb) cb(e); return; }
    if (cb) cb();
    this.emit('close');
  });
  return this;
};

const noop = function () { return this; };
function socketLike(s, local, remote) {
  Object.assign(s, { remoteAddress: '127.0.0.1', remotePort: remote, remoteFamily: 'IPv4', localAddress: '127.0.0.1', localPort: local, encrypted: false });
  for (const m of ['setTimeout', 'setNoDelay', 'setKeepAlive', 'ref', 'unref']) s[m] = noop;
  s.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: local });
  return s;
}
let clientPorts = 50_000;
/** An in-memory connection to the in-process server on `port`, or null when nothing listens there. */
function connectLocal(host, port) {
  const server = servers.get(Number(port));
  if (!server || !LOOPBACK_HOSTS.has(String(host ?? '').toLowerCase())) return null;
  const [client, side] = duplexPair();
  const cport = clientPorts++;
  socketLike(client, cport, Number(port)); socketLike(side, Number(port), cport);
  server[SHIM].sockets.add(side); side.once('close', () => server[SHIM]?.sockets.delete(side));
  server[SHIM].sockets.add(client); client.once('close', () => server[SHIM]?.sockets.delete(client));
  process.nextTick(() => { server.emit('connection', side); client.emit('connect'); });
  return client;
}

function connectArgs(args) {
  const [a, b] = args;
  if (a && typeof a === 'object') return { host: a.host ?? a.hostname ?? 'localhost', port: a.port };
  return { host: typeof b === 'string' ? b : 'localhost', port: a };
}
const origConnect = net.connect;
const shimConnect = (...args) => {
  const { host, port } = connectArgs(args);
  const s = connectLocal(host, port);
  if (!s) return origConnect(...args);
  const cb = args.find(x => typeof x === 'function');
  if (cb) s.once('connect', cb);
  return s;
};
net.connect = shimConnect;
net.createConnection = shimConnect;

const origAgentCreate = http.Agent.prototype.createConnection;
http.Agent.prototype.createConnection = function createConnection(options, cb) {
  const s = connectLocal(options?.host ?? options?.hostname ?? 'localhost', options?.port ?? 80);
  if (!s) return origAgentCreate.call(this, options, cb);
  if (typeof cb === 'function') process.nextTick(() => cb(null, s));
  return s;
};

const origFetch = globalThis.fetch;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
async function localFetch(input, init) {
  let request = new Request(input, init);
  for (let hop = 0; hop <= 20; hop++) {
    const url = new URL(request.url);
    const port = url.port || (url.protocol === 'https:' ? 443 : 80);
    if (url.protocol !== 'http:' || !servers.has(Number(port)) || !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return origFetch(request);
    const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
    const headers = Object.fromEntries(request.headers);
    if (body && headers['content-length'] == null) headers['content-length'] = String(body.length);
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: url.hostname, port: Number(port), method: request.method, path: url.pathname + url.search, headers: { ...headers, connection: 'close' }, agent: false, createConnection: () => connectLocal(url.hostname, port) }, resolve);
      req.once('error', reject);
      if (request.signal) request.signal.addEventListener('abort', () => req.destroy(request.signal.reason ?? new Error('aborted')), { once: true });
      req.end(body ?? undefined);
    }).catch(error => { throw new TypeError('fetch failed', { cause: error }); });
    const chunks = [];
    for await (const c of res) chunks.push(c);
    const outHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) for (const one of [].concat(v)) outHeaders.append(k, one);
    const status = res.statusCode;
    if (REDIRECTS.has(status) && outHeaders.get('location') && request.redirect !== 'manual') {
      if (request.redirect === 'error') throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      const next = new URL(outHeaders.get('location'), url);
      const keep = status === 307 || status === 308;
      request = new Request(next, { method: keep ? request.method : (request.method === 'HEAD' ? 'HEAD' : 'GET'), headers: request.headers, body: keep && body ? body : undefined, redirect: request.redirect, signal: request.signal });
      continue;
    }
    const nullBody = status === 204 || status === 304 || request.method === 'HEAD';
    return new Response(nullBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: outHeaders });
  }
  throw new TypeError('fetch failed', { cause: new Error('redirect count exceeded') });
}
globalThis.fetch = localFetch;
