// The whole path: MODEL_HOSTS names an OpenAI machine, a pinned poolChat call goes to it and the reply comes back.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const calls = [];
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  calls.push({ url: req.url, auth: req.headers.authorization });
  if (req.headers.authorization !== 'Bearer e2e-key') { res.writeHead(401); return res.end(); }
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'phone-model' }] }));
  const j = JSON.parse(body);
  if (j.messages.at(-1).content === 'busy') { res.statusCode = 429; return res.end('{"error":"model_busy"}'); }
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `echo:${j.messages.at(-1).content}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
// a port nothing listens on: the phone that was switched off or left the tailnet
const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r));
const deadPort = dead.address().port; await new Promise(r => dead.close(r));
process.env.E2E_PHONE_KEY = 'e2e-key';
process.env.MODEL_POOL_PINNED_WAIT_MS = '500';
process.env.MODEL_HOSTS = `phone=phone-model@http://127.0.0.1:${fake.address().port}|api=openai|keyenv=E2E_PHONE_KEY|slots=1, gone=gone-model@http://127.0.0.1:${deadPort}|api=openai|keyenv=E2E_PHONE_KEY|slots=1, local`;
const pool = await import('../server/intelligence/model-pool.js');
const { closeOpenAiShim } = await import('../server/intelligence/openai-host-shim.js');
after(() => { closeOpenAiShim(); fake.close(); });

test('a pinned poolChat call is answered by the OpenAI machine through the translator', async () => {
  const reply = await pool.poolChat([{ role: 'user', content: 'ping' }], { model: 'phone-model', label: 'e2e', timeoutMs: 15_000 });
  assert.equal(reply, 'echo:ping');
  assert.ok(calls.some(c => c.url === '/v1/chat/completions' && c.auth === 'Bearer e2e-key'));
  const status = pool.modelPoolStatus();
  const phone = status.hosts.find(h => h.name === 'phone');
  assert.equal(phone.api, 'openai');
  assert.equal(phone.calls, 1);
  assert.doesNotMatch(JSON.stringify(status), /e2e-key/, 'the key never appears in the pool status');
});

test('a busy phone (HTTP 429) is busy, not failed: it is not rested, and its next call goes straight through', async () => {
  await assert.rejects(pool.poolChat([{ role: 'user', content: 'busy' }], { model: 'phone-model', label: 'e2e', timeoutMs: 15_000 }), e => e.code === 'model_pool_exhausted' && /busy \(HTTP 429\)/.test(e.message));
  const phone = pool.modelPoolStatus().hosts.find(h => h.name === 'phone');
  assert.doesNotMatch(String(phone.why), /resting/, 'a busy phone is not rested for the failure window');
  assert.equal(phone.healthy, true);
  assert.equal(phone.failures, 0, 'busy is not counted as a failure');
  const reply = await pool.poolChat([{ role: 'user', content: 'again' }], { model: 'phone-model', label: 'e2e', timeoutMs: 15_000 });
  assert.equal(reply, 'echo:again');
});

test('an unreachable phone is an ordinary unavailable machine: the pool reports no machine could answer, and rests it', async () => {
  await assert.rejects(pool.poolChat([{ role: 'user', content: 'hi' }], { model: 'gone-model', label: 'e2e', timeoutMs: 5_000 }), e => e.code === 'model_pool_exhausted' || e.code === 'model_pool_no_host' || /no machine/.test(e.message));
  const gone = pool.modelPoolStatus().hosts.find(h => h.name === 'gone');
  assert.equal(gone.healthy, false);
  assert.equal(pool.modelPoolStatus().hosts.find(h => h.name === 'phone').healthy, true, 'the other phone is unaffected');
});
