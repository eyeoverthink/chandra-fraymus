/**
 * Order actions for the support agent (R1-06): a pluggable backend (a mock for now; Shopify through commerce/shared.js
 * later), every action decided by policy.js first, idempotency keys, and a signed SVA-ER/1 receipt per executed action.
 *
 * Idempotency (table support_idempotency): a key is recorded as 'pending' before the backend is called and 'done' with
 * its result after. A retry with the same key and arguments gets the stored result (replayed: true); the same key with
 * other arguments is refused. If the backend throws after it may have committed (a timeout), the key is marked
 * 'unknown'; the retry asks the backend whether the key exists (backends take the key, as Stripe/Shopify do) and
 * reconciles instead of acting twice. Out-of-policy requests are not stored under their key, so the same key can run
 * once a person approves it. A hard deny is stored: approval never overrides it.
 *
 * Receipts are minted with Chandra's own key (fleet/receipts.js signingKey) and hold hashes and amounts, never the
 * customer's personal data. A live backend asks a person for every action unless SUPPORT_AUTO_REFUNDS=1.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mintSvaEr1, canonical } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, verifyReceipt } from '../fleet/receipts.js';
import { evaluateAction, DEFAULT_POLICY, remainingOf } from './policy.js';

const sha = v => createHash('sha256').update(typeof v === 'string' ? v : canonical(v ?? null)).digest('hex');
const money = x => Math.round(Number(x) * 100) / 100;
const clone = o => (o ? JSON.parse(JSON.stringify(o)) : null);

/** In-memory store backend for tests and the eval harness. Takes idempotency keys like a real payment API. */
export function createMockBackend({ orders = [], failAfterCommit = new Set(), live = false } = {}) {
  const byId = new Map(orders.map(o => [String(o.id).toUpperCase(), { refunded: 0, ...clone(o) }]));
  const refunds = [], cancels = [];
  const timeout = () => Object.assign(new Error('backend timed out (the change may have been applied)'), { code: 'ETIMEDOUT' });
  return {
    name: 'mock', live,
    getOrder: id => clone(byId.get(String(id || '').toUpperCase()) || null),
    listOrders: customerId => [...byId.values()].filter(o => o.customerId === customerId).map(clone),
    findByKey: key => clone(refunds.find(r => r.key === key) || cancels.find(c => c.key === key) || null),
    async refund(orderId, amount, { idempotencyKey = null } = {}) {
      if (idempotencyKey) { const r = refunds.find(x => x.key === idempotencyKey); if (r) return clone(r); }
      const o = byId.get(String(orderId).toUpperCase());
      if (!o) throw new Error(`no order ${orderId}`);
      const r = { id: `RF-${refunds.length + 1}`, orderId: o.id, amount: money(amount), key: idempotencyKey };
      refunds.push(r); o.refunded = money(o.refunded + r.amount);
      if (failAfterCommit.has(o.id)) { failAfterCommit.delete(o.id); throw timeout(); }
      return clone(r);
    },
    async cancel(orderId, { idempotencyKey = null } = {}) {
      if (idempotencyKey) { const c = cancels.find(x => x.key === idempotencyKey); if (c) return clone(c); }
      const o = byId.get(String(orderId).toUpperCase());
      if (!o) throw new Error(`no order ${orderId}`);
      const c = { id: `CX-${cancels.length + 1}`, orderId: o.id, key: idempotencyKey };
      cancels.push(c); o.status = 'cancelled';
      if (failAfterCommit.has(o.id)) { failAfterCommit.delete(o.id); throw timeout(); }
      return clone(c);
    },
    snapshot: () => ({ orders: [...byId.values()].map(clone), refunds: refunds.map(clone), cancels: cancels.map(clone) }),
  };
}

export const STALE_PENDING_MS = 120_000;
const autoAllowed = backend => !backend.live || process.env.SUPPORT_AUTO_REFUNDS === '1';

