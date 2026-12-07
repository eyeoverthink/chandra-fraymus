import { ALLOWED_HOSTS, LOCAL_ORIGINS, PORT, PRODUCTION } from './config.js';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackRemote(req) {
  const addr = String(req?.socket?.remoteAddress || req?.ip || '');
  return LOOPBACK_ADDRS.has(addr);
}

export function allowedHost(host) {
  if (!host || typeof host !== 'string') return false;
  const trimmed = host.trim();
  try {
    const url = new URL(`http://${trimmed}`);
    if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search || url.hash) {
      return false;
    }
    const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && Number(url.port || 80) === PORT;
    if (isLoopback) return true;
    // In production, only explicitly allowlisted hosts (ALLOWED_HOSTS / PUBLIC_URL) are accepted — never wildcard.
    if (PRODUCTION && ALLOWED_HOSTS.has(url.host.toLowerCase())) return true;
    return false;
  } catch { return false; }
}

export function allowedRequest(req) {
  if (!allowedHost(req.headers.host)) return false;
  // `Origin: null` is an opaque origin (a sandboxed /sites page, a data: URL, a file:// page): never trusted, even if
  // someone lists "null" in ALLOWED_ORIGINS (red-team R2).
  if (req.headers.origin != null && String(req.headers.origin).trim().toLowerCase() === 'null') return false;
  if (req.headers.origin && !LOCAL_ORIGINS.has(req.headers.origin)) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  return true;
}

export function localBoundary(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!allowedRequest(req)) {
    return res.status(403).json({ error: 'This service accepts requests from allowlisted local/configured origins only' });
  }
  if (req.headers.origin && LOCAL_ORIGINS.has(req.headers.origin)) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}
