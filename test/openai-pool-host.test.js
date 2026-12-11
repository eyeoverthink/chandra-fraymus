import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { toOpenAiChat, fromOpenAiChat, sseToNdjson, registerOpenAiHost, openAiShimReady, closeOpenAiShim } from '../server/intelligence/openai-host-shim.js';
import { parseHosts } from '../server/intelligence/model-pool.js';

// ── a fake OpenAI-compatible machine (what LocalMind's Local API serves) ───────────────────────────────────────────
const KEY = 'test-key-123';
const seen = [];
const fake = http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
  if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); return res.end('{"error":"bad key"}'); }
  if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'gemma-4-e2b' }] })); }
  if (req.url === '/v1/chat/completions') {
    const j = JSON.parse(body);
    if (j.messages?.[0]?.content === 'busy') { res.writeHead(429, { 'Retry-After': '7' }); return res.end('{"error":"model_busy"}'); }
    if (j.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = o => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send({ choices: [{ delta: { content: 'Hel' } }] });
      send({ choices: [{ delta: { content: 'lo' } }] });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'lookup', arguments: '{"q":' } }] } }] });
      send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: 'tool_calls' }] });
      send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } });
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ model: 'gemma-4-e2b', choices: [{ message: { role: 'assistant', content: 'Hi there', tool_calls: j.tools ? [{ id: 't1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }] : undefined }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3 } }));
  }
  res.writeHead(404); res.end();
});
await new Promise(r => fake.listen(0, '127.0.0.1', r));
const upstream = `http://127.0.0.1:${fake.address().port}`;
process.env.TEST_PHONE_KEY = KEY;
const url = registerOpenAiHost('phone', { upstream, path: '/v1', keyenv: 'TEST_PHONE_KEY' });
await openAiShimReady();
after(() => { closeOpenAiShim(); fake.close(); delete process.env.TEST_PHONE_KEY; });

test('parseHosts reads api=openai, keyenv and path; bad values are refused with a reason', () => {
  const { hosts, refused } = parseHosts('phone=gemma-4-e2b@http://192.168.1.50:8000|api=openai|keyenv=PHONE_KEY|slots=1, bad=x@http://192.168.1.51:8000|api=grpc, bad2=x@http://192.168.1.52:8000|api=openai|keyenv=lower');
  const phone = hosts.find(h => h.name === 'phone');
  assert.equal(phone.api, 'openai');
  assert.equal(phone.upstream, 'http://192.168.1.50:8000');
  assert.equal(phone.path, '/v1');
  assert.equal(phone.keyenv, 'PHONE_KEY');
  assert.equal(phone.think, false);
  assert.deepEqual(refused.map(r => r.reason), ['api must be ollama or openai', 'keyenv must name an environment variable (A-Z, 0-9, _)']);
});

test('a public OpenAI host is refused like any other public machine', () => {
  const { refused } = parseHosts('cloud=gpt@https://api.openai.com|api=openai');
  assert.match(refused[0].reason, /public host/);
});

test('Ollama chat body -> OpenAI: options, tools, tool messages and json format map across', () => {
  const out = toOpenAiChat({ model: 'm', format: 'json', options: { temperature: 0.2, top_p: 0.9, num_predict: 300 },
    tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', tool_calls: [{ function: { name: 'lookup', arguments: { q: 'a' } } }] }, { role: 'tool', content: 'result' }] });
  assert.equal(out.max_tokens, 300);
  assert.equal(out.temperature, 0.2);
  assert.deepEqual(out.response_format, { type: 'json_object' });
  assert.equal(out.messages[1].tool_calls[0].function.arguments, '{"q":"a"}');
  assert.equal(out.messages[2].tool_call_id, out.messages[1].tool_calls[0].id, 'the tool reply names the call it answers');
  assert.equal(out.messages[2].role, 'tool');
  assert.equal(out.tools.length, 1);
});

test('OpenAI reply -> Ollama reply: tool call arguments become objects, usage becomes token counts', () => {
  const r = fromOpenAiChat({ choices: [{ message: { content: 'ok', tool_calls: [{ id: 'a', function: { name: 'f', arguments: '{"x":1}' } }] } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }, { model: 'm', elapsedMs: 100 });
  assert.equal(r.done, true);
  assert.deepEqual(r.message.tool_calls[0].function.arguments, { x: 1 });
  assert.equal(r.prompt_eval_count, 5);
  assert.equal(r.eval_count, 2);
  assert.equal(r.eval_duration, 100e6);
});

test('through the translator: /api/tags and /api/ps list the machine\'s models, with its key sent', async () => {
  const tags = await (await fetch(`${url()}/api/tags`)).json();
  assert.deepEqual(tags.models.map(m => m.name), ['gemma-4-e2b']);
  const ps = await (await fetch(`${url()}/api/ps`)).json();
  assert.equal(ps.models[0].name, 'gemma-4-e2b');
  assert.equal(seen.at(-1).auth, `Bearer ${KEY}`);
});

test('through the translator: a non-streamed /api/chat with tools returns an Ollama reply', async () => {
  const r = await fetch(`${url()}/api/chat`, { method: 'POST', body: JSON.stringify({ model: 'gemma-4-e2b', stream: false, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }], options: { num_predict: 50 } }) });
  const j = await r.json();
  assert.equal(j.message.content, 'Hi there');
  assert.deepEqual(j.message.tool_calls[0].function.arguments, { q: 'a' });
  assert.equal(j.eval_count, 3);
  assert.equal(seen.at(-1).body.max_tokens, 50);
});

test('through the translator: a streamed /api/chat becomes NDJSON with the tool call whole in the last line', async () => {
  const r = await fetch(`${url()}/api/chat`, { method: 'POST', body: JSON.stringify({ model: 'gemma-4-e2b', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
  const lines = (await r.text()).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.filter(l => !l.done).map(l => l.message.content).join(''), 'Hello');
  const last = lines.at(-1);
  assert.equal(last.done, true);
  assert.deepEqual(last.message.tool_calls[0].function, { name: 'lookup', arguments: { q: 'x' } });
  assert.equal(last.eval_count, 4);
  assert.equal(seen.at(-1).body.stream_options.include_usage, true);
});

test('a busy phone (429) reaches the pool as an HTTP error, so the pool moves on', async () => {
  const r = await fetch(`${url()}/api/chat`, { method: 'POST', body: JSON.stringify({ model: 'gemma-4-e2b', stream: false, messages: [{ role: 'user', content: 'busy' }] }) });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '7', 'the Retry-After of the machine is passed on to the pool');
  await r.text();
});

test('without the per-boot token (or with another name) the translator answers 404 and never calls the machine', async () => {
  const before = seen.length;
  const wrong = url().replace(/\/[^/]+\/phone$/, '/not-the-token/phone');
  assert.equal((await fetch(`${wrong}/api/tags`)).status, 404);
  assert.equal((await fetch(url().replace(/phone$/, 'other') + '/api/tags')).status, 404);
  assert.equal(seen.length, before);
});

test('unload hints (/api/generate keep_alive 0) are a harmless no-op', async () => {
  const r = await fetch(`${url()}/api/generate`, { method: 'POST', body: JSON.stringify({ model: 'gemma-4-e2b', keep_alive: 0 }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).done, true);
});

test('stream parser keeps text that arrives split across chunks', async () => {
  async function* chunks() { const enc = new TextEncoder(); yield enc.encode('data: {"choices":[{"delta":{"content":"A'); yield enc.encode('B"}}]}\n\ndata: [DONE]\n\n'); }
  const out = []; for await (const l of sseToNdjson(chunks(), { model: 'm' })) out.push(JSON.parse(l));
  assert.equal(out[0].message.content, 'AB');
  assert.equal(out.at(-1).done, true);
});
