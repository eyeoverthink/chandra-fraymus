/**
 * Model pool — every model call in the app goes to the first machine that can take it, and moves on when one fails.
 *
 * Why (2026-11-12): models lived on one machine at a time. When this PC's card could not hold the agents' model,
 * 44 of 60 agent runs timed out; when fraymus-home's model drive dropped off overnight, every call to it failed for
 * hours and nothing noticed. The pool makes the machines interchangeable:
 *
 *   MODEL_HOSTS = "home=qwen3:14b@http://100.99.98.101:11434|slots=2, local, kvm2=qwen3:4b@http://100.72.161.48:11434|slots=1|slow=3, …"
 *
 * Order is preference. `local` is this PC (through the Ollama scheduler, as before); `name=model@url` is another
 * Ollama, `model` being what it runs when a caller asks for the default model. A caller that names a model goes only
 * to machines that have that exact model installed. Options: `slots` (calls in flight, default 2 for the first remote,
 * 1 after), `slow` (multiplies the caller's timeout: CPU-only machines need it), `think=off` is set for qwen3 models.
 *
 * A machine is used when its last check (≤ 30 s old) found it answering with the model installed and it has a free
 * slot; this PC is skipped while the studio holds the graphics card or its queue is already deep. A call that fails
 * BEFORE a reply has started — no connection, an HTTP error such as the drive fault, a timeout with nothing received —
 * rests that machine for a minute and goes to the next. A reply that fails half-way through a stream is not repeated
 * elsewhere. Every choice and every fallback is counted, and `modelPoolStatus()` shows them.
 *
 * Without MODEL_HOSTS (and without the older FLEET_REMOTE_MODEL) the pool is just this PC: behaviour is unchanged.
 *
 * A caller that names (pins) a model goes only to machines whose model list (/api/tags, re-read every 30 s and at once
 * after a "model not found") has it — this PC included; a remote machine's MODEL_HOSTS model always counts. Until
 * 2026-12-08 a named model was always sent to this PC as well: with fraymus-home busy, 4 of 30 support-eval tickets
 * pinned to qwen3:14b went here and failed "model 'qwen3:14b' not found". Now, when no machine that has the model is
 * free, a pinned call waits for one (MODEL_POOL_PINNED_WAIT_MS, default the call's own limit and at least 2 min); when
 * no machine has it at all it fails at once with code 'model_not_available'. Calls that name no model are unchanged.
 */
import { ollamaSafeTools } from './tool-schema.js';
import { httpFetch } from './http-fetch.js';
import { registerOpenAiHost, openAiShimReady } from './openai-host-shim.js';
import { classifyUrl } from '../fraymus-os/registry.js';
import { OLLAMA_URL } from '../config.js';
import { withOllama, ollamaPaused, getSchedulerStatus } from './ollama-scheduler.js';
import { timedCard, modelCalls } from './card-ledger.js';
import { RELAY_PATH, createRelayHandler } from './pool-relay.js';

const now = () => Date.now();
const HEALTH_TTL_MS = 30_000, REST_MS = 60_000;
const LOCAL_QUEUE_SKIP = Math.max(1, parseInt(process.env.MODEL_POOL_LOCAL_QUEUE_SKIP, 10) || 3);

export const defaultModel = () => process.env.FRAYMUS_DEFAULT_MODEL || 'fraynix-dreamer-ultimate:8b';

/** Read a hosts list. Pure; unknown or public entries are refused with a reason. */
export function parseHosts(spec, { fallbackRemote = '' } = {}) {
  const raw = String(spec || '').trim() || (String(fallbackRemote || '').trim() ? `remote=${fallbackRemote}, local` : 'local');
  const hosts = [], refused = [];
  let remoteIndex = 0;
  for (const part of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    const [main, ...opts] = part.split('|').map(s => s.trim());
    if (main === 'local') {
      // "local|ctx=16384": this PC's default model is loaded at that window. Without it the model's own Modelfile decides
      // (fraynix-dna:8b asks for 24,576, which spills half of it onto the CPU of the 8 GB card).
      const lo = Object.fromEntries(opts.map(x => x.split('=').map(y => y.trim())).filter(([k, v]) => k && v));
      const lctx = parseInt(lo.ctx, 10);
      if (!hosts.some(h => h.local)) hosts.push({ name: 'local', local: true, url: OLLAMA_URL, model: null, slots: Infinity, slow: 1, ctx: Number.isFinite(lctx) ? Math.min(40960, Math.max(2048, lctx)) : null });
      continue;
    }
    const eq = main.indexOf('='), at = main.lastIndexOf('@');
    if (eq <= 0 || at <= eq + 1) { refused.push({ entry: part, reason: 'expected name=model@url' }); continue; }
    const name = main.slice(0, eq).trim(), model = main.slice(eq + 1, at).trim(), c = classifyUrl(main.slice(at + 1).trim());
    if (!/^[a-z0-9_-]{1,24}$/i.test(name) || hosts.some(h => h.name === name)) { refused.push({ entry: part, reason: 'name must be unique letters, digits, - or _' }); continue; }
    // "local" is this PC's own entry ("local|ctx=N"): a machine named local would be a second host called local, and the
    // built-in local host (no window) would be added beside it, so promptContext reported no window at all
    if (name.toLowerCase() === 'local') { refused.push({ entry: part, reason: 'local is reserved for this PC: write local|ctx=N (the model comes from the request)' }); continue; }
    if (!c.url) { refused.push({ entry: part, reason: 'not a valid http(s) address' }); continue; }
    if (c.routeClass === 'public') { refused.push({ entry: part, reason: 'public host: prompts are only sent to private machines' }); continue; }
    const o = Object.fromEntries(opts.map(s => s.split('=').map(x => x.trim())).filter(([k, v]) => k && v));
    const slots = Math.min(8, Math.max(1, parseInt(o.slots, 10) || (remoteIndex === 0 ? 2 : 1)));
    const slow = Math.min(10, Math.max(1, Number(o.slow) || 1));
    const keep = /^\d{1,3}[smh]$/.test(o.keep || '') ? o.keep : '30m';
    // the context window every call to this machine asks for. Without it Ollama loads a model at 4,096 tokens and silently
    // cuts a longer prompt from the front (an agent prompt with 24 tool schemas lost its instructions and replied with
    // nothing). One size per machine: a call asking for another size makes Ollama reload the model.
    const ctx = Math.min(40960, Math.max(2048, parseInt(o.ctx, 10) || (slow > 1 ? 8192 : 12288)));
    // api=openai: a machine that speaks OpenAI Chat Completions (LocalMind's Local API on a phone, llama.cpp server, vLLM),
    // reached through the loopback translator in openai-host-shim.js. keyenv names the env variable holding its key.
    if (o.api && !['openai', 'ollama'].includes(o.api)) { refused.push({ entry: part, reason: 'api must be ollama or openai' }); continue; }
    if (o.keyenv && !/^[A-Z][A-Z0-9_]{1,63}$/.test(o.keyenv)) { refused.push({ entry: part, reason: 'keyenv must name an environment variable (A-Z, 0-9, _)' }); continue; }
    const openai = o.api === 'openai';
    const extra = openai ? { api: 'openai', upstream: c.url, path: /^\/[A-Za-z0-9_/.-]{0,64}$/.test(o.path || '') ? o.path : '/v1', keyenv: o.keyenv || '' } : {};
    hosts.push({ name, local: false, url: c.url, host: c.host, model, slots, slow, keep, ctx, think: openai ? false : (o.think ? o.think !== 'off' : !/^qwen3/i.test(model)), ...extra });
    remoteIndex++;
  }
  if (!hosts.some(h => h.local)) hosts.push({ name: 'local', local: true, url: OLLAMA_URL, model: null, slots: Infinity, slow: 1 });
  return { hosts, refused };
}

