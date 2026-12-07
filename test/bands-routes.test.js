// Bands, Task 7: routes and agent tools.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { db } from '../server/db.js';
import { ensureBandSchema, getBand } from '../server/bands/store.js';
import { installBandRoutes } from '../server/bands/routes.js';
import { createBandTools } from '../server/bands/tools.js';
import { FANOUT_TOOLS } from '../server/fleet/runtime.js';

ensureBandSchema();
const agents = [
  { id: 'r-coder', name: 'Coder', role: 'builder', description: 'builder' },
  { id: 'r-tester', name: 'Tester', role: 'checker', description: 'checker' },
];
const deps = { agents: () => agents, score: async (a, ins) => (a.description === ins.id ? 1 : 0.1), kick: () => {} };
let server, base;
before(async () => {
  const app = express(); app.use(express.json());
  installBandRoutes(app, deps);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
const j = async (path, init) => { const r = await fetch(base + path, init); return { status: r.status, body: await r.json() }; };
const post = (path, body) => j(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('GET /api/bands/templates is not swallowed by /:id', async () => {
  const r = await j('/api/bands/templates');
  assert.equal(r.status, 200); assert.ok(r.body.templates.some(t => t.id === 'fix-it-duo'));
  assert.equal((await j('/api/bands/instruments')).body.instruments.length, 7);
});

test('forming a band from a template fills it', async () => {
  const r = await post('/api/bands', { template: 'fix-it-duo', name: 'Route Duo' });
  assert.equal(r.status, 201); assert.equal(r.body.band.status, 'ready');
  assert.deepEqual(r.body.band.members.map(m => m.agent_id).sort(), ['r-coder', 'r-tester']);
});

test('play queues a handed-in gig; break-up records the reason', async () => {
  const { body } = await post('/api/bands', { template: 'fix-it-duo', name: 'Player Duo' });
  const p = await post(`/api/bands/${body.band.id}/play`, { objective: 'tidy the parser' });
  assert.equal(p.status, 202); assert.equal(p.body.gig.status, 'queued'); assert.equal(p.body.gig.handed_by, 'person');
  const b = await post(`/api/bands/${body.band.id}/break-up`, { reason: 'testing' });
  assert.equal(b.status, 200); assert.match(getBand(body.band.id).break_reason, /testing/);
});

test('a proposed template is unused until accepted', async () => {
  const p = await post('/api/bands/templates', { name: 'Pair review', instruments: ['builder', 'checker'], kinds: ['goal'], lesson: 'x' });
  assert.equal(p.body.template.status, 'proposed');
  assert.ok(!(await j('/api/bands/templates')).body.templates.some(t => t.id === p.body.template.id));
  const a = await post(`/api/bands/templates/${p.body.template.id}/accept`, {});
  assert.equal(a.body.template.status, 'active');
});

test('band.play and band.form are fan-out tools: refused from inside a gig', () => {
  assert.ok(FANOUT_TOOLS.has('band.play')); assert.ok(FANOUT_TOOLS.has('band.form'));
});

test('agents form bands through the tool, within their own daily limit', async () => {
  // own agents, so the three-bands-per-agent limit from earlier tests does not decide this one
  const own = [{ id: 't-lead', name: 'Lead', description: 'builder' }, ...[1, 2, 3].map(n => ({ id: `t-check${n}`, name: `Check ${n}`, description: 'checker' }))];
  const tools = Object.fromEntries(createBandTools({ ...deps, agents: () => own }).map(t => [t.name, t]));
  const made = [];
  for (let i = 0; i < 4; i++) made.push(await tools['band.form'].execute({ args: { template: 'fix-it-duo', name: `Agent band ${i}` } }, { agentId: 't-lead' }));
  assert.ok(made.slice(0, 3).every(m => m.band), JSON.stringify(made));
  assert.ok(made.slice(0, 3).every(m => m.band.members.includes('t-lead (builder)'))); assert.match(made[3].error, /today/);
  const list = await tools['band.list'].execute({ args: {} }, {});
  assert.ok(list.bands.length >= 3);
});

test('band.list takes a comma list of statuses, ignores unknown words, and band.record "all" reads every band (live agent run, 2026-12-06)', async () => {
  const tools = Object.fromEntries(createBandTools(deps).map(t => [t.name, t]));
  await post('/api/bands', { template: 'fix-it-duo', name: 'Listed Duo' });
  const all = await tools['band.list'].execute({ args: {} }, {});
  assert.ok(all.bands.length > 0);
  const listed = await tools['band.list'].execute({ args: { status: 'ready, resting, playing, broken_up' } }, {});
  assert.equal(listed.bands.length, Math.min(all.bands.length, 30), 'every band is in one of those four');
  const vague = await tools['band.list'].execute({ args: { status: 'any' } }, {});
  assert.equal(vague.bands.length, Math.min(all.bands.length, 30), 'an unknown word does not filter everything out');
  const rec = await tools['band.record'].execute({ args: { bandId: 'all' } }, {});
  assert.ok(Array.isArray(rec.bands) && rec.bands.length > 0, JSON.stringify(rec).slice(0, 200));
});
