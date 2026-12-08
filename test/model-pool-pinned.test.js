// R8 (2026-12-08): with a pinned model (the support evals' poolModel 'qwen3:14b', the app builder's model) and fraymus-home
// busy, the pool sent the call to this PC, which does not have qwen3:14b: 4 of 30 eval tickets failed "model 'qwen3:14b'
// not found". A pinned model now goes only to machines whose model list has it (this PC's list included); when none of
// them is free the call waits, for a bounded time; when no machine has it at all the error says so at once. Calls that
// name no model keep their fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A stand-in Ollama. `models` is what /api/tags lists; a chat for a model it does not hold answers 404 like Ollama does.
function fakeOllama(name, models, { serves = null } = {}) {
  const st = { name, mode: 'ok', models: [...models], serves: serves ? [...serves] : null, chats: [], delay: 0, tagsCalls: 0 };
  const srv = http.createServer((req, res) => {
    if (st.mode === 'down') return req.socket.destroy();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') { st.tagsCalls++; return res.end(JSON.stringify({ models: st.models.map(m => ({ name: m, model: m })) })); }
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => setTimeout(() => {
      const j = JSON.parse(body || '{}'); st.chats.push(j.model);
      const bare = n => String(n).replace(/:latest$/, '');
      if (!(st.serves || st.models).some(m => bare(m) === bare(j.model))) { res.statusCode = 404; return res.end(JSON.stringify({ error: `model '${j.model}' not found, try pulling it first` })); }
      res.end(JSON.stringify({ message: { content: `from ${name} (${j.model})` } }));
    }, st.delay));
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ st, srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const home = await fakeOllama('home', ['qwen3:14b', 'llama3.1:8b', 'qwen3:32b']);
const pc = await fakeOllama('pc', ['fraynix-dna:8b', 'llama3.2:latest']);
process.env.OLLAMA_BASE_URL = pc.url;
process.env.FRAYMUS_DEFAULT_MODEL = 'fraynix-dna:8b';
// this PC is listed first so that, with home busy, it is the machine the pool would reach for first
process.env.MODEL_HOSTS = `local, home=qwen3:14b@${home.url}|slots=1|keep=10m|ctx=16384`;
process.env.MODEL_POOL_PINNED_WAIT_MS = '1500';
delete process.env.CHANDRA_ALLOW_MODEL_SWAP;
const { poolChat, modelPoolStatus, checkAllHosts, resetPoolMeasurements, hasModel, pinnedWaitMs } = await import('../server/intelligence/model-pool.js');
test.after(() => { home.srv.close(); pc.srv.close(); });

const ask = (model, extra = {}) => poolChat([{ role: 'user', content: 'hi' }], { model, priority: 'interactive', timeoutMs: 5_000, ...extra });
async function fresh() { for (const f of [home, pc]) { f.st.mode = 'ok'; f.st.chats = []; f.st.delay = 0; f.st.serves = null; } resetPoolMeasurements(); await checkAllHosts(); }

test('model names match with or without :latest; the wait bound is read from the environment', () => {
  assert.equal(hasModel(new Set(['llama3.2:latest']), 'llama3.2'), true);
  assert.equal(hasModel(new Set(['llama3.2']), 'llama3.2:latest'), true);
  assert.equal(hasModel(new Set(['qwen3:14b']), 'qwen3:32b'), false);
  assert.equal(hasModel(null, 'x'), false);
  assert.equal(pinnedWaitMs({ MODEL_POOL_PINNED_WAIT_MS: '2000' }, 180_000), 2000);
  assert.equal(pinnedWaitMs({}, 180_000), 180_000, 'default: the call\'s own limit');
  assert.equal(pinnedWaitMs({}, 10_000), 120_000, '…but at least two minutes');
  assert.equal(pinnedWaitMs({ MODEL_POOL_PINNED_WAIT_MS: 'soon' }, 10_000), 120_000);
});

test('a pinned model this PC does not have is never sent to this PC, even when home is busy: the call waits for home', async () => {
  await fresh();
  home.st.delay = 400;                                                     // home's single slot is taken by a long call
  const first = ask('qwen3:14b');
  await new Promise(r => setTimeout(r, 50));
  const second = ask('qwen3:14b');
  assert.deepEqual(await Promise.all([first, second]), ['from home (qwen3:14b)', 'from home (qwen3:14b)']);
  assert.deepEqual(pc.st.chats, [], 'this PC was never asked for qwen3:14b');
});

test('pinned and home resting or down: the call waits (bounded) instead of going to a machine without the model', async () => {
  await fresh();
  home.st.mode = 'down'; await checkAllHosts();                          // known down: no machine with the model is free
  const t0 = Date.now();
  await assert.rejects(ask('qwen3:14b'), e => e.code === 'model_pool_exhausted' && /qwen3:14b/.test(e.message) && /home/.test(e.message));
  const waited = Date.now() - t0;
  assert.deepEqual(pc.st.chats, [], 'this PC was never asked');
  assert.ok(waited >= 1000 && waited < 5000, `waited about the bound (${waited} ms)`);
});

test('pinned and home\'s slot stays busy longer than the bound: a clear error, and still not this PC', async () => {
  await fresh();
  home.st.delay = 2500;
  const long = ask('qwen3:14b');
  await new Promise(r => setTimeout(r, 50));
  await assert.rejects(ask('qwen3:14b'), e => e.code === 'model_pool_exhausted' && /busy/.test(e.message));
  assert.equal(await long, 'from home (qwen3:14b)');
  assert.deepEqual(pc.st.chats, []);
});

test('a model no machine has fails at once, naming the model and what each machine has', async () => {
  await fresh();
  const t0 = Date.now();
  await assert.rejects(ask('mistral:7b'), e => e.code === 'model_not_available' && /no machine has mistral:7b/.test(e.message) && /fraynix-dna:8b/.test(e.message));
  assert.ok(Date.now() - t0 < 1000, 'no waiting for a model nobody has');
  assert.deepEqual([...home.st.chats, ...pc.st.chats], []);
});

test('a model this PC has is still answered here; :latest names match', async () => {
  await fresh();
  assert.equal(await ask('llama3.2'), 'from pc (llama3.2)');
  assert.equal(await ask('fraynix-dna:8b'), 'from pc (fraynix-dna:8b)');
});

test('"not found" from a machine refreshes its list: no rest, and the next pinned call does not go there', async () => {
  await fresh();
  pc.st.models.push('qwen3:14b'); await checkAllHosts();                  // this PC's list said qwen3:14b…
  pc.st.models = pc.st.models.filter(m => m !== 'qwen3:14b');             // …and it was removed since (the list is cached)
  home.st.delay = 300;
  const busy = ask('qwen3:14b');                                           // takes home's slot
  await new Promise(r => setTimeout(r, 30));
  // this PC is free and claims the model: it answers 404, and the call goes on to wait for home
  assert.equal(await ask('qwen3:14b'), 'from home (qwen3:14b)');
  await busy;
  assert.equal(pc.st.chats.filter(m => m === 'qwen3:14b').length, 1, 'asked once');
  assert.equal(modelPoolStatus().hosts.find(h => h.name === 'local').failures, 0, 'a missing model is not a failing machine');
  const busy2 = ask('qwen3:14b');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(await ask('qwen3:14b'), 'from home (qwen3:14b)');
  await busy2;
  assert.equal(pc.st.chats.filter(m => m === 'qwen3:14b').length, 1, 'not asked again: its list was refreshed');
});

test('a model pulled on home but not loaded counts as available (with or without model swap)', async () => {
  await fresh();
  assert.equal(await ask('qwen3:32b'), 'from home (qwen3:32b)');
  process.env.CHANDRA_ALLOW_MODEL_SWAP = '1';
  try { assert.equal(await ask('qwen3:32b'), 'from home (qwen3:32b)'); } finally { delete process.env.CHANDRA_ALLOW_MODEL_SWAP; }
  assert.deepEqual(pc.st.chats, []);
});

test('unpinned calls keep their fallback: home down → this PC answers with its own default at once', async () => {
  await fresh();
  home.st.mode = 'down';                                                  // not noticed yet: the call fails there first
  const t0 = Date.now();
  assert.equal(await ask(null), 'from pc (fraynix-dna:8b)');
  assert.ok(Date.now() - t0 < 1000, 'no waiting');
});
