import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import express from 'express';
import sharp from 'sharp';

const dir = mkdtempSync(join(tmpdir(), 'chandra-media-http-'));
process.env.CHANDRA_DATA_DIR = dir;
process.env.TEST_HTTP_KEY = 'sk-test-1';
const recipesDir = join(dir, 'recipes');
mkdirSync(recipesDir);
process.env.CHANDRA_MEDIA_RECIPES_DIR = recipesDir;

const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toBuffer();
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const seen = { auth: [], bodies: [] };
let polls = 0;
const app = express();
app.use(express.json({ limit: '5mb' }));
app.post('/bin', (req, res) => { seen.auth.push(req.headers.authorization); seen.bodies.push(req.body); res.type('image/png').send(png); });
app.post('/start', (req, res) => { seen.bodies.push(req.body); polls = 0; res.json({ name: 'op1' }); });
app.get('/op/op1', (_q, res) => { polls++; res.json(polls < 2 ? { done: false, progress: 0.3 } : { done: true, result: { url: `${base()}/file.mp4` } }); });
app.post('/startfail', (_q, res) => res.json({ name: 'op2' }));
app.get('/op/op2', (_q, res) => res.json({ state: 'failed', error: 'bad key sk-test-1' }));
app.get('/file.mp4', (_q, res) => res.type('application/octet-stream').send(mp4));
app.get('/big.png', (_q, res) => res.type('image/png').send(Buffer.alloc(31 * 1024 * 1024)));
app.get('/page', (_q, res) => res.type('text/html').send('<html></html>'));
app.post('/json-b64', (_q, res) => res.json({ images: [`data:image/png;base64,${png.toString('base64')}`] }));
app.post('/gradio_api/call/gen', (req, res) => { seen.bodies.push(req.body); res.json({ event_id: 'e1' }); });
app.get('/gradio_api/call/gen/e1', (_q, res) => {
  res.type('text/event-stream');
  res.send(`event: generating\ndata: null\n\nevent: complete\ndata: [{"url":"${base()}/file.mp4","path":"/tmp/x.mp4"}]\n\n`);
});
app.post('/hf-model', (req, res) => { seen.auth.push(req.headers.authorization); seen.bodies.push(req.body); res.type('image/png').send(png); });
const server = app.listen(0, '127.0.0.1');
await new Promise(r => server.once('listening', r));
const base = () => `http://127.0.0.1:${server.address().port}`;

const { db } = await import('../server/db.js');
const { fillTemplate, runRecipe } = await import('../server/media/providers/recipe.js');
const { assertProviderUrl, downloadCapped } = await import('../server/media/providers/fetch-safe.js');
const http = (await import('../server/media/providers/adapters/http.js')).default;
const hf = (await import('../server/media/providers/adapters/hf.js')).default;
const { registerSecretSource } = await import('../server/media/providers/secrets.js');
registerSecretSource(() => ['TEST_HTTP_KEY']);

after(() => { try { server.close(); } catch {} try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });

const outDir = join(dir, 'out');
const ctx = (extra = {}) => ({ jobId: 'mj_h', outDir, onProgress: () => {}, signal: new AbortController().signal, ...extra });

test('fillTemplate substitutes nested strings, keeps a lone number typed and leaves others', () => {
  const r = fillTemplate({ a: 'x {{prompt}} y', b: ['{{seconds}}', 3], c: { d: '{{missing}}' }, e: true }, { prompt: 'cat', seconds: 4 });
  assert.deepEqual(r, { a: 'x cat y', b: [4, 3], c: { d: '' }, e: true });
});

test('binary recipe saves the returned png and sends the key as a header', async () => {
  const recipe = { request: { url: `${base()}/bin`, headers: { Authorization: 'Bearer {{key}}' }, body: { prompt: '{{prompt}}' } }, response: { type: 'binary' } };
  const r = await runRecipe(recipe, { key: 'sk-test-1', prompt: 'a cat' }, { outDir, kind: 'image', onProgress: () => {} });
  assert.equal(seen.auth.at(-1), 'Bearer sk-test-1');
  assert.deepEqual(seen.bodies.at(-1), { prompt: 'a cat' });
  assert.equal(r.files[0].mime, 'image/png');
  assert.deepEqual(readFileSync(r.files[0].path), png);
});

