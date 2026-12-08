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

export function createStaffAlerts({ db, clock = () => Date.now(), notify = () => {}, sign = true } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS fleet_staff_alerts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, priority TEXT NOT NULL, agent_id TEXT,
    run_id TEXT, thread_id TEXT, rule TEXT, lang TEXT, source TEXT, created_at INTEGER NOT NULL, acked_at INTEGER, acked_by TEXT,
    receipt TEXT, deliverable TEXT)`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_fleet_staff_alerts_run ON fleet_staff_alerts(kind, run_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_fleet_staff_alerts_open ON fleet_staff_alerts(acked_at, created_at)');

  const view = r => r && ({ id: r.id, kind: r.kind, priority: r.priority, agentId: r.agent_id, runId: r.run_id, threadId: r.thread_id, rule: r.rule,
    lang: r.lang, source: r.source, createdAt: r.created_at, acknowledged: !!r.acked_at, ackedAt: r.acked_at, ackedBy: r.acked_by, signed: !!r.receipt });

  /** Record an alert (once per run and kind). Returns the alert (existing one when it was already recorded). Never throws. */
  function raise({ kind = 'clinical_emergency', priority = 'urgent', agentId = null, runId = null, threadId = null, rule = null, lang = null, source = 'fleet' } = {}) {
    try {
      const k = s(kind, 60), rid = s(runId);
      if (rid) { const prior = db.prepare('SELECT * FROM fleet_staff_alerts WHERE kind = ? AND run_id = ?').get(k, rid); if (prior) return { ...view(prior), duplicate: true }; }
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
      db.prepare(`INSERT OR IGNORE INTO fleet_staff_alerts (id, kind, priority, agent_id, run_id, thread_id, rule, lang, source, created_at, receipt, deliverable)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, k, s(priority, 20) || 'urgent', s(agentId), rid, s(threadId), s(rule, 80), s(lang, 8), s(source, 40), t,
        receipt ? JSON.stringify(receipt) : null, deliverable);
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
  return { raise, consume, list, get, ack, verify, openCount };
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
