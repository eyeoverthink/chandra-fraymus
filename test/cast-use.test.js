import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEntity, setStatus, setComponent } from '../server/cast/store.js';
import { requireCast, castIdFor, ensureCastSeries, createCast, QUESTIONS } from '../server/media/series.js';
import { placeCharacter } from '../server/media/figures.js';
import { createCastTools } from '../server/cast/routes.js';
import { createWorldObservationTools } from '../server/intelligence/world-pollers.js';
import { createChannelReportTools } from '../server/youtube/channels.js';
import { db } from '../server/db.js';

const answers = Object.fromEntries(QUESTIONS.character.map(q => [q.key, 'a navy coat']));
ensureCastSeries();
const entry = createCast({ series: 'cast', kind: 'character', name: 'Mara Use', answers });
const mara = createEntity({ name: 'Mara Use', agentId: 'ariadne' });
setComponent(mara.id, 'look', { cast: entry.id });

test('a person id resolves to the cast entry of their look', () => {
  assert.equal(castIdFor(mara.id), entry.id);
  assert.equal(castIdFor('plain--id'), 'plain--id');
  assert.deepEqual(requireCast([mara.id]).map(c => c.id), [entry.id]);
  assert.deepEqual(requireCast([entry.id]).map(c => c.id), [entry.id]);
});

test('an unknown person is a 404', () => {
  assert.throws(() => requireCast(['person--nobody']), e => e.status === 404);
});

test('placing a person who is not ready is refused with the status', () => {
  assert.throws(() => placeCharacter({ site: '/sites/x', person: mara.id }), e => /status proposed/.test(e.message));
  assert.throws(() => placeCharacter({ site: '/sites/x', person: 'person--nobody' }), e => e.status === 404);
});

test('cast.ask: refuses unless ready, names the status', async () => {
  const calls = [];
  const tools = createCastTools({ runner: async (...a) => { calls.push(a); return { runId: 'r1', status: 'done', lastReply: 'hello' }; }, canceller: () => {} });
  const ask = tools.find(t => t.name === 'cast.ask');
  const r = await ask.execute({ args: { person: mara.id, question: 'hi?' } });
  assert.match(r.error, /status proposed/);
  assert.equal(calls.length, 0);
  setStatus(mara.id, 'ready');
  const ok = await ask.execute({ args: { person: mara.id, question: 'hi?' } });
  assert.equal(ok.reply, 'hello');
  assert.equal(calls[0][1], 'ariadne');
  assert.equal(calls[0][4], 300_000);
  assert.deepEqual(calls[0][5], { fanout: true });
});

test('cast.ask: a run that is not done is cancelled and said so', async () => {
  const cancelled = [];
  const tools = createCastTools({ runner: async () => ({ runId: 'r9', status: 'awaiting_approval', lastReply: '' }), canceller: id => cancelled.push(id) });
  const r = await tools.find(t => t.name === 'cast.ask').execute({ args: { person: mara.id, question: 'x' } });
  assert.match(r.error, /awaiting_approval/);
  assert.deepEqual(cancelled, ['r9']);
});

test('world.observations reads the table, clamped, newest first', async () => {
  db.prepare(`CREATE TABLE IF NOT EXISTS world_observations (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, query TEXT, url TEXT, title TEXT, snippet TEXT, source TEXT, published_at TEXT, observed_at INTEGER)`).run();
  const ins = db.prepare(`INSERT OR IGNORE INTO world_observations (kind, query, url, title, snippet, source, observed_at) VALUES (?,?,?,?,?,?,?)`);
  ins.run('web', 'q', 'u1', 'old', 's', 'ddg', 1000); ins.run('web', 'q', 'u2', 'new', 's', 'ddg', 2000); ins.run('youtube', 'q', 'u3', 'vid', 's', 'yt', 1500);
  const t = createWorldObservationTools()[0];
  const r = await t.execute({ args: { limit: 999 } });
  assert.equal(r.observations[0].title, 'new');
  assert.equal((await t.execute({ args: { kind: 'youtube', limit: 0 } })).observations.length, 1);
  assert.match(t.description, /^What is new/);
});

test('youtube.channels_report answers with a list', async () => {
  const r = await createChannelReportTools()[0].execute({ args: {} });
  assert.ok(Array.isArray(r.channels));
});

test('cast.ask is a fan-out tool: a fan-out run cannot ask another person', async () => {
  const { FANOUT_TOOLS } = await import('../server/fleet/runtime.js');
  assert.ok(FANOUT_TOOLS.has('cast.ask'));
});

test('a person with no look is a 409 naming the status', () => {
  const p = createEntity({ name: 'Nolook Person' });
  assert.throws(() => requireCast([p.id]), e => e.status === 409 && /status proposed/.test(e.message));
});

test('cast.place picks the rigged model, else the clean one, name defaults, 409 without a body', async () => {
  const seen = [];
  const tools = createCastTools({ place: a => { seen.push(a); return { figure: 'x', site: 's' }; } });
  const place = tools.find(t => t.name === 'cast.place');
  // the tool passes the person through; the real placeCharacter resolves the model, so check it with a stand-in site
  const { mkdirSync, writeFileSync, copyFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { SITES_DIR } = await import('../server/media/page-builder.js');
  mkdirSync(join(SITES_DIR, 'castuse'), { recursive: true });
  writeFileSync(join(SITES_DIR, 'castuse', 'index.html'), '<html>ChandraCity.mount</html>');
  const mk = (name, body) => { const p = createEntity({ name }); setComponent(p.id, 'body', body); setStatus(p.id, 'ready'); return p; };
  const none = mk('Body None', {});
  assert.throws(() => placeCharacter({ site: '/sites/castuse', person: none.id }), e => e.status === 409 && /no body model/.test(e.message));
  const tried = [];
  for (const [name, body, want] of [['Body Rig', { rig: { rigged: 'rig.glb' }, model_prep: { clean: 'clean.glb' } }, 'rig.glb'], ['Body Clean', { model_prep: { clean: 'clean.glb' } }, 'clean.glb']]) {
    const p = mk(name, body);
    try { placeCharacter({ site: '/sites/castuse', person: p.id }); } catch (e) { tried.push([want, e.message]); }
  }
  // the shelf has neither file, so shelfFile names the file it tried: that is the chosen model
  assert.match(tried[0][1], /rig\.glb/); assert.match(tried[1][1], /clean\.glb/);
  const r = await place.execute({ args: { person: 'person--x', site: '/sites/castuse' } });
  assert.equal(seen[0].person, 'person--x'); assert.equal(r.placed, 'x');
});

test('youtube.channels_report returns a watched channel', async () => {
  db.prepare(`INSERT OR REPLACE INTO youtube_channels (id, handle, title, url, subscribers, added_at, active) VALUES ('UCtest', '@t', 'Test Chan', 'u', 10, 1, 1)`).run();
  const r = await createChannelReportTools()[0].execute({ args: {} });
  assert.equal(r.channels.find(c => c.id === 'UCtest')?.title, 'Test Chan');
});