test('json recipe reads base64 data at resultPath', async () => {
  const recipe = { request: { url: `${base()}/json-b64`, body: {} }, response: { type: 'json', resultPath: 'images[0]' } };
  const r = await runRecipe(recipe, {}, { outDir, kind: 'image', onProgress: () => {} });
  assert.deepEqual(readFileSync(r.files[0].path), png);
});

test('poll recipe waits until doneWhen, reports progress and downloads the result url (sniffing octet-stream)', async () => {
  const progress = [];
  const recipe = { request: { url: `${base()}/start`, body: { p: '{{prompt}}' } },
    response: { type: 'poll', idPath: 'name', pollUrl: `${base()}/op/{{id}}`, intervalMs: 20, doneWhen: { path: 'done', equals: true }, failWhen: { path: 'state', equals: 'failed' }, resultPath: 'result.url', progressPath: 'progress' } };
  const r = await runRecipe(recipe, { prompt: 'waves' }, { outDir, kind: 'video', onProgress: (s, p) => progress.push(p) });
  assert.equal(r.files[0].mime, 'video/mp4');
  assert.ok(progress.includes(0.3));
});

test('failWhen surfaces a redacted error', async () => {
  const recipe = { request: { url: `${base()}/startfail` }, response: { type: 'poll', idPath: 'name', pollUrl: `${base()}/op/{{id}}`, intervalMs: 20, doneWhen: { path: 'done', equals: true }, failWhen: { path: 'state', equals: 'failed' }, errorPath: 'error', resultPath: 'x' } };
  await assert.rejects(runRecipe(recipe, {}, { outDir, kind: 'video', onProgress: () => {} }), e => /failed/.test(e.message) && !e.message.includes('sk-test-1'));
});

test('refuses public http urls, oversize and wrong-mime downloads', async () => {
  assert.throws(() => assertProviderUrl('http://8.8.8.8/x'), e => e.code === 'bad_url');
  assert.throws(() => assertProviderUrl('ftp://10.0.0.1/x'), e => e.code === 'bad_url');
  assert.doesNotThrow(() => assertProviderUrl('https://api.example.com/v1'));
  assert.doesNotThrow(() => assertProviderUrl('http://10.0.0.5:8080/v1'));
  await assert.rejects(downloadCapped(`${base()}/big.png`, { kind: 'image', outDir }), /too large/);
  await assert.rejects(downloadCapped(`${base()}/page`, { kind: 'image', outDir }), /not an? image/);
});

test('http adapter reads a recipe file per capability; errors never show the key', async () => {
  writeFileSync(join(recipesDir, 'r.json'), JSON.stringify({ inpaint: { request: { url: `${base()}/bin`, headers: { Authorization: 'Bearer {{key}}' }, body: { image: '{{image_b64}}', mask: '{{mask_b64}}', prompt: '{{prompt}}' } }, response: { type: 'binary' } } }));
  const inst = { id: 'h', type: 'http', capabilities: ['inpaint'], keyEnv: 'TEST_HTTP_KEY', recipe: 'r.json' };
  assert.deepEqual(await http.status(inst), { ready: true, why: '' });
  const image = join(dir, 'i.png'), mask = join(dir, 'm.png');
  writeFileSync(image, png); writeFileSync(mask, png);
  const r = await http.run(inst, 'inpaint', { image, mask, prompt: 'hat' }, ctx());
  assert.equal(seen.bodies.at(-1).image, png.toString('base64'));
  assert.equal(r.files[0].mime, 'image/png');
  assert.deepEqual(await http.status({ ...inst, keyEnv: 'NOT_SET_ANYWHERE' }), { ready: false, why: 'its key is not set in .env' });
  assert.equal((await http.status({ ...inst, recipe: '../../etc/passwd' })).ready, false);
  writeFileSync(join(recipesDir, 'bad.json'), JSON.stringify({ t2v: { request: { url: `${base()}/startfail` }, response: { type: 'poll', idPath: 'name', pollUrl: `${base()}/op/{{id}}?key={{key}}`, intervalMs: 20, doneWhen: { path: 'done', equals: true }, failWhen: { path: 'state', equals: 'failed' }, errorPath: 'error', resultPath: 'x' } } }));
  await assert.rejects(http.run({ ...inst, capabilities: ['t2v'], recipe: 'bad.json' }, 't2v', { prompt: 'x', seconds: 2 }, ctx()), e => !e.message.includes('sk-test-1') && !e.message.includes('127.0.0.1'));
});

