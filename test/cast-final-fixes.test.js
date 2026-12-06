// Final review fixes for the Cast: hand-written agents in merges, merged people, import safety, export completeness,
// the voice routes' status codes, file paths, the builder route and the series route that shadowed /api/cast/:id.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { db } from '../server/db.js';
import { DATA_DIR } from '../server/config.js';
import { ensureGoalExecutionsTable } from '../server/intelligence/goal-executions-schema.js';
import { isRetired } from '../server/intelligence/agent-quality.js';
import { createEntity, getEntity, setComponent, setStatus, exportEntity, importEntity, entityLog } from '../server/cast/store.js';
import { duplicateGroups, applyMerge, undoMerge } from '../server/cast/merge.js';
import { designCandidates } from '../server/cast/voice.js';
import { castBuilderInfo } from '../server/cast/build.js';
import { installCastRoutes, createCastTools, importCastPerson } from '../server/cast/routes.js';
import { createCast, getCast, setCastLora, deleteSeries, ensureCastSeries, installSeriesRoutes } from '../server/media/series.js';

db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, run_id TEXT, role TEXT NOT NULL, content TEXT, tool_calls TEXT, tool_call_id TEXT, name TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, user_id TEXT DEFAULT 'local', status TEXT, error TEXT, provider TEXT, model TEXT, steps INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS agent_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general', key TEXT NOT NULL, value TEXT NOT NULL, confidence REAL DEFAULT 1.0, source TEXT DEFAULT 'agent', access_count INTEGER DEFAULT 0, verified_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_retirements (agent_id TEXT PRIMARY KEY, quality REAL, samples INTEGER, reason TEXT, retired_at INTEGER, restored_at INTEGER, restored_by TEXT);`);
ensureGoalExecutionsTable();

const now = Date.now();
for (let i = 0; i < 3; i++) db.prepare(`INSERT INTO runs (id, thread_id, status, model, created_at, updated_at) VALUES (?,?,?,?,?,?)`).run(`fx-${i}`, 't', 'done', 'twin-busy:default', now, now);
const agents = [
  { id: 'twin-hand', name: 'Twin Hand', role: 'twin', description: 'does twin things', source: 'default' },
  { id: 'twin-busy', name: 'Twin Busy', role: 'twin', description: 'does twin things', source: 'override' },
  { id: 'twin-quiet', name: 'Twin Quiet', role: 'twin', description: 'does twin things', source: 'override' },
];
const embed = async texts => texts.map(() => Float32Array.from([1, 0]));

// a stand-in VoiceStudio whose profile answer the test picks
let vs, vsBase, profileMode = 'ok';
let app, srv, base;
before(async () => {
  vs = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      if (req.url === '/generate') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 1)])); }
      else if (req.url === '/profiles') {
        if (profileMode === 'err') { res.writeHead(500); res.end('boom'); }
        else if (profileMode === 'exists') { res.writeHead(409, { 'content-type': 'application/json' }); res.end('{"error":"exists"}'); }
        else { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"prof-9"}'); }
      } else { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(r => vs.listen(0, '127.0.0.1', r));
  vsBase = `http://127.0.0.1:${vs.address().port}`;
  process.env.FRAYMUS_VOICESTUDIO_URL = vsBase;
  app = express(); app.use(express.json());
  installSeriesRoutes(app);                     // installed first, as in the real app
  installCastRoutes(app, { embed, agents });
  app.use((e, _req, res, _next) => res.status(500).json({ error: e.message })); // eslint-disable-line no-unused-vars
  srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { vs.close(); srv.close(); });

const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

test('the hand-written agent is the keeper, even with fewer runs; the group names it', async () => {
  const [g] = await duplicateGroups({ agents, embed });
  assert.equal(g.keep, 'twin-hand');
  assert.deepEqual(g.handWritten, ['twin-hand']);
  assert.deepEqual([...g.merge].sort(), ['twin-busy', 'twin-quiet']);
});

