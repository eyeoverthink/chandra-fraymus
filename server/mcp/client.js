import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DATA_DIR } from '../config.js';

const subst = s => String(s ?? '').replace(/\$\{ENV:([A-Z0-9_]+)\}/g, (_m, k) => process.env[k] || '');
const withTimeout = (p, ms, what) =>
  Promise.race([p, new Promise((_r, rej) => {
    const t = setTimeout(() => rej(new Error(`${what} timed out after ${ms}ms`)), ms);
    t.unref?.();
  })]);

const MAX_INLINE = 200_000;
const clip = (s, n = MAX_INLINE) => (s.length > n ? s.slice(0, n) + '...[truncated]' : s);

const state = [];
const defs = new Map();
const stdioClients = new Map(); // serverName -> StdioMcpConnection
const importedFile = () => join(DATA_DIR, 'mcp-servers.json');
const registeredTools = [];

// The fleet run loop's registry is filled by addFleetTools; MCP tools are connected after the registry is built
// (server/runtime.js snapshots getImportedTools() before app.js calls initMcp), so until 2026-12-07 no MCP tool ever
// reached an agent (round-3 audit: 0 of 4 CRM tools). wireMcpToFleet() keeps the fleet in step with every connect,
// import and removal. Each tool keeps its approval label: `safeTools` run freely, everything else asks a person, and
// fleet/tool-select.js asks for write / money / destructive verbs whatever the label says.
let fleetSink = null;
export function wireMcpToFleet({ addFleetTools, removeFleetTools } = {}) {
  fleetSink = typeof addFleetTools === 'function' ? { add: addFleetTools, remove: typeof removeFleetTools === 'function' ? removeFleetTools : null } : null;
  if (fleetSink && registeredTools.length) fleetSink.add([...registeredTools]);
  return !!fleetSink;
}
function toFleet(added = [], removed = []) {
  if (!fleetSink) return;
  try { if (removed.length && fleetSink.remove) fleetSink.remove(removed); if (added.length) fleetSink.add(added); }
  catch (e) { console.error('[mcp] fleet registry update failed:', e.message); }
}

export const mcpStatus = () => [...state];
export const mcpServers = () => state.map(s => {
  const d = defs.get(s.name);
  return { ...s, transport: d?.url ? 'http' : 'stdio', target: d?.url || d?.command, imported: !!d?.imported };
});

function formatMcpCallResult(result) {
  if (result?.isError) {
    const msg = (result.content || []).map(c => c.text || '').join('\n') || 'tool error';
    throw new Error(msg.slice(0, 1000));
  }
  const parts = (result?.content || []).map(c => (c.type === 'text' ? c.text : JSON.stringify(c).slice(0, 500)));
  return clip(parts.join('\n'));
}

async function connectHttp(def) {
  const headers = {};
  for (const [k, v] of Object.entries(def.headers || {})) headers[k] = subst(v);
  const url = subst(def.url);

  const initRes = await withTimeout(fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'chandra-fraymus', version: '1.0.0' }, capabilities: {} } }),
    signal: AbortSignal.timeout(15_000),
  }), 15_000, 'connect');

  if (!initRes.ok) throw new Error(`HTTP ${initRes.status}`);

  const listRes = await withTimeout(fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    signal: AbortSignal.timeout(15_000),
  }), 15_000, 'list tools');

  const listData = await listRes.json();
  const listed = listData.result?.tools || [];

  return listed.map(t => ({
    ...mcpToolLabels(def, t),
    _mcpServer: def.name,
    _mcpTool: t.name,
    _mcpUrl: url,
    _mcpHeaders: headers,
    execute: async ({ args }) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: t.name, arguments: args || {} } }),
        signal: AbortSignal.timeout(600_000),
      });
      const data = await res.json();
      if (data.error) throw new Error(String(data.error.message || 'MCP error').slice(0, 1000));
      return formatMcpCallResult(data.result);
    },
  }));
}

/**
 * The fleet labels of one MCP tool: name, group, description, parameters, approval label and trust.
 * The server's own annotations (MCP tool spec: readOnlyHint, destructiveHint, openWorldHint; or a "destructive" label)
 * are kept on the tool and honoured by fleet/tool-select.js. An admin's `safeTools` entry can only lower approval for a
 * tool the server itself declares read-only (readOnlyHint: true and not destructive): round-4 audit 2026-12-07 (N6), an
 * admin marked a whole CRM safe and archive_customer, adjust_balance, deactivate_user, bulk_reassign and close_ticket ran
 * with no person although the server said destructiveHint: true. Results count as untrusted (they taint the run) unless
 * the config says `trusted`; even then an open-world tool (openWorldHint not false: calendar invites, inboxes) still taints.
 */
