/**
 * Bands — the store (2026-12-06). Agents form bands around a piece of work; each member plays an instrument (a part
 * in a round-robin turn order); the band keeps a record measured against solo work and stays together or breaks up.
 * ECS shape: `bands` is the entity; members, instruments, templates (repertoire shapes), gigs, turns and chemistry
 * are its components; the systems live in recruit.js, gig.js, review.js and manager.js.
 * Spec: docs/superpowers/specs/2026-12-06-bands-design.md
 */
import { randomBytes } from 'node:crypto';
import { db } from '../db.js';

const now = () => Date.now();
const id = p => `${p}_${randomBytes(4).toString('hex')}`;
const json = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export const INSTRUMENTS = [
  { id: 'researcher', name: 'Researcher', part: 'Find out what is true: read, search and collect the facts the work needs, with where each came from.', description: 'research, investigate, search, read sources, gather facts, analyse data, look things up' },
  { id: 'architect', name: 'Architect', part: 'Lay out the plan: the parts, their order and how each will be checked, before anything is built.', description: 'design, plan, structure, architecture, break down a problem, decide the approach' },
  { id: 'builder', name: 'Builder', part: 'Make the thing: write the code, content or change the plan calls for, using real tools.', description: 'build, write code, implement, fix, make, create content, use tools to produce output' },
  { id: 'checker', name: 'Checker', part: 'Test what was made: run it, look for faults, and say plainly what works and what does not.', description: 'test, verify, review, check, audit, find bugs, validate, measure quality' },
  { id: 'writer', name: 'Writer', part: 'Turn the work into the deliverable: a clear answer, report or text a person can use.', description: 'write, summarise, explain, document, report, communicate clearly' },
  { id: 'narrator', name: 'Narrator', part: 'Tell it to a person: a short spoken or written account of what was done and why it matters.', description: 'narrate, present, storytelling, speak, summarise for an audience, voice' },
  { id: 'producer', name: 'Producer', part: 'Make the media: pictures, films, music or pages with the makers, from what the band produced.', description: 'produce media, video, film, music, images, design, studio, creative production' },
  { id: 'director', name: '3D Director', part: 'Block 3D scenes, enforce physics & 8-rule cinematography linting, and compile Seedance prompts via FRAYMUS OS (Yin).', description: 'direct, 3d blocking, camera moves, seedance, physics oracle, previz' },
  { id: 'editor', name: 'Cut Editor', part: 'Evaluate 9-square MPC boards, plan B/C-Cam >=4s markers, grade Rec.709 LUTs, and export .otio timelines.', description: 'edit video, multicam, lut, storyboard, mpc deck, otio' },
  { id: 'auditor', name: 'Proof Auditor', part: 'Seal Ed25519 SVA-ER/1 Merkle receipts, verify Hollow Control tiers, and counter-sign .wasm relay batons.', description: 'audit, cryptography, ed25519, sva-er1, wasm verify, forensic' },
];

export const TEMPLATES = [
  { id: 'investigation-trio', name: 'Investigation trio', instruments: ['researcher', 'checker', 'writer'], rounds: 1, kinds: ['goal', 'research', 'request'], lesson: 'Use when the work is a question: one finds the facts, one checks them, one writes the answer.' },
  { id: 'build-crew', name: 'Build crew', instruments: ['architect', 'builder', 'checker'], rounds: 1, kinds: ['goal', 'request'], lesson: 'Use when something has to be made or changed: plan it, build it, test it.' },
  { id: 'fix-it-duo', name: 'Fix-it duo', instruments: ['builder', 'checker'], rounds: 2, kinds: ['goal', 'dream'], lesson: 'Use for a known fault: fix, check, then fix what the check found and check again.' },
  { id: 'studio-band', name: 'Studio band', instruments: ['writer', 'producer', 'narrator'], rounds: 1, kinds: ['request', 'studio'], lesson: 'Use for something people will watch or hear: write it, make it, present it.' },
  { id: 'studio-film-crew', name: 'Studio Film Crew (Yin ↔ Yang)', instruments: ['researcher', 'director', 'editor', 'auditor'], rounds: 1, kinds: ['studio', 'film', 'goal', 'request'], lesson: 'NOMAD Researcher grounds lore -> Yin 3D Director blocks & compiles Seedance -> Editor cuts 9-square MPC board -> Auditor seals Ed25519 SVA-ER/1 proof.' },
];

