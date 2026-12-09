// Full-stack starter written by the app builder: small HTTP helpers (no packages).

/** An error with an HTTP status; the app turns it into {error} JSON with that status. */
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** The raw request body as a Buffer (413 over the limit). */
export function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new HttpError(413, 'body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** The JSON body as an object ({} when empty); 400 when it is not a JSON object. */
export async function readJson(req) {
  const text = (await readBody(req)).toString('utf8').trim();
  if (!text) return {};
  let value;
  try { value = JSON.parse(text); } catch { throw new HttpError(400, 'body is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'body must be a JSON object');
  return value;
}

// A second reply on the same request is ignored, so a handler that forgot `return` after answering
// doesn't crash with ERR_HTTP_HEADERS_SENT.
export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** A non-empty trimmed string field, else 400. */
export function requireString(body, field, { max = 500 } = {}) {
  const value = body?.[field];
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${field} is required`);
  if (value.length > max) throw new HttpError(400, `${field} is too long`);
  return value.trim();
}

/** A positive safe integer field (e.g. cents), else 400. Strings such as "5" are refused. */
export function requirePositiveInt(body, field) {
  const value = body?.[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new HttpError(400, `${field} must be a positive integer`);
  return value;
}

/** Tiny router: add(method, '/api/things/:id', handler, { roles }) and match(method, pathname). */
export function createRouter() {
  const routes = [];
  function add(method, pattern, handler, { roles = null } = {}) {
    const keys = [];
    const source = pattern.replace(/[.+*?^$()[\]{}|\\]/g, '\\$&').replace(/\/:([A-Za-z_]\w*)/g, (_, key) => { keys.push(key); return '/([^/]+)'; });
    routes.push({ method, regex: new RegExp(`^${source}/?$`), keys, handler, roles });
  }
  function match(method, pathname) {
    let pathMatched = false;
    for (const route of routes) {
      const m = route.regex.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params = Object.fromEntries(route.keys.map((key, i) => [key, decodeURIComponent(m[i + 1])]));
      return { route, params };
    }
    return pathMatched ? { methodNotAllowed: true } : null;
  }
  const on = method => (pattern, handler, options) => add(method, pattern, handler, options);
  return { add, match, get: on('GET'), post: on('POST'), put: on('PUT'), patch: on('PATCH'), delete: on('DELETE') };
}
