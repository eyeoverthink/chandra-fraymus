// Full-stack starter written by the app builder (not by the model): edit it to implement the spec.
// createApp({ dbPath, webhookSecret }) returns an http.Server that is NOT listening (tests listen on port 0).
// Add the spec's routes in the marked place: router.get/post/put/patch/delete(path, handler, { roles }).
// handler(req, res, { params, query, user, db }); throw new HttpError(status, message) for 4xx replies.
// { roles: ['admin', 'member'] } makes a route need a logged-in user with one of those roles (401 / 403 otherwise).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { openDb } from './db.js';
import { HttpError, createRouter, readJson, sendJson, requireString } from './http.js';
import { ROLES, currentUser, registerAuthRoutes } from './auth.js';
import { TEST_WEBHOOK_SECRET, registerStripeWebhook } from './stripe.js';

const PUBLIC_DIR = new URL('../public/', import.meta.url);
const PAGES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };

export function createApp({ dbPath = ':memory:', webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || TEST_WEBHOOK_SECRET } = {}) {
  const db = openDb(dbPath);
  const router = createRouter();
  registerAuthRoutes(router, db);
  registerStripeWebhook(router, db, { secret: webhookSecret, onEvent: event => { /* handle event.type here */ } });

  // ── the spec's routes go here ──────────────────────────────────────────────────────────────────────────────
  router.get('/api/health', (req, res) => sendJson(res, 200, { ok: true }));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && PAGES[url.pathname]) {
        const [file, type] = PAGES[url.pathname];
        const body = await readFile(new URL(file, PUBLIC_DIR));
        res.writeHead(200, { 'content-type': type, 'x-content-type-options': 'nosniff' });
        return res.end(body);
      }
      const found = router.match(req.method, url.pathname);
      if (!found) return sendJson(res, 404, { error: 'not found' });
      if (found.methodNotAllowed) return sendJson(res, 405, { error: 'method not allowed' });
      const user = currentUser(db, req);
      const { roles } = found.route;
      if (roles && !user) return sendJson(res, 401, { error: 'login required' });
      if (roles && !roles.includes(user.role)) return sendJson(res, 403, { error: 'forbidden for your role' });
      await found.route.handler(req, res, { params: found.params, query: url.searchParams, user, db });
    } catch (error) {
      if (res.headersSent) return res.end();
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
      sendJson(res, 500, { error: 'internal error' });
    }
  });
  server.on('close', () => { try { db.close(); } catch { /* already closed */ } });
  server.db = db;
  return server;
}

export { HttpError, readJson, sendJson, requireString, ROLES };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) createApp({ dbPath: process.env.DB_PATH || ':memory:' }).listen(Number(process.env.PORT) || 3000);
