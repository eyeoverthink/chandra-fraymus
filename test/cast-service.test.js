import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { db } from '../server/db.js';
import { ensureGoalExecutionsTable } from '../server/intelligence/goal-executions-schema.js';
import { QUESTIONS } from '../server/media/series.js';
import { listEntities, getEntity, entityLog, createEntity, setComponent, setStatus } from '../server/cast/store.js';
import { startNaming, approveIdentities, pendingIdentities, leaveOut, normIdentityEdit } from '../server/cast/service.js';
import { installCastRoutes, createCastTools } from '../server/cast/routes.js';

db.exec(`CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, run_id TEXT, role TEXT NOT NULL, content TEXT, tool_calls TEXT, tool_call_id TEXT, name TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, user_id TEXT DEFAULT 'local', status TEXT, error TEXT, provider TEXT, model TEXT, steps INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS agent_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general', key TEXT NOT NULL, value TEXT NOT NULL, confidence REAL DEFAULT 1.0, source TEXT DEFAULT 'agent', access_count INTEGER DEFAULT 0, verified_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS agent_retirements (agent_id TEXT PRIMARY KEY, quality REAL, samples INTEGER, reason TEXT, retired_at INTEGER, restored_at INTEGER, restored_by TEXT);`);
ensureGoalExecutionsTable();

const agents = [
  { id: 'ag-one', name: 'One', role: 'r', description: 'does one' },
  { id: 'ag-two', name: 'Two', role: 'r', description: 'does two' },
  { id: 'ag-bad', name: 'Bad Agent', role: 'r', description: 'always fails' },
];
const look = () => Object.fromEntries(QUESTIONS.character.map(q => [q.key, q.key === 'outfit' ? 'a plain grey wool coat over a navy shirt' : `some ${q.key}`]));
const draft = name => ({ identity: { name, age: '34', presentation: 'woman', history: 'Grew up near the coast.', profession: 'librarian', skills: ['a', 'b', 'c'], temperament: 'patient', interests: ['maps'] }, look: look(), grounded_in: ['x'] });
let n = 0;
const chat = async msgs => {
  const me = msgs.map(m => m.content).join('\n');
  if (/ag-bad/.test(me)) return 'not json at all';
  return JSON.stringify(draft(/ag-one/.test(me) ? 'Mara Quinn' : 'Jonas Reed'));
};
const no = async () => false;

test('naming job: two proposed with identities, one failed proposed with problems logged', async () => {
  const { jobId, done } = startNaming({ chat, isRealPerson: no, agents });
  const again = startNaming({ chat, isRealPerson: no, agents });
  assert.equal(again.jobId, jobId);
  await done;
  const all = listEntities();
  assert.equal(all.length, 3);
  assert.ok(all.every(e => e.status === 'proposed'));
  const one = all.find(e => e.agentId === 'ag-one'), bad = all.find(e => e.agentId === 'ag-bad');
  assert.equal(one.components.identity.name, 'Mara Quinn');
  assert.equal(one.name, 'Mara Quinn');
  assert.ok(one.components.look.outfit);
  assert.equal(bad.name, 'Bad Agent');
  assert.equal(bad.components.identity, undefined);
  assert.ok(entityLog(bad.id).some(l => l.action === 'draft_failed'));
  assert.equal(pendingIdentities().length, 3);
  // second job skips everyone who has an identity or a failed draft retried: only ag-bad is retried
  const r2 = startNaming({ chat, isRealPerson: no, agents });
  await r2.done;
  assert.equal(listEntities().length, 3);
});

test('approve: rename to the other name is refused for that item, the other is named', () => {
  const [a, b] = ['ag-one', 'ag-two'].map(x => listEntities().find(e => e.agentId === x));
  const r = approveIdentities([{ id: a.id }, { id: b.id, edits: { name: 'Mara Quinn' } }]);
  assert.equal(r.named, 1);
  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0].reason, /taken/);
  assert.equal(getEntity(a.id).status, 'named');
  assert.equal(getEntity(b.id).status, 'proposed');
  const ok = approveIdentities([{ id: b.id, edits: { name: 'Jonas Reed II', profession: 'cartographer', look: { hair: 'short grey' } } }]);
  assert.equal(ok.named, 1);
  const e = getEntity(b.id);
  assert.equal(e.name, 'Jonas Reed II'); assert.equal(e.components.identity.profession, 'cartographer'); assert.equal(e.components.look.hair, 'short grey');
});