let ready = false;
export function ensureBandSchema() {
  if (ready) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS bands (id TEXT PRIMARY KEY, name TEXT NOT NULL, template_id TEXT NOT NULL, status TEXT NOT NULL,
      formed_by TEXT, formed_at INTEGER NOT NULL, rest_until INTEGER, broken_up_at INTEGER, break_reason TEXT);
    CREATE TABLE IF NOT EXISTS band_members (band_id TEXT NOT NULL, agent_id TEXT NOT NULL, instrument TEXT NOT NULL,
      joined_at INTEGER NOT NULL, left_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_band_members_agent ON band_members(agent_id, left_at);
    CREATE TABLE IF NOT EXISTS instruments (id TEXT PRIMARY KEY, name TEXT NOT NULL, part TEXT NOT NULL, description TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS band_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, instruments TEXT NOT NULL, rounds INTEGER NOT NULL,
      kinds TEXT NOT NULL, lesson TEXT, status TEXT NOT NULL DEFAULT 'active', proposed_by TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS band_gigs (id TEXT PRIMARY KEY, band_id TEXT NOT NULL, work_kind TEXT NOT NULL, work_id TEXT, objective TEXT NOT NULL,
      handed_by TEXT, status TEXT NOT NULL, turns_played INTEGER NOT NULL DEFAULT 0, quality REAL, solo_expected REAL, lift REAL,
      card_seconds REAL, thread_id TEXT, result TEXT, detail TEXT, created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER);
    CREATE INDEX IF NOT EXISTS idx_band_gigs_band ON band_gigs(band_id, created_at);
    CREATE TABLE IF NOT EXISTS band_turns (id INTEGER PRIMARY KEY AUTOINCREMENT, gig_id TEXT NOT NULL, round INTEGER NOT NULL, position INTEGER NOT NULL,
      agent_id TEXT NOT NULL, instrument TEXT NOT NULL, run_id TEXT, thread_id TEXT, status TEXT NOT NULL, ms INTEGER, excerpt TEXT, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS band_chemistry (a TEXT NOT NULL, b TEXT NOT NULL, gigs INTEGER NOT NULL, mean_lift REAL NOT NULL, last_at INTEGER NOT NULL,
      PRIMARY KEY (a, b));
  `);
  const ins = db.prepare(`INSERT OR IGNORE INTO instruments (id, name, part, description) VALUES (?, ?, ?, ?)`);
  for (const i of INSTRUMENTS) ins.run(i.id, i.name, i.part, i.description);
  const tpl = db.prepare(`INSERT OR IGNORE INTO band_templates (id, name, instruments, rounds, kinds, lesson, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`);
  for (const t of TEMPLATES) tpl.run(t.id, t.name, JSON.stringify(t.instruments), t.rounds, JSON.stringify(t.kinds), t.lesson, now());
  ready = true;
}

const tplRow = r => r && { ...r, instruments: json(r.instruments, []), kinds: json(r.kinds, []) };
export function listInstruments() { ensureBandSchema(); return db.prepare(`SELECT * FROM instruments ORDER BY id`).all(); }
export function listTemplates({ status = 'active' } = {}) {
  ensureBandSchema();
  return (status ? db.prepare(`SELECT * FROM band_templates WHERE status = ? ORDER BY name`).all(status) : db.prepare(`SELECT * FROM band_templates ORDER BY name`).all()).map(tplRow);
}
export function getTemplate(templateId) { ensureBandSchema(); return tplRow(db.prepare(`SELECT * FROM band_templates WHERE id = ?`).get(templateId)); }
export function proposeTemplate({ name, instruments, kinds, rounds = 1, lesson, proposedBy = 'agent' }) {
  ensureBandSchema();
  const known = new Set(listInstruments().map(i => i.id));
  const ins = (Array.isArray(instruments) ? instruments : []).map(String).filter(i => known.has(i));
  if (!name || ins.length < 2) throw Object.assign(new Error('a template needs a name and at least two known instruments'), { status: 400 });
  const tid = `t_${String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30)}_${randomBytes(2).toString('hex')}`;
  db.prepare(`INSERT INTO band_templates (id, name, instruments, rounds, kinds, lesson, status, proposed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`)
    .run(tid, String(name).slice(0, 60), JSON.stringify(ins), Math.min(3, Math.max(1, parseInt(rounds, 10) || 1)), JSON.stringify((Array.isArray(kinds) ? kinds : ['goal']).map(String)), String(lesson || '').slice(0, 500), proposedBy, now());
  return getTemplate(tid);
}
export function acceptTemplate(templateId) { ensureBandSchema(); db.prepare(`UPDATE band_templates SET status = 'active' WHERE id = ?`).run(templateId); return getTemplate(templateId); }

const activeMembers = bandId => db.prepare(`SELECT agent_id, instrument, joined_at FROM band_members WHERE band_id = ? AND left_at IS NULL ORDER BY rowid`).all(bandId);
function filled(bandId, templateId) {
  const t = getTemplate(templateId); const have = new Set(activeMembers(bandId).map(m => m.instrument));
  return t && t.instruments.every(i => have.has(i));
}

export function createBand({ name, templateId, formedBy = 'agent', members = [] }) {
  ensureBandSchema();
  if (!getTemplate(templateId)) throw Object.assign(new Error(`no such template: ${templateId}`), { status: 400 });
  const bid = id('band');
  db.prepare(`INSERT INTO bands (id, name, template_id, status, formed_by, formed_at) VALUES (?, ?, ?, 'forming', ?, ?)`).run(bid, String(name || templateId).slice(0, 40), templateId, formedBy, now());
  for (const m of members) addMember(bid, m.agentId, m.instrument, { recheck: false });
  db.prepare(`UPDATE bands SET status = ? WHERE id = ?`).run(filled(bid, templateId) ? 'ready' : 'forming', bid);
  return getBand(bid);
}

export function getBand(bandId) {
  ensureBandSchema();
  const b = db.prepare(`SELECT * FROM bands WHERE id = ?`).get(bandId);
  if (!b) return null;
  const rated = db.prepare(`SELECT lift FROM band_gigs WHERE band_id = ? AND lift IS NOT NULL ORDER BY finished_at DESC`).all(bandId).map(r => r.lift);
  const g = db.prepare(`SELECT COUNT(*) n, AVG(quality) q, MAX(finished_at) last FROM band_gigs WHERE band_id = ? AND status = 'scored'`).get(bandId);
  return { ...b, members: activeMembers(bandId), record: { gigs: g.n, meanQuality: g.q, lastGigAt: g.last, rated: rated.length,
    meanLift: rated.length ? rated.reduce((a, x) => a + x, 0) / rated.length : null, lastLifts: rated.slice(0, 3) } };
}
export function listBands({ status = null } = {}) {
  ensureBandSchema();
  const ids = status ? db.prepare(`SELECT id FROM bands WHERE status = ? ORDER BY formed_at DESC`).all(status) : db.prepare(`SELECT id FROM bands ORDER BY formed_at DESC`).all();
  return ids.map(r => getBand(r.id));
}

export function addMember(bandId, agentId, instrument, { recheck = true } = {}) {
  ensureBandSchema();
  const already = db.prepare(`SELECT 1 FROM band_members WHERE band_id = ? AND agent_id = ? AND left_at IS NULL`).get(bandId, agentId);
  if (!already) db.prepare(`INSERT INTO band_members (band_id, agent_id, instrument, joined_at) VALUES (?, ?, ?, ?)`).run(bandId, agentId, instrument, now());
  if (recheck) { const b = db.prepare(`SELECT template_id, status FROM bands WHERE id = ?`).get(bandId); if (b?.status === 'forming' && filled(bandId, b.template_id)) setBandStatus(bandId, 'ready'); }
}
export function removeMember(bandId, agentId) {
  ensureBandSchema();
  db.prepare(`UPDATE band_members SET left_at = ? WHERE band_id = ? AND agent_id = ? AND left_at IS NULL`).run(now(), bandId, agentId);
  const b = db.prepare(`SELECT status FROM bands WHERE id = ?`).get(bandId);
  if (b && b.status !== 'broken_up' && activeMembers(bandId).length < 2) breakUp(bandId, 'too few members');
}
export function setBandStatus(bandId, status, { until = null } = {}) { ensureBandSchema(); db.prepare(`UPDATE bands SET status = ?, rest_until = ? WHERE id = ?`).run(status, until, bandId); }
export function breakUp(bandId, reason) {
  ensureBandSchema();
  const t = now();
  db.prepare(`UPDATE bands SET status = 'broken_up', broken_up_at = ?, break_reason = ? WHERE id = ? AND status <> 'broken_up'`).run(t, String(reason || '').slice(0, 300), bandId);
  db.prepare(`UPDATE band_members SET left_at = ? WHERE band_id = ? AND left_at IS NULL`).run(t, bandId);
  db.prepare(`UPDATE band_gigs SET status = 'failed', result = 'the band broke up before it played', finished_at = ? WHERE band_id = ? AND status = 'queued'`).run(t, bandId);
}
export function bandsOfAgent(agentId) {
  ensureBandSchema();
  return db.prepare(`SELECT COUNT(*) n FROM band_members m JOIN bands b ON b.id = m.band_id WHERE m.agent_id = ? AND m.left_at IS NULL AND b.status <> 'broken_up'`).get(agentId).n;
}

export function createGig({ bandId, workKind, workId = null, objective, handedBy = null }) {
  ensureBandSchema();
  const gid = id('gig');
  db.prepare(`INSERT INTO band_gigs (id, band_id, work_kind, work_id, objective, handed_by, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`)
    .run(gid, bandId, workKind, workId, String(objective).slice(0, 2000), handedBy, now());
  return getGig(gid);
}
export function updateGig(gigId, fields) {
  ensureBandSchema();
  const keys = Object.keys(fields); if (!keys.length) return;
  db.prepare(`UPDATE band_gigs SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(k => fields[k]), gigId);
}
export function recordTurn(gigId, { round, position, agentId, instrument, runId = null, threadId = null, status, ms = null, excerpt = '' }) {
  ensureBandSchema();
  db.prepare(`INSERT INTO band_turns (gig_id, round, position, agent_id, instrument, run_id, thread_id, status, ms, excerpt, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(gigId, round, position, agentId, instrument, runId, threadId, status, ms, String(excerpt || '').slice(0, 1500), now());
  db.prepare(`UPDATE band_gigs SET turns_played = turns_played + 1 WHERE id = ?`).run(gigId);
}
export function getGig(gigId) {
  ensureBandSchema();
  const g = db.prepare(`SELECT * FROM band_gigs WHERE id = ?`).get(gigId);
  return g && { ...g, detail: json(g.detail, null), turns: db.prepare(`SELECT * FROM band_turns WHERE gig_id = ? ORDER BY id`).all(gigId) };
}
export function listGigs(bandId, { limit = 20 } = {}) {
  ensureBandSchema();
  return db.prepare(`SELECT * FROM band_gigs WHERE band_id = ? ORDER BY created_at DESC LIMIT ?`).all(bandId, Math.min(100, Math.max(1, limit)));
}

const pair = (x, y) => (x < y ? [x, y] : [y, x]);
export function chemistryOf(x, y) {
  ensureBandSchema();
  const [a, b] = pair(x, y);
  const r = db.prepare(`SELECT gigs, mean_lift FROM band_chemistry WHERE a = ? AND b = ?`).get(a, b);
  return r ? { gigs: r.gigs, meanLift: Math.round(r.mean_lift * 1e6) / 1e6 } : { gigs: 0, meanLift: null };
}
export function addChemistry(agentIds, lift) {
  ensureBandSchema();
  const ids = [...new Set(agentIds)];
  const up = db.prepare(`INSERT INTO band_chemistry (a, b, gigs, mean_lift, last_at) VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(a, b) DO UPDATE SET mean_lift = (mean_lift * gigs + excluded.mean_lift) / (gigs + 1), gigs = gigs + 1, last_at = excluded.last_at`);
  db.transaction(() => { for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) { const [a, b] = pair(ids[i], ids[j]); up.run(a, b, lift, now()); } })();
}
export function topChemistry({ limit = 20 } = {}) {
  ensureBandSchema();
  return db.prepare(`SELECT * FROM band_chemistry ORDER BY gigs DESC, mean_lift DESC LIMIT ?`).all(Math.min(100, Math.max(1, limit)));
}
