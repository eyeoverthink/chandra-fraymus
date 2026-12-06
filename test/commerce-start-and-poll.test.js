import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProductTypes } from '../server/commerce/apparel-pipeline.js';
import { parseAuditReport } from '../server/commerce/routes.js';

test('product types: string, array or nothing', () => {
  assert.deepEqual(normalizeProductTypes('tee, hoodie ,,mug'), ['tee', 'hoodie', 'mug']);
  assert.deepEqual(normalizeProductTypes(['tee', ' cap ']), ['tee', 'cap']);
  assert.equal(normalizeProductTypes(''), null);
  assert.equal(normalizeProductTypes(undefined), null);
});

test('audit report: object or JSON text, nothing else', () => {
  assert.deepEqual(parseAuditReport('{"a":1}'), { a: 1 });
  assert.equal(parseAuditReport('nope'), null);
  assert.equal(parseAuditReport('[1]'), null);
});

test('apparel, shopper and fixer answer 202 at once; fixer defaults to draft; errors show in jobs', async () => {
  const express = (await import('express')).default;
  const { installCommerceRoutes } = await import('../server/commerce/routes.js');
  const app = express(); app.use(express.json());
  const seen = {};
  const pipelines = {
    apparel: async input => { seen.apparel = input; return { status: 'success', runId: 'a1', productsCreated: 2 }; },
    shopper: async (_i, o) => { seen.shopper = o; return { status: 'error', error: 'store unreachable' }; },
    fixer: async (report, o) => { seen.fixer = { report, o }; return { status: 'success', runId: 'f1', summary: { pages: 1 } }; },
  };
  installCommerceRoutes(app, { pipelines });
  const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
  const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  try {
    let r = await post('/api/apparel/pipeline', { niche: 'x', productTypes: 'tee, mug' });
    assert.equal(r.status, 202);
    r = await post('/api/shopper/audit', { autoApply: 'yes' });
    assert.equal(r.status, 202);
    r = await post('/api/fixer/pipeline', { auditReport: '{"runId":"r1"}' });
    assert.equal(r.status, 202); assert.equal((await r.json()).draft, true);
    r = await post('/api/fixer/pipeline', { auditReport: 'not json' });
    assert.equal(r.status, 400);
    r = await post('/api/fixer/pipeline', { auditReport: { runId: 'r2' }, draft: false });
    assert.equal((await r.json()).draft, false);
    await new Promise(r => setTimeout(r, 100));
    assert.deepEqual(seen.apparel.productTypes, 'tee, mug'); // normalised by the pipeline itself
    assert.equal(seen.shopper.autoApply, false, 'only an explicit true applies fixes to the live store');
    const jobs = (await (await fetch(base + '/api/commerce/jobs')).json()).jobs;
    assert.ok(jobs.some(j => j.pipeline === 'shopper' && j.status === 'error' && /unreachable/.test(j.error)));
    assert.ok(jobs.some(j => j.pipeline === 'fixer' && j.status === 'done'));
  } finally { server.close(); }
});
