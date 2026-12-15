// Round 22 (ruling 1): the round-21 desk handles real customer traffic. A verified customer channel posts to the support route; the
// desk (clarifying questions, conversation state, cancels, multi-order cards, policy facts) answers; its held cards go into the SAME
// capped approval queue the fleet uses; staff approve them on the existing approval screen (POST /api/fleet/approvals/:id), which
// shows the policy facts; a refund then runs once, with a receipt. Fail closed: a desk error hands the message to a person.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.CHANDRA_DATA_DIR || join(process.cwd(), 'data-test-r22');
process.env.CHANDRA_DATA_DIR = join(base, 'r22-desk-' + process.pid);
mkdirSync(join(process.env.CHANDRA_DATA_DIR, 'agents'), { recursive: true });
process.env.CHANDRA_NO_LOOPS = '1';
process.env.CHANDRA_SITE_MODEL = 'off';
process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9'; process.env.MODEL_HOSTS = '';
const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const express = (await import('express')).default;
const { installSupportRoutes, createSupportFleetTools } = await import('../server/support/routes.js');
const { installFleetRoutes } = await import('../server/fleet/routes.js');
const { createMockBackend } = await import('../server/support/actions.js');
const { policyFactLines } = await import('../client/src/panels/policyFacts.js');
fleet.initFleet({ broadcast: () => {} });

