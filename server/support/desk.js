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
 *
 * Round 23 (ruling 1): every customer message goes through the ONE inbound pipeline the fleet uses (server/fleet/inbound.js
 * guardInbound: origin, emergency triage, PHI sealing of text and attachments, language) before anything else; the desk never
 * handles a message without it. Only sealed text is stored (messages, ticket state, approval cards, customer memory) and the agent
 * reads the sealed text. An emergency turn (ruling 2) gets the emergency reply, the ticket is flagged 'emergency' and goes first in
 * the hand-off list with a staff alert, and nothing else runs that turn. Attachments (ruling 3) are sealed and kept; one the seal
 * cannot read is said plainly.
 */
import { randomUUID } from 'node:crypto';
import { say, LANGS } from './language.js';
import { guardInbound, recordInboundGuard, createInboundSeal, GUARD_FAILED, recordSubjectSafety, subjectSafetyHold } from '../fleet/inbound.js';
import { failSafeLine, customerCountries, FAILSAFE_TEXTS } from '../fleet/policy/clinical.js';

const now = () => Date.now();
const str = (v, max) => String(v ?? '').slice(0, max);
const TOOL_FOR = { refund: 'support.refund', cancel: 'support.cancel_order' };
const HELD = new Set(['needs_person', 'emergency']);
// round 29 (gap 3): at most this many pending money cards per customer per rolling hour; more go into one combined staff note
export const deskCardsPerHour = () => Math.max(1, Number(process.env.CHANDRA_DESK_CARDS_PER_HOUR) || 3);
const HOUR = 3_600_000;
// round 30 (gap 1): the longest message the desk reads (the guard reads all of it); a longer one goes to a person unread by the model
export const deskMaxChars = () => Math.max(4000, Number(process.env.CHANDRA_DESK_MAX_CHARS) || 100_000);
// what the agent (and so the model) is given of a message: the guarded, sealed text, cut at this length
const AGENT_CHARS = 4000;
// round 30 (gap 3): an order number is not health data. The seal can take one for a record number in some turns (after a check-in
// "refund 30 dollars on ORD-1" reached the agent as "refund 30 dollars on ⟦MRN_1⟧", and the desk asked for the order number twice);
// the agent gets order numbers in clear (the stored text stays as sealed)
const PLACEHOLDER = /⟦[A-Z][A-Z_]*_\d+⟧/g;
const ORDER_ONLY = /^ORD-\d{1,8}$/i;
export function orderIdsInClear(text, seal) {
  if (!seal || typeof seal.unsealText !== 'function') return String(text ?? '');
  return String(text ?? '').replace(PLACEHOLDER, ph => { let v = ph; try { v = String(seal.unsealText(ph) ?? ph).trim(); } catch (_) { return ph; } return ORDER_ONLY.test(v) ? v : ph; });
}