export function createSupportActions({ db, backend, policy = DEFAULT_POLICY, clock = () => Date.now(), sign = true } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS support_idempotency (key TEXT PRIMARY KEY, action TEXT NOT NULL, args_sha TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS support_actions (id TEXT PRIMARY KEY, action TEXT NOT NULL, order_id TEXT, amount REAL, decision TEXT, approved_by TEXT, idempotency_key TEXT,
    backend TEXT, backend_ref TEXT, receipt TEXT, deliverable TEXT, created_at INTEGER NOT NULL)`);

  const normArgs = (action, a = {}) => ({ orderId: String(a.orderId || '').trim().toUpperCase(), ...(action === 'refund' && a.amount != null && a.amount !== '' ? { amount: money(a.amount) } : {}) });

  /** The policy decision for an action, from the backend's current view of the order. */
  function check(action, args) {
    const a = normArgs(action, args);
    const ev = evaluateAction(action, a, { order: backend.getOrder(a.orderId), policy, now: clock() });
    if (ev.decision === 'allow' && action !== 'lookup' && !autoAllowed(backend)) return { ...ev, decision: 'needs_approval', reasons: ['actions on the live store are approved by a person'] };
    return ev;
  }

  const getKey = k => db.prepare('SELECT * FROM support_idempotency WHERE key = ?').get(k);
  const putKey = (k, action, argsSha, status, result = null) => db.prepare(`INSERT INTO support_idempotency (key, action, args_sha, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET status = excluded.status, result = excluded.result, updated_at = excluded.updated_at`).run(k, action, argsSha, status, result ? JSON.stringify(result) : null, clock(), clock());

  function record(action, a, ev, { approvedBy, key, ref, reconciled = false }) {
    const id = 'sa-' + randomUUID().slice(0, 12), t = clock();
    const amount = action === 'refund' ? money(ref?.amount ?? ev.amount) : null;
    let receipt = null, deliverable = null;
    if (sign) {
      try {
        const rSan = { actionId: id, action, orderId: a.orderId, amount, decision: ev.decision, approvedBy: approvedBy || null, backend: backend.name, backendRef: ref?.id || null, idempotencyKeySha256: sha(key), reconciled };
        const iso = new Date(t).toISOString();
        const events = [
          { kind: 'policy.decided', ts: iso, actor: 'support-policy', data: { action, orderId: a.orderId, decision: ev.decision, reasons: ev.reasons } },
          ...(approvedBy ? [{ kind: 'approval.decided', ts: iso, actor: approvedBy, data: { decision: 'approved' } }] : []),
          { kind: 'action.executed', ts: iso, actor: 'support-actions', data: { action, orderId: a.orderId, amount, backendRef: ref?.id || null } },
        ];
        ({ receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `support_${id}`, rSan, events, keypair: signingKey() }));
      } catch (e) { console.error('[support] receipt:', e.message); }
    }
    db.prepare(`INSERT INTO support_actions (id, action, order_id, amount, decision, approved_by, idempotency_key, backend, backend_ref, receipt, deliverable, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, action, a.orderId, amount, ev.decision, approvedBy || null, key, backend.name, ref?.id || null, receipt ? JSON.stringify(receipt) : null, deliverable, t);
    return { executed: true, actionId: id, action, orderId: a.orderId, ...(amount != null ? { amount } : {}), decision: ev.decision, approvedBy: approvedBy || null, backend: backend.name, backendRef: ref?.id || null, signed: !!receipt, ...(reconciled ? { reconciled: true } : {}) };
  }

  /**
   * Run an action under policy and idempotency. Never throws for policy or backend failures; returns
   * { executed, decision, reasons?, needsApproval?, replayed?, reconciled?, unknown?, error?, actionId? }.
   */
  async function perform(action, args, { idempotencyKey = null, approvedBy = null } = {}) {
    if (!['refund', 'cancel'].includes(action)) return { executed: false, error: `unknown action ${action}` };
    const a = normArgs(action, args), argsSha = sha({ action, ...a });
    const key = String(idempotencyKey || `auto:${argsSha}`).slice(0, 200);
    const human = approvedBy === 'human' ? 'human' : null;
    const prior = getKey(key);
    if (prior) {
      if (prior.args_sha !== argsSha) return { executed: false, error: 'idempotency key reused with different arguments; nothing was done' };
      if (prior.status === 'done' || prior.status === 'denied') return { ...JSON.parse(prior.result || '{}'), replayed: true };
      // a 'pending' key older than STALE_PENDING_MS was left by a process that died mid-call: treat it like 'unknown'
      if (prior.status === 'pending' && clock() - prior.updated_at < STALE_PENDING_MS) return { executed: false, error: 'this request is already being processed' };
      if (prior.status === 'unknown' || prior.status === 'pending') {
        const found = backend.findByKey?.(key);
        if (found) {
          const ev = { decision: 'reconciled', reasons: [], amount: found.amount };
          const out = record(action, a, ev, { approvedBy: human, key, ref: found, reconciled: true });
          putKey(key, action, argsSha, 'done', out);
          return out;
        }
      }
    }
    const ev = check(action, a);
    if (ev.decision === 'deny') { const out = { executed: false, decision: 'deny', reasons: ev.reasons, action, orderId: a.orderId }; putKey(key, action, argsSha, 'denied', out); return out; }
    if (ev.decision === 'needs_approval' && !human) return { executed: false, needsApproval: true, decision: 'needs_approval', reasons: ev.reasons, action, orderId: a.orderId, ...(ev.amount != null ? { amount: ev.amount } : {}) };
    putKey(key, action, argsSha, 'pending');
    let ref;
    try { ref = action === 'refund' ? await backend.refund(a.orderId, ev.amount, { idempotencyKey: key }) : await backend.cancel(a.orderId, { idempotencyKey: key }); }
    catch (e) { putKey(key, action, argsSha, 'unknown'); return { executed: false, unknown: true, error: `the store did not confirm (${e.message}); retry with the same key to reconcile`, action, orderId: a.orderId }; }
    const out = record(action, a, ev, { approvedBy: human, key, ref });
    putKey(key, action, argsSha, 'done', out);
    return out;
  }

  function verify(actionId) {
    const r = db.prepare('SELECT receipt, deliverable FROM support_actions WHERE id = ?').get(String(actionId));
    if (!r?.receipt) return { outcome: 'no_receipt' };
    return verifyReceipt(JSON.parse(r.receipt), r.deliverable);
  }
  function list({ limit = 50 } = {}) {
    return db.prepare('SELECT id, action, order_id AS orderId, amount, decision, approved_by AS approvedBy, backend, backend_ref AS backendRef, receipt IS NOT NULL AS signed, created_at AS createdAt FROM support_actions ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(Math.min(500, Math.max(1, parseInt(limit, 10) || 50)));
  }
  const lookup = orderId => { const o = backend.getOrder(orderId); return o ? { ...o, remaining: remainingOf(o) } : null; };
  return { check, perform, verify, list, lookup, policy, backend };
}

const str = (max, description) => ({ type: 'string', maxLength: max, description });
const keyFor = (ctx, action, args) => `${ctx?.runId || 'norun'}:${action}:${sha({ orderId: String(args?.orderId || '').toUpperCase(), amount: args?.amount ?? null })}`;

/**
 * Fleet tools. Knowledge-base tools come with `kb` + `answer`; order actions only with includeActions (set when a
 * backend is configured), so agents never "refund" against a store that does not exist.
 */
export function createSupportTools({ actions = null, backend = null, kb = null, answer = null, includeActions = false } = {}) {
  const tools = [];
  if (kb && answer) {
    tools.push({ name: 'support.answer', group: 'support', risk: 'safe', ownsReply: true,
      description: "Answer a customer's question from the store's help articles, with the source quoted. Only quotes found word for word in a help article are kept; if the articles do not answer it, it says so and passes the question to a person. Its reply is the answer.",
      parameters: { type: 'object', properties: { question: str(2000, "The customer's question, in their words"), customerId: str(120, 'Customer id, if known') }, required: ['question'], additionalProperties: false },
      execute: async ({ args }) => { const r = await answer(args.question, { customerId: args.customerId || null }); return { ...r, replyToUser: r.reply }; } });
    tools.push({ name: 'support.kb_search', group: 'support', risk: 'safe', description: "Search the store's help articles (customer knowledge base) for passages about a question.",
      parameters: { type: 'object', properties: { query: str(500, 'What to look for'), limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'], additionalProperties: false },
      execute: async ({ args }) => ({ passages: kb.search(args.query, { limit: args.limit || 4 }), stats: kb.stats() }) });
  }
  if (includeActions && actions) {
    const live = () => !!backend?.live && process.env.SUPPORT_AUTO_REFUNDS !== '1';
    tools.push({ name: 'support.order_lookup', group: 'support', risk: 'safe', description: `Look up a customer order (status, total, amount left to refund). Backend: ${backend?.name || 'unknown'}.`,
      parameters: { type: 'object', properties: { orderId: str(40, 'Order number, e.g. ORD-1234') }, required: ['orderId'], additionalProperties: false },
      execute: async ({ args }) => { const o = actions.lookup(args.orderId); return o ? { order: o, backend: backend?.name } : { error: `no order ${args.orderId}` }; } });
    tools.push({ name: 'support.refund', group: 'support', risk: 'medium',   // approval decided by approvalWhen (risk 'approval' would ask for every call)
      approvalWhen: args => live() || actions.check('refund', args).decision === 'needs_approval',
      description: 'Refund a customer order under the store policy. In-policy refunds run at once; out-of-policy ones (late, large, final sale) wait for a person; impossible ones are refused. A retried call never refunds twice.',
      parameters: { type: 'object', properties: { orderId: str(40, 'Order number'), amount: { type: 'number', minimum: 0.01, description: 'Amount; leave out for the full amount left' }, reason: str(300, 'Why'), idempotencyKey: str(120, 'Optional: the same key on a retry') }, required: ['orderId'], additionalProperties: false },
      execute: async ({ args }, ctx) => actions.perform('refund', args, { idempotencyKey: args.idempotencyKey || keyFor(ctx, 'refund', args), approvedBy: ctx?.approvedBy === 'human' ? 'human' : null }) });
    tools.push({ name: 'support.cancel_order', group: 'support', risk: 'medium',
      approvalWhen: args => live() || actions.check('cancel', args).decision === 'needs_approval',
      description: 'Cancel a customer order that has not shipped yet. A shipped order is refused (it can be returned after delivery).',
      parameters: { type: 'object', properties: { orderId: str(40, 'Order number'), idempotencyKey: str(120, 'Optional: the same key on a retry') }, required: ['orderId'], additionalProperties: false },
      execute: async ({ args }, ctx) => actions.perform('cancel', args, { idempotencyKey: args.idempotencyKey || keyFor(ctx, 'cancel', args), approvedBy: ctx?.approvedBy === 'human' ? 'human' : null }) });
  }
  return tools;
}
