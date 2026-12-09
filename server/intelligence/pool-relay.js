// Pool relay (R8, 2026-12-08): one queue for fraymus-home's single Ollama slot.
//
// fraymus-home runs Ollama with one request slot (qwen3:14b at 16,384 tokens fills its card). The live server's pool
// gives home one call at a time, but every OTHER process on this PC that builds its own pool (scripts/app-bench.mjs) or
// calls home directly (curl, `node -e fetch`) is a second client the live pool cannot see: Ollama queues them behind each
// other, first come first served, with no queue anyone can read. Measured 2026-12-08: the live server's own support
// calls (normally 0.3 s) took 20–43 s while an app bench in another worktree held home with long generations, and new
// direct requests waited 16 s to minutes.
//
// The relay lets a local tool send its model calls THROUGH the live server's pool, so every call to home waits in the
// one queue the pool keeps (slots, pinned-model rules, speed estimates, load allowance, rest after failures):
//
//   POST /api/intelligence/model-pool/relay/<priority>/<label>/<timeoutMs>/api/chat   (admin scope: a Bearer token with
//   admin, or the local operator secret header X-Chandra-Operator)
//
// The body is an Ollama /api/chat body (non-streamed). `model` null or 'pool:default' means the pool's default; a named
// model is pinned (model-pool.js: only machines that have it). The server sets num_ctx, think and keep_alive per machine,
// exactly as for its own calls. The reply is Ollama's JSON with X-Pool-Host / X-Pool-Model headers.
//
// relayRunOnPool() is the client side: a drop-in for runOnPool that hands the caller's attempt the relay URL instead of a
// machine, so server/agent/pool-provider.js works unchanged.
import { httpFetch } from './http-fetch.js';
import { INTERNAL_HEADER, internalSecretMatches } from '../local-operator.js';

export const RELAY_PATH = '/api/intelligence/model-pool/relay';
const PRIORITY = /^[a-z_]{1,24}$/;
const LABEL = /^[A-Za-z0-9:._-]{1,48}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,100}$/;
const MAX_TIMEOUT_MS = 30 * 60_000;
// Ollama options a caller may set; num_ctx is the machine's (one size per machine, or Ollama reloads the model)
const OPTIONS = new Set(['num_predict', 'temperature', 'top_p', 'top_k', 'min_p', 'seed', 'stop', 'repeat_penalty', 'presence_penalty', 'frequency_penalty']);

// Gauntlet r9 L-3 (2026-12-08): the caller chose its own priority, so a bench could claim 'interactive' (top of the
// queue, never deferred, allowed onto last-resort machines) and push live patient triage back on home's single slot.
// A relay caller is now capped at 'goal': interactive, agent_run and scoring are lowered to it (lower classes are kept).
// Only the server itself (its per-boot X-Chandra-Internal self-call secret) may keep a higher class.
const ABOVE_GOAL = new Set(['interactive', 'agent_run', 'scoring']);
export const RELAY_PRIORITY_CAP = 'goal';
/** Check a relay request. Pure. Returns { error, status } or { opts, body } (body: the cleaned Ollama chat fields). */
export function parseRelay(params = {}, raw = {}, { self = false } = {}) {
  let priority = String(params.priority ?? '');
  const label = String(params.label ?? ''), timeoutMs = Number(params.timeoutMs);
  if (!PRIORITY.test(priority)) return { status: 400, error: 'priority must be lower-case letters or _' };
  const asked = priority;
  if (!self && ABOVE_GOAL.has(priority)) priority = RELAY_PRIORITY_CAP;
  if (!LABEL.test(label)) return { status: 400, error: 'label must be 1–48 letters, digits or : . _ -' };
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > MAX_TIMEOUT_MS) return { status: 400, error: `timeoutMs must be 1000–${MAX_TIMEOUT_MS}` };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { status: 400, error: 'body must be an Ollama /api/chat object' };
  if (raw.stream === true) return { status: 400, error: 'the relay answers whole replies only (stream must be false)' };
  const { messages, tools, format, options } = raw;
  if (!Array.isArray(messages) || !messages.length || messages.length > 1000) return { status: 400, error: 'messages must be a non-empty array' };
  if (!messages.every(m => m && typeof m === 'object' && typeof m.role === 'string')) return { status: 400, error: 'every message needs a role' };
  if (tools !== undefined && !Array.isArray(tools)) return { status: 400, error: 'tools must be an array' };
  const model = raw.model == null || raw.model === '' || raw.model === 'pool:default' ? null : String(raw.model);
  if (model && !MODEL.test(model)) return { status: 400, error: 'not a model name' };
  const opts = {};
  if (options && typeof options === 'object') for (const [k, v] of Object.entries(options)) if (OPTIONS.has(k)) opts[k] = v;
  const maxTokens = Number(opts.num_predict) > 0 ? Number(opts.num_predict) : 2048;
  const promptChars = JSON.stringify(messages).length + (tools?.length ? JSON.stringify(tools).length : 0);
  return {
    opts: { model, priority, label: `relay:${label}`, timeoutMs, promptChars, maxTokens },
    ...(asked !== priority ? { priorityCapped: { asked, used: priority } } : {}),
    body: { messages, ...(tools?.length ? { tools } : {}), ...(format != null ? { format } : {}), ...(raw.think === false ? { think: false } : {}), options: opts },
  };
}