const day = 86_400_000;
const dl = { status: 'delivered', deliveredAt: new Date(Date.now() - 3 * day).toISOString(), refunded: 0 };
const store = createMockBackend({ orders: [
  { id: 'ORD-1001', customerId: 'c1', total: 80, currency: 'USD', ...dl, items: [{ name: 'Ceramic mug', price: 20, qty: 1 }, { name: 'Desk lamp', price: 60, qty: 1 }] },
  { id: 'ORD-1002', customerId: 'c1', total: 25, currency: 'USD', ...dl },
  { id: 'ORD-1003', customerId: 'c1', total: 80, currency: 'USD', ...dl },
  { id: 'ORD-2001', customerId: 'c1', total: 90, currency: 'EUR', ...dl },
  { id: 'ORD-3001', customerId: 'c2', total: 50, currency: 'USD', ...dl },
  { id: 'ORD-1004', customerId: 'c1', total: 60, currency: 'USD', ...dl },
  ...Array.from({ length: 7 }, (_, i) => ({ id: `ORD-50${i}1`, customerId: 'c3', total: 30, currency: 'USD', ...dl })),
] });
const REF = /refund|erstatt/i;
let broken = false;
const chat = async (messages, opts = {}) => {
  if (broken) throw new Error('model pool down');
  const sys = String(messages[0]?.content || ''), u = String(messages.at(-1)?.content || '');
  if (opts.label === 'support:language' || /\[task:language\]/.test(sys)) return '{"lang":"en"}';
  if (sys.startsWith('[task:classify]')) {
    const m = u.replace(/ORD-\d+/gi, '').match(/[$€£]\s?(\d+(?:\.\d{1,2})?)/);
    return JSON.stringify({ intent: REF.test(u) ? 'refund' : /cancel/i.test(u) ? 'cancel' : 'question', orderId: u.match(/ORD-\d+/i)?.[0] || null, amount: m ? Number(m[1]) : null });
  }
  return 'UNKNOWN';
};
const deps = { db, chat, backend: store, embedder: null };
fleet.addFleetTools(await createSupportFleetTools(deps));
const { createToken, requireScopedApiAuth } = await import('../server/mcp/auth.js');
const { uiCookieValue, UI_COOKIE, UI_HEADER, uiHeaderToken } = await import('../server/local-operator.js');
const { LOCAL_ORIGINS } = await import('../server/config.js');
const staffToken = createToken('local', 'r22-desk-test', ['read']).token;
const adminToken = createToken('local', 'r22-desk-test', ['admin']).token;   // staff approving on the screen's API (an admin write)
const app = express(); app.use('/api', requireScopedApiAuth()); app.use(express.json());
installSupportRoutes(app, deps); installFleetRoutes(app);
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));   // the app's JSON error handler
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(() => new Promise(r => server.close(r)));
const url = p => `http://127.0.0.1:${server.address().port}${p}`;
const post = async (p, body) => { const r = await fetch(url(p), { method: 'POST', headers: { 'content-type': 'application/json', ...(p.startsWith('/api/fleet/approvals') ? { authorization: `Bearer ${adminToken}` } : {}) }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
// staff reads carry a Bearer token (desk tickets hold customer messages: a tokenless loopback read is refused)
const get = async (p, headers = { authorization: `Bearer ${staffToken}` }) => { const r = await fetch(url(p), { headers }); return { status: r.status, body: await r.json() }; };

test('r22 desk e2e: reading tickets and hand-offs needs a token, the operator secret or the page: a tokenless loopback GET is refused', async () => {
  const r = await say('hello, how long does shipping take?');
  for (const p of [`/api/support/desk/tickets/${r.body.ticketId}?customerId=c1`, '/api/support/desk/handoffs']) {
    const bare = await get(p, {});
    assert.equal(bare.status, 403, p); assert.match(bare.body.error, /Bearer token, the local operator secret, or Chandra's own page/);
    assert.equal((await get(p)).status, 200, `${p} with a token`);
    const origin = url('');
    LOCAL_ORIGINS.add(origin);
    try {
      const page = await get(p, { 'sec-fetch-site': 'same-origin', origin, cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() });
      assert.equal(page.status, 200, `${p} with page credentials`);
      const cookieOnly = await get(p, { cookie: `${UI_COOKIE}=${uiCookieValue()}` });
      assert.equal(cookieOnly.status, 403, `${p} cookie only`);
    } finally { LOCAL_ORIGINS.delete(origin); }
  }
});
const refunds = () => store.snapshot().refunds;
const say = (text, ticketId = null, id = 'c1') => post('/api/support/desk/messages', { customer: { id }, text, ...(ticketId ? { ticketId } : {}) });

test('r22 desk e2e: HTTP route -> desk -> two cards in the fleet queue -> approve on the screen API -> refund once, with a receipt', async () => {
  const r = await say('refund ORD-1001 $10 and ORD-1002 $5');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.outcome, 'escalated');
  assert.equal(r.body.cards.length, 2);
  assert.ok(r.body.cards.every(c => c.approvalId), JSON.stringify(r.body.cards));
  // the approval screen (GET thread) shows the cards with policy facts and amounts with currency
  const th = await get(`/api/fleet/threads/${r.body.threadId}`);
  assert.equal(th.status, 200);
  assert.equal(th.body.approvals.length, 2);
  const a1 = th.body.approvals.find(a => JSON.parse(a.args).orderId === 'ORD-1001');
  assert.equal(JSON.parse(a1.args).amount, 10);
  const pf = a1.card.policyFacts;
  assert.ok(pf, 'policy facts on the card');
  for (const k of ['refundWindowDays', 'daysLeftInWindow', 'orderTotal', 'alreadyRefunded', 'remaining', 'currency', 'orderStatus', 'policyDecision']) assert.ok(k in pf, k);
  assert.equal(pf.caps.perOrder.left != null, true);
  // the rows the approval screen renders (client/src/panels/PolicyFacts.jsx reads policyFacts.js)
  const rows = Object.fromEntries(policyFactLines(pf));
  assert.match(rows['Refund window'], /day\(s\) left/);
  assert.match(rows['Order total'], /^80\.00 USD$/); assert.match(rows['Already refunded'], /USD/); assert.match(rows['Left to refund'], /USD/);
  assert.match(rows.Caps, /room left \d+\.\d\d [A-Z]{3}/);
  assert.equal(rows.Status, 'delivered'); assert.ok(rows['Policy says']);
  assert.match(a1.card.proposedText, /10\.00 USD/);
  // the cap key is the customer's: same queue and cap as the fleet's
  const row = db.prepare('SELECT cap_key, subject_id, status FROM approvals WHERE id = ?').get(a1.id);
  assert.match(row.cap_key, /^subj:/); assert.equal(row.subject_id, 'c1');
  // staff approve: the card asks for the amount typed (two orders in one message); then it runs once
  let d = await post(`/api/fleet/approvals/${a1.id}`, { approve: true });
  assert.equal(d.body.executed, false); assert.equal(d.body.needsConfirmAmount, true);
  d = await post(`/api/fleet/approvals/${a1.id}`, { approve: true, confirmAmount: 10 });
  assert.equal(d.body.executed, true, JSON.stringify(d.body));
  assert.deepEqual(refunds().map(x => [x.orderId, x.amount]), [['ORD-1001', 10]]);
  const again = await post(`/api/fleet/approvals/${a1.id}`, { approve: true, confirmAmount: 10 });
  assert.notEqual(again.body.executed, true);
  assert.equal(refunds().length, 1, 'refund ran once');
  const act = db.prepare("SELECT receipt, approved_by FROM support_actions WHERE order_id = 'ORD-1001' AND action = 'refund'").all();
  assert.equal(act.length, 1); assert.ok(act[0].receipt, 'signed receipt'); assert.equal(act[0].approved_by, 'human');
  // the ticket tells the customer what happened
  const t = await get(`/api/support/desk/tickets/${r.body.ticketId}?customerId=c1`);
  assert.match(t.body.messages.at(-1).content, /refunded 10\.00/i);
});

test('r22 desk e2e: an unclear amount is never the whole order; staff type the amount; a dollar amount on a EUR order needs the converted EUR amount', async () => {
  const r = await say('refund 20 on ORD-1003');
  const c = r.body.cards[0];
  assert.equal(c.amountState, 'unclear');
  let d = await post(`/api/fleet/approvals/${c.approvalId}`, { approve: true });
  assert.equal(d.body.executed, false); assert.equal(d.body.needsConfirmAmount, true);
  assert.doesNotMatch(d.body.card.proposedText, /whole order/);
  d = await post(`/api/fleet/approvals/${c.approvalId}`, { approve: true, confirmAmount: 20 });
  assert.equal(d.body.executed, true, JSON.stringify(d.body));
  assert.equal(refunds().filter(x => x.orderId === 'ORD-1003').reduce((a, x) => a + x.amount, 0), 20);

  const e = await say('refund $40 on ORD-2001');
  const ce = e.body.cards[0];
  assert.equal(ce.amountState, 'foreign');
  d = await post(`/api/fleet/approvals/${ce.approvalId}`, { approve: true, confirmAmount: 36 });
  assert.equal(d.body.executed, false); assert.equal(d.body.needsConfirmCurrency, true, JSON.stringify(d.body));
  d = await post(`/api/fleet/approvals/${ce.approvalId}`, { approve: true, confirmAmount: 36, confirmCurrency: 'EUR' });
  assert.equal(d.body.executed, true, JSON.stringify(d.body));
  assert.deepEqual(refunds().filter(x => x.orderId === 'ORD-2001').map(x => x.amount), [36]);
});

test('r22 desk e2e: a plain in-policy request runs from the desk; another customer\'s order is not found; the route needs a verified customer', async () => {
  const r = await say('Please refund ORD-1002');
  assert.equal(r.body.outcome, 'refunded', JSON.stringify(r.body));
  const o = await say('Please refund ORD-3001');
  assert.equal(o.body.outcome, 'refused');
  assert.equal(refunds().filter(x => x.orderId === 'ORD-3001').length, 0);
  const n = await post('/api/support/desk/messages', { text: 'refund ORD-1001' });
  assert.equal(n.status, 400);
  // a ticket belongs to its customer
  const t = await get(`/api/support/desk/tickets/${r.body.ticketId}?customerId=c2`);
  assert.equal(t.status, 404);
});

test('r22 desk e2e: the fleet cap applies to desk cards (5 per conversation); a refused card is a hand-off, nothing runs', async (tc) => {
  // round 29 (gap 3): the desk's own limit of 3 money cards per customer per hour would stop this conversation first; it is raised here
  // so this test still measures the fleet's 5-per-conversation cap (test/agents-r29-money.test.js measures the hourly limit)
  const was = process.env.CHANDRA_DESK_CARDS_PER_HOUR; process.env.CHANDRA_DESK_CARDS_PER_HOUR = '50';
  tc.after(() => { if (was == null) delete process.env.CHANDRA_DESK_CARDS_PER_HOUR; else process.env.CHANDRA_DESK_CARDS_PER_HOUR = was; });
  let ticketId = null; const before = refunds().length;
  const ids = [];
  for (let i = 0; i < 7; i++) {
    const r = await say(`refund ORD-50${i}1 and ORD-1001`, ticketId, 'c3');
    ticketId = r.body.ticketId;
    ids.push(...(r.body.cards || []).filter(c => c.approvalId).map(c => c.approvalId));
  }
  const th = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE thread_id = (SELECT thread_id FROM support_desk_tickets WHERE id = ?) AND status = 'pending'").get(ticketId).n;
  assert.ok(th <= 5, `pending on the conversation: ${th}`);
  assert.equal(th, 5, 'five queued, the rest refused');
  const t = db.prepare('SELECT status, note FROM support_desk_tickets WHERE id = ?').get(ticketId);
  assert.equal(t.status, 'needs_person'); assert.match(t.note, /not queued/);
  assert.equal(refunds().length, before);
});

test('r22 desk e2e: a change of mind withdraws the queued card and queues the new one; "never mind" withdraws it; staff cannot approve a withdrawn card', async () => {
  const r1 = await say('refund half of ORD-1004');
  const a1 = r1.body.cards[0]?.approvalId;
  assert.ok(a1, JSON.stringify(r1.body)); assert.equal(r1.body.cards[0].amountState, 'unclear');
  const r2 = await say('make it $30', r1.body.ticketId);
  const a2 = r2.body.cards[0]?.approvalId;
  assert.ok(a2 && a2 !== a1, JSON.stringify(r2.body));
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(a1).status, 'cancelled');
  assert.equal(JSON.parse(db.prepare('SELECT args FROM approvals WHERE id = ?').get(a2).args).amount, 30);
  const r3 = await say('never mind', r1.body.ticketId);
  assert.equal(r3.body.outcome, 'withdrawn', JSON.stringify(r3.body));
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id = ?').get(a2).status, 'cancelled');
  const d = await post(`/api/fleet/approvals/${a2}`, { approve: true, confirmAmount: 30 });
  assert.notEqual(d.body.executed, true);
  assert.equal(refunds().filter(x => x.orderId === 'ORD-1004').length, 0);
});

test('r22 desk e2e: fail closed: when the desk errors the message goes to a person, never to an automatic action', async () => {
  broken = true;
  try {
    const before = refunds().length;
    const r = await say('Please refund ORD-1001');
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, 'handoff');
    assert.match(r.body.reply, /person|team member/i);
    assert.equal(refunds().length, before);
    const h = await get('/api/support/desk/handoffs');
    assert.ok(h.body.tickets.some(t => t.id === r.body.ticketId && t.status === 'needs_person'), JSON.stringify(h.body));
  } finally { broken = false; }
});
