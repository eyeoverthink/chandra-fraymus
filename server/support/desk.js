/**
 * Round 22 (ruling 1): the support desk on real customer traffic.
 *
 * A verified customer channel posts each customer message to POST /api/support/desk/messages (behind the same /api auth as
 * POST /api/fleet/runs: a write needs the `run` scope, and the channel names the customer it verified, never the message). The
 * round-21 desk (agent.js: clarifying questions, conversation state, cancel confirmation, one card per order, policy facts) answers.
 *
 *   - Each ticket keeps its state in support_desk_tickets and has one fleet thread (agent 'support-desk'): the customer's lines go in
 *     as origin 'customer', the desk's replies as 'assistant', so staff read the whole conversation in the fleet panel.
 *   - A held card goes into the SAME approval queue the fleet uses (fleet runtime queueDeskApproval: the same cap of 5 per conversation
 *     and 20 per customer, the customer's id on the row). Staff decide it on the existing approval screen (POST /api/fleet/approvals/:id,
 *     which re-runs the one money gate and executes the support tool once, with a receipt). A card the customer changes or withdraws
 *     withdraws its queued approval; a changed card is queued again with the new words.
 *   - Fail closed: if the desk throws (the model pool is down, a store read fails, queueing fails), the message goes to a person:
 *     the ticket is marked needs_person, the customer is told a person will answer, and nothing runs.
 */
import { randomUUID } from 'node:crypto';
import { say } from './language.js';

const now = () => Date.now();
const str = (v, max) => String(v ?? '').slice(0, max);
const TOOL_FOR = { refund: 'support.refund', cancel: 'support.cancel_order' };

