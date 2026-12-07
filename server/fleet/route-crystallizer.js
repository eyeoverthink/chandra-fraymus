/**
 * Route crystallizer — the agency's "solved work becomes owned code" (eyeoverthink-agency Phases 9 and 13), on top of
 * owned routes. A learned route whose tool is `reason` hands a calculation to a model every time. Once it has answered
 * at least CRYSTALLIZE_MIN different values with answers proved by running a program, skill.make is asked for a skill
 * taking {text} and returning {result}. The skill is adopted only if it reproduces EVERY past answer (an answer key
 * outranks a vote between models) and reaches evidence tier T2 or higher (skill-evidence.js, the hollow control).
 * Then the route sends that shape of request to the skill: no model at all.
 */
import { db } from '../db.js';
import { publish } from './bus.js';
import { frameText, frameKey, match } from './owned-routes.js';
import { strictMet, TIER_RANK, measureSkill } from '../intelligence/skill-evidence.js';

export const CRYSTALLIZE_MIN = 3;
export const MIN_TIER = 'T2';
const now = () => Date.now();
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
const emit = (data) => { try { publish('system.routes', 'route-crystallizer', data); } catch (e) { console.error('[route-crystallizer] bus:', e.message); } };

function ensureTables() {
  db.exec(`CREATE TABLE IF NOT EXISTS route_crystallizations (id INTEGER PRIMARY KEY AUTOINCREMENT, frame_key TEXT NOT NULL, frame TEXT,
    status TEXT NOT NULL, need TEXT, job_id TEXT, skill TEXT, tier TEXT, answer_key TEXT, checks TEXT, reason TEXT, created_at INTEGER NOT NULL, finished_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_route_cryst_frame ON route_crystallizations(frame_key);`);
}
try { ensureTables(); } catch (e) { console.error('[route-crystallizer] tables:', e.message); }

/** An answer the reasoner proved by running a program, from a `reason` tool message. Null when not proved. */
export function provedAnswer(toolContent) {
  const r = parse(toolContent, null);
  const v = r && typeof r === 'object' && 'result' in r ? r.result : r;
  if (!v || v.answer == null || v.verifiedByExecution !== true) return null;
  if (typeof v.confidence === 'number' && v.confidence < 0.7) return null;
  return v.answer;
}

/** Pure: the answer key for a frame from its examples [{slot, answer}] — one answer per distinct slot, no conflicts. */
export function answerKey(examples) {
  const key = new Map();
  for (const e of examples) {
    if (e.answer == null || !e.slot) continue;
    const s = e.slot.trim().toLowerCase();
    if (key.has(s) && String(key.get(s).answer) !== String(e.answer)) key.set(s, { ...key.get(s), conflict: true });
    else if (!key.has(s)) key.set(s, { slot: e.slot.trim(), answer: e.answer });
  }
  return [...key.values()].filter(k => !k.conflict);
}

/** Pure: the sentence skill.make gets (≤ 300 characters). */
export function needFor(frame, key) {
  const shape = frameText(frame).replace('{x}', '…');
  const shown = key.slice(0, 3).map(k => `"${k.slot}" gives ${JSON.stringify(k.answer)}`).join('; ');
  return `takes {"text": a phrase} and returns {"result": the answer} for requests worded "${shape}", where text is the … part. For example ${shown}`.slice(0, 295);
}

/** Pure: does a skill's output for each slot equal the known answer? */
export function checkAgainstKey(key, outputs) {
  const rows = key.map((k, i) => ({ slot: k.slot, want: k.answer, got: outputs[i]?.result ?? null, ok: strictMet(outputs[i], k.answer, { text: k.slot }) }));
  return { rows, ok: rows.length > 0 && rows.every(r => r.ok) };
}

/** Frames of `reason` routes with enough proved answers and no crystallization tried yet. frames: owned-routes frames. */
export function candidates(frames, { min = CRYSTALLIZE_MIN } = {}) {
  const out = [];
  const tried = new Set(db.prepare('SELECT frame_key FROM route_crystallizations').all().map(r => r.frame_key));
  const rows = db.prepare(`SELECT e.run_id, e.task, m.content FROM route_examples e JOIN messages m ON m.run_id = e.run_id AND m.role = 'tool' WHERE e.tool = 'reason'`).all();
  for (const f of frames.filter(f => f.tool === 'reason')) {
    const key = f.key || frameKey(f);
    if (tried.has(key)) continue;
    const ex = [];
    for (const r of rows) {
      const m = match(f, r.task);
      if (m) ex.push({ slot: m.slot, answer: provedAnswer(r.content) });
    }
    const key2 = answerKey(ex);
    if (key2.length >= min) out.push({ frame: f, frameKey: key, answerKey: key2 });
  }
  return out;
}