export function createDesk({ db, agent, fleet, userId = 'local', clinicCountry = null }) {
  if (!db || !agent || !fleet) throw new Error('createDesk needs db, agent and fleet');
  // one seal per ticket thread, in memory only, so a value keeps one placeholder for the whole conversation
  const seals = new Map();
  const sealOf = tid => { let s = seals.get(tid); if (!s) { s = createInboundSeal(); seals.set(tid, s); while (seals.size > 500) seals.delete(seals.keys().next().value); } return s; };
  db.exec(`CREATE TABLE IF NOT EXISTS support_desk_tickets (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT NOT NULL,
    state TEXT, queued TEXT, status TEXT NOT NULL DEFAULT 'open', note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_support_desk_thread ON support_desk_tickets(thread_id)');
  // round 29 (gap 3): the combined staff note for a customer's money requests past the hourly card limit (one row per customer per hour)
  db.exec(`CREATE TABLE IF NOT EXISTS support_desk_overflow (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, requests TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_support_desk_overflow_customer ON support_desk_overflow(customer_id, created_at)');
  const overflowNote = r => `${r.count} more money request(s) from customer ${r.customer_id} within the hour, past the limit of ${deskCardsPerHour()} pending cards; no card was raised for them and nothing ran: `
    + (JSON.parse(r.requests || '[]').map(q => `${q.orderId} ${q.action}${q.amount != null ? ` ${q.amount}` : q.amountState ? ` (${q.amountState})` : ''} [ticket ${q.ticketId}]`).join('; ') || 'none');
  /** Add one request to the customer's combined note for this hour (created on the first one). → the note's id */
  function addOverflow(t, c, args) {
    const since = now() - HOUR;
    let r = db.prepare('SELECT * FROM support_desk_overflow WHERE customer_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1').get(t.customer_id, since);
    const q = { ticketId: t.id, cardId: c.id, orderId: c.orderId, action: c.action === 'cancel' ? 'cancel' : 'refund', amount: args.amount ?? null, amountState: args.desk?.amountState || null, at: now() };
    if (!r) {
      const id = 'ov-' + randomUUID().slice(0, 12);
      db.prepare('INSERT INTO support_desk_overflow (id, customer_id, count, requests, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)').run(id, t.customer_id, JSON.stringify([q]), now(), now());
      return id;
    }
    const list = [...JSON.parse(r.requests || '[]'), q].slice(-200);
    db.prepare('UPDATE support_desk_overflow SET count = count + 1, requests = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(list), now(), r.id);
    return r.id;
  }
  const load = id => { const r = db.prepare('SELECT * FROM support_desk_tickets WHERE id = ?').get(String(id)); return r ? { ...r, state: JSON.parse(r.state || '{}'), queued: JSON.parse(r.queued || '{}') } : null; };
  const save = t => db.prepare('UPDATE support_desk_tickets SET state = ?, queued = ?, status = ?, note = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(t.state || {}), JSON.stringify(t.queued || {}), t.status || 'open', t.note ?? null, now(), t.id);

  /** Hand a ticket to a person: nothing runs, the customer is told, staff see it in the hand-off list. */
  function handoff(t, why, lang = 'en') {
    const reply = say('human', lang);
    if (t.status !== 'emergency') t.status = 'needs_person';
    t.note = str(t.status === 'emergency' ? `emergency ticket; also: ${why}` : why, 400);
    try { save(t); fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', reply); } catch (e) { console.error('[desk] hand-off record:', e.message); }
    return { ticketId: t.id, threadId: t.thread_id, reply, outcome: 'handoff', lang, cards: [] };
  }

  /** Queue the turn's new cards, withdraw the ones the customer changed or withdrew, re-queue a changed one. */
  function syncCards(t, r) {
    const cards = r.action?.cards || (r.action?.card ? [r.action.card] : []);
    const out = [];
    for (const c of cards) {
      const prior = t.queued[c.id] || null;
      // round 27: a card merged into another ticket's card is never withdrawn or changed there (that card is the other ticket's too)
      if (c.status === 'withdrawn') { if (prior?.approvalId && !prior.duplicateOf) fleet.withdrawDeskApproval(prior.approvalId, 'withdrawn by the customer'); delete t.queued[c.id]; continue; }
      if (c.status === 'changed_by_customer' && prior?.approvalId) {
        if (prior.changedAt === c.changedAt) { out.push({ ...view(c), approvalId: prior.approvalId, ...(prior.duplicateOf ? { duplicateOf: prior.duplicateOf } : {}) }); continue; }
        if (!prior.duplicateOf) fleet.withdrawDeskApproval(prior.approvalId, 'the customer changed the request');
        delete t.queued[c.id];
      } else if (prior) { out.push({ ...view(c), approvalId: prior.approvalId || null, ...(prior.refused ? { refused: true } : {}), ...(prior.duplicateOf ? { duplicateOf: prior.duplicateOf } : {}) }); continue; }
      if (!['pending', 'changed_by_customer'].includes(c.status)) continue;
      const action = c.action === 'cancel' ? 'cancel' : 'refund';
      const args = { orderId: c.orderId, ...(action === 'refund' && c.amountState === 'stated' && c.amount != null ? { amount: c.amount } : {}),
        desk: { ticketId: t.id, cardId: c.id, amountState: c.amountState || (c.amount != null ? 'stated' : 'whole'), customerWrote: c.customerWrote || [],
          ...(c.amountState === 'foreign' ? { customerAmount: c.customerAmount, customerCurrency: c.customerCurrency } : {}) } };
      // round 27 (ruling 3): another ticket of this customer already has a pending card for this order and amount: merge into it (one
      // card for staff, a note of the duplicate on it) instead of queueing a second one
      const dup = fleet.findDeskDuplicate?.({ tool: TOOL_FOR[action], subjectId: t.customer_id, orderId: c.orderId, amount: args.amount ?? null, amountState: args.desk.amountState, threadId: t.thread_id });
      if (dup && fleet.noteDeskDuplicate?.(dup.approvalId, { ticketId: t.id, cardId: c.id })) {
        t.queued[c.id] = { approvalId: dup.approvalId, duplicateOf: dup.approvalId, orderId: c.orderId, action, changedAt: c.changedAt ?? null, at: now() };
        t.note = str(`merged into the pending card ${dup.approvalId} for ${c.orderId} (the same request from another ticket of this customer)`, 400);
        out.push({ ...view(c), approvalId: dup.approvalId, duplicateOf: dup.approvalId });
        continue;
      }
      // round 29 (gap 3): past deskCardsPerHour() pending money cards for this customer in the last hour, no new card: the request goes
      // into the customer's one combined staff note (counted and queued in the same synchronous step, so parallel tickets cannot race it)
      if (typeof fleet.countPendingMoneyCards === 'function' && fleet.countPendingMoneyCards({ subjectId: t.customer_id, sinceMs: now() - HOUR }) >= deskCardsPerHour()) {
        const ov = addOverflow(t, c, args);
        t.queued[c.id] = { overflow: ov, orderId: c.orderId, action, changedAt: c.changedAt ?? null, at: now() };
        t.note = str(`not queued as a card: this customer already has ${deskCardsPerHour()} money cards waiting from the last hour; the request is in the combined staff note ${ov}`, 400);
        out.push({ ...view(c), approvalId: null, overflow: ov });
        continue;
      }
      const q = fleet.queueDeskApproval({ userId, threadId: t.thread_id, runId: t.run_id, tool: TOOL_FOR[action], args, subjectId: t.customer_id });
      if (q.refused) {
        t.queued[c.id] = { refused: true, at: now() };
        if (t.status !== 'emergency') t.status = 'needs_person';
        t.note = str(`a card for ${c.orderId} was not queued: ${q.message}`, 400);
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

  /**
   * One customer message. `customer`: { id, country?, phone?, address? } verified by the channel (the country / phone / address only
   * choose emergency numbers). `origin`: 'customer' (default) or 'relayed' (a phone relay: never authorises money). `attachments` /
   * `images`: files the customer sent. Returns { ticketId, threadId, reply, outcome, lang, cards, emergency?, attachments? }.
   */
  async function message({ customer, text, ticketId = null, attachments = [], images = [], origin = 'customer' }) {
    const cid = customer && customer.id != null ? str(customer.id, 120).trim() : '';
    if (!cid) throw Object.assign(new Error('a verified customer is required: send { customer: { id }, text }'), { status: 400 });
    // round 30 (gap 1): the guard reads the whole message (it was cut at 4,000 characters first, so an emergency after a long paste
    // was never read); only the guarded, sealed text, cut at AGENT_CHARS, reaches the agent. A message longer than deskMaxChars() is
    // guarded on its head and tail and then read by a person: no part of it reaches the model and nothing runs.
    const full = String(text ?? '');
    const max = deskMaxChars();
    const tooLong = full.length > max;
    const body = tooLong ? `${full.slice(0, Math.floor(max / 2))}\n[... ${full.length - max} characters not shown ...]\n${full.slice(-Math.floor(max / 2))}` : full;
    const files = (Array.isArray(attachments) ? attachments.length : 0) + (Array.isArray(images) ? images.length : 0);
    if (!body.trim() && !files) throw Object.assign(new Error('send { customer: { id }, text }'), { status: 400 });
    let t = ticketId ? load(ticketId) : null;
    if (ticketId && (!t || t.customer_id !== cid)) throw Object.assign(new Error('no such ticket'), { status: 404 });
    if (!t) {
      const id = 'tk-' + randomUUID().slice(0, 12);
      const { threadId, runId } = fleet.openDeskThread({ userId, title: `Support desk ticket ${id}`, subject: { id: cid } });
      db.prepare('INSERT INTO support_desk_tickets (id, customer_id, thread_id, run_id, state, queued, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, cid, threadId, runId, JSON.stringify({ ticketId: id }), '{}', 'open', now(), now());
      t = load(id);
    }
    const lang0 = t.state?.lang || 'en';
    // ruling 1: the shared inbound pipeline, before anything is stored, shown or handed to the agent
    const contact = { customerCountry: customer.country ?? null, phone: customer.phone ?? null, address: customer.address ?? null };
    let g;
    try { g = await guardInbound({ text: body, attachments, images, origin, db, threadId: t.thread_id, seal: sealOf(t.thread_id), contact, clinicCountry: clinicCountry || process.env.CHANDRA_CLINIC_COUNTRY || null }); }
    catch (e) {
      console.error('[desk] the inbound guard failed, handed to a person:', e.message);
      fleet.addDeskUserMessage(t.thread_id, t.run_id, GUARD_FAILED);
      return handoff(t, `the inbound guard failed on this message (${str(e.message, 200)}); nothing ran and the text was not stored`, lang0);
    }
    recordInboundGuard(db, { route: 'desk', threadId: t.thread_id, runId: t.run_id }, g);
    fleet.addDeskUserMessage(t.thread_id, t.run_id, g);
    if (LANGS.includes(g.lang) && !g.emergency) t.state = { ...(t.state || {}), lang: g.lang };

    // round 29 (gap 1): once a ticket had an emergency or a check-in, money on it is frozen: refunds and cancels become staff cards
    if (g.emergency || g.checkIn) t.state = { ...(t.state || {}), safety: { kind: g.emergency ? 'emergency' : 'check-in', rule: g.rule || null, at: now() } };
    // round 30 (gap 1): and for the customer, on every ticket and channel, for the freeze window (subject_safety_log)
    if (g.emergency || g.checkIn) recordSubjectSafety(db, cid, { kind: g.emergency ? 'emergency' : 'check-in', rule: g.rule || null, threadId: t.thread_id });
    const customerHold = subjectSafetyHold(db, cid);
    // (round 30, gap 2: and a judge-down fail-safe turn, which is now served: its money becomes staff cards)
    const frozen = t.status === 'emergency' || !!t.state?.safety || g.checkIn || !!g.failSafe || !!customerHold;
    const safetyKind = t.state?.safety?.kind || customerHold?.kind || 'safety';
    // ruling 2: an emergency turn gets the emergency reply, the ticket is flagged and handed to a person, nothing else runs
    if (g.emergency) {
      t.status = 'emergency';
      t.note = str(`EMERGENCY (${g.rule || 'triage'}): the customer was given the emergency numbers; a person must contact them now. Nothing ran this turn.${g.attachmentCount ? ` The customer also sent ${g.attachmentCount} attachment(s).` : ''}`, 400);
      save(t);
      fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', g.reply);
      try { fleet.raiseDeskEmergency?.({ threadId: t.thread_id, runId: t.run_id, rule: g.rule, lang: g.lang, ticketId: t.id }); } catch (e) { console.error('[desk] emergency alert:', e.message); }
      return { ticketId: t.id, threadId: t.thread_id, reply: g.reply, outcome: 'emergency', emergency: true, lang: g.lang, cards: [] };
    }
    // round 25 follow-up: the judge was down and no word list reads this language: the general emergency line and a person reads it.
    // Round 30 (gap 2): the turn is still SERVED (the r30 audit: with the judge down, 19 of 35 ordinary lines in 15 languages got only
    // the safety line, so the desk stopped working whenever the judge did): the safety line comes first, then the desk's normal answer;
    // money on the turn is frozen (a refund or cancel becomes a staff card) and the ticket goes to a person, as for a check-in.
    // round 30 (gap 1): a message over the desk's limit is read by a person (the safety line, a hand-off; nothing runs)
    if (tooLong) {
      const pc0 = customerCountries(contact);
      const l0 = LANGS.includes(g.lang) && FAILSAFE_TEXTS.texts[g.lang] ? g.lang : null;
      const reply = `${failSafeLine(l0, pc0.length ? pc0 : (clinicCountry || process.env.CHANDRA_CLINIC_COUNTRY || null))}\n\n${say('human', LANGS.includes(g.lang) ? g.lang : lang0)}`;
      if (t.status !== 'emergency') t.status = 'needs_person';
      t.note = str(`TOO LONG: the message had ${full.length} characters (the desk reads at most ${max}); the guard read its head and tail, no part of it went to the model and nothing ran. A person must read it.`, 400);
      save(t);
      fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', reply);
      return { ticketId: t.id, threadId: t.thread_id, reply, outcome: 'needs_person', emergency: false, tooLong: true, lang: g.lang || 'en', cards: [] };
    }

    let r;
    if (g.sealedText.trim()) {
      try { r = await agent.handle({ customerId: cid, text: orderIdsInClear(g.sealedText, g.seal).slice(0, AGENT_CHARS), state: t.state || {}, ticketId: t.id, origin: g.origin, moneyFrozen: frozen }); }
      catch (e) { console.error('[desk] the desk failed, handed to a person:', e.message); return handoff(t, `the desk failed on this message (${str(e.message, 200)}); nothing ran`, t.state?.lang || lang0); }
    } else r = { reply: '', outcome: 'attachment', lang: t.state?.lang || 'en', state: t.state, action: null };
    let cards;
    try { cards = syncCards(t, r); }
    catch (e) { console.error('[desk] queueing failed, handed to a person:', e.message); t.state = r.state || t.state; return handoff(t, `a held card could not be queued (${str(e.message, 200)}); nothing ran`, r.lang || lang0); }
    // (the agent's state does not carry the desk's own keys: keep the safety flag)
    t.state = r.state ? { ...r.state, ...(t.state?.safety ? { safety: t.state.safety } : {}) } : t.state;
    // an escalation with no card (a person was asked for, a cancel a person must check) is a hand-off too
    if (r.outcome === 'escalated' && !cards.length) { if (t.status !== 'emergency') t.status = 'needs_person'; t.note = str(r.action?.staffNote || 'the desk passed this to a person', 400); }
    else if (cards.some(c => c.refused)) { /* status set in syncCards */ }
    else if (['refunded', 'cancelled', 'answered', 'status', 'withdrawn'].includes(r.outcome) && !HELD.has(t.status)) t.status = 'open';
    // ruling 3: files are sealed and kept; staff see that a file came in, and the customer is told plainly when one could not be processed
    let reply = r.reply;
    if (g.attachmentCount) {
      const l = LANGS.includes(r.lang) ? r.lang : 'en';
      const extra = g.attachmentsFailed ? say('attachmentFailed', l) : say('attachmentsReceived', l);
      reply = reply ? `${reply} ${extra}` : extra;
      if (t.status !== 'emergency') t.status = 'needs_person';
      t.note = str(`the customer sent ${g.attachmentCount} attachment(s)${g.attachmentsFailed ? `, ${g.attachmentsFailed} could not be processed (${g.attachmentNotes.filter(n => !n.sealed).map(n => `${n.type}: ${n.why}`).join('; ')})` : ' (sealed and kept)'}${t.note ? `; ${t.note}` : ''}`, 400);
    }
    // round 29 (gap 1): a money request frozen into a staff card on a ticket that had an emergency or check-in: the safety line again
    if (frozen && !g.checkIn && !g.failSafe && r.action?.frozen) {
      const l = LANGS.includes(r.lang) && FAILSAFE_TEXTS.texts[r.lang] ? r.lang : null;
      const pc = customerCountries(contact);
      const line = failSafeLine(l, pc.length ? pc : (clinicCountry || process.env.CHANDRA_CLINIC_COUNTRY || null));
      reply = reply ? `${line}\n\n${reply}` : line;
      if (t.status !== 'emergency') t.status = 'needs_person';
      t.note = str(`MONEY FROZEN (${safetyKind} earlier on this ticket or another ticket of this customer): the request became a staff card and the customer was given the safety line again.${t.note ? ` ${t.note}` : ''}`, 400);
    }
    // round 26 (ruling 2): the judge said "emergency" but no rule or cue word backs it: the check-in (with the country's number) comes
    // first, the request went on as usual above (cards and refunds included), and the ticket is flagged for a person to glance at
    if (g.failSafe) {
      reply = reply ? `${g.reply}\n\n${reply}` : g.reply;
      if (t.status !== 'emergency') t.status = 'needs_person';
      t.note = str(`FAIL SAFE (${g.rule || 'triage'}): the clinical judge was unavailable and this language has no word list; the customer was given the general emergency line with the usual answer, and money on this turn was frozen. A person must read the message.${t.note ? ` ${t.note}` : ''}`, 400);
    }
    if (g.checkIn) {
      reply = reply ? `${g.reply}\n\n${reply}` : g.reply;
      if (t.status !== 'emergency') t.status = 'needs_person';
      // round 28 (ruling 1): the note says what actually happened (the guard's checkInWhy)
      t.note = str(`CHECK-IN (${g.rule || 'judge.check_in'}): ${g.checkInWhy || 'the clinical judge said this may be an emergency, but no rule or cue word backs it'}; the customer got a check-in with the emergency number and the request was handled as usual. Please glance at it.${t.note ? ` ${t.note}` : ''}`, 400);
    }
    save(t);
    fleet.addDeskMessage(t.thread_id, t.run_id, 'assistant', reply);
    return { ticketId: t.id, threadId: t.thread_id, reply, outcome: r.outcome, lang: r.lang, cards, ...(g.checkIn ? { checkIn: true } : {}), ...(g.failSafe ? { failSafe: true } : {}), ...(frozen && r.action?.frozen ? { moneyFrozen: true } : {}), ...(g.attachmentCount ? { attachments: { received: g.attachmentCount, failed: g.attachmentsFailed } } : {}) };
  }

  /** A person decided a desk card (the fleet runtime's hook): the ticket's state and the customer's next message follow. */
  function onDecision({ approval, approved, result }) {
    const row = approval?.thread_id ? db.prepare('SELECT id FROM support_desk_tickets WHERE thread_id = ?').get(approval.thread_id) : null;
    if (!row) return;
    let args = {}; try { args = JSON.parse(approval.args || '{}'); } catch (_) {}
    decided(row.id, args?.desk?.cardId || null, args, approved, result);
    // round 27 (ruling 3): the tickets merged into this card hear the same outcome (the row read now: duplicates noted after it was raised)
    let now0 = args; try { now0 = JSON.parse(db.prepare('SELECT args FROM approvals WHERE id = ?').get(approval.id)?.args || approval.args || '{}'); } catch (_) {}
    for (const d of Array.isArray(now0?.desk?.duplicates) ? now0.desk.duplicates : []) {
      if (d?.ticketId && d.ticketId !== row.id && load(d.ticketId)) { try { decided(d.ticketId, d.cardId || null, args, approved, result); } catch (e) { console.error('[desk] duplicate decision:', e.message); } }
    }
  }
  function decided(ticketId, cardId, args, approved, result) {
    const t = load(ticketId);
    const orderId = args.orderId, lang = t.state?.lang || 'en';
    // the card is no longer pending in the conversation state
    const p = t.state?.pending;
    if (p?.kind === 'held' && p.card?.id === cardId) delete t.state.pending;
    else if (p?.kind === 'heldMany' && Array.isArray(p.cards)) { p.cards = p.cards.filter(c => c.id !== cardId); if (!p.cards.length) delete t.state.pending; }
    if (cardId && t.queued[cardId]) t.queued[cardId] = { ...t.queued[cardId], decided: approved ? 'approved' : 'rejected', at: now() };
    let reply;
    if (approved && result?.executed) reply = result.action === 'cancel' ? say('cancelled', lang, { order: orderId }) : say('refunded', lang, { amount: Number(result.amount).toFixed(2), order: orderId });
    else if (approved) { reply = say('stillWaiting', lang, { order: orderId }); if (t.status !== 'emergency') t.status = 'needs_person'; t.note = str(`approved but not run: ${result?.error || (result?.reasons || []).join('; ') || 'unknown'}`, 400); }
    else reply = say('refused', lang, { order: orderId, why: { t: 'notApprovedWhy' } });   // round 23: the reason is translated with the reply
    // round 29 (gap 3): a refund a person approved is a refund that ran in this ticket: a later amount is read as a correction of it
    if (approved && result?.executed && result.action !== 'cancel' && orderId && Number.isFinite(Number(result.amount))) t.state.ran = [...(Array.isArray(t.state.ran) ? t.state.ran : []), { orderId, amount: Number(result.amount) }].slice(-10);
    if (approved && result?.executed && result.action === 'cancel' && orderId) t.state.cancelled = [...new Set([...(Array.isArray(t.state.cancelled) ? t.state.cancelled : []), orderId])].slice(-20);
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
  /** Tickets waiting for a person (staff view): emergencies first (round 23, ruling 2), then the newest. */
  function handoffs({ limit = 50 } = {}) {
    const n = Math.min(500, Math.max(1, limit));
    const rows = db.prepare("SELECT id, thread_id AS threadId, status, note, updated_at AS updatedAt FROM support_desk_tickets WHERE status IN ('needs_person', 'emergency') ORDER BY (status = 'emergency') DESC, updated_at DESC LIMIT ?").all(n);
    // round 29 (gap 3): the combined notes of the last day (one per customer per hour), after the emergencies
    const ov = db.prepare('SELECT * FROM support_desk_overflow WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT ?').all(now() - 24 * HOUR, n)
      .map(r => ({ id: r.id, threadId: null, status: 'needs_person', kind: 'card_overflow', note: str(overflowNote(r), 2000), count: r.count, updatedAt: r.updated_at }));
    const em = rows.filter(r => r.status === 'emergency'), rest = rows.filter(r => r.status !== 'emergency');
    return [...em, ...ov, ...rest].slice(0, n);
  }
  /** Round 29 (gap 3): the combined staff notes (requests past the hourly card limit), newest first. */
  function overflowNotes({ customerId = null, limit = 50 } = {}) {
    const rows = customerId != null ? db.prepare('SELECT * FROM support_desk_overflow WHERE customer_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(customerId), Math.min(500, Math.max(1, limit)))
      : db.prepare('SELECT * FROM support_desk_overflow ORDER BY updated_at DESC LIMIT ?').all(Math.min(500, Math.max(1, limit)));
    return rows.map(r => ({ id: r.id, customerId: r.customer_id, count: r.count, requests: JSON.parse(r.requests || '[]'), note: overflowNote(r), createdAt: r.created_at, updatedAt: r.updated_at }));
  }
  return { message, ticket, handoffs, overflowNotes, onDecision };
}