test('an entity with no drafted identity is refused on approve, and leave-out works', () => {
  const bad = listEntities().find(e => e.agentId === 'ag-bad');
  assert.equal(approveIdentities([{ id: bad.id }]).refused.length, 1); // no identity
  assert.equal(leaveOut(bad.id).status, 'left_out');
});

test('routes: order, merges with injected embed, approve, 404, tools', async () => {
  const app = express(); app.use(express.json());
  const embed = async texts => texts.map(() => Float32Array.from([1, 0]));
  installCastRoutes(app, { embed, agents, chat, isRealPerson: no });
  app.use((e, _req, res, _next) => res.status(500).json({ error: e.message }));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const m = await fetch(`${base}/api/cast/merges`); assert.equal(m.status, 200); assert.ok(Array.isArray((await m.json()).groups));
    assert.equal((await fetch(`${base}/api/cast/naming/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/cast/nope`)).status, 404);
    const l = await (await fetch(`${base}/api/cast`)).json(); assert.equal(l.entities.length, 3);
    const one = l.entities.find(e => e.agentId === 'ag-one');
    assert.equal((await fetch(`${base}/api/cast/${one.id}`)).status, 200);
    assert.ok(Array.isArray((await (await fetch(`${base}/api/cast/${one.id}/log?limit=99999`)).json()).log));
    assert.equal((await fetch(`${base}/api/cast/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400);
    const tools = createCastTools();
    assert.deepEqual(tools.map(t => t.name), ['cast.list', 'cast.person', 'cast.place', 'cast.ask']);
    assert.equal((await tools[0].execute({ args: {} })).cast.length, 3);
    assert.equal((await tools[1].execute({ args: { id: one.id } })).agentId, 'ag-one');
  } finally { srv.close(); }
});

test('a left-out agent is never drafted again', async () => {
  const before = listEntities().length;
  const r = startNaming({ chat, isRealPerson: no, agents });
  await r.done;
  assert.equal(listEntities().length, before);
  const bad = listEntities().filter(e => e.agentId === 'ag-bad');
  assert.equal(bad.length, 1);
  assert.equal(bad[0].status, 'left_out');
});

test('the approval list carries why a draft failed', async () => {
  const more = [{ id: 'ag-fail2', name: 'Fail Two', role: 'r', description: 'x' }];
  await startNaming({ chat: async () => 'nope', isRealPerson: no, agents: more }).done;
  const p = pendingIdentities().find(e => e.agentId === 'ag-fail2');
  assert.ok(Array.isArray(p.problems) && p.problems.length > 0);
  assert.match(p.problems.join(' '), /JSON/);
  const app = express(); app.use(express.json()); installCastRoutes(app, {});
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const l = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/cast?status=proposed`)).json();
    assert.ok(l.entities.find(e => e.agentId === 'ag-fail2').problems.length > 0);
  } finally { srv.close(); }
});

test('two proposed items edited to the same new name in ONE request: exactly one is named', async () => {
  const mk = [{ id: 'ag-p1', name: 'P1', role: 'r', description: 'x' }, { id: 'ag-p2', name: 'P2', role: 'r', description: 'y' }];
  const names = ['Ida Bloom', 'Otto Vale'];
  let i = 0;
  await startNaming({ chat: async () => JSON.stringify(draft(names[i++])), isRealPerson: no, agents: mk }).done;
  const ids = ['ag-p1', 'ag-p2'].map(a => listEntities().find(e => e.agentId === a).id);
  const r = approveIdentities(ids.map(id => ({ id, edits: { name: 'Twin Name' } })));
  assert.equal(r.named, 1);
  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0].reason, /taken/);
  assert.equal(ids.filter(id => getEntity(id).status === 'named').length, 1);
});