export function mcpToolLabels(def, t) {
  const raw = t && typeof t.annotations === 'object' && t.annotations ? t.annotations : {};
  const ann = {};
  for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) if (typeof raw[k] === 'boolean') ann[k] = raw[k];
  const labels = [...(Array.isArray(t?.labels) ? t.labels : []), ...(Array.isArray(t?.tags) ? t.tags : []), ...(Array.isArray(raw.labels) ? raw.labels : [])].map(String);
  const destructive = ann.destructiveHint === true || raw.destructive === true || t?.destructive === true
    || labels.some(l => /^(?:destructive|irreversible|dangerous)$/i.test(l.trim()));
  const declaredReadOnly = ann.readOnlyHint === true && !destructive;
  const adminSafe = new Set(def.safeTools || []).has(t.name);
  return {
    name: `${def.name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64),
    group: `mcp:${def.name}`,
    description: `[${def.name}] ${t.description || t.name}`.slice(0, 1000),
    risk: adminSafe && declaredReadOnly ? 'safe' : 'approval',
    // the allowlist (fleet/tool-select.js): an imported tool is free only when the admin lists it in `safeTools` AND its
    // own server declares it read-only; `risk: 'safe'` alone no longer frees anything
    ...(adminSafe && declaredReadOnly ? { readOnly: true } : {}),
    ...(destructive ? { destructive: true } : {}),
    mcpAnnotations: ann,
    ...(labels.length ? { labels } : {}),
    // an admin listed it as safe but the server did not declare it read-only: still asks (shown in the tool list)
    ...(adminSafe && !declaredReadOnly ? { safeIgnored: destructive ? 'server declares it destructive' : 'server does not declare it read-only' } : {}),
    untrusted: def.trusted !== true || ann.openWorldHint !== false,
    parameters: t.inputSchema || { type: 'object', properties: {} },
  };
}

// Variables a child process needs to start and find its runtime. Nothing else from the server's environment
// (provider API keys, MCP_ADMIN_TOKEN, CHANDRA_API_TOKEN, ...) reaches a stdio MCP server unless its config names
// it in `env` (use "${ENV:NAME}" to forward a parent value deliberately).
export const STDIO_BASE_ENV = Object.freeze(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'HOME',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'NODE_OPTIONS']);

export function buildStdioChildEnv(defEnv = {}, parentEnv = process.env) {
  const lookup = name => {
    if (parentEnv[name] !== undefined) return parentEnv[name];
    if (process.platform !== 'win32') return undefined;
    const key = Object.keys(parentEnv).find(k => k.toUpperCase() === name); // Windows names are case-insensitive
    return key === undefined ? undefined : parentEnv[key];
  };
  const env = {};
  for (const name of STDIO_BASE_ENV) {
    const value = lookup(name);
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  for (const [k, v] of Object.entries(defEnv || {})) env[k] = subst(v);
  return env;
}

/**
 * Hardened newline-delimited JSON-RPC 2.0 Stdio MCP client (shell: false, clean shutdown, ref/unref while busy).
 */
export class StdioMcpConnection {
  constructor(def) {
    this.def = def;
    this.child = null;
    this.buf = '';
    this.stderrTail = '';
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer }
  }

  _setRef(active) {
    if (!this.child) return;
    try {
      if (active) {
        this.child.ref?.();
        this.child.stdout?.ref?.();
      } else {
        this.child.unref?.();
        this.child.stdout?.unref?.();
        this.child.stderr?.unref?.();
        this.child.stdin?.unref?.();
      }
    } catch { /* ignore */ }
  }

  start() {
    const command = subst(this.def.command);
    const args = (this.def.args || []).map(a => subst(a));
    const child = spawn(command, args, {
      cwd: this.def.cwd ? subst(this.def.cwd) : undefined,
      env: buildStdioChildEnv(this.def.env),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      this.buf += chunk.toString('utf8');
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (this.pending.size === 0) this._setRef(false);
          if (msg.error) p.reject(new Error(String(msg.error.message || `MCP error ${msg.error.code}`)));
          else p.resolve(msg.result);
        }
      }
    });
    child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4096);
    });
    child.on('close', code => {
      const detail = (this.stderrTail || `stdio MCP process exited (${code})`).trim().slice(-500);
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(detail));
      }
      this.pending.clear();
      this.child = null;
    });
    child.on('error', err => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`stdio MCP spawn error: ${err.message}`));
      }
      this.pending.clear();
      this.child = null;
    });
    this._setRef(false);
  }

  request(method, params = {}, timeoutMs = 15_000) {
    if (!this.child || this.child.exitCode !== null) {
      return Promise.reject(new Error(`stdio MCP server "${this.def.name}" is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          if (this.pending.size === 0) this._setRef(false);
          rejectReq(new Error(`${this.def.name} ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      this._setRef(true);
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (this.pending.size === 0) this._setRef(false);
        rejectReq(err);
      }
    });
  }

  notify(method, params = {}) {
    if (!this.child || this.child.exitCode !== null) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`, 'utf8');
    } catch { /* ignore */ }
  }

  close() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`stdio MCP server "${this.def.name}" disconnected`));
    }
    this.pending.clear();
    if (this.child && this.child.exitCode === null) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      try { this.child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    this.child = null;
  }
}