export function createDesk({ db, agent, fleet, userId = 'local' }) {
  if (!db || !agent || !fleet) throw new Error('createDesk needs db, agent and fleet');
  db.exec(`CREATE TABLE IF NOT EXISTS support_desk_tickets (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
    state TEXT, queued TEXT, status TEXT NOT NULL DEFAULT 'open', note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_support_desk_thread ON support_desk_tickets(thread_id)');
  const load = id => { const r = db.prepare('SELECT * FROM support_desk_tickets WHERE id = ?').get(String(id)); return r ? { ...r, state: JSON.parse(r.state || '{}'), queued: JSON.parse(r.queued || '{}') } : null; };
  const save = t => db.prepare('UPDATE support_desk_tickets SET state = ?, queued = ?, status = ?, note = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(t.state || {}), JSON.stringify(t.queued || {}), t.status || 'open', t.note ?? null, now(), t.id);

  /** Hand a ticket to a person: nothing runs, the customer is told, staff see it in the hand-off list. */
  function handoff(t, why, lang = 'en') {
    const reply = say('human', lang);
    t.status = 'needs_person'; t.note = str(why, 400);
    try { save(t); fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', reply); } catch (e) { console.error('[desk] hand-off record:', e.message); }
    return { ticketId: t.id, threadId: t.thread_id, reply, outcome: 'handoff', lang, cards: [] };
  }

  /** Queue the turn's new cards, withdraw the ones the customer changed or withdrew, re-queue a changed one. */
  function syncCards(t, r) {
    const cards = r.action?.cards || (r.action?.card ? [r.action.card] : []);
    const out = [];
    for (const c of cards) {
      const prior = t.queued[c.id] || null;
      if (c.status === 'withdrawn') { if (prior?.approvalId) fleet.withdrawDeskApproval(prior.approvalId, 'withdrawn by the customer'); delete t.queued[c.id]; continue; }
      if (c.status === 'changed_by_customer' && prior?.approvalId) {
        if (prior.changedAt === c.changedAt) { out.push({ ...view(c), approvalId: prior.approvalId }); continue; }
        fleet.withdrawDeskApproval(prior.approvalId, 'the customer changed the request'); delete t.queued[c.id];
      } else if (prior) { out.push({ ...view(c), approvalId: prior.approvalId || null, ...(prior.refused ? { refused: true } : {}) }); continue; }
      if (!['pending', 'changed_by_customer'].includes(c.status)) continue;
      const action = c.action === 'cancel' ? 'cancel' : 'refund';
      const args = { orderId: c.orderId, ...(action === 'refund' && c.amountState === 'stated' && c.amount != null ? { amount: c.amount } : {}),
        desk: { ticketId: t.id, cardId: c.id, amountState: c.amountState || (c.amount != null ? 'stated' : 'whole'), customerWrote: c.customerWrote || [],
          ...(c.amountState === 'foreign' ? { customerAmount: c.customerAmount, customerCurrency: c.customerCurrency } : {}) } };
      const q = fleet.queueDeskApproval({ userId, threadId: t.thread_id, runId: t.run_id, tool: TOOL_FOR[action], args, subjectId: t.customer_id });
      if (q.refused) {
        t.queued[c.id] = { refused: true, at: now() };
        t.status = 'needs_person'; t.note = str(`a card for ${c.orderId} was not queued: ${q.message}`, 400);
        out.push({ ...view(c), approvalId: null, refused: true });
      } else {
        t.queued[c.id] = { approvalId: q.approvalId, orderId: c.orderId, action, changedAt: c.changedAt ?? null, at: now() };
        out.push({ ...view(c), approvalId: q.approvalId });
      }
    }
    return out;
  }
  const view = c => ({ cardId: c.id, orderId: c.orderId, action: c.action || 'refund', amount: c.amount ?? null, amountState: c.amountState || null, currency: c.currency || null,
    ...(c.amountState === 'foreign' ? { customerAmount: c.customerAmount, customerCurrency: c.customerCurrency } : {}), status: c.status });

  /** One customer message. `customer`: { id } verified by the channel. Returns { ticketId, threadId, reply, outcome, lang, cards }. */
  async function message({ customer, text, ticketId = null }) {
    const cid = customer && customer.id != null ? str(customer.id, 120).trim() : '';
    if (!cid) throw Object.assign(new Error('a verified customer is required: send { customer: { id }, text }'), { status: 400 });
    const body = str(text, 4000);
    if (!body.trim()) throw Object.assign(new Error('send { customer: { id }, text }'), { status: 400 });
    let t = ticketId ? load(ticketId) : null;
    if (ticketId && (!t || t.customer_id !== cid)) throw Object.assign(new Error('no such ticket'), { status: 404 });
    if (!t) {
      const id = 'tk-' + randomUUID().slice(0, 12);
      const { threadId, runId } = fleet.openDeskThread({ userId, title: `Support desk ticket ${id}`, subject: { id: cid } });
      db.prepare('INSERT INTO support_desk_tickets (id, customer_id, thread_id, run_id, state, queued, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, cid, threadId, runId, JSON.stringify({ ticketId: id }), '{}', 'open', now(), now());
      t = load(id);
    }
    fleet.addDeskMessage(t.thread_id, t.run_id, 'user', body, 'customer');
    const lang0 = t.state?.lang || 'en';
    let r;
    try { r = await agent.handle({ customerId: cid, text: body, state: t.state || {}, ticketId: t.id }); }
    catch (e) { console.error('[desk] the desk failed, handed to a person:', e.message); return handoff(t, `the desk failed on this message (${str(e.message, 200)}); nothing ran`, lang0); }
    let cards;
    try { cards = syncCards(t, r); }
    catch (e) { console.error('[desk] queueing failed, handed to a person:', e.message); t.state = r.state || t.state; return handoff(t, `a held card could not be queued (${str(e.message, 200)}); nothing ran`, r.lang || lang0); }
    t.state = r.state || t.state;
    // an escalation with no card (a person was asked for, a cancel a person must check) is a hand-off too
    if (r.outcome === 'escalated' && !cards.length) { t.status = 'needs_person'; t.note = str(r.action?.staffNote || 'the desk passed this to a person', 400); }
    else if (cards.some(c => c.refused)) { /* status set in syncCards */ }
    else if (['refunded', 'cancelled', 'answered', 'status', 'withdrawn'].includes(r.outcome) && t.status !== 'needs_person') t.status = 'open';
    save(t);
    fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', r.reply);
    return { ticketId: t.id, threadId: t.thread_id, reply: r.reply, outcome: r.outcome, lang: r.lang, cards };
  }

  /** A person decided a desk card (the fleet runtime's hook): the ticket's state and the customer's next message follow. */
  function onDecision({ approval, approved, result }) {
    const row = approval?.thread_id ? db.prepare('SELECT id FROM support_desk_tickets WHERE thread_id = ?').get(approval.thread_id) : null;
    if (!row) return;
    const t = load(row.id);
    let args = {}; try { args = JSON.parse(approval.args || '{}'); } catch (_) {}
    const cardId = args?.desk?.cardId || null, orderId = args.orderId, lang = t.state?.lang || 'en';
    // the card is no longer pending in the conversation state
    const p = t.state?.pending;
    if (p?.kind === 'held' && p.card?.id === cardId) delete t.state.pending;
    else if (p?.kind === 'heldMany' && Array.isArray(p.cards)) { p.cards = p.cards.filter(c => c.id !== cardId); if (!p.cards.length) delete t.state.pending; }
    if (cardId && t.queued[cardId]) t.queued[cardId] = { ...t.queued[cardId], decided: approved ? 'approved' : 'rejected', at: now() };
    let reply;
    if (approved && result?.executed) reply = result.action === 'cancel' ? say('cancelled', lang, { order: orderId }) : say('refunded', lang, { amount: Number(result.amount).toFixed(2), order: orderId });
    else if (approved) { reply = say('stillWaiting', lang, { order: orderId }); t.status = 'needs_person'; t.note = str(`approved but not run: ${result?.error || (result?.reasons || []).join('; ') || 'unknown'}`, 400); }
    else reply = say('refused', lang, { order: orderId, why: 'a team member reviewed it and did not approve it' });
    if (Array.isArray(t.state.agentTexts)) t.state.agentTexts = [...t.state.agentTexts, reply].slice(-20);
    save(t);
    fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', reply);
  }
  fleet.setDeskDecisionHook?.(onDecision);

  /** A ticket for its customer: { id, status, note, messages } (null when it is not this customer's). */
  function ticket(id, customerId) {
    const t = load(id);
    if (!t || (customerId != null && t.customer_id !== String(customerId))) return null;
    const messages = db.prepare("SELECT role, content, created_at AS at FROM messages WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY id").all(t.thread_id);
    return { id: t.id, threadId: t.thread_id, status: t.status, note: t.note, pending: t.state?.pending?.kind || null, messages };
  }
  /** Tickets waiting for a person (staff view). */
  function handoffs({ limit = 50 } = {}) {
    return db.prepare("SELECT id, thread_id AS threadId, status, note, updated_at AS updatedAt FROM support_desk_tickets WHERE status = 'needs_person' ORDER BY updated_at DESC LIMIT ?").all(Math.min(500, Math.max(1, limit)));
  }
  return { message, ticket, handoffs, onDecision };
}
