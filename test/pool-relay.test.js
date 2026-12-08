// R8 (2026-12-08): a local tool (the app bench) sends its model calls through the live server's pool, so fraymus-home's
// single Ollama slot has one queue instead of several clients that cannot see each other.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

// A stand-in for home's Ollama with ONE slot: it records how many chats it ever had at once.
function fakeOllama(models) {
  const st = { active: 0, maxActive: 0, bodies: [], delay: 60 };
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: models.map(name => ({ name })) }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      const j = JSON.parse(body); st.bodies.push(j); st.active++; st.maxActive = Math.max(st.maxActive, st.active);
      setTimeout(() => {
        st.active--;
        if (!models.includes(j.model)) { res.statusCode = 404; return res.end(JSON.stringify({ error: `model '${j.model}' not found` })); }
        res.end(JSON.stringify({ model: j.model, message: { role: 'assistant', content: `ok from home (${j.model})` }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 3, prompt_eval_duration: 1e7, eval_duration: 1e7 }));
      }, st.delay);
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ st, srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const home = await fakeOllama(['qwen3:14b', 'llama3.1:8b']);
const pcDown = 'http://127.0.0.1:9';                                       // this PC's Ollama: nothing listening
process.env.OLLAMA_BASE_URL = pcDown;
process.env.MODEL_HOSTS = `home=qwen3:14b@${home.url}|slots=1|keep=10m|ctx=16384`;
process.env.MODEL_POOL_PINNED_WAIT_MS = '3000';
const pool = await import('../server/intelligence/model-pool.js');
const { parseRelay, relayRunOnPool, withRelayHeaders, RELAY_PATH } = await import('../server/intelligence/pool-relay.js');
const { createPoolProvider } = await import('../server/agent/pool-provider.js');
const { apiScopeFor } = await import('../server/mcp/auth.js');

const app = express(); app.use(express.json({ limit: '1mb' })); pool.installModelPoolRoutes(app);
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const BASE = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.close(); home.srv.close(); });

const msgs = [{ role: 'user', content: 'hi' }];
const post = (path, body) => fetch(`${BASE}${RELAY_PATH}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('the relay route is admin scope', () => {
  assert.equal(apiScopeFor('POST', `${RELAY_PATH}/agent_run/bench/240000/api/chat`), 'admin');
});

test('a relay request is checked: priority, label, limit, messages, no streaming, only known options', () => {
  const ok = parseRelay({ priority: 'agent_run', label: 'agent-durable', timeoutMs: '240000' }, { model: 'pool:default', messages: msgs, stream: false, options: { num_predict: 99, num_ctx: 2048, temperature: 0.2 } });
  assert.equal(ok.opts.model, null, 'pool:default is the pool\'s default');
  assert.equal(ok.opts.label, 'relay:agent-durable'); assert.equal(ok.opts.maxTokens, 99);
  assert.deepEqual(ok.body.options, { num_predict: 99, temperature: 0.2 }, 'num_ctx is the machine\'s, not the caller\'s');
  assert.match(parseRelay({ priority: 'Agent Run', label: 'x', timeoutMs: 5000 }, { messages: msgs }).error, /priority/);
  assert.match(parseRelay({ priority: 'goal', label: 'x', timeoutMs: 10 }, { messages: msgs }).error, /timeoutMs/);
  assert.match(parseRelay({ priority: 'goal', label: 'x', timeoutMs: 5000 }, { messages: [] }).error, /messages/);
  assert.match(parseRelay({ priority: 'goal', label: 'x', timeoutMs: 5000 }, { messages: msgs, stream: true }).error, /stream/);
  assert.match(parseRelay({ priority: 'goal', label: 'x', timeoutMs: 5000 }, { messages: msgs, model: 'a b' }).error, /model/);
});

test('a relayed call runs on the server\'s pool with the machine\'s window, thinking off and keep-alive', async () => {
  pool.resetPoolMeasurements(); await pool.checkAllHosts();
  const r = await post('/agent_run/bench/30000/api/chat', { model: null, messages: msgs, stream: false, options: { num_predict: 8 } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-pool-host'), 'home'); assert.equal(r.headers.get('x-pool-model'), 'qwen3:14b');
  assert.equal(r.headers.get('x-pool-address'), new URL(home.url).host, 'the machine that answered, for the bake-off\'s off-host check');
  assert.equal((await r.json()).message.content, 'ok from home (qwen3:14b)');
  const sent = home.st.bodies.at(-1);
  assert.equal(sent.options.num_ctx, 16384); assert.equal(sent.think, false); assert.equal(sent.keep_alive, '10m'); assert.equal(sent.stream, false);
});

test('the durable agent\'s pool provider works through the relay unchanged, and every call shares home\'s one slot', async () => {
  pool.resetPoolMeasurements(); await pool.checkAllHosts();
  home.st.maxActive = 0;
  const seen = [];
  const fetchImpl = withRelayHeaders(async (url, init) => { seen.push({ url: String(url), op: init.headers['X-Chandra-Operator'] }); const { httpFetch } = await import('../server/intelligence/http-fetch.js'); return httpFetch(url, init); }, BASE, { 'X-Chandra-Operator': 'secret' });
  const provider = createPoolProvider({ runOnPool: relayRunOnPool({ server: BASE }), fetchImpl, timeoutMs: 30_000 });
  // two "processes" worth of calls at once, plus the server's own call: home still never runs two at a time
  const own = pool.poolChat(msgs, { label: 'server-own', priority: 'interactive', timeoutMs: 30_000 });
  const outs = await Promise.all([1, 2, 3].map(() => provider.chat({ model: 'qwen3:14b', messages: msgs, maxOutputTokens: 16 })));
  await own;
  assert.ok(outs.every(o => o.message.content === 'ok from home (qwen3:14b)'));
  assert.equal(home.st.maxActive, 1, 'one queue: never more than one call on home');
  assert.ok(seen.every(s => s.url.startsWith(`${BASE}${RELAY_PATH}/agent_run/agent-durable/`) && s.url.endsWith('/api/chat') && s.op === 'secret'));
});

test('errors come back clear: a model no machine has is 404 model_not_available', async () => {
  const r = await post('/agent_run/bench/30000/api/chat', { model: 'mistral:7b', messages: msgs });
  assert.equal(r.status, 404);
  const j = await r.json(); assert.equal(j.code, 'model_not_available'); assert.match(j.error, /no machine has mistral:7b/);
  const bad = await post('/agent_run/bench/30000/api/chat', { messages: msgs, stream: true });
  assert.equal(bad.status, 400);
});

test('withRelayHeaders adds the operator header only to relay requests', async () => {
  const got = [];
  const f = withRelayHeaders(async (url, init) => { got.push([String(url), init.headers?.['X-Chandra-Operator'] ?? null]); return new Response('{}'); }, 'http://127.0.0.1:8787/', { 'X-Chandra-Operator': 's' });
  await f('http://127.0.0.1:8787/api/intelligence/model-pool/relay/goal/x/5000/api/chat', { headers: {} });
  await f('http://100.99.98.101:11434/api/chat', { headers: {} });
  assert.deepEqual(got, [['http://127.0.0.1:8787/api/intelligence/model-pool/relay/goal/x/5000/api/chat', 's'], ['http://100.99.98.101:11434/api/chat', null]]);
});
