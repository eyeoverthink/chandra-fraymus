// Model Forge store: model entities in their own tables (never the Cast's), plus per-host run timing.
import test from 'node:test';
import assert from 'node:assert/strict';

const F = await import('../server/forge/store.js');
const { listEntities } = await import('../server/cast/store.js');

test('model entities never appear in the Cast', () => {
  const e = F.createModelEntity({ name: 'Chandra Coder' });
  assert.equal(e.id, 'model--chandra-coder');
  assert.equal(e.status, 'candidate');
  assert.ok(F.listModelEntities().some(x => x.id === e.id));
  assert.ok(!listEntities().some(x => x.id === e.id));
  assert.equal(F.createModelEntity({ name: 'Chandra Coder' }).id, 'model--chandra-coder-2');
  assert.equal(F.createModelEntity({ name: 'Chandra Coder' }).id, 'model--chandra-coder-3');
});

test('forge components are validated and versioned', () => {
  const { id } = F.createModelEntity({ name: 'Versioned' });
  assert.equal(F.setForgeComponent(id, 'adapter', { sha256: 'a' }).version, 1);
  assert.equal(F.setForgeComponent(id, 'adapter', { sha256: 'b' }).version, 2);
  assert.throws(() => F.setForgeComponent(id, 'look', {}), /unknown forge component/);
  const got = F.getModelEntity(id);
  assert.deepEqual(got.components.adapter, { data: { sha256: 'b' }, version: 2 });
  assert.equal(F.getModelEntity('model--nope'), null);
});

test('status is validated', () => {
  const { id } = F.createModelEntity({ name: 'Status Check' });
  F.setModelStatus(id, 'adopted');
  assert.equal(F.getModelEntity(id).status, 'adopted');
  assert.ok(F.listModelEntities({ status: 'adopted' }).some(x => x.id === id));
  assert.throws(() => F.setModelStatus(id, 'great'), /status/);
});

test('timing summary groups by step and host', () => {
  F.recordRun({ step: 'bakeoff', host: 'fraymus-home', hardware: 'rtx', wallSeconds: 600, tokensIn: 100, tokensOut: 6000 });
  F.recordRun({ step: 'bakeoff', host: 'fraymus-home', hardware: 'rtx', wallSeconds: 1200, tokensIn: 100, tokensOut: 6000 });
  F.recordRun({ step: 'teacher', host: 'this-pc', hardware: 'cpu', wallSeconds: 100, tokensIn: 10, tokensOut: 0 });
  const s = F.timingSummary();
  const b = s.find(r => r.step === 'bakeoff' && r.host === 'fraymus-home');
  assert.equal(b.runs, 2);
  assert.equal(b.meanWallSeconds, 900);
  assert.equal(b.meanTokensPerSecond, (10 + 5) / 2);
  const t = s.filter(r => r.step === 'teacher' && r.host === 'this-pc');
  assert.equal(t.length, 1);
  assert.equal(t[0].meanTokensPerSecond, null);
  assert.equal(F.listRuns({ step: 'bakeoff' }).length, 2);
  assert.equal(F.listRuns({ host: 'this-pc' }).length, 1);
});

test('host is validated', () => {
  assert.ok(F.recordRun({ step: 'teacher', host: 'colab-a100-80g', hardware: 'A100', wallSeconds: 1, tokensIn: 1, tokensOut: 1 }));
  assert.throws(() => F.recordRun({ step: 'teacher', host: 'my laptop', wallSeconds: 1 }), /host/);
  assert.throws(() => F.recordRun({ step: 'dance', host: 'this-pc', wallSeconds: 1 }), /step/);
});
