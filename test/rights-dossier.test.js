// R1-07: the rights dossier for a media deliverable — every input file with provenance, every model with its licence,
// voices and consent — and it must list 100% of the models in the job's card_ledger rows.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { db } from '../server/db.js';
import { DATA_DIR } from '../server/config.js';

const D = await import('../server/media/rights-dossier.js');
const { recordCard } = await import('../server/intelligence/card-ledger.js');
await import('../server/media/media-meta.js');
const { installSecurityRoutes } = await import('../server/security/routes.js');

const job = 'job-' + randomUUID().slice(0, 8);
const put = (dir, name, text) => { mkdirSync(join(DATA_DIR, dir), { recursive: true }); writeFileSync(join(DATA_DIR, dir, name), text); };
const meta = (file, kind, op, prompt, params, source = null) => db.prepare('INSERT OR REPLACE INTO media_meta (file, kind, op, prompt, params, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(file, kind, op, prompt, JSON.stringify(params), source, Date.now());

const still = `1-${job}-still.png`, styled = `2-${job}-styled.png`, film = `3-${job}-film.mp4`, song = `4-${job}-song.mp3`, face = `5-${job}-face.png`;
put('media', still, 'still'); put('media', styled, 'styled'); put('video', film, 'film'); put('music', song, 'song'); put('media', face, 'face');
meta(still, 'image', 'generate', 'a lighthouse at dusk', { seed: 42, checkpoint: 'animagine-xl-4.0-opt.safetensors' });
meta(styled, 'image', 'look', 'woodblock', { from: still });
meta(face, 'image', 'look', 'restyle', { realFace: true, consent: true });
meta(film, 'video', 'motion', 'waves roll', { file: styled, seed: 7, cast: ['night-streets--mara'] });
meta(song, 'audio', 'compose', 'calm piano', { bpm: 68 });

db.exec(`CREATE TABLE IF NOT EXISTS series_cast (id TEXT PRIMARY KEY, series_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, answers TEXT NOT NULL, description TEXT NOT NULL,
  picture TEXT, views TEXT, sheet TEXT, voice TEXT, real_person INTEGER NOT NULL DEFAULT 0, consent TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
db.prepare(`INSERT OR REPLACE INTO series_cast (id, series_id, kind, name, answers, description, voice, real_person, consent, created_at, updated_at) VALUES (?, 'night-streets', 'character', 'Mara', '{}', 'a woman', 'mara-voice', 1, ?, 1, 1)`)
  .run('night-streets--mara', JSON.stringify({ given: true, who: 'Mara Example' }));

const rows = [
  { kind: 'paint', label: 'paint backdrop', detail: { worker: 'home' } },
  { kind: 'motion', label: 'from-take control clip', machine: 'home' },
  { kind: 'motion', label: 'wan motion clip', machine: 'home' },
  { kind: 'mesh', label: 'avatar mesh' },
  { kind: 'music', label: 'music' },
  { kind: 'model', label: 'make:script', detail: { model: 'qwen3:14b' }, card: 'gpu' },
  { kind: 'model', label: 'make:writer', detail: { model: 'fraynix-dna:8b' }, card: 'gpu' },
  { kind: 'voice', label: 'voice: vaughn-one', machine: 'this PC' },
  { kind: 'voice', label: 'voice: mara-voice', machine: 'this PC' },
  { kind: 'voice', label: 'voice: en-US-GuyNeural', machine: 'this PC' },
  { kind: 'render', label: 'video render', card: 'cpu' },
  { kind: 'matte', label: 'matte', card: 'cpu' },
  { kind: 'teleport', label: 'something new' },
];
for (const r of rows) recordCard({ machine: r.machine || 'home', card: r.card || 'gpu', kind: r.kind, seconds: 1, job, label: r.label, detail: r.detail || null, origin: 'api' });

test('every card_ledger row of the job is covered by a model entry; unknowns are listed, not dropped', () => {
  const d = D.buildRightsDossier({ jobId: job, files: [film, song] });
  assert.equal(d.coverage.ledgerRows, rows.length);
  assert.equal(d.coverage.rowsCovered, rows.length);
  assert.equal(d.coverage.share, 1);
  const ids = d.models.map(m => m.id);
  for (const want of ['sdxl-base-1.0', 'wan2.2-fun-control-5b', 'wan2.2-ti2v-5b', 'hunyuan3d-2.0', 'ace-step-1.5-turbo', 'llm:qwen3:14b', 'llm:fraynix-dna:8b', 'u2net', 'fraymus-video-studio'])
    assert.ok(ids.includes(want), `models list ${want}`);
  assert.ok(ids.includes('animagine-xl-4.0'), 'a checkpoint named in media_meta params is listed too');
  const unknown = d.models.find(m => m.id === 'unknown:teleport');
  assert.ok(unknown && unknown.licence === 'unknown');
  assert.equal(d.models.find(m => m.id === 'llm:qwen3:14b').licence, 'Apache-2.0');
  assert.match(d.models.find(m => m.id === 'llm:fraynix-dna:8b').licence, /Llama 3\.1/);
  const hy = d.models.find(m => m.id === 'hunyuan3d-2.0');
  assert.match(hy.restrictions, /EU/);
  assert.ok(d.issues.some(i => /hunyuan3d-2\.0/i.test(i)), 'a regional restriction is an issue');
  assert.ok(d.issues.some(i => /unknown:teleport/.test(i)), 'an unknown model is an issue');
});

test('inputs are followed through provenance; voices and consent are listed', () => {
  const d = D.buildRightsDossier({ jobId: job, files: [film, song] });
  const names = d.files.map(f => f.file);
  for (const f of [film, styled, still, song]) assert.ok(names.includes(f), `file ${f}`);
  assert.equal(d.files.find(f => f.file === still).prompt, 'a lighthouse at dusk');
  assert.equal(d.files.find(f => f.file === still).seed, 42);
  assert.match(d.files.find(f => f.file === film).sha256, /^[0-9a-f]{64}$/);
  assert.equal(d.files.find(f => f.file === styled).role, 'input');
  const v = Object.fromEntries(d.voices.map(x => [x.name, x]));
  assert.equal(v['en-US-GuyNeural'].type, 'stock');
  assert.equal(v['mara-voice'].consent.given, true);
  assert.equal(v['vaughn-one'].consent, null);
  assert.ok(d.issues.some(i => /vaughn-one/.test(i) && /consent/.test(i)), 'a cloned voice with no consent on record is an issue');
  assert.ok(d.consent.some(c => c.cast === 'night-streets--mara' && c.given === true));
  const withFace = D.buildRightsDossier({ files: [face] });
  assert.ok(withFace.consent.some(c => c.file === face && c.realFace === true && c.given === true));
});

test('the dossier is signed; changing an entry fails verification', () => {
  const d = D.buildRightsDossier({ jobId: job, files: [film, song] });
  const signed = D.signRightsDossier(d);
  assert.equal(D.verifyRightsDossier(signed).ok, true);
  const t = JSON.parse(JSON.stringify(signed));
  t.dossier.models.find(m => m.id === 'hunyuan3d-2.0').licence = 'MIT';
  assert.equal(D.verifyRightsDossier(t).ok, false);
  const t2 = JSON.parse(JSON.stringify(signed));
  t2.dossier.voices = t2.dossier.voices.filter(x => x.name !== 'vaughn-one');
  assert.equal(D.verifyRightsDossier(t2).ok, false);
});

test('route: GET /api/media/rights-dossier', async () => {
  const app = express(); app.use(express.json()); installSecurityRoutes(app);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  after(() => { server.closeAllConnections?.(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/api/media/rights-dossier?job=${job}&files=${encodeURIComponent(film)}`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.dossier.coverage.share, 1);
  assert.equal(j.check.ok, true);
  assert.equal((await fetch(`${base}/api/media/rights-dossier`)).status, 400);
  assert.equal((await fetch(`${base}/api/media/rights-dossier?files=..%2F..%2Fsecret`)).status, 400);
});
