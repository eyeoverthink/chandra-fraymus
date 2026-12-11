// OpenAI-compatible machines in the model pool (2026-12-10).
//
// The pool and its callers speak Ollama's API (/api/tags, /api/ps, /api/chat, /api/generate) from several places. A
// machine that only speaks OpenAI Chat Completions (LocalMind's Local API on an Android phone, llama.cpp server, vLLM,
// LM Studio) is reached through this translator instead of changing every caller:
//
//   MODEL_HOSTS = "..., phone=gemma-4-e2b@http://192.168.1.50:8000|api=openai|keyenv=PHONE_KEY|slots=1|slow=3"
//
// The host's `url` becomes http://127.0.0.1:<port>/<token>/<name> on a loopback server started only when such a host
// is configured. The random per-boot token in the path keeps other local processes from using the translator to reach
// the machine with its key. The key itself is read from the named environment variable, never from MODEL_HOSTS.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { httpFetch } from './http-fetch.js';

// ── pure translation (tested in test/openai-pool-host.test.js) ───────────────────────────────────────────────────────

/** Ollama /api/chat body -> OpenAI /chat/completions body. */
export function toOpenAiChat(body = {}) {
  const o = body.options || {};
  // Ollama tool replies carry no id; OpenAI needs each one to name the call it answers. Replies are paired with the
  // assistant's calls in order (Ollama sends them that way).
  const pending = [];
  const messages = (body.messages || []).map((m, i) => {
    if (m.role === 'tool') return { role: 'tool', content: String(m.content ?? ''), tool_call_id: m.tool_call_id || pending.shift() || `call_${i}` };
    const out = { role: m.role, content: m.content ?? '' };
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      pending.length = 0;
      out.tool_calls = m.tool_calls.map((c, j) => {
        const id = c.id || `call_${i}_${j}`;
        pending.push(id);
        return { id, type: 'function', function: { name: c.function?.name, arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}) } };
      });
    }
    return out;
  });
  const req = { model: body.model, messages, stream: body.stream === true };
  if (Array.isArray(body.tools) && body.tools.length) req.tools = body.tools;
  if (o.temperature != null) req.temperature = o.temperature;
  if (o.top_p != null) req.top_p = o.top_p;
  if (Number(o.num_predict) > 0) req.max_tokens = Number(o.num_predict);
  if (body.format === 'json' || (body.format && typeof body.format === 'object')) req.response_format = { type: 'json_object' };
  if (req.stream) req.stream_options = { include_usage: true };
  return req;
}

const parseArgs = a => { if (a == null || a === '') return {}; if (typeof a !== 'string') return a; try { return JSON.parse(a); } catch { return { _raw: a }; } };

/** OpenAI non-streamed reply -> Ollama /api/chat reply (usage becomes Ollama's token counts; durations in ns). */
export function fromOpenAiChat(json = {}, { model, elapsedMs = 0 } = {}) {
  const msg = json.choices?.[0]?.message || {};
  const message = { role: 'assistant', content: typeof msg.content === 'string' ? msg.content : '' };
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) message.tool_calls = msg.tool_calls.map(c => ({ id: c.id, function: { name: c.function?.name, arguments: parseArgs(c.function?.arguments) } }));
  const u = json.usage || {}, ns = Math.max(1, Math.round(elapsedMs * 1e6));
  return {
    model: json.model || model, created_at: new Date().toISOString(), message, done: true, done_reason: json.choices?.[0]?.finish_reason || 'stop',
    prompt_eval_count: Number(u.prompt_tokens) || 0, eval_count: Number(u.completion_tokens) || 0,
    // OpenAI does not split read and write time; all of it is counted as writing, which keeps learned speeds conservative
    prompt_eval_duration: 0, eval_duration: ns, total_duration: ns,
  };
}

/** Streams OpenAI SSE as Ollama NDJSON lines. Tool calls arrive in pieces and are sent whole in the last line. */
export async function* sseToNdjson(stream, { model, startedAt = Date.now() } = {}) {
  const dec = new TextDecoder();
  let buf = '', usage = null, finish = 'stop';
  const calls = new Map();
  const line = obj => JSON.stringify(obj) + '\n';
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!raw.startsWith('data:')) continue;
      const data = raw.slice(5).trim();
      if (data === '[DONE]') continue;
      let j; try { j = JSON.parse(data); } catch { continue; }
      if (j.usage) usage = j.usage;
      const ch = j.choices?.[0];
      if (!ch) continue;
      if (ch.finish_reason) finish = ch.finish_reason;
      for (const tc of ch.delta?.tool_calls || []) {
        const k = tc.index ?? 0, cur = calls.get(k) || { id: tc.id, name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(k, cur);
      }
      const text = ch.delta?.content;
      if (text) yield line({ model, created_at: new Date().toISOString(), message: { role: 'assistant', content: text }, done: false });
    }
  }
  const ns = Math.max(1, Math.round((Date.now() - startedAt) * 1e6));
  const message = { role: 'assistant', content: '' };
  if (calls.size) message.tool_calls = [...calls.values()].map(c => ({ id: c.id, function: { name: c.name, arguments: parseArgs(c.args) } }));
  yield line({ model, created_at: new Date().toISOString(), message, done: true, done_reason: finish,
    prompt_eval_count: Number(usage?.prompt_tokens) || 0, eval_count: Number(usage?.completion_tokens) || 0, prompt_eval_duration: 0, eval_duration: ns, total_duration: ns });
}