/** Does a model list hold this model? 'llama3.2' and 'llama3.2:latest' are the same model to Ollama. Pure. */
const bareName = n => String(n || '').replace(/:latest$/, '');
export function hasModel(models, name) {
  if (!models || !name) return false;
  if (models.has(name)) return true;
  const want = bareName(name);
  for (const m of models) if (bareName(m) === want) return true;
  return false;
}
/** How long a pinned call waits for a machine that has its model to be free (env MODEL_POOL_PINNED_WAIT_MS, ms). */
export function pinnedWaitMs(env = process.env, timeoutMs = 180_000) {
  const raw = env.MODEL_POOL_PINNED_WAIT_MS, v = Number(raw);
  if (raw !== undefined && raw !== '' && Number.isFinite(v) && v >= 0) return Math.min(v, 30 * 60_000);
  return Math.min(30 * 60_000, Math.max(120_000, Number(timeoutMs) || 0));
}
// HTTP 429 from a machine that serves one generation at a time (a phone running LocalMind's Local API): it is busy, not broken
const isBusy429 = e => /^Ollama 429[: ]/.test(String(e?.message ?? ''));
const BUSY_REST_MS = 5_000, BUSY_REST_MAX_MS = 30_000;
/** How long a busy (429) machine is left alone: its Retry-After (seconds or an HTTP date), at most 30 s; 5 s without one. */
export function busyRestMs(retryAfter, at = Date.now()) {
  const v = String(retryAfter ?? '').trim();
  if (!v) return BUSY_REST_MS;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.min(BUSY_REST_MAX_MS, Math.round(Number(v) * 1000));
  const when = Date.parse(v);
  return Number.isFinite(when) ? Math.min(BUSY_REST_MAX_MS, Math.max(0, when - at)) : BUSY_REST_MS;
}
/** A failed /api/chat answer as an error, carrying the status and any Retry-After. */
const httpError = (res, text) => Object.assign(new Error(`Ollama ${res.status}: ${String(text).slice(0, 200)}`), { status: res.status, retryAfter: res.headers?.get?.('retry-after') ?? null });
const isNotFound = e => /model ["']?[^"'\s]*["']? not found|not found, try pulling/i.test(String(e?.message ?? ''));

const parsed = parseHosts(process.env.MODEL_HOSTS, { fallbackRemote: process.env.FLEET_REMOTE_MODEL });
const HOSTS = parsed.hosts;
// OpenAI hosts: every caller keeps speaking Ollama to h.url, which now points at the loopback translator
for (const h of HOSTS) if (h.api === 'openai') { const get = registerOpenAiHost(h.name, h); Object.defineProperty(h, 'url', { get, enumerable: true }); }
const state = new Map(HOSTS.map(h => [h.name, { ok: h.local, checkedAt: 0, why: h.local ? null : 'not checked yet', models: new Set(), modelsAt: 0, restingUntil: 0, inFlight: 0, calls: 0, failures: 0, totalMs: 0, lastOkAt: null }]));
const stats = { calls: 0, fallbacks: 0, reasons: {}, lastFallback: null, noHost: 0, coldLoads: 0, loadingNotDown: 0, swaps: [], pinnedWaits: 0, notInstalled: 0, notFoundRefreshes: 0 };

/** Forget the measured speed of every machine (choice falls back to the priors). For tests: one test's timings must not
 *  decide which machine the next test sees — two pool tests flaked about one run in three on exactly that (2026-11-12). */
export function resetPoolMeasurements() {
  for (const s of state.values()) Object.assign(s, { calls: 0, failures: 0, totalMs: 0, inFlight: 0, restingUntil: 0, lastFailAt: 0 });
  ctxCache.clear();
  speeds.clear(); replyTokens.clear(); warm.clear();
}