test('hf inference mode posts inputs with the token and saves the image', async () => {
  const inst = { id: 'hf1', type: 'hf', mode: 'inference', capabilities: ['inpaint'], endpoint: `${base()}/hf-model`, keyEnv: 'TEST_HTTP_KEY' };
  const image = join(dir, 'i.png'), mask = join(dir, 'm.png');
  writeFileSync(image, png); writeFileSync(mask, png);
  const r = await hf.run(inst, 'inpaint', { image, mask, prompt: 'a hat', strength: 0.8 }, ctx());
  assert.equal(seen.auth.at(-1), 'Bearer sk-test-1');
  assert.equal(seen.bodies.at(-1).inputs, 'a hat');
  assert.equal(seen.bodies.at(-1).parameters.image, png.toString('base64'));
  assert.equal(seen.bodies.at(-1).parameters.mask_image, png.toString('base64'));
  assert.equal(r.files[0].mime, 'image/png');
});

test('a same-origin result that redirects to another origin does not carry the key header there', async () => {
  const seenAtB = [];
  const b = express().get('/file.mp4', (req, res) => { seenAtB.push(req.headers); res.type('video/mp4').send(mp4); }).listen(0, '127.0.0.1');
  await new Promise(r => b.once('listening', r));
  const bUrl = `http://127.0.0.1:${b.address().port}`;
  app.post('/json-redir', (_q, res) => res.json({ url: `${base()}/redir` }));
  app.get('/redir', (_q, res) => res.redirect(302, `${bUrl}/file.mp4`));
  try {
    const recipe = { request: { url: `${base()}/json-redir`, headers: { 'x-goog-api-key': '{{key}}' }, body: {} }, response: { type: 'json', resultPath: 'url' } };
    const r = await runRecipe(recipe, { key: 'sk-test-1' }, { outDir, kind: 'video', onProgress: () => {} });
    assert.equal(r.files[0].mime, 'video/mp4');
    assert.equal(seenAtB.length, 1);
    assert.equal(seenAtB[0]['x-goog-api-key'], undefined);
  } finally { b.close(); }
});

test('each redirect hop is checked, and a public provider may not send Chandra to the private network', async () => {
  app.get('/to-ftp', (_q, res) => res.redirect(302, 'ftp://10.0.0.9/x'));
  await assert.rejects(downloadCapped(`${base()}/to-ftp`, { kind: 'video', outDir }), e => e.code === 'bad_url');
  assert.throws(() => assertProviderUrl('https://10.0.0.5/v1', { allowPrivate: false }), e => e.code === 'bad_url');
  assert.throws(() => assertProviderUrl('http://127.0.0.1:8787/api', { allowPrivate: false }), e => e.code === 'bad_url');
  assert.doesNotThrow(() => assertProviderUrl('https://cdn.example.com/x', { allowPrivate: false }));
  await assert.rejects(downloadCapped(`${base()}/file.mp4`, { kind: 'video', outDir, allowPrivate: false }), e => e.code === 'bad_url');
});

test('a Space whose result never completes times out instead of holding a slot', async () => {
  app.post('/gradio_api/call/hang', (_q, res) => res.json({ event_id: 'h1' }));
  app.get('/gradio_api/call/hang/h1', (_q, res) => { res.type('text/event-stream'); res.write('event: generating\ndata: null\n\n'); /* never ends */ });
  const inst = { id: 'hf3', type: 'hf', mode: 'space', fn: 'hang', capabilities: ['t2v'], endpoint: `${base()}/gradio_api`, timeoutMs: 300 };
  const t0 = Date.now();
  await assert.rejects(hf.run(inst, 't2v', { prompt: 'x', seconds: 2 }, ctx()));
  assert.ok(Date.now() - t0 < 5000);
});

test('hf space mode reads the SSE complete event and downloads the file', async () => {
  const inst = { id: 'hf2', type: 'hf', mode: 'space', fn: 'gen', capabilities: ['t2v'], endpoint: `${base()}/gradio_api`, data: ['{{prompt}}', '{{seconds}}'] };
  const r = await hf.run(inst, 't2v', { prompt: 'a dog', seconds: 3 }, ctx());
  assert.deepEqual(seen.bodies.at(-1), { data: ['a dog', 3] });
  assert.equal(r.files[0].mime, 'video/mp4');
});