async function connectStdio(def) {
  const prev = stdioClients.get(def.name);
  if (prev) {
    prev.close();
    stdioClients.delete(def.name);
  }
  const conn = new StdioMcpConnection(def);
  conn.start();
  try {
    await conn.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'chandra-fraymus', version: '1.0.0' },
      capabilities: {},
    }, 15_000);
    conn.notify('notifications/initialized', {});
    const listResult = await conn.request('tools/list', {}, 15_000);
    const listed = listResult?.tools || [];
    stdioClients.set(def.name, conn);

    return listed.map(t => ({
      ...mcpToolLabels(def, t),
      _mcpServer: def.name,
      _mcpTool: t.name,
      _mcpTransport: 'stdio',
      execute: async ({ args }) => {
        const result = await conn.request('tools/call', { name: t.name, arguments: args || {} }, 600_000);
        return formatMcpCallResult(result);
      },
    }));
  } catch (err) {
    conn.close();
    throw err;
  }
}

export function shutdownMcpClients() {
  for (const conn of stdioClients.values()) conn.close();
  stdioClients.clear();
}

process.on('exit', shutdownMcpClients);

/**
 * Helper to build a ready-to-import stdio MCP config pointing at eyeoverthink/fraymus-unified-os.
 */
export function buildFraymusOsMcpConfig({
  fraymusOsDir,
  workspaceDir = '',
  keyDir = '',
  name = 'fraymus-os',
} = {}) {
  if (!fraymusOsDir) throw new Error('fraymusOsDir is required');
  const hubPath = join(resolve(fraymusOsDir), 'gateway', 'mcp-hub.mjs');
  const env = {};
  if (workspaceDir) env.FRAYMUS_WORKSPACE_DIR = resolve(workspaceDir);
  if (keyDir) env.FRAYMUS_KEY_DIR = resolve(keyDir);
  return {
    name,
    description: 'FRAYMUS OS zero-dependency media, WASM DSP, ASCII 9-square video, 3D Block-Proxy previz & REA forensics hub',
    command: process.execPath,
    args: [hubPath],
    env,
    safeTools: [
      'band_meet_members',
      'tape_list_devices',
      'ascii_list_library',
      'ascii_verify_chain',
      'ascii_plan_multicam',
      'ascii_compile_sfx_cues',
      'rea_inspect_artifact',
      'rea_audit_exposure',
      'proof_verify_ledger',
      'mender_list_scenes',
      'mender_inspect_scene',
      'block_proxy_lint_scene',
      'block_proxy_compile_prompt',
      'filmmaking_camera_vault',
      'filmmaking_style_block',
      'filmmaking_asset_sheet',
      'filmmaking_seedance_compile',
      'scene_list_all',
      'scene_load_editable',
      'wasm_transmute_verify',
      'mender_world_oracle',
      'nomad_offline_search',
      'epistemic_ground_claim',
      'proof_export_sva_er1',
    ],
  };
}

function readFile(path) {
  if (!existsSync(path)) return [];
  try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); } catch { return []; }
}

const NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

async function startServer(def) {
  const missing = (def.requires || []).filter(k => !process.env[k]);
  const set = s => { const i = state.findIndex(x => x.name === def.name); if (i >= 0) state[i] = s; else state.push(s); };
  defs.set(def.name, def);

  if (def.disabled || missing.length) {
    return set({ name: def.name, status: 'skipped', tools: 0, detail: def.disabled ? 'disabled' : `set ${missing.join(', ')}` });
  }

  if (!def.url && !def.command) {
    return set({ name: def.name, status: 'skipped', tools: 0, detail: 'needs url (HTTP) or command (stdio)' });
  }

  try {
    const tools = def.url ? await connectHttp(def) : await connectStdio(def);
    registeredTools.push(...tools);
    toFleet(tools);
    set({ name: def.name, status: 'connected', tools: tools.length });
  } catch (e) {
    set({ name: def.name, status: 'error', tools: 0, detail: String(e?.message || e).slice(0, 300) });
  }
}

