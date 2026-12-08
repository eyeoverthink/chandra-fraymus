// Gauntlet r6 (2026-12-07), app builder fix 1: larger models must be able to load. The first call to a model a machine has
// not answered with recently gets a load allowance on top of its normal limit; a machine that still answers while its
// model is not resident is "loading", not dead, and is never rested for it; model swap is an operator opt-in only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A stand-in Ollama: /api/tags lists the installed models, /api/ps the resident ones, /api/generate keep_alive:0 unloads.
function fakeOllama(installed, resident = []) {
  const st = { mode: 'ok', resident: [...resident], unloaded: [], psCalls: 0 };
  const srv = http.createServer((req, res) => {
    if (st.mode === 'down') return req.socket.destroy();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: installed.map(name => ({ name })) }));
    if (req.url === '/api/ps') { st.psCalls++; return res.end(JSON.stringify({ models: st.resident.map(name => ({ name, model: name, size_vram: 1 })) })); }
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      if (req.url === '/api/generate' && j.keep_alive === 0) { st.unloaded.push(j.model); st.resident = st.resident.filter(m => m !== j.model); }
      res.end('{}');
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ st, srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const home = await fakeOllama(['qwen3:14b', 'qwen3:32b'], ['qwen3:14b']);
const pc = await fakeOllama([]);
process.env.OLLAMA_BASE_URL = pc.url;
process.env.MODEL_HOSTS = `home=qwen3:14b@${home.url}|slots=2|keep=10m`;
process.env.MODEL_POOL_LOAD_ALLOWANCE_MS = '3000';
process.env.MODEL_POOL_LOAD_PROBE_MS = '60';
delete process.env.CHANDRA_ALLOW_MODEL_SWAP;
const pool = await import('../server/intelligence/model-pool.js');
const { runOnPool, modelPoolStatus, checkAllHosts, resetPoolMeasurements, classifyLoad, loadAllowanceMs, requestModelSwap, releaseModelSwap } = pool;
test.after(() => { home.srv.close(); pc.srv.close(); });

const delay = ms => new Promise(r => setTimeout(r, ms));
const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
async function fresh() { home.st.mode = 'ok'; home.st.resident = ['qwen3:14b']; home.st.unloaded = []; resetPoolMeasurements(); await checkAllHosts(); }
// An attempt that remembers the limits it was given; `remote` decides what the remote machine does, this PC always fails.
function recorder(remote) {
  const seen = [];
  const attempt = async args => { seen.push({ name: args.name, timeoutMs: args.timeoutMs, coldLoad: args.coldLoad, signal: args.signal }); if (args.local) throw new Error('this PC has no such model'); return remote(args); };
  return { seen, attempt };
}

test('classifyLoad and the allowance setting are pure', () => {
  assert.equal(classifyLoad({ alive: false, loaded: null, model: 'a' }), 'dead');
  assert.equal(classifyLoad({ alive: true, loaded: [{ name: 'a' }], model: 'a' }), 'loaded');
  assert.equal(classifyLoad({ alive: true, loaded: [{ name: 'b' }], model: 'a' }), 'loading');
  assert.equal(classifyLoad({ alive: true, loaded: null, model: 'a' }), 'loading', '/api/ps not answering on a live machine is not death');
  assert.equal(loadAllowanceMs({}), 15 * 60_000, 'default 15 minutes');
  assert.equal(loadAllowanceMs({ MODEL_POOL_LOAD_ALLOWANCE_MS: '0' }), 0);
  assert.equal(loadAllowanceMs({ MODEL_POOL_LOAD_ALLOWANCE_MS: '99999999' }), 3_600_000, 'capped at an hour');
  assert.equal(loadAllowanceMs({ MODEL_POOL_LOAD_ALLOWANCE_MS: 'soon' }), 15 * 60_000);
});

test('the first call to a model gets the load allowance; once it answered, later calls use the normal limit', async () => {
  await fresh();
  const { seen, attempt } = recorder(async () => 'ok');
  assert.equal(await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 200 }, attempt), 'ok');
  assert.deepEqual(seen.map(s => [s.name, s.timeoutMs, s.coldLoad]), [['home', 3200, true]]);
  assert.equal(await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 200 }, attempt), 'ok');
  assert.deepEqual(seen.at(-1), { name: 'home', timeoutMs: 200, coldLoad: false, signal: undefined });
  assert.ok(modelPoolStatus().coldLoads >= 1);
});

test('a slow first load that answers inside the allowance succeeds (the old fixed limit would have failed it)', async () => {
  await fresh();
  const { attempt } = recorder(async ({ timeoutMs, signal }) => {
    const limit = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    await Promise.race([delay(500), new Promise((_, reject) => limit.addEventListener('abort', () => reject(timeoutError()), { once: true }))]);
    return 'loaded and answered';
  });
  assert.equal(await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 200 }, attempt), 'loaded and answered');
  assert.equal(modelPoolStatus().hosts.find(h => h.name === 'home').healthy, true);
});

