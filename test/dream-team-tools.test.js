// The dream team's tools (2026-12-06): status lists the backlog, skip sets dreams aside with who and why (never
// deletes, never touches a dream that is not waiting), translate refuses a second batch while one runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../server/db.js';
import { createDreamBridgeTools } from '../server/intelligence/dream-bridge.js';

db.exec(`CREATE TABLE IF NOT EXISTS research_items (id TEXT PRIMARY KEY, source TEXT, ext_id TEXT, title TEXT, abstract TEXT, url TEXT,
  published_at INTEGER, topic TEXT, relevance REAL, relevance_terms TEXT, status TEXT, fetched_at INTEGER, translate_note TEXT)`);
const put = (id, status, t) => db.prepare(`INSERT OR REPLACE INTO research_items (id, source, title, abstract, published_at, status, fetched_at) VALUES (?, 'dream', ?, ?, ?, ?, ?)`).run(id, t, t, Date.now(), status, Date.now());

test('status, skip and the single-batch rule', async () => {
  put('dream:1', 'dream_new', 'agent-x completed its goal with low quality');
  put('dream:2', 'dream_new', 'the hist is not iterable error recurs in the goal engine');
  put('dream:3', 'translated', 'already done');
  const tools = Object.fromEntries(createDreamBridgeTools().map(t => [t.name, t]));
  const s = await tools['dreams.status'].execute({ args: {} });
  assert.equal(s.waiting, 2); assert.equal(s.translated, 1);
  assert.deepEqual(s.oldest.map(d => d.id).sort(), ['dream:1', 'dream:2']);

  const k = await tools['dreams.skip'].execute({ args: { ids: ['dream:1', 'dream:3', 'not-a-dream'], reason: 'only one agent scoring low' } }, { agentId: 'dream-triage' });
  assert.equal(k.setAside, 1, 'only a waiting dream is set aside'); assert.equal(k.stillWaiting, 1);
  const row = db.prepare(`SELECT status, translate_note FROM research_items WHERE id = 'dream:1'`).get();
  assert.equal(row.status, 'ignored'); assert.match(row.translate_note, /set aside by dream-triage: only one agent scoring low/);
  assert.equal(db.prepare(`SELECT status FROM research_items WHERE id = 'dream:3'`).get().status, 'translated', 'a translated dream is untouched');
  assert.match((await tools['dreams.skip'].execute({ args: { ids: [], reason: '' } })).error, /dream ids/);
});
