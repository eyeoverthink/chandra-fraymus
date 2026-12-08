/**
 * Patient appointment scheduler (round-6 audit 2026-12-08: Solace's `calendar.schedule` was the social-media content
 * calendar, so the clinic agent could not book a real visit). Local and DB-backed, no outside service:
 *
 *   clinic_providers     id, name, timezone (IANA, e.g. America/Los_Angeles), active
 *   clinic_slots         id, provider_id, start_at / end_at (UTC ms), unique per provider and start
 *   clinic_appointments  id, slot_id, provider_id, patient_ref, reason, status booked|cancelled|rescheduled, receipt
 *
 * No double booking: a partial unique index allows one `booked` appointment per slot, and booking runs in a
 * transaction, so two racing calls cannot both win. Time zones: a provider's working hours are given in the provider's
 * own zone (09:00 in Los Angeles) and stored in UTC; listings show both the UTC instant and the provider-local time.
 * A slot in the past cannot be booked. Each booking, cancellation and reschedule gets a signed SVA-ER/1 receipt
 * (Chandra's key) holding hashes of the patient reference and reason, never their text.
 *
 * `patientRef` is who the visit is for: in the fleet it is the run's verified subject id (ctx.customerId), never a
 * value the model wrote; with no subject it is what the call gave (often a sealed placeholder such as ⟦NAME_1⟧).
 * An appointment of another patient is "no such appointment" to a run bound to a patient.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mintSvaEr1, canonical } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, verifyReceipt } from '../fleet/receipts.js';

const sha = v => createHash('sha256').update(typeof v === 'string' ? v : canonical(v ?? null)).digest('hex');
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/, TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Is this an IANA time zone this runtime knows? */
export function validTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: String(tz) }); return !!tz; } catch { return false; }
}
const fmtCache = new Map();
function parts(utcMs, tz) {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }); fmtCache.set(tz, f); }
  const o = Object.fromEntries(f.formatToParts(new Date(utcMs)).map(p => [p.type, p.value]));
  return { y: +o.year, mo: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second, weekday: o.weekday };
}
/** The zone's offset from UTC at an instant, in ms (positive east of Greenwich). */
export function tzOffsetMs(utcMs, tz) { const p = parts(utcMs, tz); return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(utcMs / 1000) * 1000; }
/** A wall-clock time in a zone to a UTC instant. DST-correct: an ambiguous fall-back time is its first occurrence, and a
 *  time inside a spring-forward gap (02:30 on the US change day) moves forward by the gap (03:30). */
export function zonedToUtc(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offs = [...new Set([tzOffsetMs(guess - 86_400_000, tz), tzOffsetMs(guess + 86_400_000, tz), tzOffsetMs(guess, tz)])];
  const cands = offs.map(o => guess - o).sort((a, b) => a - b);
  const want = `${y}-${mo}-${d} ${h}:${mi}`;
  const exact = cands.filter(u => { const p = parts(u, tz); return `${p.y}-${p.mo}-${p.d} ${p.h}:${p.mi}` === want; });
  if (exact.length) return exact[0];
  return cands[cands.length - 1];   // a gap: the later reading lands after it (wall time moved forward)
}
/** A UTC instant as provider-local text: { date: 'YYYY-MM-DD', time: 'HH:mm', weekday: 'Tue' }. */
export function localOf(utcMs, tz) {
  const p = parts(utcMs, tz), z = n => String(n).padStart(2, '0');
  return { date: `${p.y}-${z(p.mo)}-${z(p.d)}`, time: `${z(p.h)}:${z(p.mi)}`, weekday: p.weekday };
}