async function check(h) {
  const s = state.get(h.name);
  if (now() - s.checkedAt < HEALTH_TTL_MS) return s;
  if (h.local) {
    // this PC's health is the scheduler's business; its model list is read so a pinned model is only sent here when it
    // is installed. A list that cannot be read keeps the last one (never read: no named model goes here).
    try {
      const r = await fetch(`${h.url}/api/tags`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) { const j = await r.json(); s.models = new Set((j.models || []).flatMap(m => [m.name, m.model].filter(Boolean))); s.modelsAt = now(); }
      else await r.body?.cancel().catch(() => {});
    } catch { /* unknown or last known */ }
    s.checkedAt = now();
    return s;
  }
  if (h.api === 'openai') await openAiShimReady();
  try {
    const r = await fetch(`${h.url}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) Object.assign(s, { ok: false, why: `HTTP ${r.status}` });
    else { const j = await r.json(); s.models = new Set((j.models || []).flatMap(m => [m.name, m.model].filter(Boolean))); s.modelsAt = now(); Object.assign(s, hasModel(s.models, h.model) ? { ok: true, why: null } : { ok: false, why: `${h.model} is not installed there` }); }
  } catch (e) { Object.assign(s, { ok: false, why: `not answering (${String(e.message).slice(0, 60)})` }); }
  s.checkedAt = now();
  return s;
}

/** The model a host runs for this call, or null if it cannot take it. Explicit models need that exact model there. */
function modelOn(h, s, requested) {
  // Only "no model named" means "any machine's default". Until 2026-11-12 a request for this PC's default by name
  // (fraynix-dna:8b) also counted as "default", so asking for fraynix-dna was answered by qwen3:14b on fraymus-home.
  if (!requested) return h.local ? defaultModel() : h.model;            // this PC keeps its own default
  if (!h.local && requested === h.model) return requested;              // a machine's MODEL_HOSTS model always counts
  // a list never read (this PC's Ollama not answering since boot) holds nothing: its chat would fail the same way
  return hasModel(s.models, requested) ? requested : null;
}

/** Machines whose last known model list has this model, whatever their state now (resting, not answering, full). */
function holdersOf(requested) {
  return HOSTS.filter(h => { const s = state.get(h.name); return (!h.local && requested === h.model) || hasModel(s.models, requested); });
}
/** "home: has qwen3:14b, llama3.1:8b; local: has fraynix-dna:8b" — what each machine was last seen to have. */
function inventory() {
  return HOSTS.map(h => {
    const s = state.get(h.name), list = [...s.models];
    if (!s.modelsAt) return `${h.name}: model list not read${h.local ? '' : ` (${s.why || 'not checked'})`}`;
    return `${h.name}: has ${list.slice(0, 8).join(', ') || 'nothing'}${list.length > 8 ? ` and ${list.length - 8} more` : ''}`;
  }).join('; ');
}
/** Why a machine that has the model cannot take a call now. */
function holderState(h) {
  const s = state.get(h.name);
  if (h.local) return localSkip() || 'this PC';
  if (now() < s.restingUntil) return `resting after: ${String(s.why).slice(0, 80)}`;
  if (!s.ok) return String(s.why || 'not answering').slice(0, 80);
  if (s.inFlight >= h.slots) return `all ${h.slots} slot${h.slots === 1 ? '' : 's'} busy`;
  return remoteSkip(h) || 'free';
}

/**
 * A machine can be busy with something that is not a model call: a machine that also paints and renders for the hub
 * (a worker) should not have a language model loaded onto its card in the middle of a render. Another module registers
 * a guard (media/workers.js does, at start); it answers synchronously from what it last saw, so choosing a machine
 * never waits on it. Returns a reason to skip the machine, or null.
 */
let hostGuard = null;
export function setHostGuard(fn) { hostGuard = typeof fn === 'function' ? fn : null; }
function remoteSkip(h) { try { return hostGuard ? hostGuard({ name: h.name, host: h.host, url: h.url }) : null; } catch (e) { return null; } }

function localSkip() {
  if (ollamaPaused()) return 'the studio holds this PC\'s graphics card';
  const q = getSchedulerStatus?.() || {}; if ((q.queued || 0) >= LOCAL_QUEUE_SKIP) return `this PC's model queue is ${q.queued} deep`;
  return null;
}

/** Order the machines that could take this call right now, best first. */
async function candidates(requested) {
  const out = [];
  for (const h of HOSTS) {
    const s = await check(h);
    if (!h.local && (!s.ok || now() < s.restingUntil)) continue;
    const model = modelOn(h, s, requested); if (!model) continue;
    out.push({ h, s, model, full: !h.local && s.inFlight >= h.slots, skip: h.local ? localSkip() : remoteSkip(h) });
  }
  // Order by when each machine would likely FINISH this call, not by which is free right now: a full fast machine is
  // usually sooner than a free slow one (measured 2026-11-12: fraymus-home 5 s a call, this PC 56 s, a CPU-only VPS 262 s;
  // calls that arrived while fraymus-home's two slots were busy went to the slow ones and stayed there). The list order
  // still decides between machines within half again of the best estimate. A busy (skipped) machine comes last.
  out.forEach((c, i) => { c.order = i; c.eta = expectedSeconds(c.h, c.s); });
  const best = Math.min(...out.filter(c => !c.skip).map(c => c.eta), Infinity);
  const near = c => !c.skip && c.eta <= best * 1.5;
  return [...out.filter(near), ...out.filter(c => !near(c) && !c.skip).sort((a, b) => a.eta - b.eta), ...out.filter(c => c.skip)];
}

/** Seconds this machine would likely take to finish one more call: its measured call time, times the work queued ahead. */
function expectedSeconds(h, s) {
  const index = HOSTS.indexOf(h);
  const prior = h.local ? 20 : 8 * h.slow * (1 + 0.25 * Math.max(0, index));          // before three calls have been timed
  const per = s.calls >= 3 ? s.totalMs / s.calls / 1000 : prior;
  if (h.local) { const q = getSchedulerStatus?.() || {}; return per * (1 + ((q.queued || 0) + (q.running || 0)) / Math.max(1, q.maxConcurrent || 2)); }
  const ahead = Math.max(0, s.inFlight + (waiting.get(h.name)?.length || 0) - h.slots + 1);
  return per * (1 + ahead / h.slots);
}

// ── will this machine finish this call in time? ──────────────────────────────────────────────────────
//
// A long background call (the goal engine's: every measured problem, the projects and the queue, up to 2,048 tokens of
// reply) once went to this PC's fraynix-dna:8b while fraymus-home was busy, ran its 180 s and failed — three minutes of
// the card for nothing (card ledger, 2026-11-14). The pool now learns each machine's reading and writing speed per
// model from Ollama's own reply statistics, estimates each call before choosing, and does not send a call where it
// would overrun its limit. Background work that no machine can do in time fails at once ("too slow right now"), which
// costs no card time; interactive and agent calls keep trying, as before.
const speeds = new Map();      // `${host}|${model}` → { pps: prompt tokens/s, gps: generated tokens/s, n }
const replyTokens = new Map(); // label → typical generated tokens (EMA), so a short-answer caller is not judged by its cap
export const CHARS_PER_TOKEN = 3.6;
const SPEED_EMA = 0.3, TOO_SLOW_SHARE = 0.85, HOPELESS_SHARE = 2;
/** Learn from one finished reply (Ollama's prompt_eval_* and eval_* fields; durations in ns). */
export function learnSpeed(host, model, label, data) {
  const pc = Number(data?.prompt_eval_count) || 0, pd = Number(data?.prompt_eval_duration) || 0, ec = Number(data?.eval_count) || 0, ed = Number(data?.eval_duration) || 0;
  const k = `${host}|${model}`, old = speeds.get(k) || { pps: null, gps: null, n: 0 };
  const mix = (a, b) => (a == null ? b : a * (1 - SPEED_EMA) + b * SPEED_EMA);
  const next = { ...old, n: old.n + 1 };
  if (pc >= 32 && pd > 0) next.pps = mix(old.pps, pc / (pd / 1e9));     // a few cached tokens say nothing about reading speed
  if (ec >= 8 && ed > 0) next.gps = mix(old.gps, ec / (ed / 1e9));
  speeds.set(k, next);
  if (ec > 0 && label) replyTokens.set(label, mix(replyTokens.get(label) ?? null, ec));
}
/** Seconds a call would take on a machine, or null when that machine's speed for that model is not known yet. Pure on its inputs. */
export function estimateCall(speed, { promptChars = 0, maxTokens = 2048, typicalReply = null } = {}) {
  if (!speed?.gps) return null;
  const read = speed.pps ? (promptChars / CHARS_PER_TOKEN) / speed.pps : 0;
  const write = Math.min(maxTokens, typicalReply ?? maxTokens * 0.5) / speed.gps;
  return +(read + write).toFixed(1);
}
/** A machine is too slow for a call when its estimate eats more than TOO_SLOW_SHARE of the call's limit. */
export const tooSlow = (estSeconds, timeoutMs) => estSeconds != null && estSeconds > (timeoutMs / 1000) * TOO_SLOW_SHARE;
/** Interactive questions and agent runs keep trying a slow machine; everything else can wait for a better moment. */
export const deferrable = priority => !['interactive', 'agent_run'].includes(String(priority));
export function poolSpeeds() { return [...speeds.entries()].map(([k, v]) => ({ machine: k.split('|')[0], model: k.split('|')[1], readTokensPerSecond: v.pps && +v.pps.toFixed(1), writeTokensPerSecond: v.gps && +v.gps.toFixed(1), replies: v.n })); }

// ── the first call to a model that is not loaded yet ─────────────────────────────────────────────────
//
// gauntlet r5 app bench (2026-12-07): qwen3:32b and qwen3:30b-a3b never answered. The first call to a model that is not
// resident has to wait for Ollama to read 18–20 GB of weights (and, on a shared card, for room), which ran past the
// coding agent's fixed 240 s; the pool then rested "home" for a minute, so the next specs failed in 0 s. Now:
//   - a call to a model this machine has not answered with recently (within its keep-alive window) is a COLD call: it
//     gets MODEL_POOL_LOAD_ALLOWANCE_MS (default 15 min) on top of its normal limit; later calls use the normal limit;
//   - while a cold call runs past its normal limit the machine is watched (GET /api/tags every MODEL_POOL_LOAD_PROBE_MS,
//     default 30 s): a machine that stops answering twice in a row is dead and the call is cut short;
//   - a call that times out on a machine that still answers /api/tags while its model is not in /api/ps is "loading",
//     not dead: the machine is not rested or marked down, and the next call to it gets the load allowance again.
// Model swap (operator opt-in, CHANDRA_ALLOW_MODEL_SWAP=1, default off): a caller such as the app builder may ask the
// pool (requestModelSwap) to unload the OTHER models on a remote machine before a cold call loads its model there. Every
// swap is recorded in modelPoolStatus().swaps and logged. Without the setting a request is refused and nothing is unloaded.
const DEFAULT_LOAD_ALLOWANCE_MS = 15 * 60_000;
/** Extra time a cold call gets for loading its model (env MODEL_POOL_LOAD_ALLOWANCE_MS, 0–60 min). */
export function loadAllowanceMs(env = process.env) {
  const raw = env.MODEL_POOL_LOAD_ALLOWANCE_MS, v = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(v) && v >= 0 ? Math.min(v, 3_600_000) : DEFAULT_LOAD_ALLOWANCE_MS;
}
const loadProbeMs = (env = process.env) => { const v = Number(env.MODEL_POOL_LOAD_PROBE_MS); return Number.isFinite(v) && v >= 50 ? v : 30_000; };
const warm = new Map();   // `${host}|${model}` → when that machine last answered with that model
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000 };
const keepMs = h => { const m = /^(\d+)([smh])$/.exec(h.keep || ''); return m ? Number(m[1]) * UNIT_MS[m[2]] : 5 * 60_000; };
/** Has this machine answered with this model within its keep-alive window (so the model is still loaded there)? */
export function isWarm(h, model) { const at = warm.get(`${h.name}|${model}`); return at != null && now() - at < keepMs(h); }
/** 'dead' (no answer on /api/tags), 'loaded' (the model is in /api/ps) or 'loading' (answers, model not resident yet). Pure. */
export function classifyLoad({ alive, loaded, model }) {
  if (!alive) return 'dead';
  return Array.isArray(loaded) && loaded.some(m => m.name === model) ? 'loaded' : 'loading';
}
async function hostAlive(h) {
  try { const r = await fetch(`${h.url}/api/tags`, { signal: AbortSignal.timeout(4000) }); await r.body?.cancel().catch(() => {}); return r.ok; }
  catch { return false; }
}
/** The models Ollama has resident on a machine ([{name, sizeVram}]), or null when /api/ps does not answer. */
async function loadedOn(h) {
  try {
    const r = await fetch(`${h.url}/api/ps`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) { await r.body?.cancel().catch(() => {}); return null; }
    const j = await r.json();
    return (Array.isArray(j?.models) ? j.models : []).map(m => ({ name: m.name || m.model, sizeVram: Number(m.size_vram) || 0 }));
  } catch { return null; }
}
/** What a machine is doing with a model right now: { state: 'dead'|'loaded'|'loading', alive, loaded }. */
export async function hostLoadState(h, model) {
  const alive = await hostAlive(h);
  const loaded = alive ? await loadedOn(h) : null;
  return { state: classifyLoad({ alive, loaded, model }), alive, loaded };
}
const isTimeout = e => ['TimeoutError', 'AbortError'].includes(e?.name) || /timed? ?out|aborted/i.test(String(e?.message ?? ''));
/** Watch a cold call once it passes its normal limit; abort it when the machine stops answering twice in a row. */
function watchLoad(h, s, model, normalMs) {
  const controller = new AbortController(), probe = loadProbeMs();
  let timer = null, endTimer = null, misses = 0, stopped = false, loadedAt = null;
  const watch = { signal: controller.signal, dead: false, stop() { stopped = true; clearTimeout(timer); clearTimeout(endTimer); if (s.loading?.model === model) s.loading = null; } };
  const tick = async () => {
    if (stopped) return;
    const alive = await hostAlive(h);
    const loaded = alive && loadedAt == null ? await loadedOn(h) : null;
    if (stopped) return;
    misses = alive ? 0 : misses + 1;
    // once the model is resident the load is over: from then on the call gets its normal limit, not the whole allowance
    if (loadedAt == null && loaded?.some(m => m.name === model)) {
      loadedAt = now();
      endTimer = setTimeout(() => controller.abort(Object.assign(new Error(`${model} loaded on ${h.name} but gave no reply within the normal limit after loading`), { name: 'TimeoutError' })), normalMs);
    }
    s.loading = { model, since: s.loading?.since ?? now(), state: !alive ? 'not answering' : loadedAt ? 'loaded, answering' : 'loading' };
    if (misses >= 2) { watch.dead = true; controller.abort(Object.assign(new Error(`${h.name} stopped answering while loading ${model}`), { name: 'HostDeadError' })); return; }
    timer = setTimeout(tick, probe);
  };
  timer = setTimeout(tick, Math.max(0, normalMs));
  return watch;
}
export const swapAllowed = (env = process.env) => env.CHANDRA_ALLOW_MODEL_SWAP === '1';
const swapRequests = new Map();   // model → { by, until }
/** Ask the pool to make room for `model` (unload other models on the machine before its cold load). Operator opt-in only. */
export function requestModelSwap(model, { by = 'app-builder', ttlMs = 2 * 3_600_000 } = {}) {
  if (!swapAllowed()) return { allowed: false, reason: 'CHANDRA_ALLOW_MODEL_SWAP is not 1: other models are never unloaded' };
  if (!model || typeof model !== 'string') return { allowed: false, reason: 'a model name is required' };
  swapRequests.set(model, { by: String(by).slice(0, 80), until: now() + Math.max(1000, ttlMs) });
  return { allowed: true, model };
}
export function releaseModelSwap(model) { return swapRequests.delete(model); }
async function maybeSwap(h, model, label) {
  const ask = swapRequests.get(model);
  if (h.local || !swapAllowed() || !ask || ask.until < now()) return null;
  const loaded = await loadedOn(h);
  const others = (loaded || []).map(m => m.name).filter(name => name && name !== model);
  if (!others.length) return null;
  const unloaded = [];
  for (const other of others) {
    try {
      const r = await fetch(`${h.url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: other, keep_alive: 0 }), signal: AbortSignal.timeout(30_000) });
      await r.body?.cancel().catch(() => {});
      if (r.ok) unloaded.push(other);
    } catch { /* reported as asked but not unloaded */ }
  }
  const record = { at: now(), host: h.name, for: model, unloaded, asked: others, by: ask.by, label };
  stats.swaps.push(record); if (stats.swaps.length > 20) stats.swaps.shift();
  console.warn(`[model-pool] model swap on ${h.name} for ${model} (asked by ${ask.by}, CHANDRA_ALLOW_MODEL_SWAP=1): unloaded ${unloaded.join(', ') || 'nothing'}`);
  return record;
}

const note = (reason) => { stats.fallbacks++; const r = String(reason), cut = r.indexOf('('); const k = (cut >= 0 ? r.slice(0, cut) : r).replace(/[0-9a-f]{20,}/g, '…').trim().slice(0, 70); stats.reasons[k] = (stats.reasons[k] || 0) + 1; stats.lastFallback = { at: now(), reason: String(reason).slice(0, 200) }; };

/**
 * Run one model call on the pool.
 * @param attempt  async ({ url, model, think, timeoutMs, local, name }) => result. Throw an error with `.started = true`
 *                 once any of the reply has been received: such a failure is not retried elsewhere.
 */
export async function runOnPool({ model = null, priority = 'goal', label = 'model', timeoutMs = 180_000, promptChars = 0, maxTokens = 2048 } = {}, attempt) {
  stats.calls++;
  const tried = [];
  // machines that would overrun this call's limit: left out for background work, tried last for a person or an agent,
  // and left out for everyone when hopeless (estimate over HOPELESS_SHARE of the limit: a 10,000-token agent prompt
  // on a CPU machine reading 20 tokens/s ran 23 minutes and failed). A machine whose context window is smaller than
  // the prompt is left out too: Ollama would silently drop the start of the prompt.
  // a pinned model: only machines that have it; none of them free → wait for one (bounded), never another machine
  const waitMs = model ? pinnedWaitMs(process.env, timeoutMs) : 0, waitUntil = now() + waitMs;
  let all = await candidates(model);
  if (model && !all.length) all = await waitForHolder(model, waitUntil, waitMs);
  const tooSlowFor = [], hopeless = new Set();
  const promptTokens = promptChars / CHARS_PER_TOKEN;
  const fits = all.filter(c => {
    if (c.h.ctx && promptTokens > c.h.ctx * 0.95) {
      tooSlowFor.push({ name: c.h.name, why: `context ${c.h.ctx} tokens is smaller than the prompt (~${Math.round(promptTokens)})` });
      hopeless.add(c); return false;
    }
    const est = estimateCall(speeds.get(`${c.h.name}|${c.model}`), { promptChars, maxTokens, typicalReply: replyTokens.get(label) ?? null });
    if (!tooSlow(est, Math.round(timeoutMs * c.h.slow))) return true;
    tooSlowFor.push({ name: c.h.name, why: `would need about ${Math.round(est)} s of ${Math.round(timeoutMs * c.h.slow / 1000)} s` });
    if (est > (timeoutMs * c.h.slow / 1000) * HOPELESS_SHARE) hopeless.add(c);
    return false;
  });
  const lastResort = all.filter(c => !fits.includes(c) && !hopeless.has(c));
  if (!fits.length && tooSlowFor.length && (deferrable(priority) || !lastResort.length)) {
    stats.tooSlow = (stats.tooSlow || 0) + 1;
    note(`too slow right now: ${tooSlowFor.map(x => `${x.name} ${x.why}`).join('; ')}`);
    throw Object.assign(new Error(`no machine can finish this in time right now (${tooSlowFor.map(x => `${x.name}: ${x.why}`).join('; ')}); try again when a faster one is free`), { code: 'model_pool_too_slow', tooSlowFor });
  }
  const order = deferrable(priority) ? fits : [...fits, ...lastResort];
  for (const c of order) {
    const { h, s } = c;
    const normal = Math.round(timeoutMs * h.slow), cold = !isWarm(h, c.model), allowance = cold ? loadAllowanceMs() : 0;
    const t = normal + allowance, t0 = now();
    if (cold) stats.coldLoads++;
    let watch = null;
    // the ledger is charged the machine's time on the call itself, not time spent queueing for a slot; a CPU-only
    // machine (slow > 1) is charged CPU, not card, time
    const charged = fn => timedCard({ machine: h.name, card: h.slow > 1 ? 'cpu' : 'gpu', kind: 'model', label, detail: { model: c.model } }, fn);
    try {
      let result;
      if (h.local) result = await withOllama(priority, () => charged(() => attempt({ url: h.url, model: c.model, think: undefined, timeoutMs: t, coldLoad: cold, local: true, name: h.name, ctx: h.ctx || null })), { label });
      else {
        if (s.inFlight >= h.slots) {
          // a pinned call queues for the machine that has its model, for a bounded time; other calls wait as before
          const got = await waitForSlot(h, s, model ? Math.max(0, waitUntil - now()) : null);
          if (!got) { tried.push({ name: h.name, why: `all ${h.slots} slot${h.slots === 1 ? '' : 's'} busy for ${Math.round(waitMs / 1000)} s` }); continue; }
        }
        s.inFlight++;
        try {
          if (cold) { await maybeSwap(h, c.model, label); if (allowance > 0) watch = watchLoad(h, s, c.model, normal); }
          result = await charged(() => attempt({ url: h.url, model: c.model, think: h.think ? undefined : false, timeoutMs: t, coldLoad: cold, ...(watch ? { signal: watch.signal } : {}), local: false, name: h.name, keepAlive: h.keep, ctx: h.ctx }));
        }
        finally { watch?.stop(); s.inFlight--; wake(h.name); }
      }
      warm.set(`${h.name}|${c.model}`, now());
      // a cold call that ran past its normal limit spent that time loading; counting it would make this machine look slow
      if (!cold || now() - t0 <= normal) { s.calls++; s.totalMs += now() - t0; }
      s.lastOkAt = now();
      if (h.local && s.lastFailAt) { s.lastFailAt = 0; ctxCache.clear(); }
      if (tried.length) note(`${tried.map(x => `${x.name}: ${x.why}`).join('; ')} → answered by ${h.name}`);
      return result;
    } catch (e) {
      if (e?.started || e?.code === 'scheduler_dropped') throw e;          // half a reply, or this PC's queue chose to drop it: not ours to redirect
      warm.delete(`${h.name}|${c.model}`);
      // "model not found": the machine is fine, its model list was stale. Forget the model there, read the list again on
      // the next call, and go on: the machine is not rested or counted as failing.
      if (isNotFound(e)) {
        stats.notFoundRefreshes++;
        for (const m of [...s.models]) if (bareName(m) === bareName(c.model)) s.models.delete(m);
        if (!s.modelsAt) s.modelsAt = now();
        s.checkedAt = 0; ctxCache.clear();
        tried.push({ name: h.name, why: `${c.model} is not installed there` });
        continue;
      }
      // 429: the machine answered, it is just occupied. Go to the next machine; no failure is counted and it is not marked
      // down, only left alone for its Retry-After (at most 30 s, 5 s without one) so the next call does not hit it busy again.
      if (!h.local && isBusy429(e)) {
        stats.busyNotDown = (stats.busyNotDown || 0) + 1;
        s.restingUntil = Math.max(s.restingUntil, now() + busyRestMs(e.retryAfter));
        s.why = 'busy (HTTP 429)';
        tried.push({ name: h.name, why: 'busy (HTTP 429)' });
        continue;
      }
      // a timeout on a machine that still answers, with the model not resident there, is a model loading, not a dead
      // machine: it is not rested or marked down, and the next call to it gets the load allowance again
      if (!h.local && !watch?.dead && isTimeout(e)) {
        const load = await hostLoadState(h, c.model);
        if (load.state === 'loading') {
          stats.loadingNotDown++;
          s.why = `${c.model} was still loading after ${Math.round((now() - t0) / 1000)} s (the machine answers; not marked down)`;
          tried.push({ name: h.name, why: s.why });
          continue;
        }
      }
      s.failures++; if (!h.local) { s.restingUntil = now() + REST_MS; s.ok = false; s.why = String(e.message).slice(0, 140); s.checkedAt = now(); }
      else s.lastFailAt = now();
      ctxCache.clear();
      tried.push({ name: h.name, why: String(e.message).slice(0, 90) });
    }
  }
  stats.noHost++;
  const skipped = tooSlowFor.filter(x => !tried.some(t => t.name === x.name)).map(x => `${x.name}: ${x.why} (left out)`);
  throw Object.assign(new Error(`no machine could answer (${[...tried.map(x => `${x.name}: ${x.why}`), ...skipped].join('; ') || 'none has the model'})`), { code: 'model_pool_exhausted', tried });
}

/**
 * The largest context window among the machines that could take a call for `model` right now, so a caller can build its
 * prompt to fit (2026-12-07: with this PC's Ollama down every agent prompt, ~8,600 tokens, met only kvm2's 8,192 window
 * and every run failed "no machine could answer"). Uses candidates() — the same health checks a call makes, no extra
 * requests — and treats this PC as unreachable for a minute after its last call failed (nothing else checks it).
 * Returns { ctx, hosts } where ctx is null when a reachable machine has no fixed window (Ollama then uses the model's
 * own) or nothing is reachable: the caller should not trim against a guess. Cached for a few seconds.
 */
const ctxCache = new Map();
const CTX_CACHE_MS = 5_000;
export async function promptContext({ model = null } = {}) {
  const key = model || '';
  const hit = ctxCache.get(key);
  if (hit && now() - hit.at < CTX_CACHE_MS) return hit.value;
  const all = await candidates(model);
  const usable = all.filter(c => !(c.h.local && c.s.lastFailAt && now() - c.s.lastFailAt < REST_MS));
  const value = !usable.length || usable.some(c => !c.h.ctx) ? { ctx: null, hosts: usable.map(c => c.h.name) }
    : { ctx: Math.max(...usable.map(c => c.h.ctx)), hosts: usable.map(c => c.h.name) };
  ctxCache.set(key, { at: now(), value });
  return value;
}

const waiting = new Map();
/** Resolves true when a slot frees, or false after `limitMs` (null: no limit, as unpinned calls have always waited). */
function waitForSlot(h, s, limitMs = null) {
  return new Promise(res => {
    const list = waiting.get(h.name) || []; waiting.set(h.name, list);
    let timer = null;
    const entry = () => { clearTimeout(timer); res(true); };
    list.push(entry);
    if (limitMs != null) timer = setTimeout(() => { const i = list.indexOf(entry); if (i >= 0) list.splice(i, 1); res(false); }, limitMs);
  });
}
function wake(name) { const list = waiting.get(name); if (list?.length) list.shift()(); }

/** A pinned call with no machine free that has its model: wait (bounded) for one, or say clearly that none has it. */
async function waitForHolder(model, waitUntil, waitMs) {
  for (;;) {
    let holders = holdersOf(model);
    if (!holders.length) {
      // perhaps it was just pulled somewhere: read every list once before saying no
      for (const h of HOSTS) { const s = state.get(h.name); if (now() - s.checkedAt > 2000) { s.checkedAt = 0; await check(h); } }
      const again = await candidates(model); if (again.length) return again;
      holders = holdersOf(model);
    }
    if (!holders.length) {
      stats.notInstalled++;
      throw Object.assign(new Error(`no machine has ${model} installed (${inventory()})`), { code: 'model_not_available', model });
    }
    if (now() >= waitUntil) {
      stats.noHost++;
      note(`pinned ${model}: no machine with it was free within ${Math.round(waitMs / 1000)} s`);
      throw Object.assign(new Error(`no machine could answer: ${model} is only on ${holders.map(h => `${h.name} (${holderState(h)})`).join(', ')}, and none was free within ${Math.round(waitMs / 1000)} s`), { code: 'model_pool_exhausted', model, holders: holders.map(h => h.name) });
    }
    stats.pinnedWaits++;
    await new Promise(r => setTimeout(r, Math.max(10, Math.min(1000, waitUntil - now()))));
    const all = await candidates(model);
    if (all.length) return all;
  }
}

export function modelPoolStatus() {
  return { hosts: HOSTS.map(h => { const s = state.get(h.name), busy = h.local ? localSkip() : remoteSkip(h); return { name: h.name, local: h.local, address: h.local ? 'this PC' : h.host, api: h.api || 'ollama', defaultModel: h.local ? defaultModel() : h.model, slots: h.local ? 'scheduler' : h.slots, slow: h.slow, keepAlive: h.local ? null : h.keep, ctx: h.ctx ?? null,
    healthy: h.local ? !busy : s.ok && now() >= s.restingUntil && !busy, why: now() < s.restingUntil && !h.local ? `resting after: ${s.why}` : busy || s.why, inFlight: s.inFlight, calls: s.calls, failures: s.failures,
    meanSeconds: s.calls ? +(s.totalMs / s.calls / 1000).toFixed(1) : null, lastOkAt: s.lastOkAt, checkedAt: s.checkedAt || null }; }),
    refused: parsed.refused, speeds: poolSpeeds(), ...stats };
}

/** Ask every remote machine now (instead of waiting for its next call), and report. */
export async function checkAllHosts() {
  for (const h of HOSTS) {
    const s = state.get(h.name); s.checkedAt = 0; await check(h);
    if (h.local) continue;
    if (s.ok) s.restingUntil = 0;            // someone fixed it and asked: it is back at once, not after its rest
  }
  return modelPoolStatus();
}

// ── the two shapes of call the app makes ─────────────────────────────────────────────────────────────

// Node's fetch stops waiting for response headers after 300 s (undici headersTimeout), whatever the AbortSignal says.
// A CPU-only machine can take longer than that just to read a long agent prompt before its first byte, so the call failed
// with "fetch failed" at ~330 s while the pool still allowed it 480 s (measured 2026-11-12, llama3.2:3b on srv1). Remote
// calls go through node:http, which has no header deadline; the caller's AbortSignal is the only limit. Returns a
// standard Response so the stream readers do not change.
const limitSignal = (ms, extra) => (extra ? AbortSignal.any([AbortSignal.timeout(ms), extra]) : AbortSignal.timeout(ms));
function poolFetch(url, { method = 'GET', headers = {}, body, signal, viaHttp = true } = {}) {
  if (!viaHttp) return fetch(url, { method, headers, body, signal });   // this PC: answers fast, keeps fetch
  return httpFetch(url, { method, headers, body, signal });
}

/** A whole reply at once (what chatOllama does). Returns the reply text. */
export async function poolChat(messages, { model = null, priority = 'goal', label = 'chat', timeoutMs = 180_000, temperature = 0.7, maxTokens = 2048, format = null } = {}) {
  const promptChars = (messages || []).reduce((n, m) => n + String(m?.content || '').length, 0);
  return runOnPool({ model, priority, label, timeoutMs, promptChars, maxTokens }, async ({ url, model: m, think, timeoutMs: t, keepAlive, local, name, ctx, signal: watched }) => {
    const res = await poolFetch(`${url}/api/chat`, { viaHttp: !local, method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: limitSignal(t, watched),
      body: JSON.stringify({ model: m, messages, stream: false, options: { temperature, num_predict: maxTokens, ...(ctx ? { num_ctx: ctx } : {}) }, ...(format ? { format } : {}), ...(think === false ? { think: false } : {}), ...(keepAlive ? { keep_alive: keepAlive } : {}) }) });
    if (!res.ok) throw httpError(res, await res.text());
    const data = await res.json();
    learnSpeed(name, m, label, data);
    return data.message?.content || '';
  });
}

/**
 * A streamed reply (what agent runs do). `onResponse(res, host)` reads the stream; anything it throws is a failure
 * after the reply started and is not retried elsewhere.
 */
export async function poolStream(body, { model = null, priority = 'agent_run', label = 'stream', timeoutMs = 120_000 } = {}, onResponse) {
  // An agent prompt is mostly tool schemas; without this the estimate saw an empty prompt and sent 10,000 tokens to a CPU machine.
  const promptChars = (body?.messages || []).reduce((n, m) => n + String(m?.content || '').length, 0) + (body?.tools ? JSON.stringify(body.tools).length : 0);
  const maxTokens = Number(body?.options?.num_predict) > 0 ? Number(body.options.num_predict) : 2048;
  return runOnPool({ model, priority, label, timeoutMs, promptChars, maxTokens }, async ({ url, model: m, think, timeoutMs: t, keepAlive, name, local, ctx, signal: watched }) => {
    const res = await poolFetch(`${url}/api/chat`, { viaHttp: !local, method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: limitSignal(t, watched),
      body: JSON.stringify({ ...body, ...(body?.tools ? { tools: ollamaSafeTools(body.tools) } : {}), model: m, ...(ctx ? { options: { ...(body.options || {}), num_ctx: body.options?.num_ctx || ctx } } : {}), ...(think === false ? { think: false } : {}), ...(keepAlive ? { keep_alive: keepAlive } : {}) }) });
    if (!res.ok) throw httpError(res, await res.text().catch(() => ''));
    try { return await onResponse(res, name, m); } catch (e) { throw Object.assign(e, { started: true }); }
  });
}

/** Every model the pool can reach, with the machines that hold it: `[{ model, hosts: [name…], default: [name…] }]`. */
export async function poolModels() {
  const byModel = new Map();
  const add = (model, host, isDefault) => {
    if (!model) return;
    const e = byModel.get(model) || { model, hosts: [], default: [] };
    if (!e.hosts.includes(host)) e.hosts.push(host);
    if (isDefault && !e.default.includes(host)) e.default.push(host);
    byModel.set(model, e);
  };
  for (const h of HOSTS) {
    if (h.local) {
      try {
        const r = await fetch(`${h.url}/api/tags`, { signal: AbortSignal.timeout(4000) });
        if (r.ok) for (const m of (await r.json()).models || []) add(m.name, h.name, m.name === defaultModel());
      } catch (e) { console.error('[model-pool] local tags:', e.message); }
      continue;
    }
    const s = await check(h);
    if (!s.ok) continue;
    for (const m of s.models || []) add(m, h.name, m === h.model);
  }
  return [...byModel.values()].sort((a, b) => b.default.length - a.default.length || a.model.localeCompare(b.model));
}

export function installModelPoolRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  app.get('/api/intelligence/model-pool', route((_req, res) => res.json(modelPoolStatus())));
  app.post('/api/intelligence/model-pool/check', route(async (_req, res) => res.json(await checkAllHosts())));
  app.get('/api/intelligence/model-pool/calls', route((req, res) => res.json(modelCalls({ hours: req.query.hours, recent: req.query.recent }))));
  // admin scope (server/mcp/auth.js ADMIN_API_ROUTES): local tools share this pool's queue instead of competing with it
  app.post(`${RELAY_PATH}/:priority/:label/:timeoutMs/api/chat`, route(createRelayHandler({ runOnPool, learnSpeed })));
}