test('a merge never retires a hand-written agent unless asked; route checks ids', async () => {
  const bad = { keep: 'twin-busy', merge: ['twin-hand'] };
  assert.throws(() => applyMerge(bad, agents), e => e.status === 409 && /hand-written/.test(e.message));
  assert.equal(isRetired('twin-hand'), false);
  let r = await post('/api/cast/merges/apply', { groups: [bad] });
  assert.equal(r.status, 409); assert.match((await r.json()).error, /hand-written/);
  r = await post('/api/cast/merges/apply', { groups: [{ keep: 'twin-busy', merge: ['ghost-agent'] }] });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /no such agent: ghost-agent/);
  r = await post('/api/cast/merges/apply', { groups: [{ keep: 'twin-busy', merge: ['twin-busy'] }] });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /both kept and merged/);
  r = await post('/api/cast/merges/apply', { groups: [{ keep: 'twin-busy', merge: [] }] });
  assert.equal(r.status, 400);
  // a bad second group stops the whole request before the first is applied
  r = await post('/api/cast/merges/apply', { groups: [{ keep: 'twin-hand', merge: ['twin-quiet'] }, { keep: 'x', merge: ['y'] }] });
  assert.equal(r.status, 400);
  assert.equal(isRetired('twin-quiet'), false);
});

test('a merged-away agent\'s person becomes merged, and undo gives back their status', () => {
  const p = createEntity({ name: 'Quiet Twin Person', agentId: 'twin-quiet' });
  setStatus(p.id, 'named');
  const { entityId } = applyMerge({ keep: 'twin-hand', merge: ['twin-quiet'], similarity: 0.99 }, agents);
  assert.equal(getEntity(p.id).status, 'merged');
  const rec = getEntity(entityId).components.merge.merged.find(m => m.agentId === 'twin-quiet');
  assert.deepEqual(rec.people, [{ id: p.id, status: 'named' }]);
  const u = undoMerge(entityId, 'twin-quiet');
  assert.deepEqual(u.people, [p.id]);
  assert.equal(getEntity(p.id).status, 'named');
  assert.equal(isRetired('twin-quiet'), false);
});

test('undo-merge route maps undoMerge statuses', async () => {
  const p = createEntity({ name: 'Busy Twin Person', agentId: 'twin-busy' });
  const { entityId } = applyMerge({ keep: 'twin-hand', merge: ['twin-busy'], similarity: 0.99 }, agents);
  let r = await post(`/api/cast/${entityId}/undo-merge`, { agentId: 'not-merged' });
  assert.equal(r.status, 400);
  r = await post(`/api/cast/person--nobody-x/undo-merge`, { agentId: 'twin-busy' });
  assert.equal(r.status, 404);
  r = await post(`/api/cast/${entityId}/undo-merge`, { agentId: 'twin-busy' });
  assert.equal(r.status, 200);
  assert.equal(getEntity(p.id).status, 'proposed');
  assert.throws(() => undoMerge('person--nobody-x', 'twin-busy'), e => e.status === 404);
});

test('import refuses unsafe file entries and touches nothing', () => {
  const cases = [
    [{ ref: 'a.png', kind: 'shelf', stored: 'sub/a.png' }, /bad stored file name/],
    [{ ref: 'a.png', kind: 'shelf', stored: '..' }, /bad stored file name/],
    [{ ref: 'media/x.txt', kind: 'path', stored: 'x' }, /only files under cast/],
    [{ ref: 'cast/../x.txt', kind: 'path', stored: 'x' }, /bad path/],
    [{ ref: '../x.safetensors', kind: 'lora', stored: 'x' }, /bad LoRA name/],
    [{ ref: 'x', kind: 'weird', stored: 'x' }, /unknown file kind/],
  ];
  for (const [bad, re] of cases) {
    const dir = mkdtempSync(join(DATA_DIR, 'cast-bad-'));
    mkdirSync(join(dir, 'files'));
    const okName = `fx-${Math.random().toString(36).slice(2)}.png`;
    writeFileSync(join(dir, 'files', okName), 'OK'); writeFileSync(join(dir, 'files', 'x'), 'x');
    const before = db.prepare('SELECT COUNT(*) AS n FROM entities').get().n;
    writeFileSync(join(dir, 'entity.json'), JSON.stringify({ format: 'cast-entity/1', kind: 'person', name: 'Bad', components: {}, files: [{ ref: okName, kind: 'shelf', stored: okName }, bad] }));
    assert.throws(() => importEntity(dir), e => e.status === 400 && re.test(e.message), JSON.stringify(bad));
    assert.equal(existsSync(join(DATA_DIR, 'media', okName)), false, 'the good file was not copied before the check failed');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, before);
  }
  const dir = mkdtempSync(join(DATA_DIR, 'cast-bad-'));
  writeFileSync(join(dir, 'entity.json'), JSON.stringify({ format: 'cast-entity/1', kind: 'person', name: 'Bad', components: { evil: {} }, files: [] }));
  assert.throws(() => importEntity(dir), /unknown component evil/);
});

