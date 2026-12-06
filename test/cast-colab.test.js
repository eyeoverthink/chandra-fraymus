// Likeness LoRAs trained in Colab batches (2026-12-06): a person waits after their pictures, is exported with every
// file's hash, and comes back only if the trained file matches the hash Colab wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { DATA_DIR } from '../server/config.js';
import { QUESTIONS, ensureCastSeries, createCast, setCastViews, getCast } from '../server/media/series.js';
import { createEntity, setComponent, setStatus, getComponent, logEntity, entityLog } from '../server/cast/store.js';
import { buildPerson } from '../server/cast/build.js';
import { exportBatch, importBatch, waitingForLikeness } from '../server/cast/colab.js';

const sha = b => createHash('sha256').update(b).digest('hex');
const answers = () => Object.fromEntries(QUESTIONS.character.map(q => [q.key, { age: '40', presentation: 'woman', hair: 'short black bob', outfit: 'a navy coat' }[q.key] || 'none']));

async function waitingPerson(name) {
  ensureCastSeries();
  const { id } = createEntity({ kind: 'person', name, agentId: `ag-${name.toLowerCase().replace(/\W+/g, '-')}` });
  setComponent(id, 'identity', { name, age: '40', presentation: 'woman', history: 'h', profession: 'analyst', skills: ['a'], temperament: 'calm', interests: ['x'] });
  const c = createCast({ series: 'cast', name, answers: answers() });
  const media = join(DATA_DIR, 'media'); mkdirSync(media, { recursive: true });
  const views = [];
  for (let i = 0; i < 7; i++) {
    const f = `${Date.now()}-${name.replace(/\W/g, '')}-${i}.png`;
    writeFileSync(join(media, f), await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 10 * i, g: 20, b: 30 } } }).png().toBuffer());
    views.push(f);
  }
  setCastViews(c.id, { views, sheet: null });
  setComponent(id, 'look', { ...answers(), cast: c.id, views: { views, job: 'j-views' } });
  setStatus(id, 'named'); setStatus(id, 'building');
  logEntity(id, { action: 'build_started', detail: { by: 'test' } });
  logEntity(id, { component: 'look', action: 'waiting_likeness', detail: { where: 'colab' } });
  return { id, cast: c.id };
}

test('with Colab on, a build stops at the likeness step and waits', async () => {
  const { id } = await waitingPerson('Wren Ashby');
  const r = await buildPerson(id, { makers: { likenessElsewhere: () => true, startCastLora: () => { throw new Error('must not train here'); } } });
  assert.deepEqual(r, { status: 'waiting_likeness', step: 'likeness' });
  assert.ok(waitingForLikeness().some(p => p.id === id));
});

test('export → trained results → import: hashes checked both ways, the build goes on; a changed file is refused', async () => {
  const a = await waitingPerson('Ines Duarte'), b = await waitingPerson('Kofi Mensah');
  const dir = join(DATA_DIR, 'colab-test'); mkdirSync(dir, { recursive: true });
  const ex = await exportBatch({ dir, max: 10 });
  assert.ok(existsSync(ex.zip));
  const man = JSON.parse(readFileSync(join(ex.dir, 'manifest.json'), 'utf8'));
  const pa = man.people.find(p => p.entityId === a.id), pb = man.people.find(p => p.entityId === b.id);
  assert.ok(pa && pb); assert.equal(pa.images.length, 7);
  for (const im of pa.images) assert.equal(sha(readFileSync(join(ex.dir, im.file))), im.sha256);
  assert.match(pa.images[0].caption, new RegExp(`^${pa.token}, woman`));
  assert.equal(man.train.steps, 1600); assert.equal(man.train.rank, 16);

  // what Colab writes back: one good file, one whose bytes changed after hashing
  const res = join(ex.dir, 'results'); mkdirSync(res, { recursive: true });
  copyFileSync(join(ex.dir, 'manifest.json'), join(res, 'manifest.json'));
  const good = Buffer.from('lora-a'), bad = Buffer.from('lora-b');
  writeFileSync(join(res, `${pa.token}.safetensors`), good); writeFileSync(join(res, `${pb.token}.safetensors`), Buffer.from('tampered'));
  writeFileSync(join(res, 'results.json'), JSON.stringify({ batch: ex.batch, people: [
    { token: pa.token, file: `${pa.token}.safetensors`, sha256: sha(good), steps: 1600, trainSeconds: 600, finalLoss: 0.06 },
    { token: pb.token, file: `${pb.token}.safetensors`, sha256: sha(bad), steps: 1600 } ] }));

  const sent = [], restarted = [];
  const r = await importBatch(res, {
    send: async (file, name) => { sent.push(name); return { ok: true }; },
    check: () => ({ id: 'check-1' }), job: () => ({ status: 'done', result: { used: true } }),
    restart: id => restarted.push(id), waitMs: 1000 });
  assert.deepEqual(r.imported.map(x => x.id), [a.id]);
  assert.equal(r.refused.length, 1); assert.match(r.refused[0].why, /hash mismatch/);
  assert.deepEqual(sent, [`chandra-cast-${pa.token}.safetensors`]);
  assert.equal(getCast(a.cast).lora.trainedOn, 'colab');
  assert.equal(getComponent(a.id, 'look').likeness.lora, `chandra-cast-${pa.token}.safetensors`);
  assert.deepEqual(restarted, [a.id]);
  assert.equal(getComponent(b.id, 'look').likeness, undefined, 'the refused person still waits');
  assert.ok(entityLog(a.id).some(l => l.action === 'colab_imported'));
});