/** Express handler: runs the relayed call on this server's pool. */
export function createRelayHandler({ runOnPool, learnSpeed = null, fetchImpl = httpFetch }) {
  return async (req, res) => {
    const self = internalSecretMatches(String(req.headers?.[INTERNAL_HEADER] ?? ''));
    const parsed = parseRelay(req.params, req.body, { self });
    if (parsed.error) return res.status(parsed.status).json({ error: parsed.error, code: 'relay_bad_request' });
    const { opts, body } = parsed;
    if (parsed.priorityCapped) res.set('X-Pool-Priority', `${parsed.priorityCapped.used} (asked ${parsed.priorityCapped.asked}; relay callers are capped at ${RELAY_PRIORITY_CAP})`);
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) gone.abort(Object.assign(new Error('the relay caller went away'), { name: 'AbortError' })); });
    try {
      const out = await runOnPool(opts, async ({ url, model, think, timeoutMs, keepAlive, ctx, name, signal: watched }) => {
        if (gone.signal.aborted) throw Object.assign(new Error('the relay caller went away'), { started: true });
        const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), gone.signal, ...(watched ? [watched] : [])]);
        const r = await fetchImpl(`${url}/api/chat`, { method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, model, stream: false, options: { ...body.options, ...(ctx ? { num_ctx: ctx } : {}) }, ...(think === false ? { think: false } : {}), ...(keepAlive ? { keep_alive: keepAlive } : {}) }) });
        if (!r.ok) throw new Error(`Ollama ${r.status}: ${String(await r.text().catch(() => '')).slice(0, 200)}`);
        let data;
        try { data = await r.json(); } catch (e) { throw Object.assign(new Error(`invalid reply: ${e.message}`), { started: true }); }
        try { learnSpeed?.(name, model, opts.label, data); } catch { /* advisory */ }
        let address = ''; try { address = new URL(url).host; } catch { /* not a URL */ }
        return { data, host: name, model, address };
      });
      res.set('X-Pool-Host', out.host).set('X-Pool-Model', out.model).set('X-Pool-Address', out.address).json(out.data);
    } catch (e) {
      if (res.headersSent || gone.signal.aborted) return;
      const status = e?.code === 'model_not_available' ? 404 : ['model_pool_exhausted', 'model_pool_too_slow'].includes(e?.code) ? 503 : 502;
      res.status(status).json({ error: String(e?.message || e).slice(0, 600), code: e?.code || 'relay_failed' });
    }
  };
}

/**
 * Client side: a runOnPool for a local tool that sends every call through the live server's pool. The caller's attempt
 * gets the relay URL as its "machine" (it appends /api/chat), the caller's model as asked (null: the pool's default),
 * and a limit that leaves the server room to queue and load (its own limits stop the call first).
 */
export function relayRunOnPool({ server, extraMs = 20 * 60_000 } = {}) {
  const base = String(server || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new Error('relayRunOnPool needs the server URL');
  return async ({ model = null, priority = 'agent_run', label = 'relay', timeoutMs = 180_000 } = {}, attempt) => {
    const safeLabel = String(label).replace(/[^A-Za-z0-9:._-]+/g, '_').slice(0, 48) || 'relay';
    const limit = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Math.round(Number(timeoutMs) || 180_000)));
    return attempt({ url: `${base}${RELAY_PATH}/${encodeURIComponent(priority)}/${encodeURIComponent(safeLabel)}/${limit}`, model: model || null, think: undefined,
      timeoutMs: limit + extraMs, coldLoad: false, keepAlive: null, ctx: null, local: false, name: 'server-pool' });
  };
}

/** Wrap a fetch so requests to the relay carry the given headers (the operator secret); other URLs are untouched. */
export function withRelayHeaders(fetchImpl, server, headers) {
  const prefix = `${String(server || '').replace(/\/+$/, '')}${RELAY_PATH}/`;
  return (url, init = {}) => (String(url?.url ?? url).startsWith(prefix) ? fetchImpl(url, { ...init, headers: { ...(init.headers || {}), ...headers } }) : fetchImpl(url, init));
}