test('a timeout while the model is still loading does not mark the machine down, and the next call gets the allowance again', async () => {
  await fresh();
  const before = modelPoolStatus().loadingNotDown;
  const { seen, attempt } = recorder(async () => { throw timeoutError(); });
  await assert.rejects(runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 100 }, attempt), /still loading/);
  const h = modelPoolStatus().hosts.find(x => x.name === 'home');
  assert.equal(h.healthy, true, 'not rested: it answers /api/tags and 32b is not resident');
  assert.equal(h.failures, 0);
  assert.equal(modelPoolStatus().loadingNotDown, before + 1);
  const again = recorder(async () => 'second try');
  assert.equal(await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 100 }, again.attempt), 'second try');
  assert.equal(again.seen[0].coldLoad, true); assert.equal(again.seen[0].timeoutMs, 3100);
  void seen;
});

test('a timeout on a machine that no longer answers is a dead machine: it is rested, as before', async () => {
  await fresh();
  const { attempt } = recorder(async () => { home.st.mode = 'down'; throw timeoutError(); });
  await assert.rejects(runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 100 }, attempt), /no machine could answer/);
  const h = modelPoolStatus().hosts.find(x => x.name === 'home');
  assert.equal(h.healthy, false); assert.match(h.why, /resting after/);
  home.st.mode = 'ok';
});

test('while a cold call runs past its normal limit the machine is watched: if it stops answering the call is cut short', async () => {
  await fresh();
  const t0 = Date.now();
  const { attempt } = recorder(({ signal }) => new Promise((_, reject) => {
    setTimeout(() => { home.st.mode = 'down'; }, 150);                    // the machine dies after the normal limit
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  await assert.rejects(runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 100 }, attempt), /stopped answering while loading qwen3:32b/);
  assert.ok(Date.now() - t0 < 2500, `cut short instead of waiting the whole 3 s allowance (${Date.now() - t0} ms)`);
  assert.equal(modelPoolStatus().hosts.find(x => x.name === 'home').healthy, false);
  home.st.mode = 'ok';
});

test('once the watched model is resident, the call gets only its normal limit after loading, not the whole allowance', async () => {
  await fresh();
  const t0 = Date.now();
  const { attempt } = recorder(({ signal }) => new Promise((_, reject) => {
    setTimeout(() => { home.st.resident = ['qwen3:32b']; }, 120);         // loaded, but then never replies
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  await assert.rejects(runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 150 }, attempt), /loaded on home but gave no reply/);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
});

test('model swap is off by default: a request is refused and nothing is unloaded', async () => {
  await fresh();
  const asked = requestModelSwap('qwen3:32b', { by: 'test' });
  assert.equal(asked.allowed, false); assert.match(asked.reason, /CHANDRA_ALLOW_MODEL_SWAP/);
  const { attempt } = recorder(async () => 'ok');
  await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 200 }, attempt);
  assert.deepEqual(home.st.unloaded, []);
  assert.deepEqual(modelPoolStatus().swaps, []);
});

test('with CHANDRA_ALLOW_MODEL_SWAP=1 a requested swap unloads the other models before the cold load, and is recorded', async () => {
  await fresh();
  process.env.CHANDRA_ALLOW_MODEL_SWAP = '1';
  const warn = console.warn; const warned = []; console.warn = (...a) => warned.push(a.join(' '));
  try {
    assert.equal(requestModelSwap('qwen3:32b', { by: 'app-build:test' }).allowed, true);
    const { attempt } = recorder(async () => 'ok');
    await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 200 }, attempt);
    assert.deepEqual(home.st.unloaded, ['qwen3:14b']);
    const swap = modelPoolStatus().swaps.at(-1);
    assert.equal(swap.host, 'home'); assert.equal(swap.for, 'qwen3:32b'); assert.deepEqual(swap.unloaded, ['qwen3:14b']); assert.equal(swap.by, 'app-build:test');
    assert.ok(warned.some(w => /model swap on home for qwen3:32b/.test(w)));
    // a warm call does not swap again; a model nobody asked a swap for never swaps
    home.st.resident.push('qwen3:14b');
    await runOnPool({ model: 'qwen3:32b', priority: 'agent_run', timeoutMs: 200 }, attempt);
    await runOnPool({ model: 'qwen3:14b', priority: 'agent_run', timeoutMs: 200 }, attempt);
    assert.deepEqual(home.st.unloaded, ['qwen3:14b']);
    releaseModelSwap('qwen3:32b');
  } finally { console.warn = warn; delete process.env.CHANDRA_ALLOW_MODEL_SWAP; }
});