// ── the loopback translator ──────────────────────────────────────────────────────────────────────────────────────────

const TOKEN = randomBytes(18).toString('base64url');
const targets = new Map();   // name -> { upstream, path, keyenv }
let server = null, port = 0, ready = null;

const json = (res, status, obj, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...extra }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise((resolve, reject) => { const parts = []; req.on('data', d => parts.push(d)); req.on('end', () => resolve(Buffer.concat(parts).toString('utf8'))); req.on('error', reject); });

async function handle(req, res) {
  const m = /^\/([^/]+)\/([^/]+)(\/api\/[a-z]+)$/.exec(String(req.url || '').split('?')[0]);
  if (!m || m[1] !== TOKEN || !targets.has(m[2])) return json(res, 404, { error: 'not found' });
  const t = targets.get(m[2]), base = `${t.upstream}${t.path}`;
  const key = t.keyenv ? process.env[t.keyenv] : '';
  const auth = key ? { Authorization: `Bearer ${key}` } : {};
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  try {
    if (m[3] === '/api/tags' || m[3] === '/api/ps') {
      const r = await httpFetch(`${base}/models`, { headers: auth, signal: AbortSignal.any([ac.signal, AbortSignal.timeout(4000)]) });
      if (!r.ok) { await r.body?.cancel().catch(() => {}); return json(res, r.status, { error: `upstream ${r.status}` }); }
      const ids = ((await r.json()).data || []).map(x => x.id).filter(Boolean);
      // an OpenAI server keeps what it lists loaded, so /api/ps reports the same list as resident
      return json(res, 200, { models: ids.map(id => ({ name: id, model: id, size_vram: 0 })) });
    }
    if (m[3] === '/api/generate') { await readBody(req); return json(res, 200, { done: true }); }   // load/unload hints: no-op
    if (m[3] !== '/api/chat' || req.method !== 'POST') return json(res, 404, { error: 'not supported by an OpenAI host' });
    const body = JSON.parse((await readBody(req)) || '{}');
    const startedAt = Date.now();
    const r = await httpFetch(`${base}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(toOpenAiChat(body)), signal: ac.signal });
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      // a busy machine's Retry-After goes back to the pool, which rests it that long (model-pool.js busyRestMs)
      const retry = String(r.headers.get('retry-after') || '').replace(/[^\w ,:+-]/g, '').slice(0, 64);   // seconds or an HTTP date
      return json(res, r.status, { error: `upstream ${r.status}: ${text.slice(0, 200)}` }, retry ? { 'Retry-After': retry } : {});
    }
    if (body.stream === true) {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      for await (const l of sseToNdjson(r.body, { model: body.model, startedAt })) res.write(l);
      return res.end();
    }
    return json(res, 200, fromOpenAiChat(await r.json(), { model: body.model, elapsedMs: Date.now() - startedAt }));
  } catch (e) {
    if (!res.headersSent) return json(res, 502, { error: `upstream: ${String(e?.message || e).slice(0, 200)}` });
    res.destroy();
  }
}

/** Register an OpenAI host and return a getter for its Ollama-style URL (starts the translator on first use). */
export function registerOpenAiHost(name, { upstream, path = '/v1', keyenv = '' }) {
  targets.set(name, { upstream: String(upstream).replace(/\/+$/, ''), path: '/' + String(path || '/v1').replace(/^\/+|\/+$/g, ''), keyenv });
  if (!server) {
    server = http.createServer((req, res) => { handle(req, res).catch(() => { try { res.destroy(); } catch { /* gone */ } }); });
    server.unref();
    ready = new Promise(resolve => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
  }
  // before the translator listens, port 9 (discard) refuses: the first health check marks the host down for 30 s
  return () => `http://127.0.0.1:${port || 9}/${TOKEN}/${name}`;
}
export const openAiShimReady = () => ready || Promise.resolve();
export function closeOpenAiShim() { if (server) { server.close(); server = null; port = 0; ready = null; targets.clear(); } }
