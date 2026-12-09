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
const GROUP_COLS = [['count', 'INTEGER DEFAULT 1'], ['last_at', 'INTEGER'], ['group_key', 'TEXT'], ['escalated_at', 'INTEGER'], ['escalation_level', 'INTEGER DEFAULT 0'], ['armed_at', 'INTEGER']];
export function createStaffAlerts({ db, clock = () => Date.now(), notify = () => {}, sign = true, onEscalate = () => {}, onUpdate = () => {},
  escalateAfterMs = Math.max(60_000, Number(process.env.CHANDRA_ALERT_ESCALATE_MIN || 5) * 60_000), maxEscalations = 2,
  groupWindowMs = Math.max(60_000, Number(process.env.CHANDRA_ALERT_GROUP_MIN || 30) * 60_000), rearmAfterMs = 15 * 60_000 } = {}) {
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
        try { onEscalate(a); } catch (e) { console.error('[staff-alerts] escalate:', e.message); }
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
        try { onUpdate(a); } catch (e) { console.error('[staff-alerts] update:', e.message); }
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
      if (alert && alert.id === id) { try { notify(alert); } catch (e) { console.error('[staff-alerts] notify:', e.message); } }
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
  return { raise, consume, list, get, ack, verify, openCount, checkEscalations, startEscalationTimer };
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
