/**
 * The media provider registry. A provider instance is one configured backend (`{ id, type, capabilities, ... }`);
 * its `type` names an adapter (local ComfyUI, worker, MCP, HTTP recipe, Hugging Face) that knows how to run it.
 * Instances come from config/media-providers.json (CHANDRA_MEDIA_PROVIDERS), or, when that file is missing, from what
 * this machine already has: local ComfyUI and the CHANDRA_WORKERS entries. Nothing here is specific to one vendor.
 *
 * What leaves the server is only { id, type, capabilities, ready, why }: never a key, a key's env name, an endpoint
 * or a recipe path.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseWorkers } from '../workers.js';
import { registerSecretSource } from './secrets.js';

export const CAPABILITIES = Object.freeze(['inpaint', 't2v', 'i2v', 'music', 'voice']);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const STATUS_TTL_MS = 15_000;

const adapters = new Map();
let instances = [];
let loaded = false;
const statusCache = new Map(); // id -> { at, value }

registerSecretSource(() => instances.map(i => i.keyEnv).filter(Boolean));

export function registerAdapter(type, adapter) { adapters.set(type, adapter); }
export function getAdapter(type) { return adapters.get(type) || null; }

export function resetRegistry() { instances = []; loaded = false; statusCache.clear(); }

function defaults(env) {
  const out = [];
  if (env.CHANDRA_STUDIO_DIR || env.COMFYUI_URL) out.push({ id: 'local-sdxl', type: 'local', capabilities: ['inpaint'] });
  for (const w of parseWorkers(env.CREATION_WORKERS === 'off' ? '' : env.CHANDRA_WORKERS || '').workers) {
    out.push({ id: `worker-${w.name}`.slice(0, 41), type: 'worker', worker: w.name });
  }
  return out;
}

function validate(entries) {
  const seen = new Set();
  const ok = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    const id = e && typeof e.id === 'string' ? e.id : '';
    const why = !ID_RE.test(id) ? 'bad id'
      : seen.has(id) ? 'duplicate id'
      : !adapters.has(e.type) ? 'unknown type'
      : (e.capabilities && (!Array.isArray(e.capabilities) || e.capabilities.some(c => !CAPABILITIES.includes(c)))) ? 'unknown capability'
      : null;
    if (why) { console.warn(`[media-providers] skipped provider ${ID_RE.test(id) ? id : '(bad id)'}: ${why}`); continue; }
    seen.add(id);
    ok.push({ ...e });
  }
  return ok;
}

export function loadProviders({ path = process.env.CHANDRA_MEDIA_PROVIDERS || 'config/media-providers.json', env = process.env } = {}) {
  let entries;
  if (existsSync(path)) {
    try { entries = JSON.parse(readFileSync(path, 'utf8')); }
    catch (e) { console.warn(`[media-providers] config unreadable (${e.message.slice(0, 80)}); using defaults`); entries = defaults(env); }
  } else entries = defaults(env);
  instances = validate(entries);
  loaded = true;
  statusCache.clear();
  return instances.map(i => ({ ...i }));
}

function ensureLoaded() { if (!loaded) loadProviders(); }

export function getProvider(id) { ensureLoaded(); return instances.find(i => i.id === id) || null; }

function capsOf(i) {
  try { return (adapters.get(i.type)?.capabilities(i) || []).filter(c => CAPABILITIES.includes(c)); } catch { return []; }
}

async function statusOf(i, { fresh = false } = {}) {
  const hit = statusCache.get(i.id);
  if (!fresh && hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.value;
  let value;
  try { value = await adapters.get(i.type).status(i); }
  catch (e) { value = { ready: false, why: 'status check failed' }; }
  value = { ready: !!value?.ready, why: value?.ready ? '' : String(value?.why || 'not ready').slice(0, 200) };
  statusCache.set(i.id, { at: Date.now(), value });
  return value;
}

export async function listProviders(capability, { fresh = false } = {}) {
  ensureLoaded();
  const rows = [];
  for (const i of instances) {
    const s = await statusOf(i, { fresh });   // first: some adapters (worker) learn their capabilities from the status read
    const capabilities = capsOf(i);
    if (capability && !capabilities.includes(capability)) continue;
    rows.push({ id: i.id, type: i.type, capabilities, ready: s.ready, why: s.why });
  }
  return [...rows.filter(r => r.ready), ...rows.filter(r => !r.ready)];
}

export async function pickProvider(capability, preferredId) {
  const list = await listProviders(capability, { fresh: true });   // a job start checks for real; the list view may be 15 s old
  const readyIds = list.filter(p => p.ready).map(p => p.id);
  const fail = msg => Object.assign(new Error(`${msg} (ready: ${readyIds.join(', ') || 'none'})`), { code: 'no_provider', ready: readyIds });
  if (preferredId) {
    const p = list.find(x => x.id === preferredId);
    if (!p) throw fail(`no provider ${String(preferredId).slice(0, 41)} for ${capability}`);
    if (!p.ready) throw fail(`provider ${p.id} is not ready: ${p.why}`);
    return getProvider(p.id);
  }
  if (!readyIds.length) throw fail(`no ready provider for ${capability}`);
  return getProvider(readyIds[0]);
}