test('export carries the series cast row and its LoRA; import brings both back under the same id, once', () => {
  ensureCastSeries();
  const entry = createCast({ series: 'cast', kind: 'character', name: `Lora Person ${Date.now()}`, answers: { age: '30', presentation: 'woman', hair: 'short black bob', outfit: 'a navy coat', build: 'average', voice: 'none' } });
  const token = `tok${Date.now()}`;
  setCastLora(entry.id, { name: `chandra-cast-${token}.safetensors`, token, strength: 0.75 });
  mkdirSync(join(DATA_DIR, 'loras'), { recursive: true });
  writeFileSync(join(DATA_DIR, 'loras', `${token}.safetensors`), 'LORA');
  const p = createEntity({ name: 'Lora Person' });
  setComponent(p.id, 'look', { cast: entry.id });
  setComponent(p.id, 'voice', { name: 'cast-lora-person-abc123', seed: 7, sample: 'cast/x/voice-1.wav', profileId: 'p' });
  const dir = mkdtempSync(join(DATA_DIR, 'cast-export-'));
  const out = exportEntity(p.id, dir);
  assert.equal(out.seriesCast, entry.id);
  assert.deepEqual(out.voiceProfile, { name: 'cast-lora-person-abc123', seed: 7, sample: 'cast/x/voice-1.wav', needsRecreate: true });
  assert.ok(out.files.some(f => f.kind === 'lora' && f.ref === `${token}.safetensors`));
  db.prepare('DELETE FROM series_cast WHERE id = ?').run(entry.id);
  rmSync(join(DATA_DIR, 'loras', `${token}.safetensors`));
  db.prepare("DELETE FROM series WHERE id = 'cast'").run();   // a fresh install: the import makes sure of the series
  const imp = importCastPerson(dir);
  assert.ok(db.prepare("SELECT 1 FROM series WHERE id = 'cast'").get(), 'the cast series exists, so the row is not orphaned');
  assert.equal(imp.seriesCast, entry.id);
  assert.equal(getCast(entry.id).lora.token, token);
  assert.equal(readFileSync(join(DATA_DIR, 'loras', `${token}.safetensors`), 'utf8'), 'LORA');
  assert.equal(imp.voiceProfile.needsRecreate, true);
  assert.throws(() => importEntity(dir), e => e.status === 409 && /already exists/.test(e.message));
});

async function waitingPerson(name) {
  const { id } = createEntity({ name, agentId: `ag-${name.toLowerCase().replace(/\W+/g, '-')}` });
  setComponent(id, 'identity', { name, age: '40', presentation: 'woman', history: 'Grew up by the sea.' });
  setStatus(id, 'named'); setStatus(id, 'building');
  const c = await designCandidates(id, { base: vsBase });
  setComponent(id, 'voice', { candidates: c.map(x => ({ k: x.k, seed: x.seed, file: x.file })) });
  return id;
}