test('the shared takenNames set: the same name proposed for two agents is never kept twice', async () => {
  const mk = [{ id: 'ag-s1', name: 'S1', role: 'r', description: 'x' }, { id: 'ag-s2', name: 'S2', role: 'r', description: 'y' }];
  // always proposes "Zed Moon" until told the name is taken or too close, then "Ula Brandt" (a surname shared with
  // anyone in the cast is refused since 2026-12-06, so the retry must change both parts)
  const stubborn = async msgs => JSON.stringify(draft(/taken|too close/.test(msgs.map(m => m.content).join(' ')) ? 'Ula Brandt' : 'Zed Moon'));
  await startNaming({ chat: stubborn, isRealPerson: no, agents: mk }).done;
  const names = ['ag-s1', 'ag-s2'].map(a => listEntities().find(e => e.agentId === a).components.identity?.name).filter(Boolean);
  assert.equal(names.length, 2);
  assert.equal(new Set(names.map(n => n.toLowerCase())).size, 2);
});

test('a failed redraft clears the old draft and its name (seen live: old colliding names stayed in the list)', async () => {
  const mk = [{ id: 'ag-rd1', name: 'Redraft One', role: 'r', description: 'x' }];
  await startNaming({ chat: async () => JSON.stringify(draft('Odile Ferrand')), isRealPerson: no, agents: mk }).done;
  const e1 = listEntities().find(e => e.agentId === 'ag-rd1');
  assert.equal(e1.components.identity.name, 'Odile Ferrand');
  await startNaming({ chat: async () => 'not json', isRealPerson: no, agents: mk, redraft: true }).done;
  const e2 = getEntity(e1.id);
  assert.equal(e2.components.identity, null);
  assert.equal(e2.name, 'Redraft One');
  assert.equal(e2.status, 'proposed');
});

test('approval edits keep each field in its shape: lists stay lists, objects never land in a scalar', () => {
  const { id } = createEntity({ kind: 'person', name: 'Ida Shape', agentId: 'ag-shape' });
  setComponent(id, 'identity', draft('Ida Shape').identity);
  const r = approveIdentities([{ id, edits: { interests: 'maps, tides , ,boats', skills: ['x', ' y ', ''], profession: { evil: true }, temperament: '  steady  ' } }]);
  assert.equal(r.named, 1);
  const idn = getEntity(id).components.identity;
  assert.deepEqual(idn.interests, ['maps', 'tides', 'boats']);
  assert.deepEqual(idn.skills, ['x', 'y']);
  assert.equal(idn.profession, 'librarian'); // the object was ignored, the drafted value kept
  assert.equal(idn.temperament, 'steady');
  assert.equal(normIdentityEdit('interests', { a: 1 }), undefined);
  assert.equal(normIdentityEdit('skills', 'a,b,c,d,e,f,g,h,i,j').length, 8);
  assert.equal(normIdentityEdit('age', 'x'.repeat(500)).length, 160);
});

test('GET /api/cast never sends voice candidate file paths; the audio route serves the sample', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { DATA_DIR } = await import('../server/config.js');
  const { id } = createEntity({ kind: 'person', name: 'Vera Voice', agentId: 'ag-voice' });
  const dir = join(DATA_DIR, 'cast', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'voice-1.wav'), 'RIFFtest');
  setComponent(id, 'voice', { candidates: [{ k: 1, seed: 7, file: join(dir, 'voice-1.wav') }] });
  setStatus(id, 'named'); setStatus(id, 'building');
  const app = express(); app.use(express.json());
  installCastRoutes(app, { agents });
  app.use((e, _req, res, _next) => res.status(500).json({ error: e.message }));
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const l = await (await fetch(`${base}/api/cast`)).json();
    const v = l.entities.find(e => e.id === id).components.voice.candidates[0];
    assert.deepEqual(v, { k: 1, seed: 7 });
    const a = await fetch(`${base}/api/cast/${id}/voice/candidates/1/audio`);
    assert.equal(a.status, 200); assert.equal(a.headers.get('cache-control'), 'no-store'); assert.equal(await a.text(), 'RIFFtest');
    assert.equal((await fetch(`${base}/api/cast/${id}/voice/candidates/2/audio`)).status, 404);
    assert.equal((await fetch(`${base}/api/cast/${id}/voice/candidates/x/audio`)).status, 400);
  } finally { srv.close(); }
});
