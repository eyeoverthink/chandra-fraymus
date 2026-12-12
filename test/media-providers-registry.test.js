import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-reg-'));
process.env.CHANDRA_DATA_DIR = dir;
const { db } = await import('../server/db.js');
const reg = await import('../server/media/providers/registry.js');
const { installMediaProviderRoutes } = await import('../server/media/providers/routes.js');

after(() => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const ready = new Map();
const fake = {
  capabilities: i => i.capabilities || [],
  status: async i => (ready.get(i.id) ?? true) ? { ready: true, why: '' } : { ready: false, why: 'offline' },
  run: async () => ({ files: [], meta: {} }),
};

beforeEach(() => { reg.resetRegistry(); reg.registerAdapter('fake', fake); ready.clear(); });

function writeConfig(entries) {
  const p = join(dir, `providers-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(entries));
  return p;
}

test('loads config and skips invalid entries', () => {
  const path = writeConfig([
    { id: 'good', type: 'fake', capabilities: ['inpaint'] },
    { id: 'Bad Id!', type: 'fake', capabilities: ['inpaint'] },
    { id: 'unknown-type', type: 'nope', capabilities: ['inpaint'] },
    { id: 'bad-cap', type: 'fake', capabilities: ['teleport'] },
    { id: 'good', type: 'fake', capabilities: ['t2v'] },
  ]);
  const list = reg.loadProviders({ path, env: {} });
  assert.deepEqual(list.map(i => i.id), ['good']);
});

test('builds defaults from env when the file is missing', () => {
  reg.registerAdapter('local', fake);
  reg.registerAdapter('worker', fake);
  const list = reg.loadProviders({ path: join(dir, 'missing.json'), env: { COMFYUI_URL: 'http://127.0.0.1:8188', CHANDRA_WORKERS: 'home=http://10.0.0.5:8790' } });
  assert.deepEqual(list.map(i => i.id), ['local-sdxl', 'worker-home']);
  assert.deepEqual(list[0].capabilities, ['inpaint']);
  assert.equal(list[1].worker, 'home');
  assert.deepEqual(reg.loadProviders({ path: join(dir, 'missing.json'), env: {} }), []);
});

test('list output never contains secrets, key names or endpoints', async () => {
  process.env.SECRET_ENV_FOR_TEST = 'sk-very-secret-1';
  const path = writeConfig([{ id: 'x', type: 'fake', capabilities: ['t2v'], keyEnv: 'SECRET_ENV_FOR_TEST', endpoint: 'https://a.example/v1', recipe: 'recipes/r.json' }]);
  reg.loadProviders({ path, env: {} });
  const out = JSON.stringify(await reg.listProviders());
  for (const bad of ['SECRET_ENV_FOR_TEST', 'sk-very-secret-1', 'a.example', 'recipes/r.json']) assert.ok(!out.includes(bad), `${bad} leaked`);
  assert.deepEqual(JSON.parse(out), [{ id: 'x', type: 'fake', capabilities: ['t2v'], ready: true, why: '' }]);
});

test('listProviders filters by capability and puts ready ones first', async () => {
  const path = writeConfig([
    { id: 'a', type: 'fake', capabilities: ['inpaint'] },
    { id: 'b', type: 'fake', capabilities: ['inpaint', 't2v'] },
    { id: 'c', type: 'fake', capabilities: ['t2v'] },
  ]);
  reg.loadProviders({ path, env: {} });
  ready.set('a', false);
  assert.deepEqual((await reg.listProviders('inpaint')).map(p => [p.id, p.ready]), [['b', true], ['a', false]]);
  assert.deepEqual((await reg.listProviders('t2v')).map(p => p.id), ['b', 'c']);
});

test('pickProvider prefers the requested ready provider, else first ready, else throws no_provider', async () => {
  const path = writeConfig([
    { id: 'a', type: 'fake', capabilities: ['inpaint'] },
    { id: 'b', type: 'fake', capabilities: ['inpaint'] },
  ]);
  reg.loadProviders({ path, env: {} });
  assert.equal((await reg.pickProvider('inpaint', 'b')).id, 'b');
  assert.equal((await reg.pickProvider('inpaint')).id, 'a');
  ready.set('b', false);
  await assert.rejects(reg.pickProvider('inpaint', 'b'), e => e.code === 'no_provider' && /a/.test(e.message));
  await assert.rejects(reg.pickProvider('inpaint', 'zzz'), e => e.code === 'no_provider');
  ready.set('a', false);
  await assert.rejects(reg.pickProvider('inpaint'), e => e.code === 'no_provider');
  await assert.rejects(reg.pickProvider('music'), e => e.code === 'no_provider');
  assert.equal(reg.getAdapter('fake'), fake);
});

test('GET /api/media/providers?capability=inpaint returns only inpaint providers', async () => {
  const path = writeConfig([
    { id: 'a', type: 'fake', capabilities: ['inpaint'] },
    { id: 'c', type: 'fake', capabilities: ['t2v'] },
  ]);
  reg.loadProviders({ path, env: {} });
  const app = express();
  installMediaProviderRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/media/providers?capability=inpaint`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.providers.map(p => p.id), ['a']);
    const bad = await fetch(`http://127.0.0.1:${server.address().port}/api/media/providers?capability=teleport`);
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});
