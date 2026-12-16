// Full-stack feature overlay written by the app builder when the SPEC matches this domain (not shown to the model as acceptance).
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { openDb } from './db.js';
import { HttpError, createRouter, readJson, sendJson, requireString } from './http.js';
import { ROLES, currentUser, registerAuthRoutes } from './auth.js';
import { TEST_WEBHOOK_SECRET, registerStripeWebhook } from './stripe.js';

const PUBLIC_DIR = new URL('../public/', import.meta.url);
const PAGES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };
const STATUSES = ['todo', 'doing', 'done'];
const view = row => ({ id: Number(row.id), title: row.title, status: row.status, assignee: row.assignee ?? null, createdBy: row.created_by });

export function createApp({ dbPath = ':memory:', webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || TEST_WEBHOOK_SECRET } = {}) {
  const db = openDb(dbPath);
  const router = createRouter();
  registerAuthRoutes(router, db);
  registerStripeWebhook(router, db, { secret: webhookSecret });

  const findTask = id => {
    const row = /^\d+$/.test(id) ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(Number(id)) : null;
    if (!row) throw new HttpError(404, 'no such task');
    return row;
  };
  router.post('/api/tasks', async (req, res, { user }) => {
    const body = await readJson(req);
    const title = requireString(body, 'title', { max: 200 });
    const assignee = body.assignee == null || body.assignee === '' ? null : String(body.assignee);
    const info = db.prepare('INSERT INTO tasks (title, status, assignee, created_by) VALUES (?, ?, ?, ?)').run(title, 'todo', assignee, user.username);
    sendJson(res, 201, view(db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid)));
  }, { roles: ['admin', 'member'] });
  router.get('/api/tasks', (req, res, { query }) => {
    const status = query.get('status');
    if (status && !STATUSES.includes(status)) throw new HttpError(400, 'status must be todo, doing or done');
    const rows = status ? db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY id').all(status) : db.prepare('SELECT * FROM tasks ORDER BY id').all();
    sendJson(res, 200, rows.map(view));
  }, { roles: ROLES });
  router.get('/api/tasks/summary', (req, res) => {
    const counts = { todo: 0, doing: 0, done: 0 };
    for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all()) counts[row.status] = Number(row.n);
    sendJson(res, 200, counts);
  }, { roles: ROLES });
  router.patch('/api/tasks/:id', async (req, res, { params, user }) => {
    const row = findTask(params.id);
    const { status } = await readJson(req);
    if (!STATUSES.includes(status)) throw new HttpError(400, 'status must be todo, doing or done');
    if (user.role === 'viewer') throw new HttpError(403, 'viewers cannot change tasks');
    if (user.role === 'member' && row.created_by !== user.username && row.assignee !== user.username) throw new HttpError(403, 'not your task');
    db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, row.id);
    sendJson(res, 200, view(db.prepare('SELECT * FROM tasks WHERE id = ?').get(row.id)));
  }, { roles: ROLES });
  router.delete('/api/tasks/:id', (req, res, { params, user }) => {
    if (user.role !== 'admin') throw new HttpError(403, 'only admins delete tasks');
    const row = findTask(params.id);
    db.prepare('DELETE FROM tasks WHERE id = ?').run(row.id);
    res.writeHead(204); res.end();
  }, { roles: ROLES });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && PAGES[url.pathname]) {
        const [file, type] = PAGES[url.pathname];
        res.writeHead(200, { 'content-type': type, 'x-content-type-options': 'nosniff' });
        return res.end(await readFile(new URL(file, PUBLIC_DIR)));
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
  return server;
}
