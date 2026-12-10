// The whole path: MODEL_HOSTS names an OpenAI machine, a pinned poolChat call goes to it and the reply comes back.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const calls = [];
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  calls.push({ url: req.url, auth: req.headers.authorization });
  if (req.headers.authorization !== 'Bearer e2e-key') { res.writeHead(401); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'phone-model' }] }));
  const j = JSON.parse(body);
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `echo:${j.messages.at(-1).content}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
process.env.E2E_PHONE_KEY = 'e2e-key';
process.env.MODEL_HOSTS = `phone=phone-model@http://127.0.0.1:${fake.address().port}|api=openai|keyenv=E2E_PHONE_KEY|slots=1, local`;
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
