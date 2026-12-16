// Full-stack feature overlay written by the app builder when the SPEC matches this domain (not shown to the model as acceptance).
// Stripe payment_intent.succeeded handler.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { openDb, transaction } from './db.js';
import { HttpError, createRouter, readJson, sendJson, requireString, requirePositiveInt } from './http.js';
import { ROLES, currentUser, registerAuthRoutes } from './auth.js';
import { TEST_WEBHOOK_SECRET, registerStripeWebhook } from './stripe.js';

const PUBLIC_DIR = new URL('../public/', import.meta.url);
const PAGES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };
const view = row => ({ id: Number(row.id), customer: row.customer, amountCents: Number(row.amount_cents), paidCents: Number(row.paid_cents), status: Number(row.paid_cents) >= Number(row.amount_cents) ? 'paid' : 'open' });

export function createApp({ dbPath = ':memory:', webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || TEST_WEBHOOK_SECRET } = {}) {
  const db = openDb(dbPath);
  const router = createRouter();
  const getInvoice = id => (/^\d+$/.test(String(id)) ? db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(id)) : undefined);
  const record = (row, amount, source) => {
    db.prepare('INSERT INTO payments (invoice_id, amount_cents, source) VALUES (?, ?, ?)').run(row.id, amount, source);
    db.prepare('UPDATE invoices SET paid_cents = paid_cents + ? WHERE id = ?').run(amount, row.id);
  };
  registerAuthRoutes(router, db);
  registerStripeWebhook(router, db, { secret: webhookSecret, onEvent: event => {
    if (event.type !== 'payment_intent.succeeded') return;
    const object = event.data?.object ?? {};
    const row = getInvoice(object.metadata?.invoiceId);
    const due = row ? Number(row.amount_cents) - Number(row.paid_cents) : 0;
    const amount = Math.min(Number.isSafeInteger(object.amount_received) ? object.amount_received : 0, due);
    if (row && amount > 0) record(row, amount, 'stripe');
  } });

  router.post('/api/invoices', async (req, res) => {
    const body = await readJson(req);
    const customer = requireString(body, 'customer', { max: 200 });
    const amount = requirePositiveInt(body, 'amountCents');
    const info = db.prepare('INSERT INTO invoices (customer, amount_cents) VALUES (?, ?)').run(customer, amount);
    sendJson(res, 201, view(getInvoice(info.lastInsertRowid)));
  }, { roles: ['admin', 'member'] });
  router.get('/api/invoices', (req, res) => sendJson(res, 200, db.prepare('SELECT * FROM invoices ORDER BY id').all().map(view)), { roles: ROLES });
  router.get('/api/invoices/:id', (req, res, { params }) => {
    const row = getInvoice(params.id);
    if (!row) throw new HttpError(404, 'no such invoice');
    sendJson(res, 200, view(row));
  }, { roles: ROLES });
  router.get('/api/invoices/:id/payments', (req, res, { params }) => {
    const row = getInvoice(params.id);
    if (!row) throw new HttpError(404, 'no such invoice');
    sendJson(res, 200, db.prepare('SELECT amount_cents, source FROM payments WHERE invoice_id = ? ORDER BY id').all(row.id).map(p => ({ amountCents: Number(p.amount_cents), source: p.source })));
  }, { roles: ROLES });
  router.post('/api/invoices/:id/payments', async (req, res, { params }) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key.trim() || key.length > 200) throw new HttpError(400, 'Idempotency-Key header is required');
    const body = await readJson(req);
    const seen = db.prepare('SELECT status, body FROM idempotency WHERE key = ?').get(key);
    if (seen) return sendJson(res, Number(seen.status), JSON.parse(seen.body));
    const amount = requirePositiveInt(body, 'amountCents');
    const reply = transaction(db, () => {
      const row = getInvoice(params.id);
      if (!row) throw new HttpError(404, 'no such invoice');
      const due = Number(row.amount_cents) - Number(row.paid_cents);
      if (due <= 0) throw new HttpError(409, 'invoice is already paid');
      if (amount > due) throw new HttpError(409, `only ${due} cents are due`);
      record(row, amount, 'api');
      const out = view(getInvoice(row.id));
      db.prepare('INSERT INTO idempotency (key, status, body) VALUES (?, ?, ?)').run(key, 201, JSON.stringify(out));
      return out;
    });
    sendJson(res, 201, reply);
  }, { roles: ['admin', 'member'] });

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
