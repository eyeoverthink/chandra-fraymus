// Round 20 (r20-agent.md §D, controller ruling 5) and ruling 2 end to end: pending money approvals are capped at 5 per thread
// and 20 per customer subject (past that a money action is refused with a plain message and an audit entry, not queued), and a
// staff yes on a card for an amount in another currency runs only with the converted amount and the order currency confirmed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'r20-queue-'));
mkdirSync(join(root, 'agents'), { recursive: true });
writeFileSync(join(root, 'agents', 'northwind-support.md'), `---\nid: northwind-support\nname: Northwind Support\nrole: Customer support agent\ntools: support.refund, support.order_lookup\nprivacy: pii\n---\nYou are Northwind's support agent.\n`);
// its own data folder (inside the run's data folder when one is set): the pending-approval counts must not see other test files' rows
process.env.CHANDRA_DATA_DIR = join(process.env.CHANDRA_DATA_DIR || root, 'r20-queue-' + process.pid);
mkdirSync(join(process.env.CHANDRA_DATA_DIR, 'agents'), { recursive: true });
for (const dir of [join(root, 'agents'), join(process.env.CHANDRA_DATA_DIR, 'agents')]) writeFileSync(join(dir, 'northwind-front.md'), `---
id: northwind-front
name: Northwind Front
role: Front desk
tools: delegate_to_agent
privacy: pii
---
You are the front desk.
`);
writeFileSync(join(process.env.CHANDRA_DATA_DIR, 'agents', 'northwind-support.md'), `---\nid: northwind-support\nname: Northwind Support\nrole: Customer support agent\ntools: support.refund, support.order_lookup\nprivacy: pii\n---\nYou are Northwind's support agent.\n`);
process.env.CHANDRA_NO_LOOPS = '1';
process.env.CHANDRA_SITE_MODEL = 'off';
let script = () => ({ role: 'assistant', content: 'ok' });
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] }));
    if (req.url.startsWith('/api/ps')) return res.end(JSON.stringify({ models: [] }));
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [];
    const turn = msgs.slice(msgs.map(m => m.role).lastIndexOf('user'));
    let message; try { message = script({ toolMsgs: turn.filter(m => m.role === 'tool'), lastUser: String(turn[0]?.content || '') }); } catch (e) { message = { role: 'assistant', content: 'err ' + e.message }; }
    res.setHeader('content-type', 'application/x-ndjson');
    if (b.stream) { res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${model.address().port}`;
process.env.MODEL_HOSTS = ''; process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';
process.chdir(root);
const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
const clinical = await import('../server/fleet/policy/clinical.js');
const { createMockBackend, createSupportActions, createSupportTools } = await import('../server/support/actions.js');
clinical.setClinicalJudge(async () => ({ advice: false, emergency: false, why: 'stub' }));
fleet.initFleet({ broadcast: () => {} });
const store = createMockBackend({ orders: [{ id: 'ORD-7001', customerId: 'n1', status: 'delivered', total: 95, currency: 'USD', deliveredAt: Date.now() - 86_400_000 }, { id: 'ORD-7002', customerId: 'n2', status: 'delivered', total: 95, currency: 'USD', deliveredAt: Date.now() - 86_400_000 }, { id: 'ORD-7003', customerId: 'n3', status: 'delivered', total: 95, currency: 'USD', deliveredAt: Date.now() - 86_400_000 }] });
// the fleet's delegate tool as the app registers it (server/fleet/tools.js delegate_to_agent): hands the task to ctx.delegate
// (marked readOnly here so the delegation runs without its own approval card: this test is about the child's money call)
fleet.addFleetTools([{ name: 'delegate_to_agent', group: 'fleet', risk: 'safe', readOnly: true, description: 'Hand a task to another agent.',
  parameters: { type: 'object', properties: { agentId: { type: 'string', maxLength: 100 }, task: { type: 'string', maxLength: 4000 } }, required: ['agentId', 'task'], additionalProperties: false },
  execute: async ({ args }, ctx) => ({ answer: await ctx.delegate(String(args.agentId), String(args.task)) }) }]);
fleet.addFleetTools(createSupportTools({ actions: createSupportActions({ db, backend: store }), backend: store, includeActions: true }));
after(async () => { clinical.setClinicalJudge(null); await new Promise(r => model.close(r)); });
const call = (name, args = {}) => ({ role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] });
const approvalsFor = runId => db.prepare('SELECT id, tool, args, status FROM approvals WHERE run_id = ? ORDER BY created_at').all(runId);

const { ledger } = await import('../server/fraymus-tools.js');
const pending = where => db.prepare(`SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND ${where}`);
const fakePending = (threadId, subjectId) => db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at, subject_id) VALUES (?, 'fake-run', ?, 'local', ?, 'support.refund', '{}', 'pending', ?, ?)").run(...(id => [id, threadId, id, Date.now(), subjectId])('fake-' + Math.random().toString(36).slice(2)));

test('r20 queue: a 6th pending money approval on one thread is refused, not queued, with an audit entry', async () => {
  script = ({ toolMsgs }) => (toolMsgs.length ? { role: 'assistant', content: 'done' } : call('support.refund', { orderId: 'ORD-7001', amount: 90 }));
  const r = await fleet.runAgentAndWait('local', 'northwind-support', 'Please refund just five dollars on ORD-7001', null, 30_000, { subject: { id: 'n1', name: 'Pat Lin' } });
  assert.equal(pending('thread_id = ?').get(r.threadId).n, 1, 'the first card is queued');
  fleet.moneyApprovalCapped('support.refund', { threadId: r.threadId, runId: r.runId });   // the column exists
  for (let i = 0; i < 4; i++) fakePending(r.threadId, null);
  assert.equal(pending('thread_id = ?').get(r.threadId).n, 5);
  const r2 = await fleet.runAgentAndWait('local', 'northwind-support', 'Please refund just five dollars on ORD-7001 again', r.threadId, 30_000, { subject: { id: 'n1', name: 'Pat Lin' } });
  assert.equal(pending('thread_id = ?').get(r.threadId).n, 5, 'no 6th card');
  const toolMsg = db.prepare("SELECT content FROM messages WHERE run_id = ? AND role = 'tool' ORDER BY id DESC LIMIT 1").get(r2.runId)?.content || '';
  assert.match(toolMsg, /not queued: this conversation already has 5 money actions waiting/);
  assert.ok(ledger.recent(200).some(e => e.kind === 'fleet.approval_queue_refused' && e.data?.scope === 'thread' && e.data?.threadId === r.threadId), 'audit entry');
  assert.equal(store.snapshot().refunds.length, 0);
});

test('r20 queue: 20 pending money approvals for one customer subject refuse a 21st on a new thread; other tools and other customers are not capped', async () => {
  for (let i = 0; i < 20; i++) fakePending('other-thread-' + i, 'n2');
  const capped = fleet.moneyApprovalCapped('support.refund', { threadId: 'brand-new', runId: null });
  assert.equal(capped, null, 'no subject on this run: only the thread cap applies');
  script = ({ toolMsgs }) => (toolMsgs.length ? { role: 'assistant', content: 'done' } : call('support.refund', { orderId: 'ORD-7002', amount: 90 }));
  const r = await fleet.runAgentAndWait('local', 'northwind-support', 'Please refund just five dollars on ORD-7002', null, 30_000, { subject: { id: 'n2', name: 'Sam Roe' } });
  assert.equal(pending('thread_id = ?').get(r.threadId).n, 0, 'not queued');
  assert.ok(ledger.recent(200).some(e => e.kind === 'fleet.approval_queue_refused' && e.data?.scope === 'customer'), 'audit entry');
  assert.equal(fleet.moneyApprovalCapped('support.order_lookup', { threadId: r.threadId, runId: r.runId }), null, 'not a money tool');
});

test('r20 currency: a staff yes on a yen card runs only with the converted amount and the order currency confirmed', async () => {
  script = ({ toolMsgs }) => (toolMsgs.length ? { role: 'assistant', content: 'done' } : call('support.refund', { orderId: 'ORD-7003', amount: 50 }));
  const r = await fleet.runAgentAndWait('local', 'northwind-support', 'refund 50 yen on ORD-7003 please', null, 30_000, { subject: { id: 'n3', name: 'Kim Ito' } });
  const ap = approvalsFor(r.runId)[0];
  assert.ok(ap, 'a card was raised');
  const card = fleet.getThread('local', r.threadId).approvals.find(a => a.id === ap.id).card;
  assert.equal(card.currencyConfirmRequired, true);
  assert.equal(card.orderCurrency, 'USD');
  assert.deepEqual([...card.cardCurrencies].sort(), ['JPY', 'USD']);
  const numberOnly = await fleet.decideApproval('local', ap.id, true, null, { confirmAmount: 50 });
  assert.equal(numberOnly.executed, false);
  assert.equal(numberOnly.needsConfirmCurrency, true);
  const wrongCur = await fleet.decideApproval('local', ap.id, true, null, { confirmAmount: 50, confirmCurrency: 'JPY' });
  assert.equal(wrongCur.executed, false);
  assert.equal(store.snapshot().refunds.filter(x => x.orderId === 'ORD-7003').length, 0);
  // staff set the converted amount (0.33 USD) on the call and confirm it in the order currency
  db.prepare('UPDATE approvals SET args = ? WHERE id = ?').run(JSON.stringify({ orderId: 'ORD-7003', amount: 0.33 }), ap.id);
  const ok = await fleet.decideApproval('local', ap.id, true, null, { confirmAmount: 0.33, confirmCurrency: 'USD' });
  assert.equal(ok.executed, true, JSON.stringify(ok).slice(0, 400));
  assert.deepEqual(store.snapshot().refunds.filter(x => x.orderId === 'ORD-7003').map(x => x.amount), [0.33]);
});

test('r20 queue (review): the customer cap reads the database, survives a restart, caps anonymous channels and fails closed', async () => {
  // a subject's pending cards counted after a "restart" (the in-memory subject is forgotten): the run's stored subject decides
  script = ({ toolMsgs }) => (toolMsgs.length ? { role: 'assistant', content: 'done' } : call('support.order_lookup', { orderId: 'ORD-7004' }));
  const r = await fleet.runAgentAndWait('local', 'northwind-support', 'where is ORD-7004', null, 30_000, { subject: { id: 'n4', name: 'Lee Park' } });
  fleet.forgetRunSubject(r.runId);
  const key = fleet.approvalCapKey({ runId: r.runId, threadId: r.threadId });
  assert.match(key, /^subj:/, 'the stored subject is the identity after a restart');
  for (let i = 0; i < 20; i++) db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at, cap_key) VALUES (?, 'fake-run', ?, 'local', ?, 'support.refund', '{}', 'pending', ?, ?)").run('cap-' + i, 'th-n4-' + i, 'cap-' + i, Date.now(), key);
  const capped = fleet.moneyApprovalCapped('support.refund', { runId: r.runId, threadId: r.threadId });
  assert.ok(capped && capped.scope === 'customer', JSON.stringify(capped));
  // anonymous customers: 10 pending per channel, across threads
  for (let i = 0; i < 10; i++) db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at, cap_key) VALUES (?, 'fake-run', ?, 'local', ?, 'support.refund', '{}', 'pending', ?, 'anon')").run('anon-' + i, 'th-anon-' + i, 'anon-' + i, Date.now());
  const anonKey = fleet.approvalCapKey({ runId: 'no-such-run', threadId: 'th-anon-new' });
  assert.equal(anonKey, 'anon');
  const anon = fleet.moneyApprovalCapped('support.refund', { runId: 'no-such-run', threadId: 'th-anon-new', channel: 'customer' });
  assert.ok(anon && anon.scope === 'anonymous channel', JSON.stringify(anon));
  // a database error refuses the money action
  const broken = fleet.moneyApprovalCapped('support.refund', { runId: r.runId, threadId: { not: 'a string' } });
  assert.ok(broken && broken.scope === 'error', JSON.stringify(broken));
});

test('r20 queue (review 2): one anonymous bucket per channel whatever the origin of the last line', () => {
  db.prepare("DELETE FROM approvals WHERE cap_key LIKE 'anon%'").run();
  for (let i = 0; i < 10; i++) db.prepare("INSERT INTO approvals (id, run_id, thread_id, user_id, call_id, tool, args, status, created_at, cap_key) VALUES (?, 'fake-run', ?, 'local', ?, 'support.refund', '{}', 'pending', ?, ?)").run('anon2-' + i, 'th-anon2-' + i, 'anon2-' + i, Date.now(), fleet.approvalCapKey({ runId: null, threadId: null }));
  for (const ctx of [{ runId: 'none', threadId: 'th-x1' }, { runId: null, threadId: null }, { runId: 'none', threadId: 'th-x2', channel: 'Relayed ' }]) {
    const c = fleet.moneyApprovalCapped('support.refund', ctx);
    assert.ok(c && c.scope === 'anonymous channel', JSON.stringify(ctx) + ' ' + JSON.stringify(c));
  }
});
