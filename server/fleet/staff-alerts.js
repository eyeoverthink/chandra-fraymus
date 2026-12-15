/**
 * Staff alerts (round-6 audit 2026-12-08): an emergency on a clinical agent was answered with the emergency referral and
 * broadcast as `{ type: 'emergency_referral', priority: 'urgent' }`, but nothing listened. No file in server/ or client/
 * handled it; only the ledger kept it, so the alert reached no person.
 *
 * Now every such event becomes a durable record: one row in `fleet_staff_alerts` (open until a staff member
 * acknowledges it) and one signed SVA-ER/1 receipt (Chandra's key, fleet/receipts.js). The row and the receipt hold the
 * rule id, run, thread, agent and language — never the patient's words (the thread keeps those, behind the usual access).
 * `consume(channel, payload)` is the listener: runtime.js taps its broadcast with it, so an `emergency_referral` from any
 * source is recorded once (one alert per run and kind). `notify(alert)` is told about each new alert; the runtime passes
 * one that broadcasts `{ type: 'staff_alert' }` on the 'fleet' channel, which the client shows as a banner (FleetPanel)
 * and a toast that stays until it is clicked. GET /api/fleet/alerts lists them; POST /api/fleet/alerts/:id/ack closes one.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mintSvaEr1, canonical } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, verifyReceipt } from './receipts.js';

const sha = v => createHash('sha256').update(typeof v === 'string' ? v : canonical(v ?? null)).digest('hex');
const s = (v, n = 200) => (v == null ? null : String(v).slice(0, n));
const ALERT_TYPES = new Map([['emergency_referral', { kind: 'clinical_emergency', priority: 'urgent' }]]);

// Round-8 audit (2026-12-08): 300 raises with no run id made 300 signed alerts and 300 toasts; 300 runs on one thread made
// 300 alerts; nothing escalated an alert nobody acknowledged. Now:
//   * grouping: while an alert is open, a new one of the same kind on the same thread (or, with no thread, from the same
//     agent with the same rule) is folded into it: its count and last-seen time go up, nothing new is signed, and staff
//     are not notified again (one open alert per thread, with a count);
//   * escalation: an alert still open `escalateAfterMs` after it was raised (CHANDRA_ALERT_ESCALATE_MIN, default 5) is
//     escalated once per level: priority 'critical', `onEscalate(alert)` called (the runtime broadcasts a second-tier
//     `staff_alert_escalated` the client shows above everything else); a second level after twice the time. Checked by
//     `checkEscalations()`, which the runtime runs on a timer and every raise also runs.
// Review I6 (2026-12-08): a later emergency folded silently into an open alert (a suicide line hours after a chest-pain
// alert was only a count). Now every fold re-notifies (`onUpdate`, the runtime's `staff_alert_updated` toast), takes the
// latest rule, and re-arms escalation when the alert already reached its last level or was armed more than 15 minutes
// ago; folding happens only within CHANDRA_ALERT_GROUP_MIN (30) of the alert's last line; raises with no thread but a
// run id are never merged (different conversations). Rows already open when the columns are added start at the last
// level, so an upgrade does not escalate old alerts all at once.
// Round-9 audit (2026-12-08): 300 threads made 300 open alerts and, 12 minutes later, 644 critical escalation broadcasts;
// nothing limited the rate across threads. Every alert is still recorded, listed and escalated in its row, but what
// goes OUT is budgeted per fixed window (`budgetWindowMs`, CHANDRA_ALERT_BUDGET_MIN, default 5 minutes):
//   * new-alert and fold notifications (`notify`, `onUpdate`): at most `notifyBudget` (CHANDRA_ALERT_NOTIFY_BUDGET, 20)
//     in all, and at most `perAgentBudget` (CHANDRA_ALERT_AGENT_BUDGET, 10) for one agent, so one flooding agent cannot
//     spend another agent's budget;
//   * escalation broadcasts (`onEscalate`): at most `escalationBudget` (CHANDRA_ALERT_ESCALATE_BUDGET, 10);
//   * past a budget, one summary per window goes to `onStorm` (default: `onEscalate`, the critical tier):
//     { storm: true, kind: 'alert_storm', priority: 'critical', message: 'alert storm: K open alerts', open: K, … }.
// The budget re-arms when the window ends, so an emergency in a quiet period is notified at once. `raise` returns the
// alert with `notified` (false when its notification was batched into the storm summary).
const envInt = (name, dflt, min = 1) => Math.max(min, Number(process.env[name]) || dflt);
const GROUP_COLS = [['count', 'INTEGER DEFAULT 1'], ['last_at', 'INTEGER'], ['group_key', 'TEXT'], ['escalated_at', 'INTEGER'], ['escalation_level', 'INTEGER DEFAULT 0'], ['armed_at', 'INTEGER']];
export function createStaffAlerts({ db, clock = () => Date.now(), notify = () => {}, sign = true, onEscalate = () => {}, onUpdate = () => {},
  escalateAfterMs = Math.max(60_000, Number(process.env.CHANDRA_ALERT_ESCALATE_MIN || 5) * 60_000), maxEscalations = 2,
  groupWindowMs = Math.max(60_000, Number(process.env.CHANDRA_ALERT_GROUP_MIN || 30) * 60_000), rearmAfterMs = 15 * 60_000,
  budgetWindowMs = envInt('CHANDRA_ALERT_BUDGET_MIN', 5) * 60_000, notifyBudget = envInt('CHANDRA_ALERT_NOTIFY_BUDGET', 20),
  perAgentBudget = envInt('CHANDRA_ALERT_AGENT_BUDGET', 10), escalationBudget = envInt('CHANDRA_ALERT_ESCALATE_BUDGET', 10), onStorm = null, notifier = null } = {}) {
  // round 14: every alert event also goes to the escalation notifier (log-only stub by default; see createEscalationNotifier below)
  if (notifier) {
    const n0 = notify, e0 = onEscalate, u0 = onUpdate, s0 = onStorm;
    notify = a => { try { n0(a); } finally { notifier.notify('new', a); } };
    onUpdate = a => { try { u0(a); } finally { notifier.notify('updated', a); } };
    onEscalate = a => { try { e0(a); } finally { notifier.notify(a?.storm ? 'storm' : 'escalated', a); } };
    onStorm = s0 ? (s => { try { s0(s); } finally { notifier.notify('storm', s); } }) : null;
  }
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_staff_alerts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, priority TEXT NOT NULL, agent_id TEXT,
    run_id TEXT, thread_id TEXT, rule TEXT, lang TEXT, source TEXT, created_at INTEGER NOT NULL, acked_at INTEGER, acked_by TEXT,
    receipt TEXT, deliverable TEXT)`);
  const cols = db.prepare('PRAGMA table_info(fleet_staff_alerts)').all().map(c => c.name);
  const migrating = !cols.includes('escalation_level');
  for (const [c, t] of GROUP_COLS) if (!cols.includes(c)) db.exec(`ALTER TABLE fleet_staff_alerts ADD COLUMN ${c} ${t}`);
  if (migrating) db.prepare('UPDATE fleet_staff_alerts SET escalation_level = ? WHERE acked_at IS NULL').run(maxEscalations);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_fleet_staff_alerts_run ON fleet_staff_alerts(kind, run_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fleet_staff_alerts_open ON fleet_staff_alerts(acked_at, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fleet_staff_alerts_group ON fleet_staff_alerts(group_key, acked_at)');
  // runs folded into an open alert (so the same run is never counted twice: the runtime raises, then its broadcast does)
  db.exec('CREATE TABLE IF NOT EXISTS fleet_staff_alert_runs (kind TEXT NOT NULL, run_id TEXT NOT NULL, alert_id TEXT NOT NULL, PRIMARY KEY (kind, run_id))');

  const view = r => r && ({ id: r.id, kind: r.kind, priority: r.priority, agentId: r.agent_id, runId: r.run_id, threadId: r.thread_id, rule: r.rule,
    lang: r.lang, source: r.source, createdAt: r.created_at, acknowledged: !!r.acked_at, ackedAt: r.acked_at, ackedBy: r.acked_by, signed: !!r.receipt,
    count: r.count ?? 1, lastAt: r.last_at ?? r.created_at, escalated: !!r.escalated_at, escalatedAt: r.escalated_at ?? null, escalationLevel: r.escalation_level ?? 0 });
  // a fail-safe alert (judge down, emergency words only) and a confirmed one (a rule, the judge or the embedding layer)
  // are kept apart: a confirmed emergency is never folded into a thread's earlier fail-safe alert (round-7 review)
  const tier = rule => (/^judge\.fail_safe/.test(String(rule || '')) ? 'failsafe' : 'confirmed');
  const groupKey = (k, threadId, agentId, rule, runId) => threadId ? `${k}|thread|${sha(String(threadId)).slice(0, 32)}|${tier(rule)}`
    : runId ? null : `${k}|agent|${agentId || '-'}|${rule || '-'}`;

  // the outgoing budget (fixed window; in memory: a restart starts a fresh window)
  const budget = { start: -Infinity, notify: 0, escalate: 0, agents: new Map(), stormSent: false, suppressed: 0, kindsSeen: new Set(), kindPasses: 0 };
  // r10 audit (2026-12-09): during a storm of one emergency type, a NEW type (a real overdose during a flood of breathing
  // alerts) was recorded and not notified. The first alert of each confirmed emergency type in a window now always goes
  // out, capped by CHANDRA_ALERT_KIND_PASSES (default 25) so a flood of many invented types stays bounded.
  // r11 audit (2026-12-09): a judge-down (fail-safe) alert used to be exempt, and every one of them shared the rule id
  // `judge.fail_safe_emergency`, so a flood of them silenced the next one too. Now the runtime gives each of them the class of its
  // strongest cue (`judge.fail_safe_emergency:suicide`), and a classed fail-safe alert gets the pass like a confirmed type;
  // a bare fail-safe rule (no class) still does not.
  const kindPassMax = envInt('CHANDRA_ALERT_KIND_PASSES', 25);
  const emergencyType = a => {
    if (a && /^judge\.fail_safe(?:_emergency)?[:.][a-z_]+$/.test(String(a.rule || ''))) return String(a.rule);
    if (!a || /^judge\.fail_safe/.test(String(a.rule || ''))) return null;
    const key = String(a.rule || a.kind || '');
    return (/emergen|overdose|suicid|crisis|poison/i.test(`${a.kind} ${a.rule}`) || a.priority === 'critical') ? key : null;
  };
  /** May this notification / escalation go out now? Past the budget it is counted and one storm summary is sent. */
  function gate(channel, alert) {
    const t = clock();
    if (t - budget.start >= budgetWindowMs) Object.assign(budget, { start: t, notify: 0, escalate: 0, stormSent: false, suppressed: 0, kindPasses: 0 }), budget.agents.clear(), budget.kindsSeen.clear();
    const ag = String(alert?.agentId || '-');
    if (channel === 'escalate') {
      if (budget.escalate < escalationBudget) { budget.escalate++; return true; }
    } else {
      const type = emergencyType(alert);
      const n = budget.agents.get(ag) || 0;
      if (budget.notify < notifyBudget && n < perAgentBudget) { budget.notify++; budget.agents.set(ag, n + 1); if (type) budget.kindsSeen.add(type); return true; }
      if (type && !budget.kindsSeen.has(type) && budget.kindPasses < kindPassMax) { budget.kindsSeen.add(type); budget.kindPasses++; return true; }
    }
    budget.suppressed++;
    if (!budget.stormSent) {
      budget.stormSent = true;
      let open = 0; try { open = openCount(); } catch (_) {}
      // the three most common types among the open alerts, so the summary says what the storm is made of (r11 audit)
      let types = [];
      try { types = db.prepare('SELECT COALESCE(rule, kind) AS type, COUNT(*) AS n FROM fleet_staff_alerts WHERE acked_at IS NULL GROUP BY COALESCE(rule, kind) ORDER BY n DESC, type LIMIT 3').all().map(r => ({ type: String(r.type), count: r.n })); } catch (_) { types = []; }
      const summary = { id: `alert-storm-${t}`, storm: true, kind: 'alert_storm', priority: 'critical', open, count: open, types,
        message: `alert storm: ${open} open alerts${types.length ? ` (${types.map(x => `${x.type.replace(/^judge\.fail_safe_emergency:/, 'judge-down ')} x${x.count}`).join(', ')})` : ''}`, reason: channel === 'escalate' ? 'escalation_budget' : (budget.notify >= notifyBudget ? 'notify_budget' : 'agent_budget'),
        agentId: channel === 'escalate' ? null : ag, windowMs: budgetWindowMs, createdAt: t, acknowledged: false };
      try { (onStorm || onEscalate)(summary); } catch (e) { console.error('[staff-alerts] storm:', e.message); }
    }
    return false;
  }

  /** Escalate open alerts left unacknowledged too long (one level per `escalateAfterMs`). Returns the escalated alerts. */
  function checkEscalations() {
    const out = [];
    try {
      const t = clock();
      const rows = db.prepare('SELECT * FROM fleet_staff_alerts WHERE acked_at IS NULL AND COALESCE(escalation_level, 0) < ? AND COALESCE(armed_at, created_at) <= ?').all(maxEscalations, t - escalateAfterMs);
      for (const r of rows) {
        const level = (r.escalation_level || 0) + 1;
        if (t - (r.armed_at ?? r.created_at) < level * escalateAfterMs) continue;
        db.prepare("UPDATE fleet_staff_alerts SET escalated_at = ?, escalation_level = ?, priority = 'critical' WHERE id = ? AND acked_at IS NULL").run(t, level, r.id);
        const a = view(db.prepare('SELECT * FROM fleet_staff_alerts WHERE id = ?').get(r.id));
        out.push(a);
        if (gate('escalate', a)) { try { onEscalate(a); } catch (e) { console.error('[staff-alerts] escalate:', e.message); } }
      }
    } catch (e) { console.error('[staff-alerts] escalations:', e.message); }
    return out;
  }

  /** Record an alert (once per run and kind; folded into the open alert of its thread). Never throws. */
  function raise({ kind = 'clinical_emergency', priority = 'urgent', agentId = null, runId = null, threadId = null, rule = null, lang = null, source = 'fleet' } = {}) {
    try {
      const k = s(kind, 60), rid = s(runId);
      if (rid) {
        const prior = db.prepare('SELECT * FROM fleet_staff_alerts WHERE kind = ? AND run_id = ?').get(k, rid)
          || db.prepare('SELECT a.* FROM fleet_staff_alert_runs r JOIN fleet_staff_alerts a ON a.id = r.alert_id WHERE r.kind = ? AND r.run_id = ?').get(k, rid);
        if (prior) return { ...view(prior), duplicate: true };
      }
      const gk = groupKey(k, s(threadId), s(agentId), s(rule, 80), rid);
      const now = clock();
      const open = gk ? db.prepare('SELECT * FROM fleet_staff_alerts WHERE group_key = ? AND acked_at IS NULL AND COALESCE(last_at, created_at) >= ? ORDER BY created_at DESC LIMIT 1').get(gk, now - groupWindowMs) : null;
      if (open) {
        const armed = open.armed_at ?? open.created_at;
        const rearm = (open.escalation_level || 0) >= maxEscalations || now - armed > rearmAfterMs;
        db.prepare(`UPDATE fleet_staff_alerts SET count = COALESCE(count, 1) + 1, last_at = ?, rule = COALESCE(?, rule)${rearm ? ', armed_at = ?, escalation_level = 0' : ''} WHERE id = ?`)
          .run(...(rearm ? [now, s(rule, 80), now, open.id] : [now, s(rule, 80), open.id]));
        if (rid) db.prepare('INSERT OR IGNORE INTO fleet_staff_alert_runs (kind, run_id, alert_id) VALUES (?, ?, ?)').run(k, rid, open.id);
        checkEscalations();
        const a = { ...view(db.prepare('SELECT * FROM fleet_staff_alerts WHERE id = ?').get(open.id)), grouped: true, rearmed: rearm };
        a.notified = gate('notify', a);
        if (a.notified) { try { onUpdate(a); } catch (e) { console.error('[staff-alerts] update:', e.message); } }
        return a;
      }
      const id = 'alert-' + randomUUID().slice(0, 12), t = clock();
      let receipt = null, deliverable = null;
      if (sign) {
        try {
          const rSan = { alertId: id, kind: k, priority, agentId: s(agentId), runId: rid, threadIdSha256: threadId ? sha(String(threadId)) : null, rule: s(rule, 80), lang: s(lang, 8) };
          const iso = new Date(t).toISOString();
          ({ receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `staff_alert_${id}`, rSan,
            events: [{ kind: 'staff_alert.raised', ts: iso, actor: s(agentId) || 'chandra', data: { kind: k, priority, rule: s(rule, 80), runId: rid } }], keypair: signingKey() }));
        } catch (e) { console.error('[staff-alerts] receipt:', e.message); }
      }
      db.prepare(`INSERT OR IGNORE INTO fleet_staff_alerts (id, kind, priority, agent_id, run_id, thread_id, rule, lang, source, created_at, receipt, deliverable, count, last_at, group_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`).run(id, k, s(priority, 20) || 'urgent', s(agentId), rid, s(threadId), s(rule, 80), s(lang, 8), s(source, 40), t,
        receipt ? JSON.stringify(receipt) : null, deliverable, t, gk);
      const row = db.prepare('SELECT * FROM fleet_staff_alerts WHERE id = ?').get(id) || (rid ? db.prepare('SELECT * FROM fleet_staff_alerts WHERE kind = ? AND run_id = ?').get(k, rid) : null);
      const alert = view(row);
      if (alert && alert.id === id) {
        alert.notified = gate('notify', alert);
        if (alert.notified) { try { notify(alert); } catch (e) { console.error('[staff-alerts] notify:', e.message); } }
      }
      return alert;
    } catch (e) { console.error('[staff-alerts] raise:', e.message); return null; }
  }

  /** The broadcast listener: an `emergency_referral` (or other alert type) on the 'fleet' channel becomes an alert. */
  function consume(channel, payload) {
    if (channel !== 'fleet' || !payload || !ALERT_TYPES.has(payload.type)) return null;
    const t = ALERT_TYPES.get(payload.type);
    return raise({ kind: t.kind, priority: payload.priority || t.priority, agentId: payload.agentId, runId: payload.runId, threadId: payload.threadId, rule: payload.rule, lang: payload.lang, source: 'broadcast' });
  }

  function list({ open = false, limit = 50 } = {}) {
    const n = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
    return db.prepare(`SELECT * FROM fleet_staff_alerts ${open ? 'WHERE acked_at IS NULL' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(n).map(view);
  }
  const get = id => view(db.prepare('SELECT * FROM fleet_staff_alerts WHERE id = ?').get(String(id)));
  /** Acknowledge an alert (a staff member saw it and is acting). Returns the alert, or null when there is none. */
  function ack(id, by = 'staff') {
    const r = db.prepare('UPDATE fleet_staff_alerts SET acked_at = ?, acked_by = ? WHERE id = ? AND acked_at IS NULL').run(clock(), s(by, 120) || 'staff', String(id));
    const a = get(id);
    return a ? { ...a, changed: r.changes > 0 } : null;
  }
  function verify(id) {
    const r = db.prepare('SELECT receipt, deliverable FROM fleet_staff_alerts WHERE id = ?').get(String(id));
    if (!r?.receipt) return { outcome: 'no_receipt' };
    return verifyReceipt(JSON.parse(r.receipt), r.deliverable);
  }
  const openCount = () => db.prepare('SELECT COUNT(*) AS n FROM fleet_staff_alerts WHERE acked_at IS NULL').get().n;
  let timer = null;
  /** Run checkEscalations every `everyMs` (unref'd); returns a stop function. */
  function startEscalationTimer(everyMs = 30_000) {
    if (timer) return () => { clearInterval(timer); timer = null; };
    timer = setInterval(checkEscalations, Math.max(1000, everyMs)); timer.unref?.();
    return () => { clearInterval(timer); timer = null; };
  }
  /** The outgoing budget's state in this window (counts only). */
  const budgetState = () => ({ windowStart: Number.isFinite(budget.start) ? budget.start : null, windowMs: budgetWindowMs, notified: budget.notify, escalated: budget.escalate,
    suppressed: budget.suppressed, storm: budget.stormSent, limits: { notifyBudget, perAgentBudget, escalationBudget } });
  return { raise, consume, list, get, ack, verify, openCount, checkEscalations, startEscalationTimer, budgetState };
}

export function installStaffAlertRoutes(app, getAlerts) {
  const wrap = fn => (req, res, next) => { try { fn(req, res); } catch (e) { next(e); } };
  app.get('/api/fleet/alerts', wrap((req, res) => { const a = getAlerts(); res.json({ open: a.openCount(), alerts: a.list({ open: req.query.open === '1' || req.query.open === 'true', limit: req.query.limit }) }); }));
  app.post('/api/fleet/alerts/:id/ack', wrap((req, res) => {
    // who acknowledged: the authenticated principal, never a name from the request body (review M1)
    const by = req.principal?.userId ? String(req.principal.userId).slice(0, 120) : 'loopback';
    const a = getAlerts().ack(req.params.id, by);
    if (!a) return res.status(404).json({ error: 'no such alert' });
    res.json(a);
  }));
  app.get('/api/fleet/alerts/:id/verify', wrap((req, res) => res.json(getAlerts().verify(req.params.id))));
}

// ── Round 14 (2026-12-09): the escalation notifier ─────────────────────────────────────────────────────────────────────────────
// Round 14: an emergency alert nobody acknowledged reached only the local WebSocket console. The notifier is the seam where a pager,
// SMS or phone adapter plugs in LATER. Today it is an interface plus a log-only stub, and NOTHING LEAVES THIS MACHINE: an adapter that
// declares `offMachine: true` is skipped (and the skip recorded) unless the owner has set CHANDRA_ALERT_OFFMACHINE=1 on purpose.
//   adapter  = { name, offMachine?: boolean, send(message) -> any | Promise }   (message: see below)
//   message  = { event: 'new' | 'updated' | 'escalated' | 'storm', alertId, kind, priority, rule, agentId, level, count, createdAt, at }
// A message holds ids, a rule id and counts, never the patient's words (the alert row never had them). Each delivery attempt is kept
// in a bounded outbox: { event, alertId, adapter, at, delivered, skipped?, error? }.
export function createLogAdapter({ sink = null, log = line => console.log(line) } = {}) {
  return {
    name: 'log', offMachine: false,
    send(m) {
      const line = `[alert-notifier] ${m.event} ${m.priority || ''} ${m.kind || ''} rule=${m.rule || '-'} level=${m.level ?? 0} count=${m.count ?? 1} id=${m.alertId}`.replace(/\s+/g, ' ').trim();
      if (sink) sink.push({ ...m, line }); else log(line);
      return { logged: true };
    },
  };
}
export function createEscalationNotifier({ adapters = null, allowOffMachine = process.env.CHANDRA_ALERT_OFFMACHINE === '1', clock = () => Date.now(), maxOutbox = 200, timeoutMs = 5000, log = line => console.log(line) } = {}) {
  const list = (adapters && adapters.length ? adapters : [createLogAdapter({ log })]).filter(a => a && typeof a.send === 'function');
  const outbox = [];
  const keep = r => { outbox.push(r); if (outbox.length > maxOutbox) outbox.shift(); return r; };
  const messageOf = (event, a) => ({ event, alertId: String(a?.id ?? ''), kind: a?.kind || null, priority: a?.priority || null, rule: a?.rule || null, agentId: a?.agentId || null,
    level: a?.escalationLevel ?? 0, count: a?.count ?? 1, createdAt: a?.createdAt ?? null, at: clock() });
  /** Tell every adapter. Never throws; resolves to the delivery records (the log stub is done before this returns). */
  function notify(event, alert) {
    const m = messageOf(event, alert);
    const done = [];
    for (const ad of list) {
      const rec = { event, alertId: m.alertId, adapter: ad.name || 'adapter', at: m.at, delivered: false };
      if (ad.offMachine && !allowOffMachine) { rec.skipped = 'off-machine adapters are not enabled'; keep(rec); done.push(Promise.resolve(rec)); continue; }
      try {
        const r = ad.send(m);
        if (r && typeof r.then === 'function') {
          done.push(Promise.race([r, new Promise((_, rej) => setTimeout(() => rej(new Error('adapter timeout')), timeoutMs).unref?.())])
            .then(() => { rec.delivered = true; return keep(rec); }, e => { rec.error = String(e?.message || e).slice(0, 120); return keep(rec); }));
        } else { rec.delivered = true; keep(rec); done.push(Promise.resolve(rec)); }
      } catch (e) { rec.error = String(e?.message || e).slice(0, 120); keep(rec); done.push(Promise.resolve(rec)); }
    }
    return Promise.all(done);
  }
  return { notify, outbox: () => outbox.slice(), adapters: () => list.map(a => ({ name: a.name, offMachine: !!a.offMachine })) };
}