export async function initMcp(configPath) {
  shutdownMcpClients();
  state.length = 0;
  toFleet([], registeredTools.map(t => t.name));
  registeredTools.length = 0;
  const path = configPath || process.env.MCP_SERVERS_FILE || join(DATA_DIR, '..', 'config', 'mcp-servers.json');
  // the imported-servers file is read below; passed as the config too (app.js did until 2026-12-07) every server in it
  // started twice and listed every tool twice
  const sameFile = resolve(path) === resolve(importedFile());
  const base = sameFile ? [] : readFile(path);
  const names = new Set(base.map(d => d.name));
  const imported = readFile(importedFile()).filter(d => d?.name && !names.has(d.name)).map(d => ({ ...d, imported: true }));
  const seen = new Set();
  const all = [...base, ...imported].filter(d => d?.name && !seen.has(d.name) && seen.add(d.name));
  await Promise.all(all.map(startServer));
  return state;
}

/**
 * Call one tool on a mounted MCP server and return the raw result (content items with image/audio data intact).
 * The fleet wrappers format results to text and cut binary items; media providers need the bytes.
 */
export async function callServerTool(server, tool, args = {}, { timeoutMs = 600_000 } = {}) {
  const t = registeredTools.find(x => x._mcpServer === server && x._mcpTool === tool);
  if (!t) throw Object.assign(new Error(`MCP tool ${String(tool).slice(0, 60)} is not mounted on ${String(server).slice(0, 40)}`), { code: 'mcp_unknown_tool' });
  if (t._mcpUrl) {
    const res = await fetch(t._mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(t._mcpHeaders || {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: tool, arguments: args || {} } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json();
    if (data.error) throw new Error(String(data.error.message || 'MCP error').slice(0, 1000));
    return data.result;
  }
  const conn = stdioClients.get(server);
  if (!conn) throw Object.assign(new Error(`MCP server ${String(server).slice(0, 40)} is not connected`), { code: 'mcp_unknown_tool' });
  return conn.request('tools/call', { name: tool, arguments: args || {} }, timeoutMs);
}

/** The tool names a mounted server lists. */
export function mcpToolNames(server) { return registeredTools.filter(x => x._mcpServer === server).map(x => x._mcpTool); }

export function getImportedTools() {
  return [...registeredTools];
}

function persist() {
  const keep = [...defs.values()].filter(d => d.imported).map(({ imported, ...d }) => d);
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(importedFile(), JSON.stringify(keep, null, 2), { mode: 0o600 });
}

export function parseImport(input) {
  const out = [];
  const add = (name, d) => out.push({
    name, description: d.description, url: d.url || d.serverUrl,
    command: d.command, args: Array.isArray(d.args) ? d.args.map(String) : undefined,
    cwd: d.cwd, env: d.env, headers: d.headers,
    safeTools: Array.isArray(d.safeTools) ? d.safeTools.map(String) : undefined,
    ...(d.trusted === true ? { trusted: true } : {}),
  });
  if (input?.mcpServers && typeof input.mcpServers === 'object') {
    for (const [n, d] of Object.entries(input.mcpServers)) add(n, d || {});
  } else if (input?.name) {
    add(String(input.name), input);
  } else {
    throw new Error('provide {name,url|command,...} or {mcpServers:{...}}');
  }
  return out;
}

export async function importServers(input) {
  const list = parseImport(input);
  const results = [];
  for (const d of list) {
    if (!NAME_RE.test(d.name)) throw new Error(`Invalid server name "${d.name}"`);
    if (!d.url && !d.command) throw new Error(`${d.name}: needs url (HTTP) or command (stdio)`);
    if (defs.has(d.name) && !defs.get(d.name).imported) throw new Error(`${d.name}: name used by built-in config`);
  }
  for (const d of list) {
    await removeServer(d.name, false);
    await startServer({ ...d, imported: true });
    results.push(state.find(s => s.name === d.name));
  }
  persist();
  return results;
}

export async function removeServer(name, save = true) {
  const d = defs.get(name);
  if (d && !d.imported) throw new Error('Built-in config servers must be edited in config file');
  const stdio = stdioClients.get(name);
  if (stdio) {
    stdio.close();
    stdioClients.delete(name);
  }
  const gone = [];
  for (let i = registeredTools.length - 1; i >= 0; i--) {
    if (registeredTools[i]._mcpServer === name || registeredTools[i].name.startsWith(`${name}__`)) gone.push(...registeredTools.splice(i, 1).map(t => t.name));
  }
  toFleet([], gone);
  defs.delete(name);
  const idx = state.findIndex(s => s.name === name);
  if (idx >= 0) state.splice(idx, 1);
  if (save) persist();
  return !!d;
}
