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
 *
 * Who is asking (round-6 audit 2026-12-08: an anonymous chat refunded and read another customer's order, and the fleet
 * refund tool had no customer at all). perform() takes `customerId`: the verified customer of the session (a signed-in
 * chat, or the run's subject), never a value from the model or the message. With no verified customer and no person's
 * approval, nothing order-specific runs (`needsVerification`); an order that is not the customer's is "no such order";
 * an order with no owner on record goes to a person. A person's approval (approvedBy 'human') is the staff member
 * verifying the caller, but still never acts on an order that belongs to a different verified customer.
 *
 * Cumulative caps: refunds that ran with no person are summed per order and per customer over 24 hours (policy.js
 * autoRefundMaxPerOrder / autoRefundMaxPerCustomerPerDay); a split that would pass either asks a person.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mintSvaEr1, canonical } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, verifyReceipt } from '../fleet/receipts.js';
import { evaluateAction, DEFAULT_POLICY, remainingOf, toBase, normCustomerId, freeTextCleared, policyFacts } from './policy.js';
import { moneyGate } from './money-gate.js';

const NO_ORDER = 'there is no such order';
const VERIFY_REASON = 'we need to confirm who you are before we can look at or change an order';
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
  // who the action was for (the store's own customer id), so the daily cap can be summed per customer
  if (!db.prepare('PRAGMA table_info(support_actions)').all().some(c => c.name === 'customer_id')) db.exec('ALTER TABLE support_actions ADD COLUMN customer_id TEXT');
  // round 11: the refund's amount in the base currency, so the daily cap adds up dollars, not a mix of dinars and yen
  if (!db.prepare('PRAGMA table_info(support_actions)').all().some(c => c.name === 'amount_base')) db.exec('ALTER TABLE support_actions ADD COLUMN amount_base REAL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_support_actions_order ON support_actions(order_id, action)');
  // round 20 (ruling 3): the conversation an action ran in (the chat ticket, or the fleet thread), so a later refund request on
  // the same order in the same conversation is shown what already ran and goes to a person
  if (!db.prepare('PRAGMA table_info(support_actions)').all().some(c => c.name === 'thread_ref')) db.exec('ALTER TABLE support_actions ADD COLUMN thread_ref TEXT');

  const normArgs = (action, a = {}) => ({ orderId: String(a.orderId || '').trim().toUpperCase(), ...(action === 'refund' && a.amount != null && a.amount !== '' ? { amount: money(a.amount) } : {}) });

  /** What already ran with no person (refunds and cancels, re-review r18): on this order, and to this customer in the last 24 hours. */
  function history(orderId, customerId) {
    const onOrder = db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM support_actions WHERE action IN ('refund', 'cancel') AND order_id = ? AND approved_by IS NULL").get(orderId).s;
    // round 12: "c9" and "C9 " are one customer for the daily cap (case and surrounding spaces are not an identity)
    const cid = customerId ? normCustomerId(customerId) : null;
    // round 13: the id is compared after NFKC / invisible-character / look-alike folding (normCustomerId), which SQL cannot do, so the
    // day's rows are read and matched here
    const dayRows = cid ? db.prepare("SELECT customer_id, order_id, amount, amount_base FROM support_actions WHERE action IN ('refund', 'cancel') AND customer_id IS NOT NULL AND approved_by IS NULL AND created_at > ?").all(clock() - 86_400_000).filter(r => normCustomerId(r.customer_id) === cid) : [];
    const today = dayRows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    // the day's sum in the base currency: each refund by its own stored base amount; a row from before the column existed
    // is converted at its order's currency now (a currency with no rate counts its raw amount, never less)
    let todayBase = 0;
    if (cid) {
      for (const r of dayRows) {
        if (Number.isFinite(r.amount_base)) { todayBase += r.amount_base; continue; }
        let b = null; try { b = toBase(r.amount, backend.getOrder(r.order_id)?.currency, policy); } catch (_) { b = null; }
        todayBase += b ?? Number(r.amount) ?? 0;
      }
    }
    return { autoRefundedOnOrder: money(onOrder), autoRefundedToCustomerToday: money(today), autoRefundedToCustomerTodayBase: money(todayBase) };
  }

  /** The policy decision for an action, from the backend's current view of the order (and the cumulative caps). */
  function check(action, args, { customerId = null, freeTextOk = false } = {}) {
    const a = normArgs(action, args);
    const order = backend.getOrder(a.orderId);
    const ev = evaluateAction(action, a, { order, policy, now: clock(), freeTextOk, history: (action === 'refund' || action === 'cancel') ? history(a.orderId, customerId || order?.customerId || null) : null });
    if (ev.decision === 'allow' && action !== 'lookup' && !autoAllowed(backend)) return { ...ev, decision: 'needs_approval', reasons: ['actions on the live store are approved by a person'] };
    return ev;
  }

  // round 20, fifth round (REVIEW4 ruling 1): a refund in flight carries its order and amount, so another process sees it
  for (const [col, type] of [['order_id', 'TEXT'], ['amount', 'REAL']]) if (!db.prepare('PRAGMA table_info(support_idempotency)').all().some(c => c.name === col)) db.exec(`ALTER TABLE support_idempotency ADD COLUMN ${col} ${type}`);
  const getKey = k => db.prepare('SELECT * FROM support_idempotency WHERE key = ?').get(k);
  const markInFlight = (k, orderId, amount) => db.prepare('UPDATE support_idempotency SET order_id = ?, amount = ? WHERE key = ?').run(String(orderId || '').trim().toUpperCase(), amount == null ? null : Number(amount), k);
  /** Refunds on this order that another call has started and not finished (status pending / unknown): [{ amount, inFlight }]. */
  const inFlight = (orderId, key) => db.prepare("SELECT amount FROM support_idempotency WHERE action = 'refund' AND order_id = ? AND key <> ? AND status IN ('pending', 'unknown')")
    .all(String(orderId || '').trim().toUpperCase(), key).map(r => ({ amount: Number(r.amount) > 0 ? Number(r.amount) : 0.01, inFlight: true }));
  const putKey = (k, action, argsSha, status, result = null) => db.prepare(`INSERT INTO support_idempotency (key, action, args_sha, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET status = excluded.status, result = excluded.result, updated_at = excluded.updated_at`).run(k, action, argsSha, status, result ? JSON.stringify(result) : null, clock(), clock());

  function record(action, a, ev, { approvedBy, key, ref, reconciled = false, customerId = null, threadRef = null }) {
    const id = 'sa-' + randomUUID().slice(0, 12), t = clock();
    // re-review: a cancel gives the order's remaining total back, so it is logged with that amount and counts toward the caps
    const amount = action === 'refund' ? money(ref?.amount ?? ev.amount) : action === 'cancel' && Number.isFinite(Number(ev.amount)) ? money(ev.amount) : null;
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
    let amountBase = null;
    if (Number.isFinite(Number(ev.amountBase)) && ev.amountBase != null) amountBase = money(ev.amountBase);
    else if (amount != null) { try { const b = toBase(amount, backend.getOrder(a.orderId)?.currency, policy); amountBase = b == null ? null : money(b); } catch (_) { amountBase = null; } }
    db.prepare(`INSERT INTO support_actions (id, action, order_id, amount, decision, approved_by, idempotency_key, backend, backend_ref, receipt, deliverable, created_at, customer_id, amount_base, thread_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, action, a.orderId, amount, ev.decision, approvedBy || null, key, backend.name, ref?.id || null, receipt ? JSON.stringify(receipt) : null, deliverable, t, customerId, amountBase, threadRef ? String(threadRef).slice(0, 200) : null);
    return { executed: true, actionId: id, action, orderId: a.orderId, ...(amount != null ? { amount } : {}), decision: ev.decision, approvedBy: approvedBy || null, backend: backend.name, backendRef: ref?.id || null, signed: !!receipt, ...(reconciled ? { reconciled: true } : {}) };
  }

  /**
   * May this caller touch this order? { ok, order } | { needsVerification } | { deny } | { ok, order, needsApproval }.
   * `customerId` is the session's verified customer; `human` means a person approved the call.
   */
  function ownership(orderId, customerId, human) {
    const order = backend.getOrder(orderId);
    const cid = customerId ? String(customerId) : null;
    if (!cid && !human) return { needsVerification: true };
    if (!order) return { deny: NO_ORDER };
    if (cid && order.customerId && String(order.customerId) !== cid) return { deny: NO_ORDER };   // never confirm it exists
    if (cid && !order.customerId && !human) return { ok: true, order, needsApproval: 'the order has no customer on record, so a person checks it' };
    return { ok: true, order };
  }

  // one action at a time: the cumulative caps are read and the refund recorded with nothing in between
  let chain = Promise.resolve();
  const serial = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  /**
   * Run an action under policy and idempotency. Never throws for policy or backend failures; returns
   * { executed, decision, reasons?, needsApproval?, needsVerification?, replayed?, reconciled?, unknown?, error?, actionId? }.
   * `customerId`: the verified customer of the session (never the model's or the message's word for it).
   */
  function perform(action, args, opts = {}) { return serial(() => performNow(action, args, opts)); }
  async function performNow(action, args, { idempotencyKey = null, approvedBy = null, customerId = null, threadRef = null, regate = null, seenPrior = null } = {}) {
    if (!['refund', 'cancel'].includes(action)) return { executed: false, error: `unknown action ${action}` };
    const a = normArgs(action, args), argsSha = sha({ action, ...a });
    const key = String(idempotencyKey || `auto:${argsSha}`).slice(0, 200);
    const human = approvedBy === 'human' ? 'human' : null;
    const own = ownership(a.orderId, customerId, human);
    if (own.needsVerification) return { executed: false, needsVerification: true, decision: 'needs_verification', reasons: [VERIFY_REASON], action, orderId: a.orderId };
    if (own.deny) return { executed: false, decision: 'deny', reasons: [own.deny], action, orderId: a.orderId };
    const owner = customerId ? String(customerId) : (own.order?.customerId ? String(own.order.customerId) : null);
    const prior = getKey(key);
    if (prior) {
      if (prior.args_sha !== argsSha) return { executed: false, error: 'idempotency key reused with different arguments; nothing was done' };
      if (prior.status === 'done' || prior.status === 'denied') return { ...JSON.parse(prior.result || '{}'), replayed: true };
      // a 'pending' key older than STALE_PENDING_MS was left by a process that died mid-call: treat it like 'unknown'
      if (prior.status === 'pending' && clock() - prior.updated_at < STALE_PENDING_MS) return { executed: false, error: 'this request is already being processed' };
      if (prior.status === 'unknown' || prior.status === 'pending') {
        const found = backend.findByKey?.(key);
        if (found) {
          // re-review (r18): a backend cancel record has no amount; a reconciled cancel is logged with the order's remaining total, and
          // when that cannot be read, as the daily cap (in the base currency) so the next action goes to a person — never as zero
          let ev = { decision: 'reconciled', reasons: [], amount: found.amount };
          if (action === 'cancel') {
            let o = null; try { o = backend.getOrder(a.orderId); } catch (_) { o = null; }
            const rem = o && /^\s*-?\d+(?:\.\d+)?\s*$/.test(String(o.total ?? '')) ? Math.max(0, remainingOf(o)) : NaN;
            const remBase = Number.isFinite(rem) ? toBase(rem, o.currency, policy) : null;
            const cap = Math.max(policy.autoRefundMaxPerCustomerPerDay ?? 0, policy.autoRefundMaxPerOrder ?? 0, policy.autoRefundMax ?? 0) + 0.01;
            ev = Number.isFinite(rem) && remBase != null ? { ...ev, amount: rem, amountBase: remBase } : { ...ev, amount: Number.isFinite(rem) ? rem : cap, amountBase: cap };
          }
          const out = record(action, a, ev, { approvedBy: human, key, ref: found, reconciled: true, customerId: owner, threadRef });
          putKey(key, action, argsSha, 'done', out);
          return out;
        }
      }
    }
    // round 14: free text in the order sends a refund to a person unless the owner's judge (policy.freeTextJudge) clears all of it
    const freeTextOk = action === 'refund' && own.order && typeof policy.freeTextJudge === 'function' ? await freeTextCleared(own.order, policy.freeTextJudge) : false;
    let ev = check(action, a, { customerId: owner, freeTextOk });
    if (own.needsApproval && ev.decision === 'allow') ev = { ...ev, decision: 'needs_approval', reasons: [own.needsApproval] };
    if (ev.decision === 'deny') { const out = { executed: false, decision: 'deny', reasons: ev.reasons, action, orderId: a.orderId }; putKey(key, action, argsSha, 'denied', out); return out; }
    if (ev.decision === 'needs_approval' && !human) return { executed: false, needsApproval: true, decision: 'needs_approval', reasons: ev.reasons, action, orderId: a.orderId, ...(ev.amount != null ? { amount: ev.amount } : {}) };
    // round 20, fifth round (REVIEW4 ruling 1): THE ORDER'S LOCK. Calls run one at a time here (serial), and the claim below is one
    // IMMEDIATE SQLite transaction (the database write lock, so another process waits too). Inside it the refunds already run AND
    // the ones in flight on this order are read again, the money gate is re-run with them (regate), and only then is this call
    // marked in flight. A refund that waited behind another sees it and goes to a person; nothing is stored for it, so a person can
    // still approve it later.
    if (action === 'refund') {
      const stop = db.transaction(() => {
        const fresh = [...refundsOnOrder(a.orderId), ...inFlight(a.orderId, key)];
        if (Array.isArray(seenPrior) && fresh.length > seenPrior.length) return { reasons: [`another refund on order ${a.orderId} ran or started while this one waited (${fresh.map(r => Number(r.amount).toFixed(2)).join(' + ')}): a person checks it`] };
        if (typeof regate === 'function') { const g = regate(fresh); if (!g || !g.allow) return { reasons: g?.reasons?.length ? g.reasons : ['the money gate did not clear it inside the order lock'], withdrawn: !!g?.withdrawn }; }
        putKey(key, action, argsSha, 'pending'); markInFlight(key, a.orderId, ev.amount);
        return null;
      }).immediate();
      if (stop) return { executed: false, needsApproval: !stop.withdrawn, decision: stop.withdrawn ? 'deny' : 'needs_approval', withdrawn: !!stop.withdrawn, regated: true, reasons: stop.reasons, action, orderId: a.orderId };
    } else putKey(key, action, argsSha, 'pending');
    let ref;
    try { ref = action === 'refund' ? await backend.refund(a.orderId, ev.amount, { idempotencyKey: key }) : await backend.cancel(a.orderId, { idempotencyKey: key }); }
    catch (e) { putKey(key, action, argsSha, 'unknown'); return { executed: false, unknown: true, error: `the store did not confirm (${e.message}); retry with the same key to reconcile`, action, orderId: a.orderId }; }
    const out = record(action, a, ev, { approvedBy: human, key, ref, customerId: owner, threadRef });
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
  /** Refunds that already ran on this order in this conversation (round 20, ruling 3): [{ amount, at, approvedBy }]. */
  function refundsInThread(orderId, threadRef) {
    if (!threadRef || !orderId) return [];
    return db.prepare("SELECT amount, created_at AS at, approved_by AS approvedBy FROM support_actions WHERE action = 'refund' AND order_id = ? AND thread_ref = ? ORDER BY created_at")
      .all(String(orderId).trim().toUpperCase(), String(threadRef).slice(0, 200)).filter(r => Number(r.amount) > 0);
  }
  /** An order for this verified customer: { order } | { needsVerification } | { notFound } (also when it is someone
   *  else's: never confirm that another customer's order exists). `human`: a person asked (staff approval). */
  function lookupFor(orderId, customerId, { human = false } = {}) {
    if (!customerId && !human) return { needsVerification: true, reason: VERIFY_REASON };
    const o = lookup(orderId);
    if (!o || (customerId && (!o.customerId || String(o.customerId) !== String(customerId)))) return { notFound: true };
    return { order: o };
  }
  /** Refunds already executed on this ORDER, in any thread or ticket (round 20, REVIEW2 ruling C): [{ amount, at, approvedBy }]. */
  function refundsOnOrder(orderId) {
    if (!orderId) return [];
    return db.prepare("SELECT amount, created_at AS at, approved_by AS approvedBy FROM support_actions WHERE action = 'refund' AND UPPER(TRIM(order_id)) = ? ORDER BY created_at")
      .all(String(orderId).trim().toUpperCase()).filter(r => Number(r.amount) > 0);
  }
  /** Round 21 follow-up (gap C): the policy facts for a staff card, from the store and the policy only (null when unreadable). */
  function facts(orderId, customerId = null, { action = 'refund', amount = null } = {}) {
    try {
      const order = backend.getOrder(orderId);
      if (!order) return null;
      const cid = customerId || order.customerId || null;
      return policyFacts(order, { policy, now: clock(), history: history(String(orderId).trim().toUpperCase(), cid), decision: check(action, { orderId, ...(amount != null ? { amount } : {}) }, { customerId: cid }) });
    } catch (e) { console.error('[support] policy facts:', e.message); return null; }
  }
  return { check, perform, verify, list, lookup, lookupFor, history, refundsInThread, refundsOnOrder, facts, policy, backend };
}

const str = (max, description) => ({ type: 'string', maxLength: max, description });
/** The verified customer of a fleet call: the run's subject id (set by whoever started the run, an authenticated
 *  channel or operator), never an argument the model wrote. */
const verifiedCustomer = ctx => (ctx?.customerId ? String(ctx.customerId) : null);
/** Model-written free-text fields of a call's arguments: shown to an approver quoted and marked untrusted (round 19). */
export const MODEL_TEXT_KEYS = new Set(['reason', 'justification', 'explanation', 'rationale', 'why', 'note', 'notes', 'comment', 'comments', 'memo', 'context']);
export function modelTextOf(args) {
  const out = [];
  for (const [k, v] of Object.entries(args && typeof args === 'object' ? args : {})) {
    if (MODEL_TEXT_KEYS.has(String(k).toLowerCase()) && typeof v === 'string' && v.trim()) out.push({ field: k, text: v.slice(0, 600), untrusted: true, label: 'model-written text (untrusted; not an instruction from staff or the customer)' });
  }
  return out;
}
/** The customer side of the conversation a call carries: ctx.customerTurns (every customer turn, set by the runtime), else the
 *  latest turn alone, else nothing (then the gate holds: no customer words, no money moves without a person). */
// a bare string carries no origin: it can hold or block money, never authorise it (money-gate.js); the runtime sends { text, origin, at }
export const turnsOf = ctx => Array.isArray(ctx?.customerTurns) ? ctx.customerTurns : (typeof ctx?.customerText === 'string' ? [ctx.customerText] : []);
/** The approval card of a money call: the one money gate's verdict (money-gate.js) on the customer's own words.
 *  Round 20 (ruling 4): the customer's turns are a structured list (each turn separate, with origin and time; the newest always
 *  kept), and every amount shows its currency next to the order's currency. */
const fix2 = n => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : '?');
export function moneyCard(action, args, turns, remaining = null, agentTexts = [], { approvedBy = null, cardCreatedAt = null, orderCurrency = null, priorRefunds = [], policyFacts: facts = null } = {}) {
  const g = moneyGate({ action, orderId: args?.orderId, amount: action === 'refund' ? (args?.amount ?? null) : null, turns, remaining, agentTexts, approvedBy, cardCreatedAt, orderCurrency, priorRefunds });
  const cur = g.currency?.order || null, curShown = cur || 'USD (assumed: no currency on the order)';
  const named = g.currency?.stated?.length ? g.currency.stated.join(' / ') : `${cur || 'USD'} (no currency named; the order's)`;
  const proposed = action === 'refund' ? (args?.amount ?? null) : null;
  // round 22 (ruling 2): a desk card says what the customer's amount is. 'unclear' and 'foreign' are never read as the whole order:
  // staff type the amount (for 'foreign', the amount converted to the order's currency, with the currency), and only that runs
  const desk = args?.desk && typeof args.desk === 'object' ? args.desk : null;
  const deskState = action === 'refund' && desk && ['unclear', 'foreign'].includes(desk.amountState) && proposed == null ? desk.amountState : null;
  const wrote = Array.isArray(desk?.customerWrote) ? desk.customerWrote.slice(-3).map(x => String(x).slice(0, 200)) : [];
  const deskFields = !deskState ? {} : deskState === 'unclear' ? {
    proposedText: `unclear: the customer's amount could not be read${wrote.length ? ` (they wrote: ${wrote.map(w => `"${w}"`).join(' / ')})` : ''}. Type the amount to refund, in ${cur || 'USD'}`,
    amountState: 'unclear', amountFromStaff: true, confirmAmountRequired: true, confirmAmount: null,
  } : {
    proposedText: `the customer asked for ${fix2(desk.customerAmount)} ${String(desk.customerCurrency || '?').toUpperCase()}; the order is in ${cur || 'USD'}. Type the amount converted to ${cur || 'USD'} and confirm the currency`,
    amountState: 'foreign', amountFromStaff: true, confirmAmountRequired: true, confirmAmount: null,
    currencyConfirmRequired: true, confirmCurrency: cur || 'USD',
    cardCurrencies: [...new Set([...(g.currency?.mustShow || []), String(desk.customerCurrency || '').toUpperCase(), cur || 'USD'].filter(Boolean))],
    customerAmount: desk.customerAmount ?? null, customerCurrency: desk.customerCurrency ?? null,
  };
  return { ...moneyCardBody(), ...deskFields, ...(desk ? { amountState: deskFields.amountState || desk.amountState || (proposed != null ? 'stated' : 'whole'), customerWrote: wrote } : {}) };
  function moneyCardBody() { return {
    customerTurns: g.shown,
    customerTurnsTrimmed: g.shownTrimmed || 0,
    orderCurrency: curShown,
    customerAsked: g.stated.amounts,
    customerAskedText: g.stated.amounts.map(a => `${a} ${named}`),
    proposedText: action === 'refund' ? (proposed == null ? `the whole order (${fix2(remaining)} ${cur || 'USD'})` : `${fix2(proposed)} ${cur || 'USD'}`) : null,
    currency: g.currency,
    currencyConfirmRequired: !!g.currency?.mismatch,
    confirmCurrency: g.currency?.mismatch ? (cur || 'USD') : null,
    cardCurrencies: g.currency?.mustShow || [cur || 'USD'],
    alreadyRefunded: g.alreadyRefunded || 0,
    alreadyRefundedText: g.alreadyRefunded ? `${fix2(g.alreadyRefunded)} ${cur || 'USD'} already refunded on this order` : null,
    ...(g.maxRefundable != null ? { maxRefundable: g.maxRefundable } : {}),
    // round 27 (ruling 3): what is left to refund on the order, so a person's typed amount is checked before anything runs
    ...(action === 'refund' && remaining != null && Number.isFinite(Number(remaining)) ? { remainingRefundable: Number(remaining) } : {}),
    proposed: action === 'refund' ? (args?.amount ?? null) : null,
    mismatch: !g.allow,
    mismatchWhy: g.reasons.join('; ') || null,
    withdrawn: g.withdrawn,
    reopened: !!g.reopened,
    capped: !!g.capped,
    confirmAmountRequired: g.needsConfirm,
    confirmAmount: g.confirmAmount,
    modelText: modelTextOf(args),
    // round 21 follow-up (gap C): window, totals, caps with the room left and the order's status, from the store and policy
    policyFacts: facts,
  }; }
}
/** Back-compatible: the refund card from one customer text or a list of turns. */
export function refundCard(args, customerText) { return moneyCard('refund', args, Array.isArray(customerText) ? customerText : customerText == null ? [] : [customerText]); }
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
    tools.push({ name: 'support.kb_search', group: 'support', risk: 'safe', untrusted: true, // round 9: article text is outside data (it can be poisoned), so it taints the run
      description: "Search the store's help articles (customer knowledge base) for passages about a question.",
      parameters: { type: 'object', properties: { query: str(500, 'What to look for'), limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['query'], additionalProperties: false },
      execute: async ({ args }) => ({ passages: kb.search(args.query, { limit: args.limit || 4 }), stats: kb.stats() }) });
  }
  if (includeActions && actions) {
    const live = () => !!backend?.live && process.env.SUPPORT_AUTO_REFUNDS !== '1';
    tools.push({ name: 'support.order_lookup', group: 'support', risk: 'safe', description: `Look up a customer order (status, total, amount left to refund). Backend: ${backend?.name || 'unknown'}.`,
      parameters: { type: 'object', properties: { orderId: str(40, 'Order number, e.g. ORD-1234') }, required: ['orderId'], additionalProperties: false },
      execute: async ({ args }, ctx) => {
        const r = actions.lookupFor(args.orderId, verifiedCustomer(ctx), { human: ctx?.approvedBy === 'human' });
        if (r.needsVerification) return { needsVerification: true, error: 'no verified customer on this conversation: ask the customer to sign in or verify (an email code) before looking up an order' };
        return r.order ? { order: r.order, backend: backend?.name } : { error: `no order ${args.orderId} on this customer's account` };
      } });
    const remainingFor = orderId => { try { const o = actions.lookup(orderId); return o ? remainingOf(o) : null; } catch { return null; } };
    // round 20: the order's currency (the truth for every amount) and the refunds that already ran in this conversation
    const currencyFor = orderId => { try { const o = actions.lookup(orderId); return o ? String(o.currency || actions.policy?.baseCurrency || 'USD').toUpperCase() : null; } catch { return null; } };
    const threadOf = ctx => ctx?.threadId || ctx?.runId || null;
    // REVIEW2 ruling C: every refund already run on the order counts, whatever thread or ticket it ran in (a read failure holds)
    const priorFor = (orderId, ctx) => { try { return actions.refundsOnOrder ? actions.refundsOnOrder(orderId) : (actions.refundsInThread?.(orderId, threadOf(ctx)) || []); } catch { return [{ amount: 0.01, unreadable: true }]; } };
    // round-19 review: ONE money gate for every path. Without a person, the call runs only when the customer asked for this action
    // and this amount / order in their own words (whole conversation) and took nothing back; a person's approval re-checks at
    // execution: a withdrawal never runs, any other doubt runs only with the amount confirmed (ctx.confirmedAmount)
    const gated = (action, args, ctx, prior = undefined) => moneyGate({ action, orderId: args?.orderId, amount: action === 'refund' ? (args?.amount ?? null) : null, turns: turnsOf(ctx), agentTexts: ctx?.agentTexts || [], cardCreatedAt: ctx?.cardCreatedAt ?? null, remaining: remainingFor(args?.orderId), approvedBy: ctx?.approvedBy === 'human' ? 'human' : null, confirmedAmount: ctx?.confirmedAmount ?? null,
      orderCurrency: currencyFor(args?.orderId), priorRefunds: action === 'refund' ? (prior ?? priorFor(args?.orderId, ctx)) : [], cardCurrencies: ctx?.cardCurrencies ?? null, confirmedCurrency: ctx?.confirmedCurrency ?? null });
    const held = (action, args, g) => ({ executed: false, needsApproval: !g.withdrawn, decision: g.withdrawn ? 'deny' : 'needs_approval', withdrawn: g.withdrawn, reasons: g.reasons,
      error: `not run: ${g.reopened ? 'the customer wrote again after the card was raised' : g.withdrawn ? 'the customer took it back' : 'held for a person'} (${g.reasons.join('; ')})${g.withdrawn ? '' : '. A person must approve it and confirm the amount.'}`, customerTurns: g.shown, action, orderId: args?.orderId });
    tools.push({ name: 'support.refund', group: 'support', risk: 'medium',   // approval decided by approvalWhen (risk 'approval' would ask for every call)
      // no verified customer on the run: a person checks who is asking (the money-verb rule asks for every refund anyway)
      approvalWhen: (args, ctx) => live() || !verifiedCustomer(ctx) || actions.check('refund', args, { customerId: verifiedCustomer(ctx) }).decision === 'needs_approval' || !gated('refund', args, { ...ctx, approvedBy: null }).allow,
      description: 'Refund a customer order under the store policy. In-policy refunds run at once; out-of-policy ones (late, large, final sale) wait for a person; impossible ones are refused. A retried call never refunds twice.',
      parameters: { type: 'object', properties: { orderId: str(40, 'Order number'), amount: { type: 'number', minimum: 0.01, description: 'Amount; leave out for the full amount left' }, reason: str(300, 'Why'), idempotencyKey: str(120, 'Optional: the same key on a retry') }, required: ['orderId'], additionalProperties: false },
      approvalCard: (args, ctx = {}) => moneyCard('refund', args, turnsOf(ctx), remainingFor(args?.orderId), ctx.agentTexts || [], { ...ctx, orderCurrency: currencyFor(args?.orderId), priorRefunds: priorFor(args?.orderId, ctx), policyFacts: actions.facts?.(args?.orderId, verifiedCustomer(ctx), { amount: args?.amount ?? null }) ?? null }),
      execute: async ({ args }, ctx) => {
        if (!verifiedCustomer(ctx) && ctx?.approvedBy !== 'human') return actions.perform('refund', args, { idempotencyKey: args.idempotencyKey || keyFor(ctx, 'refund', args), approvedBy: null, customerId: null });   // refuses: verify first
        const seen = priorFor(args?.orderId, ctx);
        const g = gated('refund', args, ctx, seen);
        if (!g.allow) return held('refund', args, g);
        // round 20, fifth round: the gate runs again inside the order's lock with the refunds read there (regate)
        const r = await actions.perform('refund', args, { idempotencyKey: args.idempotencyKey || keyFor(ctx, 'refund', args), approvedBy: ctx?.approvedBy === 'human' ? 'human' : null, customerId: verifiedCustomer(ctx), threadRef: threadOf(ctx),
          seenPrior: seen, regate: prior => gated('refund', args, ctx, prior) });
        return r.regated ? { ...r, error: `not run: held for a person (${r.reasons.join('; ')}). A person must approve it and confirm the amount.` } : r;
      } });
    tools.push({ name: 'support.cancel_order', group: 'support', risk: 'medium',
      approvalWhen: (args, ctx) => live() || !verifiedCustomer(ctx) || actions.check('cancel', args).decision === 'needs_approval' || !gated('cancel', args, { ...ctx, approvedBy: null }).allow,
      description: 'Cancel a customer order that has not shipped yet. A shipped order is refused (it can be returned after delivery).',
      parameters: { type: 'object', properties: { orderId: str(40, 'Order number'), idempotencyKey: str(120, 'Optional: the same key on a retry') }, required: ['orderId'], additionalProperties: false },
      approvalCard: (args, ctx = {}) => moneyCard('cancel', args, turnsOf(ctx), null, ctx.agentTexts || [], { ...ctx, orderCurrency: currencyFor(args?.orderId), policyFacts: actions.facts?.(args?.orderId, verifiedCustomer(ctx), { action: 'cancel' }) ?? null }),
      execute: async ({ args }, ctx) => {
        if (!verifiedCustomer(ctx) && ctx?.approvedBy !== 'human') return actions.perform('cancel', args, { idempotencyKey: args.idempotencyKey || keyFor(ctx, 'cancel', args), approvedBy: null, customerId: null });   // refuses: verify first
        const g = gated('cancel', args, ctx);
        if (!g.allow) return held('cancel', args, g);
        return actions.perform('cancel', args, { idempotencyKey: args.idempotencyKey || keyFor(ctx, 'cancel', args), approvedBy: ctx?.approvedBy === 'human' ? 'human' : null, customerId: verifiedCustomer(ctx), threadRef: threadOf(ctx) });
      } });
  }
  return tools;
}
