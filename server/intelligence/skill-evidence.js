/**
 * Evidence tiers for forged skills — the hollow control, from Vaughn's fraymus-agency-engine ("tests that still pass
 * when the code is emptied do not test the code"), adapted to Skill Forge's stdin → stdout skills.
 *
 * A skill's examples are its tests. Skill Forge admits a skill when each example's expected value is ANY leaf of the
 * output (lenient on purpose: small models wrap answers in different keys). Here the check is strict, and the hollow
 * control asks whether trivial stand-in programs — an empty object, the input echoed back, one example's real output
 * returned for every input, `{result: v}` for each expected value — would satisfy every example too. If one would, the
 * examples cannot tell the skill from a trick.
 *
 *   T0  claimed: an example fails the strict check, or no example states what it expects
 *   T1  ran and passed, but a stand-in passes every example too (the examples do not test the code)
 *   T2  passed, and no stand-in passes them all
 *   T4  T2, and a second clean run of the stored file gives the same output for every example
 * (T3 and T5 — independent tests, a different machine — are not attainable here, as in the agency engine.)
 */
import { db } from '../db.js';
import { runSkillProcess } from './skill-forge.js';

const now = () => Date.now();
const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

function leaves(v, out = []) {
  if (v && typeof v === 'object') for (const x of Object.values(v)) leaves(x, out);
  else out.push(v);
  return out;
}

/** The expected value is the output's answer: its one leaf (ignoring leaves that echo the input), or result/answer/value. */
export function strictMet(output, expect, input) {
  if (expect == null) return false; // an example that states nothing checks nothing
  if (output == null || typeof output !== 'object') return false;
  if (typeof expect === 'object') return Object.entries(expect).every(([k, v]) => JSON.stringify(output[k]) === JSON.stringify(v));
  const want = String(expect).trim();
  for (const k of ['result', 'answer', 'value', 'output']) if (k in output && !(output[k] && typeof output[k] === 'object')) return String(output[k]) === want;
  const echoed = new Set(leaves(input ?? {}).map(String));
  const own = leaves(output).filter(v => !echoed.has(String(v)));
  return own.length === 1 && String(own[0]) === want;
}

/** Trivial programs that would fool a weak test set. Each is a function input → output. */
export function standIns(examples, realOutputs) {
  const list = [
    { name: 'empty object', run: () => ({}) },
    { name: 'echo the input', run: (input) => ({ ...(input || {}) }) },
  ];
  realOutputs.forEach((o, i) => { if (o && typeof o === 'object') list.push({ name: `always example ${i + 1}'s output`, run: () => o }); });
  const seen = new Set();
  for (const ex of examples) {
    if (ex.expect == null || typeof ex.expect === 'object') continue;
    const k = JSON.stringify(ex.expect); if (seen.has(k)) continue; seen.add(k);
    list.push({ name: `always {result: ${k}}`, run: () => ({ result: ex.expect }) });
  }
  return list;
}

/** Pure: the tier from the examples and two runs' outputs. */
export function tierFor(examples, run1, run2 = null) {
  const exs = Array.isArray(examples) ? examples : [];
  if (!exs.length) return { tier: 'T0', why: 'no examples' };
  const failing = exs.map((ex, i) => strictMet(run1[i], ex.expect, ex.input) ? null : i + 1).filter(Boolean);
  if (failing.length) return { tier: 'T0', why: `example${failing.length > 1 ? 's' : ''} ${failing.join(', ')} ${exs.some((e, i) => failing.includes(i + 1) && e.expect == null) ? 'state no expected value or ' : ''}fail the strict check`, failing };
  const fooled = standIns(exs, run1).filter(s => exs.every(ex => strictMet(s.run(ex.input), ex.expect, ex.input))).map(s => s.name);
  if (fooled.length) return { tier: 'T1', why: `the examples also pass for a stand-in that ignores the code: ${fooled.join('; ')}`, fooled };
  if (!run2) return { tier: 'T2', why: 'every example passes, and no stand-in passes them all' };
  const differ = exs.map((_, i) => JSON.stringify(run1[i]) === JSON.stringify(run2[i]) ? null : i + 1).filter(Boolean);
  if (differ.length) return { tier: 'T2', why: `a second clean run differs on example ${differ.join(', ')}`, differ };
  return { tier: 'T4', why: 'every example passes, no stand-in passes them all, and a second clean run of the stored file agrees' };
}

export const TIER_RANK = { T0: 0, T1: 1, T2: 2, T4: 4 };

function ensureColumns() {
  const cols = db.prepare('PRAGMA table_info(forged_skills)').all().map(c => c.name);
  if (!cols.length) return;
  for (const [c, t] of [['evidence_tier', 'TEXT'], ['evidence', 'TEXT'], ['evidence_at', 'INTEGER']]) if (!cols.includes(c)) db.exec(`ALTER TABLE forged_skills ADD COLUMN ${c} ${t}`);
}
// columns are added on first use (measureSkill, evidenceSummary), not at import

/** Run a skill's examples twice from its stored file (sandboxed), record and return its tier. */
export async function measureSkill(idOrName, { run = runSkillProcess } = {}) {
  ensureColumns();
  const row = db.prepare('SELECT * FROM forged_skills WHERE id = ? OR name = ?').get(idOrName, idOrName);
  if (!row) return { error: 'no such skill' };
  const examples = parse(row.examples, []);
  const pass = async () => { const out = []; for (const ex of examples) { const r = await run(row.file, ex.input); out.push(r.ok ? r.output : null); } return out; };
  const run1 = await pass(), run2 = await pass();
  const t = tierFor(examples, run1, run2);
  const evidence = { ...t, examples: examples.length, outputs: run1.map(o => JSON.stringify(o)?.slice(0, 200) ?? null) };
  db.prepare('UPDATE forged_skills SET evidence_tier = ?, evidence = ?, evidence_at = ? WHERE id = ?').run(t.tier, JSON.stringify(evidence), now(), row.id);
  return { id: row.id, name: row.name, status: row.status, ...evidence };
}

export async function measureAll({ status = 'active' } = {}) {
  ensureColumns();
  const rows = db.prepare('SELECT id FROM forged_skills WHERE status = ? ORDER BY created_at').all(status);
  const out = [];
  for (const r of rows) out.push(await measureSkill(r.id));
  return out;
}

export function evidenceSummary() {
  ensureColumns();
  const rows = db.prepare("SELECT name, status, evidence_tier, evidence, evidence_at FROM forged_skills WHERE status = 'active' ORDER BY name").all();
  const byTier = {}; for (const r of rows) byTier[r.evidence_tier || 'unmeasured'] = (byTier[r.evidence_tier || 'unmeasured'] || 0) + 1;
  return { byTier, skills: rows.map(r => ({ name: r.name, tier: r.evidence_tier, why: parse(r.evidence, {})?.why || null, at: r.evidence_at })) };
}

/** Tier of a skill tool by its tool name (skill.<name>), for routing. Unmeasured → null. */
export function tierOfTool(toolName) {
  try { return db.prepare('SELECT evidence_tier FROM forged_skills WHERE name = ?').get(toolName)?.evidence_tier ?? null; }
  catch { return null; }
}

export function installSkillEvidenceRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  app.get('/api/intelligence/skills/evidence', route((req, res) => res.json(evidenceSummary())));
  app.post('/api/intelligence/skills/evidence/run', route(async (req, res) => res.json(req.body?.skill ? await measureSkill(String(req.body.skill)) : { measured: await measureAll() })));
}