/** Skills adopted for frames: frameKey → { skill, tier }. */
export function adoptedSkills() {
  const m = new Map();
  for (const r of db.prepare(`SELECT frame_key, skill, tier FROM route_crystallizations WHERE status = 'adopted' ORDER BY id`).all()) m.set(r.frame_key, { skill: r.skill, tier: r.tier });
  return m;
}

/**
 * Crystallize one candidate. deps (for tests): { make(need) → {jobId}, wait(jobId) → {status, skill:{tool}, reason},
 * runSkill(name, input) → output, measure(name) → {tier, why} }.
 */
export async function crystallizeOne(c, deps) {
  const need = needFor(c.frame, c.answerKey);
  const id = db.prepare(`INSERT INTO route_crystallizations (frame_key, frame, status, need, answer_key, created_at) VALUES (?, ?, 'running', ?, ?, ?)`)
    .run(c.frameKey, frameText(c.frame), need, JSON.stringify(c.answerKey), now()).lastInsertRowid;
  const finish = (status, patch = {}) => {
    db.prepare(`UPDATE route_crystallizations SET status = ?, job_id = COALESCE(?, job_id), skill = ?, tier = ?, checks = ?, reason = ?, finished_at = ? WHERE id = ?`)
      .run(status, patch.jobId || null, patch.skill || null, patch.tier || null, patch.checks ? JSON.stringify(patch.checks) : null, patch.reason || null, now(), id);
    emit({ action: `crystallization_${status}`, frame: frameText(c.frame), skill: patch.skill || null, tier: patch.tier || null, reason: patch.reason || null });
    return { id, status, frame: frameText(c.frame), need, ...patch };
  };
  try {
    const { jobId } = await deps.make(need);
    const job = await deps.wait(jobId);
    if (job.status !== 'done' || !job.skill?.tool) return finish('failed', { jobId, reason: job.reason || `skill.make ${job.status}` });
    const skill = job.skill.tool;
    const outputs = [];
    for (const k of c.answerKey) outputs.push(await deps.runSkill(skill, { text: k.slot }));
    const checks = checkAgainstKey(c.answerKey, outputs);
    if (!checks.ok) return finish('rejected', { jobId, skill, checks, reason: `the skill does not reproduce the known answers (${checks.rows.filter(r => !r.ok).length} of ${checks.rows.length} wrong)` });
    const ev = await deps.measure(skill);
    if ((TIER_RANK[ev.tier] ?? -1) < TIER_RANK[MIN_TIER]) return finish('rejected', { jobId, skill, checks, tier: ev.tier, reason: `evidence tier ${ev.tier}: ${ev.why}` });
    return finish('adopted', { jobId, skill, checks, tier: ev.tier });
  } catch (e) { return finish('failed', { reason: String(e.message || e).slice(0, 300) }); }
}

/** The live dependencies: skill.make, the sandbox and the evidence tier. */
export async function liveDeps() {
  const make = await import('../intelligence/skill-make.js');
  const forge = await import('../intelligence/skill-forge.js');
  return {
    make: async (need) => ({ jobId: make.startSkillMake({ need, source: 'route-crystallizer' }).id }),
    wait: async (jobId) => { for (;;) { const j = make.skillMakeJob(jobId); if (!j || j.status !== 'running') return j || { status: 'failed', reason: 'job lost (restart?)' }; await new Promise(r => setTimeout(r, 5000).unref?.()); } },
    runSkill: async (name, input) => { const s = forge.getSkill(name); if (!s?.file) return null; const r = await forge.runSkillProcess(s.file, input); return r.ok ? r.output : null; },
    measure: (name) => measureSkill(name),
  };
}

export function crystallizationStatus() {
  return db.prepare('SELECT id, frame, status, skill, tier, reason, need, created_at, finished_at FROM route_crystallizations ORDER BY id DESC LIMIT 20').all();
}