export function createAppointments({ db, clock = () => Date.now(), sign = true } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS clinic_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, timezone TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE IF NOT EXISTS clinic_slots (id TEXT PRIMARY KEY, provider_id TEXT NOT NULL REFERENCES clinic_providers(id), start_at INTEGER NOT NULL, end_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL, UNIQUE (provider_id, start_at))`);
  db.exec(`CREATE TABLE IF NOT EXISTS clinic_appointments (id TEXT PRIMARY KEY, slot_id TEXT NOT NULL REFERENCES clinic_slots(id), provider_id TEXT NOT NULL,
    patient_ref TEXT NOT NULL, reason TEXT, status TEXT NOT NULL, approved_by TEXT, run_id TEXT, replaced_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    receipt TEXT, deliverable TEXT)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_clinic_appt_slot_booked ON clinic_appointments(slot_id) WHERE status = 'booked'`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_clinic_slots_start ON clinic_slots(start_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_clinic_appt_patient ON clinic_appointments(patient_ref, status)');

  const provider = id => db.prepare('SELECT * FROM clinic_providers WHERE id = ?').get(String(id));
  const slotRow = id => db.prepare('SELECT s.*, p.name AS provider_name, p.timezone FROM clinic_slots s JOIN clinic_providers p ON p.id = s.provider_id WHERE s.id = ?').get(String(id));
  const apptRow = id => db.prepare('SELECT * FROM clinic_appointments WHERE id = ?').get(String(id));
  const slotView = r => r && ({ slotId: r.id, providerId: r.provider_id, providerName: r.provider_name, timezone: r.timezone, start: new Date(r.start_at).toISOString(), end: new Date(r.end_at).toISOString(),
    local: { ...localOf(r.start_at, r.timezone), endTime: localOf(r.end_at, r.timezone).time } });
  const apptView = r => { if (!r) return null; const s = slotRow(r.slot_id); return { appointmentId: r.id, status: r.status, slot: slotView(s), reasonGiven: !!r.reason, approvedBy: r.approved_by || null, replacedBy: r.replaced_by || null, signed: !!r.receipt, createdAt: r.created_at }; };

  function mint(id, kind, data, approvedBy) {
    if (!sign) return { receipt: null, deliverable: null };
    try {
      const iso = new Date(clock()).toISOString();
      const events = [...(approvedBy ? [{ kind: 'approval.decided', ts: iso, actor: approvedBy, data: { decision: 'approved' } }] : []), { kind, ts: iso, actor: 'clinic-scheduler', data }];
      const r = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `clinic_${id}_${kind}`, rSan: { appointmentId: id, kind, ...data, approvedBy: approvedBy || null }, events, keypair: signingKey() });
      return { receipt: JSON.stringify(r.receipt), deliverable: r.deliverable };
    } catch (e) { console.error('[clinic] receipt:', e.message); return { receipt: null, deliverable: null }; }
  }

  function addProvider({ id = null, name, timezone }) {
    if (!String(name || '').trim()) throw new Error('a provider needs a name');
    if (!validTimezone(timezone)) throw new Error(`unknown time zone ${timezone}`);
    const pid = String(id || 'prov-' + randomUUID().slice(0, 8));
    db.prepare('INSERT INTO clinic_providers (id, name, timezone, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, timezone = excluded.timezone').run(pid, String(name).slice(0, 120), String(timezone), clock());
    return { id: pid, name: String(name).slice(0, 120), timezone: String(timezone) };
  }

  /** Open slots on a provider-local date between two provider-local times, `minutes` long. Existing ones are kept. */
  function addSlots(providerId, { date, from = '09:00', to = '17:00', minutes = 30 }) {
    const p = provider(providerId);
    if (!p) throw new Error(`no provider ${providerId}`);
    const dm = DATE_RE.exec(String(date)), fm = TIME_RE.exec(String(from)), tm = TIME_RE.exec(String(to));
    if (!dm || !fm || !tm) throw new Error('date is YYYY-MM-DD and times are HH:mm');
    const len = Math.max(5, Math.min(480, parseInt(minutes, 10) || 30));
    const startMin = +fm[1] * 60 + +fm[2], endMin = +tm[1] * 60 + +tm[2];
    const ins = db.prepare('INSERT OR IGNORE INTO clinic_slots (id, provider_id, start_at, end_at, created_at) VALUES (?, ?, ?, ?, ?)');
    const made = [];
    db.transaction(() => {
      for (let m = startMin; m + len <= endMin; m += len) {
        const s = zonedToUtc(+dm[1], +dm[2], +dm[3], Math.floor(m / 60), m % 60, p.timezone), e = s + len * 60_000;
        const id = 'slot-' + randomUUID().slice(0, 12);
        if (ins.run(id, p.id, s, e, clock()).changes) made.push(id);
      }
    })();
    return made.map(id => slotView(slotRow(id)));
  }

  /** Free future slots, optionally on one provider-local date and for one provider. */
  function findSlots({ providerId = null, date = null, limit = 20 } = {}) {
    const n = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const rows = db.prepare(`SELECT s.*, p.name AS provider_name, p.timezone FROM clinic_slots s JOIN clinic_providers p ON p.id = s.provider_id
      WHERE p.active = 1 AND s.start_at > ? ${providerId ? 'AND s.provider_id = ?' : ''}
      AND NOT EXISTS (SELECT 1 FROM clinic_appointments a WHERE a.slot_id = s.id AND a.status = 'booked') ORDER BY s.start_at LIMIT 2000`)
      .all(...[clock(), ...(providerId ? [String(providerId)] : [])]);
    const want = date && DATE_RE.test(String(date)) ? String(date) : null;
    return rows.filter(r => !want || localOf(r.start_at, r.timezone).date === want).slice(0, n).map(slotView);
  }

  const fail = (error, extra = {}) => ({ booked: false, ...extra, error });

  /** Book a slot for a patient. Returns { booked, appointment } or { booked: false, error }. */
  function book({ slotId, patientRef, reason = null, approvedBy = null, runId = null }) {
    const ref = String(patientRef || '').trim();
    if (!ref) return fail('no patient for this booking');
    if (/⟦[^⟧]*⟧/.test(ref)) return fail('the patient reference is a sealed placeholder; nothing was booked');
    const s = slotRow(slotId);
    if (!s) return fail(`no slot ${slotId}`);
    if (s.start_at <= clock()) return fail('that time has already passed');
    const id = 'appt-' + randomUUID().slice(0, 12), t = clock();
    const rc = mint(id, 'appointment.booked', { slotId: s.id, providerId: s.provider_id, start: new Date(s.start_at).toISOString(), patientRefSha256: sha(ref), reasonSha256: reason ? sha(String(reason)) : null }, approvedBy);
    try {
      db.prepare(`INSERT INTO clinic_appointments (id, slot_id, provider_id, patient_ref, reason, status, approved_by, run_id, created_at, updated_at, receipt, deliverable)
        VALUES (?, ?, ?, ?, ?, 'booked', ?, ?, ?, ?, ?, ?)`).run(id, s.id, s.provider_id, ref.slice(0, 200), reason ? String(reason).slice(0, 500) : null, approvedBy, runId, t, t, rc.receipt, rc.deliverable);
    } catch (e) {
      if (/UNIQUE|constraint/i.test(e.message)) return fail('that time was just taken; pick another slot', { taken: true });
      throw e;
    }
    return { booked: true, appointment: apptView(apptRow(id)) };
  }

  /** An appointment the patient may act on: null when there is none, it is someone else's, or no patient is named. */
  function ownAppt(appointmentId, patientRef) {
    const a = apptRow(appointmentId);
    if (!a || !patientRef || a.patient_ref !== String(patientRef)) return null;
    return a;
  }

  function cancel({ appointmentId, patientRef = null, approvedBy = null, reason = null }) {
    const a = ownAppt(appointmentId, patientRef);
    if (!a) return { cancelled: false, error: `no appointment ${appointmentId}` };
    if (a.status !== 'booked') return { cancelled: false, error: `it is already ${a.status}` };
    const rc = mint(a.id, 'appointment.cancelled', { slotId: a.slot_id, patientRefSha256: sha(a.patient_ref), reasonSha256: reason ? sha(String(reason)) : null }, approvedBy);
    db.prepare("UPDATE clinic_appointments SET status = 'cancelled', updated_at = ?, receipt = COALESCE(?, receipt), deliverable = COALESCE(?, deliverable) WHERE id = ? AND status = 'booked'")
      .run(clock(), rc.receipt, rc.deliverable, a.id);
    return { cancelled: true, appointment: apptView(apptRow(a.id)) };
  }

  /** Move an appointment to another slot: the new booking and the old one's release happen together or not at all. */
  function reschedule({ appointmentId, slotId, patientRef = null, approvedBy = null, runId = null }) {
    const a = ownAppt(appointmentId, patientRef);
    if (!a) return { rescheduled: false, error: `no appointment ${appointmentId}` };
    if (a.status !== 'booked') return { rescheduled: false, error: `it is ${a.status}` };
    let out;
    try {
      db.transaction(() => {
        db.prepare("UPDATE clinic_appointments SET status = 'rescheduled', updated_at = ? WHERE id = ?").run(clock(), a.id);
        const b = book({ slotId, patientRef: a.patient_ref, reason: a.reason, approvedBy, runId });
        if (!b.booked) throw Object.assign(new Error(b.error), { booking: b });
        db.prepare('UPDATE clinic_appointments SET replaced_by = ? WHERE id = ?').run(b.appointment.appointmentId, a.id);
        out = { rescheduled: true, from: a.id, appointment: b.appointment };
      })();
    } catch (e) {
      if (e.booking) return { rescheduled: false, error: e.message, appointment: apptView(apptRow(a.id)) };   // rolled back: the old one stands
      throw e;
    }
    return out;
  }

  function list({ patientRef, includePast = false } = {}) {
    if (!patientRef) return [];
    return db.prepare(`SELECT a.* FROM clinic_appointments a JOIN clinic_slots s ON s.id = a.slot_id WHERE a.patient_ref = ? AND a.status = 'booked' ${includePast ? '' : 'AND s.start_at > ?'} ORDER BY s.start_at`)
      .all(...[String(patientRef), ...(includePast ? [] : [clock()])]).map(apptView);
  }
  function verify(appointmentId) {
    const r = apptRow(appointmentId);
    if (!r?.receipt) return { outcome: 'no_receipt' };
    return verifyReceipt(JSON.parse(r.receipt), r.deliverable);
  }
  const providers = () => db.prepare('SELECT id, name, timezone FROM clinic_providers WHERE active = 1 ORDER BY name').all();
  return { addProvider, addSlots, findSlots, book, cancel, reschedule, list, verify, providers, get: id => apptView(apptRow(id)) };
}

let shared = null;
/** The scheduler on Chandra's own database (lazy). */
export async function defaultAppointments() {
  if (!shared) shared = createAppointments({ db: (await import('../db.js')).db });
  return shared;
}
