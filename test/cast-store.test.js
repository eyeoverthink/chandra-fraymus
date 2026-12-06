import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../server/config.js';
import { createEntity, getEntity, listEntities, setStatus, setComponent, getComponent, entityLog, exportEntity, importEntity } from '../server/cast/store.js';

test('create, set and read components', () => {
  const a = createEntity({ name: 'Dr Ada Ross' });
  assert.equal(a.id, 'person--dr-ada-ross');
  const b = createEntity({ name: 'Dr Ada Ross' });
  assert.equal(b.id, 'person--dr-ada-ross-2');
  assert.equal(setComponent(a.id, 'identity', { age: 40 }), 1);
  assert.equal(setComponent(a.id, 'identity', { age: 41 }), 2);
  setComponent(a.id, 'look', { hair: 'grey' });
  const e = getEntity(a.id);
  assert.deepEqual(e.components.identity, { age: 41 });
  assert.deepEqual(e.components.look, { hair: 'grey' });
  assert.equal(e.status, 'proposed');
  assert.deepEqual(getComponent(a.id, 'identity'), { age: 41 });
  assert.equal(getComponent(a.id, 'voice'), null);
  setStatus(a.id, 'named');
  assert.equal(listEntities({ status: 'named' }).some(x => x.id === a.id), true);
  assert.equal(getEntity('nope'), null);
});

test('every change is logged', () => {
  const a = createEntity({ name: 'Log Person' });
  setComponent(a.id, 'identity', { n: 1 });
  setComponent(a.id, 'identity', { n: 2 });
  const rows = entityLog(a.id, { limit: 10 });
  assert.deepEqual(rows.map(r => r.action), ['component_set', 'component_set', 'created']);
});

test('export and import round-trip', () => {
  const mediaDir = join(DATA_DIR, 'media'); mkdirSync(mediaDir, { recursive: true });
  const fname = `${Date.now()}-cast-test.png`;
  writeFileSync(join(mediaDir, fname), 'PNGDATA');
  const rel = `cast/test-files/${Date.now()}-note.txt`;
  mkdirSync(join(DATA_DIR, 'cast', 'test-files'), { recursive: true });
  writeFileSync(join(DATA_DIR, rel), 'RELDATA');
  const a = createEntity({ name: 'Export Person' });
  setComponent(a.id, 'look', { picture: fname, views: [fname], note: 'plain text', doc: rel });
  const dir = mkdtempSync(join(DATA_DIR, 'cast-export-'));
  const out = exportEntity(a.id, dir);
  assert.ok(existsSync(join(dir, 'entity.json')));
  assert.equal(out.files.length, 2);
  assert.equal(readFileSync(join(dir, 'files', fname), 'utf8'), 'PNGDATA');
  assert.equal(JSON.parse(readFileSync(join(dir, 'entity.json'), 'utf8')).log.length, 2);
  rmSync(join(mediaDir, fname)); rmSync(join(DATA_DIR, rel));
  const imp = importEntity(dir);
  assert.notEqual(imp.id, a.id);
  assert.equal(getComponent(imp.id, 'look').picture, fname);
  assert.equal(readFileSync(join(mediaDir, fname), 'utf8'), 'PNGDATA');
  assert.equal(readFileSync(join(DATA_DIR, rel), 'utf8'), 'RELDATA');
  const rows = entityLog(imp.id).map(r => r.action);
  assert.deepEqual(rows, ['imported', 'component_set', 'created']);
});

test('import rejects unsafe stored paths', () => {
  for (const ref of ['../evil.txt', 'a/../../evil.txt', 'C:/evil.txt', '/etc/evil.txt']) {
    const dir = mkdtempSync(join(DATA_DIR, 'cast-bad-'));
    mkdirSync(join(dir, 'files'));
    writeFileSync(join(dir, 'files', 'x'), 'x');
    writeFileSync(join(dir, 'entity.json'), JSON.stringify({ format: 'cast-entity/1', kind: 'person', name: 'Bad', components: {}, files: [{ ref, kind: 'path', stored: 'x' }] }));
    assert.throws(() => importEntity(dir), /bad path/, ref);
  }
});
