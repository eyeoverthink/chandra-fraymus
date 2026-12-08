/**
 * Creation packages — what a client reviews, approves and downloads for a multi-file creation (a commercial: three
 * shapes, their cut-downs and captions; a song release: masters, cut-down videos, lyric videos, clearance).
 *
 *   package.json   written by the job beside its files: every file with its role, shape, length and loudness as
 *                  measured (integrated LUFS, true peak dBTP, LRA), plus the notes a reviewer must see
 *   approval.json  written when a person approves: the SHA-256 of every file approved, who and when, signed as an
 *                  SVA-ER/1 receipt with Chandra's receipt key (the same key the clearance uses) — so a later change
 *                  to any approved file shows
 *   routes         GET  /api/studio/create/:id/package        the manifest, caption previews, the approval
 *                  GET  /api/studio/create/:id/files/:name    one file of the package (range requests: players seek)
 *                  GET  /api/studio/create/:id/package.zip    every file of the package in one stored zip
 *                  POST /api/studio/create/:id/approve        { by?, note? } → the signed approval
 *
 * Why (R4 audit 2026-12-07, clients 4 and 6 D6): the studio had no review screen — no shapes side by side, no
 * numbers, no captions preview, no approval and no package download.
 */
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { mintSvaEr1 } from '@eyeoverthink/sva-gate/receipt';
import { signingKey, publicKey, verifyReceipt } from '../fleet/receipts.js';
import { zipFolder } from '../deploy-site/index.js';
import { DATA_DIR } from '../config.js';

export const MANIFEST = 'package.json', APPROVAL = 'approval.json';
const CREATIONS_DIR = join(DATA_DIR, 'creations');
const JOB_RE = /^make-[\w-]{4,40}$/, NAME_RE = /^[\w][\w.-]{0,160}$/;
const sha256 = b => createHash('sha256').update(b).digest('hex');
const brief = m => (m ? { integrated: m.integrated ?? null, truePeak: m.truePeak ?? null, lra: m.lra ?? null } : null);

export const outDirOf = id => join(CREATIONS_DIR, String(id), 'out');

/** Write a package manifest into `outDir` (only files that exist are listed). Returns the manifest. */
export function writePackageManifest(outDir, manifest) {
  const files = (manifest.files || []).filter(f => f?.name && NAME_RE.test(f.name) && existsSync(join(outDir, f.name)))
    .map(f => ({ ...f, bytes: statSync(join(outDir, f.name)).size }));
  const m = { spec: 'chandra-package/1', madeAt: new Date().toISOString(), ...manifest, files };
  writeFileSync(join(outDir, MANIFEST), JSON.stringify(m, null, 1), 'utf8');
  return m;
}

/** A commercial's package from makeCommercial's result. Pure. */
export function commercialManifest(r, { title = null, job = null, fit = null } = {}) {
  const files = [];
  for (const [shape, s] of Object.entries(r.shapes || {})) files.push({ name: s.file, kind: 'video', role: `${shape} spot`, shape, seconds: s.seconds, measured: brief(s.measured), ok: s.passed !== false });
  for (const [shape, s] of Object.entries(r.cutdown?.shapes || {})) files.push({ name: s.file, kind: 'video', role: `${shape} ${r.cutdown.seconds} s cut-down`, shape, seconds: s.seconds, measured: brief(s.measured), ok: s.loudnessOk && s.lengthOk, cutdown: true });
  for (const f of [r.captions?.srt, r.captions?.vtt]) if (f) files.push({ name: f, kind: 'captions', role: `captions (${f.split('.').pop().toUpperCase()})` });
  for (const f of [r.cutdown?.captions?.srt, r.cutdown?.captions?.vtt]) if (f) files.push({ name: f, kind: 'captions', role: `cut-down captions (${f.split('.').pop().toUpperCase()})`, cutdown: true });
  const notes = [];
  if (r.music?.treatment) notes.push(`Music: ${r.music.treatment}.`);
  if (r.music?.kind === 'song') notes.push(`Music: ${r.music.source}, cut on a ${r.music.bpm} BPM grid (${r.music.tempoFrom}).`);
  if (fit?.tempo > 1) notes.push(`The voice is spoken ${fit.tempo}× (atempo) so the lines, natural pauses and the end card fit.`);
  if (fit?.rounds?.length) notes.push(`${fit.rounds.filter(x => x.to || x.dropped).length} line(s) shortened to fit the voiced length: ${fit.rounds.filter(x => x.to).map(x => `"${x.from}" → "${x.to}" (${x.by})`).join('; ')}${fit.rounds.some(x => x.dropped) ? `; dropped: ${fit.rounds.filter(x => x.dropped).map(x => `"${x.dropped}"`).join('; ')}` : ''}.`);
  if (r.cutdownOk === false) notes.push(`The ${r.cutdown?.seconds || 15} s cut-down failed on its own (the full-length spots are kept): ${(r.cutdownProblems || []).join('; ')}`);
  if (r.product) notes.push(`Product picture: ${r.product.method}, on shots ${r.product.shots.join(', ')}.`);
  return { kind: 'commercial', title, job, seconds: r.seconds, ok: !!r.ok, cutdownOk: r.cutdownOk !== false, problems: [...(r.problems || []), ...(r.cutdownProblems || [])], notes, files,
    music: r.music || null, captions: { full: r.captions?.srt || null, cutdown: r.cutdown?.captions?.srt || null } };
}

/** The manifest of job `id`, or null. */
export function readPackage(id) {
  const p = join(outDirOf(id), MANIFEST);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch (_) { return null; }
}

