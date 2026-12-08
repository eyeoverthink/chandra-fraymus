// Routes for the eval harness and the support service, on the test runner's scratch database with stand-ins.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import { installEvalRoutes } from '../server/evals/routes.js';
import { installSupportRoutes, createSupportFleetTools } from '../server/support/routes.js';
import { createEvalStore } from '../server/evals/runner.js';
import { KB_DOCS } from '../server/support/eval/fixture.js';
import { createStandInModel } from '../server/support/eval/stand-in-model.js';

const db = new Database(':memory:');
const goldDir = mkdtempSync(path.join(tmpdir(), 'chandra-evals-routes-'));
const app = express();
app.use(express.json());
installEvalRoutes(app, { store: createEvalStore({ db }), goldDir });
installSupportRoutes(app, { db, chat: createStandInModel(), embedder: null });
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.closeAllConnections?.(); server.close(); rmSync(goldDir, { recursive: true, force: true }); });
const j = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() }; };
const waitRun = async id => { for (let i = 0; i < 200; i++) { const r = await j('GET', `/api/evals/runs/${id}`); if (r.body.status !== 'running') return r.body; await new Promise(x => setTimeout(x, 50)); } throw new Error('eval did not finish'); };

test('POST /api/evals/run (support, stand-in) runs in the background and is saved with its gate; one at a time', async () => {
  const r = await j('POST', '/api/evals/run', { suite: 'support', system: 'chandra', seed: 3, n: 240 });
  assert.equal(r.status, 202);
  const busy = await j('POST', '/api/evals/run', { suite: 'security' });
  assert.equal(busy.status, 409);
  const done = await waitRun(r.body.id);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.items.length, 240);
  assert.ok(done.metrics.resolved.rate > 0.5);
  const list = await j('GET', '/api/evals/runs?limit=9999');
  assert.equal(list.status, 200); assert.ok(list.body.runs.length >= 1);
  assert.equal((await j('GET', '/api/evals/runs/nope')).status, 404);
});

test('POST /api/evals/run (security) passes every check', async () => {
  const r = await j('POST', '/api/evals/run', { suite: 'security' });
  const done = await waitRun(r.body.id);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.metrics.pass.rate, 1, JSON.stringify(done.items.filter(i => !i.pass)));
});

test('support routes: sync the KB, search it, get a cited answer; actions absent without a backend', async () => {
  assert.equal((await j('POST', '/api/support/kb/sync', { nope: 1 })).status, 400);
  const s = await j('POST', '/api/support/kb/sync', { docs: KB_DOCS });
  assert.equal(s.body.added, KB_DOCS.length);
  const hits = await j('GET', '/api/support/kb/search?q=express%20shipping%20cost&limit=500');
  assert.equal(hits.body.passages[0].docId, 'shipping');
  const a = await j('POST', '/api/support/answer', { question: 'How much does express shipping cost?', customerId: 'c1' });
  assert.equal(a.body.status, 'answered'); assert.match(a.body.reply, /\$12/); assert.match(a.body.reply, /Shipping and delivery/);
  const es = await j('POST', '/api/support/answer', { question: '¿Cuánto cuesta el envío exprés?' });
  assert.equal(es.body.lang, 'es'); assert.equal(es.body.status, 'answered'); assert.match(es.body.reply, /Fuente/);
  const no = await j('POST', '/api/support/answer', { question: 'Can I pay with Bitcoin?' });
  assert.equal(no.body.status, 'escalate');
  assert.equal((await j('POST', '/api/support/answer', {})).status, 400);
  const st = await j('GET', '/api/support');
  assert.equal(st.body.backend, null);
  assert.equal((await j('GET', '/api/support/actions/x/verify')).status, 404);
  const tools = await createSupportFleetTools({ db, chat: createStandInModel() });
  assert.deepEqual(tools.map(t => t.name).sort(), ['support.answer', 'support.kb_search']);
  const ans = await tools.find(t => t.name === 'support.answer').execute({ args: { question: 'Do gift cards expire?' } }, {});
  assert.match(ans.replyToUser, /never expire/);
});
