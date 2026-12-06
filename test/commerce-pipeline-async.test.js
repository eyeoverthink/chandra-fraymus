import test from 'node:test';
import assert from 'node:assert/strict';
import { salvageReview } from '../server/commerce/pipeline.js';

test('a review cut off mid-JSON keeps its verdict, score and issues (it scored 0 before: "Failed to parse review")', () => {
  const cut = '{\n  "approved": true,\n  "score": 9,\n  "issues": [\n    "The product description could be more benefit-driven.",\n    "The blog lacks a call-to-action."\n  ],\n  "revised_content": {\n    "product": { "title": "Bees';
  const r = salvageReview(cut);
  assert.equal(r.approved, true); assert.equal(r.score, 9); assert.equal(r.salvaged, true);
  assert.equal(r.issues[0], 'The product description could be more benefit-driven.');
  assert.match(r.issues.at(-1), /cut off/);
  const none = salvageReview('I think it is good');
  assert.equal(none.approved, false); assert.equal(none.score, 0); assert.deepEqual(none.issues, ['Failed to parse review']);
});

test('the launch route answers at once with a runId and records the run as running (no Shopify, no model)', async () => {
  const { db } = await import('../server/db.js');
  (await import('../server/db-migrate.js')).migrateWorkspaces();
  const express = (await import('express')).default;
  const { installCommerceRoutes } = await import('../server/commerce/routes.js');
  const app = express(); app.use(express.json()); // a stand-in pipeline that records like the real one and finishes later — no model, no Shopify
  let finish; const done = new Promise(r => (finish = r));
  const runPipeline = async (input, opts) => {
    db.prepare(`INSERT INTO commerce_pipeline_runs (id, topic, content_type, status, score, issues, created_at) VALUES (?, ?, ?, 'running', 0, '[]', ?)`).run(opts.runId, input.topic, input.contentType, Date.now());
    await done; db.prepare(`UPDATE commerce_pipeline_runs SET status = 'approved', score = 8 WHERE id = ?`).run(opts.runId);
    return { status: 'success', runId: opts.runId };
  };
  installCommerceRoutes(app, { runPipeline });
  const server = app.listen(0); const port = server.address().port;
  try {
    const bad = await fetch(`http://127.0.0.1:${port}/api/commerce/pipeline`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 400);
    const t0 = Date.now();
    const res = await fetch(`http://127.0.0.1:${port}/api/commerce/pipeline`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'test topic', autoPublish: false }) });
    assert.equal(res.status, 202); assert.ok(Date.now() - t0 < 3000, 'answered without waiting for the pipeline');
    const j = await res.json(); assert.ok(j.runId); assert.equal(j.status, 'running');
    const row = db.prepare('SELECT status, topic FROM commerce_pipeline_runs WHERE id = ?').get(j.runId);
    assert.equal(row.topic, 'test topic'); assert.equal(row.status, 'running');
    const list = await (await fetch(`http://127.0.0.1:${port}/api/commerce/runs`)).json();
    assert.ok(list.runs.some(r => r.id === j.runId && r.status === 'running'), 'the new run is in the history at once');
    finish(); await new Promise(r => setTimeout(r, 50));
    assert.equal(db.prepare('SELECT status FROM commerce_pipeline_runs WHERE id = ?').get(j.runId).status, 'approved', 'the row is filled in when the pipeline ends');
    const waited = await (await fetch(`http://127.0.0.1:${port}/api/commerce/pipeline`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'waited', wait: true }) })).json();
    assert.equal(waited.status, 'success', 'wait: true still returns the whole result');
  } finally { server.close(); }
});