/** SRT/VTT text → its first `max` cues as { at, text } (the review screen's captions preview). Pure. */
export function captionPreview(text, max = 40) {
  return String(text || '').replace(/^WEBVTT[^\n]*\n/, '').trim().split(/\r?\n\r?\n/).map(b => b.split(/\r?\n/)).map(l => { const i = l.findIndex(x => x.includes('-->')); return i < 0 ? null : { at: l[i].split('-->')[0].trim(), until: l[i].split('-->')[1].trim(), text: l.slice(i + 1).join(' ') }; }).filter(Boolean).slice(0, max);
}

/**
 * Approve a package: hash every file, sign the list (SVA-ER/1, Chandra's receipt key) and write approval.json.
 * @returns the approval record
 */
export function approvePackage(id, { by = 'operator', note = '', now = new Date() } = {}) {
  const dir = outDirOf(id), m = readPackage(id);
  if (!m) throw Object.assign(new Error('this job has no package to approve'), { status: 404 });
  const files = m.files.filter(f => existsSync(join(dir, f.name))).map(f => ({ name: f.name, role: f.role, sha256: sha256(readFileSync(join(dir, f.name))) }));
  const ts = now.toISOString(), who = String(by || 'operator').slice(0, 80), why = String(note || '').slice(0, 400);
  const rSan = { kind: 'creation.approval', job: String(id), packageKind: m.kind, title: m.title || null, approvedBy: who, note: why || null, files: files.map(f => ({ name: f.name, sha256: f.sha256 })) };
  const events = [{ kind: 'package.reviewed', ts, actor: who, data: { files: files.length, problems: (m.problems || []).length } }, { kind: 'package.approved', ts, actor: who, data: { note: why || null } }];
  const { receipt, deliverable } = mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `approval_${id}`, rSan, events, keypair: signingKey(), issuedAt: ts });
  const approval = { spec: 'chandra-approval/1', job: String(id), approved: true, approvedAt: ts, approvedBy: who, note: why || null, files, receipt, deliverable, publicKey: publicKey() };
  writeFileSync(join(dir, APPROVAL), JSON.stringify(approval, null, 1), 'utf8');
  return approval;
}

/** The approval of job `id` checked against the files on disk now: { approved, intact, changed[] } or null. Never throws. */
export function readApproval(id) {
  const dir = outDirOf(id), p = join(dir, APPROVAL);
  if (!existsSync(p)) return null;
  try {
    const a = JSON.parse(readFileSync(p, 'utf8'));
    const changed = a.files.filter(f => !existsSync(join(dir, f.name)) || sha256(readFileSync(join(dir, f.name))) !== f.sha256).map(f => f.name);
    let signed = false; try { signed = !!verifyReceipt(a.receipt, a.deliverable)?.ok; } catch (_) { signed = false; }
    return { approved: true, approvedAt: a.approvedAt, approvedBy: a.approvedBy, note: a.note, files: a.files.length, intact: changed.length === 0, changed, signed };
  } catch (e) { return { approved: false, error: e.message }; }
}

/** The package's files (and its manifest and approval) as one stored zip. */
export function packageZip(id) {
  const dir = outDirOf(id), m = readPackage(id);
  if (!m) throw Object.assign(new Error('this job has no package'), { status: 404 });
  const names = [...m.files.map(f => f.name), MANIFEST, ...(existsSync(join(dir, APPROVAL)) ? [APPROVAL] : [])].filter(n => existsSync(join(dir, n)));
  return { buffer: zipFolder(dir, names.map(path => ({ path }))), names, name: `${String(m.title || id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || id}-package.zip` };
}

export function installPackageRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  const job = (req, res) => { const id = String(req.params.id || ''); if (!JOB_RE.test(id)) { res.status(400).json({ error: 'bad job id' }); return null; } return id; };
  app.get('/api/studio/create/:id/package', route((req, res) => {
    const id = job(req, res); if (!id) return;
    const m = readPackage(id); if (!m) return res.status(404).json({ error: 'this job has no package (only commercials and song releases make one)' });
    const dir = outDirOf(id), caps = {};
    for (const f of m.files.filter(x => x.kind === 'captions' && /\.srt$/i.test(x.name))) caps[f.name] = captionPreview(readFileSync(join(dir, f.name), 'utf8'));
    res.json({ ...m, captionsPreview: caps, approval: readApproval(id), zip: `/api/studio/create/${id}/package.zip`, fileUrl: `/api/studio/create/${id}/files/` });
  }));
  app.get('/api/studio/create/:id/files/:name', route((req, res) => {
    const id = job(req, res); if (!id) return;
    const name = basename(String(req.params.name || ''));
    const m = readPackage(id);
    if (!m || !NAME_RE.test(name) || ![...m.files.map(f => f.name), MANIFEST, APPROVAL].includes(name)) return res.status(404).json({ error: 'no such file in this package' });
    const p = resolve(outDirOf(id), name);
    if (!existsSync(p)) return res.status(404).json({ error: 'no such file in this package' });
    res.sendFile(p);
  }));
  app.get('/api/studio/create/:id/package.zip', route((req, res) => {
    const id = job(req, res); if (!id) return;
    try {
      const z = packageZip(id);
      res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${z.name}"`, 'Content-Length': String(z.buffer.length) });
      res.end(z.buffer);
    } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  }));
  app.post('/api/studio/create/:id/approve', route((req, res) => {
    const id = job(req, res); if (!id) return;
    try { const a = approvePackage(id, { by: req.body?.by, note: req.body?.note }); res.json({ ok: true, approval: readApproval(id), signedStatementSha256: sha256(Buffer.from(String(a.deliverable))) }); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  }));
}