test('voice/choose: 409 when not waiting, 400 for no candidates, 502 when VoiceStudio fails, an existing profile counts as chosen', async () => {
  const fresh = createEntity({ name: 'Never Built' });
  let r = await post(`/api/cast/${fresh.id}/voice/choose`, { k: 1 });
  assert.equal(r.status, 409);
  const nocand = createEntity({ name: 'No Candidates' }); setStatus(nocand.id, 'named'); setStatus(nocand.id, 'building');
  r = await post(`/api/cast/${nocand.id}/voice/choose`, { k: 1 });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /no candidates/);
  const a = await waitingPerson('Vox Fail');
  profileMode = 'err';
  r = await post(`/api/cast/${a}/voice/choose`, { k: 1 });
  assert.equal(r.status, 502); assert.match((await r.json()).error, /HTTP 500/);
  r = await post(`/api/cast/${a}/voice/choose`, { k: 9 });
  assert.equal(r.status, 400);
  profileMode = 'exists';
  r = await post(`/api/cast/${a}/voice/choose`, { k: 1 });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.existed, true); assert.match(body.name, /^cast-vox-fail-[0-9a-f]{6}$/);
  r = await post(`/api/cast/${a}/voice/choose`, { k: 2 });
  assert.equal(r.status, 409, 'a voice already chosen');
  profileMode = 'ok';
  // two people whose names differ only in punctuation get different profiles
  const b = await waitingPerson('Ann-Lee'), c = await waitingPerson('Ann Lee');
  const nb = (await (await post(`/api/cast/${b}/voice/choose`, { k: 1 })).json()).name;
  const nc = (await (await post(`/api/cast/${c}/voice/choose`, { k: 1 })).json()).name;
  assert.notEqual(nb, nc);
});

test('VoiceStudio unreachable on choose is 502', async () => {
  const a = await waitingPerson('Vox Gone');
  const saved = process.env.FRAYMUS_VOICESTUDIO_URL;
  process.env.FRAYMUS_VOICESTUDIO_URL = 'http://127.0.0.1:1';
  try {
    const r = await post(`/api/cast/${a}/voice/choose`, { k: 1 });
    assert.equal(r.status, 502); assert.match((await r.json()).error, /could not be reached/);
  } finally { process.env.FRAYMUS_VOICESTUDIO_URL = saved; }
});

test('person data never carries file paths; series routes no longer shadow the Cast', async () => {
  const id = await waitingPerson('Path Hidden');
  const r = await fetch(`${base}/api/cast/${id}`);
  assert.equal(r.status, 200);
  const e = await r.json();
  assert.ok(e.components.voice.candidates.length);
  for (const c of e.components.voice.candidates) assert.equal(c.file, undefined);
  const tool = createCastTools().find(t => t.name === 'cast.person');
  const t = await tool.execute({ args: { id } });
  for (const c of t.components.voice.candidates) assert.equal(c.file, undefined);
  assert.equal((await fetch(`${base}/api/cast/merges`)).status, 200);
  assert.equal((await fetch(`${base}/api/cast/person--nobody-at-all`)).status, 404);
  assert.throws(() => deleteSeries('cast'), e => e.status === 409);
  assert.equal((await fetch(`${base}/api/series/cast`, { method: 'DELETE' })).status, 409);
});

test('build route, builder route and export route', async () => {
  const p = createEntity({ name: 'Route Person' });
  let r = await post(`/api/cast/${p.id}/build`, {});
  assert.equal(r.status, 409); assert.match((await r.json()).error, /is proposed/);
  setStatus(p.id, 'named');
  r = await post(`/api/cast/${p.id}/build`, { redo: 'nonsense' });
  assert.equal(r.status, 400);
  r = await fetch(`${base}/api/cast/builder`);
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(typeof b.buildsTonight, 'number'); assert.equal(b.running, false);
  const info = await castBuilderInfo({ next: async () => p.id });
  assert.deepEqual(info.next, { id: p.id, name: 'Route Person' });
  assert.equal((await fetch(`${base}/api/cast/${p.id}/export`)).status, 404, 'no GET export');
  r = await post(`/api/cast/${p.id}/export`);
  assert.equal(r.status, 200);
  const ex = await r.json();
  assert.ok(existsSync(join(ex.dir, 'entity.json')));
  assert.ok(readdirSync(ex.dir).includes('files'));
  assert.ok(entityLog(p.id).length > 0);
});
