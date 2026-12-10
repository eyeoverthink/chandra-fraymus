/**
 * REA (github.com/morluto/rea, npm rea-agents, MIT) for the whole fleet — 2026-12-06, Vaughn: "add this agent to the
 * bunch in full". REA is a reverse-engineering toolkit with an MCP server over stdio (274 tools at 7.0.0). Chandra's
 * MCP client speaks HTTP only, so this adapter runs REA's own server as a child process, lists its tools once, and
 * registers each as a fleet tool `rea.<name>` every agent can reach (tools.search / tools.load).
 *
 * Two guards, because every agent can call these:
 *  1. ASK FIRST for anything that runs, attaches to, launches or captures a live program, drives a device or a
 *     browser, or sends raw debugger/Rizin commands (those can reach a shell) — `needsAskFirst(name, annotations)`.
 *     REA marks only 9 tools read-only, so its annotations alone cannot decide; the name rule is the decision and
 *     REA's destructiveHint is honoured on top. Reading and inspecting files (decompile, disassemble, xrefs,
 *     strings, PE/ELF/Mach-O/firmware inspection) runs freely.
 *  2. PATHS: every string argument that names a file must sit under REA_ROOTS and must not look like a secret
 *     (.env, keys, tokens, credentials, ssh, Chandra's database) — `pathProblem(args)`. Without this an agent could
 *     point read_bytes at .env.
 * Deep analysis (decompiling) needs a provider such as Ghidra 12.2+ (GHIDRA_INSTALL_DIR); without one those tools
 * answer `provider_unavailable` and the file inspectors still work.
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

const CALL_TIMEOUT_MS = Math.max(10_000, parseInt(process.env.REA_CALL_TIMEOUT_MS, 10) || 600_000);

export function reaBinary(env = process.env) {
  if (env.REA_BIN && existsSync(env.REA_BIN)) return env.REA_BIN;
  const tries = [
    env.APPDATA && join(env.APPDATA, 'npm', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
    '/usr/local/lib/node_modules/rea-agents/scripts/rea.mjs',
    '/usr/lib/node_modules/rea-agents/scripts/rea.mjs',
  ].filter(Boolean);
  return tries.find(p => existsSync(p)) || null;
}

export function reaRoots(env = process.env) {
  if (env.REA_ROOTS) return env.REA_ROOTS.split(/[;,]/).map(s => s.trim()).filter(Boolean).map(p => resolve(p));
  return [
    process.cwd(), 'F:/Claude-Work', 'F:/Fraymus-Skill-Lab', join(homedir(), 'Downloads'),
    'C:/Program Files', 'C:/Program Files (x86)', 'C:/Windows/System32',
  ].map(p => resolve(p));
}

// Runs/attaches/launches/captures/drives something live, or sends raw commands → a person says yes first.
const ASK_FIRST = /(gdb|rizin_debug|execute_rizin|cutter_command|frida|adb|capture|observe_|start_build|act_on_build|build_capture|record_build|close_build|measure_build|check_build|export_build|build_computer|launch|trace_native_ui_action|electron_scenario|browser_scenario|process_scenario|correlate_static_and_runtime|reconcile_javascript_runtime|javascript_runtime|web_screenshot|web_execution|analyze_web_bundle|instrument|attach|spawn|kill|install|uninstall|start_adb|stop_adb|push_adb)/i;
// Round-11 audit (2026-12-08): approval is an allowlist (fleet/tool-select.js), so a REA tool runs without a person only when it
// declares itself read-only. These are the REA tools that read a file inside REA_ROOTS and change nothing: inspect, list,
// search, read, decompile, disassemble, cross-reference, compare, trace, project. Left out, so they ask: everything
// needsAskFirst names (live programs, devices, debuggers, capture), tools that write an annotation, comment, bookmark, name or
// unknown into the session or export / extract a file, and the ones that reach a web page, an Electron app or an outside tool
// (inspect_web_page, inspect_electron_page, list_browser_targets, trace_web_*, inspect_jeb_client, inspect_apktool_client ...).
export const REA_READ_ONLY = new Set(`
inspect_native_load_image inspect_native_data_type inspect_native_instruction resolve_native_call_targets address_name current_address
current_procedure current_document goto_address list_bookmarks list_documents list_names list_procedures list_segments list_strings next_address
prev_address procedure_address procedure_assembly procedure_callees procedure_callers procedure_info read_function_instructions search_bytes
read_bytes address_to_file_offset procedure_references procedure_pseudo_code resolve_containing_procedure search_procedures search_strings xrefs
inspect_native_dispatch_metadata get_objc_classes get_objc_protocols batch_decompile decompile_all get_call_graph analyze_swift_types
find_xrefs_to_name binary_overview analyze_function inspect_native_api trace_feature trace_call_path trace_native_values inspect_macho
inspect_signature inspect_plist list_architectures demangle_swift inspect_with_objdump list_cutter_sessions inspect_devicetree inspect_pe_load_config
inspect_pe_overlay inspect_binary_hardening inspect_native_initializers inspect_elf_notes inspect_dwarf_units inspect_elf_debug_link
inspect_elf_unwind_ranges inspect_pe_unwind_ranges inspect_macho_function_starts inspect_apple_ips inspect_kernel_module inspect_elf_dependencies
inspect_kernel_build_config inspect_byte_entropy inspect_pe_certificates inspect_pe_imports inspect_windows_shortcut inspect_pe_resources
inspect_native_exports inspect_binary_layout inspect_recorded_crash inspect_esp_nvs inspect_firmware_vector_table audit_release_exposure
inspect_labview_artifact inspect_artifact decode_interface_builder inspect_keyed_archive inspect_asset_catalog trace_dylib_resolution
inspect_desktop_application inspect_evm_interface inspect_go_binary inspect_il2cpp_metadata inspect_model_artifact inspect_gpu_code_objects
inspect_rust_binary inspect_python_pyc inspect_deb_package inspect_nuget_nupkg inspect_vsix_package inspect_oci_image_layout inspect_yara_matches
inspect_erlang_beam inspect_v8_code_cache inspect_maven_gradle_metadata inspect_wasm_artifact compare_wasm_interfaces inspect_apk_signature
inspect_sqlite_database inspect_packet_fields inspect_signal_decoders decode_signal_recording inspect_managed_artifact inspect_managed_members
inspect_managed_native_boundaries compare_managed_members verify_managed_native_boundaries project_managed_application_graph inspect_firmware_regions
inspect_uefi_firmware inspect_uefi_nvram inspect_android_jni_bindings inspect_android_package search_android_classes inspect_android_class
inspect_android_method trace_android_references identify_flutter_build inspect_dart_aot decode_android_resources list_jeb_units decompile_jeb_item
inspect_electron_fuses inspect_analysis_settings inspect_analysis_view inspect_ntfs_journal inspect_playwright_trace search_guidance guided_workflows
read_guidance_section trace_application_feature compare_application_versions compare_source_to_bundle compare_javascript_export_shapes
project_android_application_graph project_apple_application_graph project_harmony_application_graph  open_binary compare_artifacts
compare_functions compare_bundles find_changed_behavior build_call_path list_unknowns verify_unknown_resolution get_evidence_bundle
get_navigation_context inspect_address_context match_native_functions
`.split(/\s+/).filter(Boolean));

export function needsAskFirst(name, annotations = {}) {
  return ASK_FIRST.test(String(name)) || (annotations?.destructiveHint === true && !/^(set_|unset_|annotate_|define_|open_|close_binary|reset_investigation|record_unknown|export_evidence)/.test(String(name)));
}

const SECRETY = /(^|[\\/])(\.env(\..*)?|\.ssh|\.gnupg|\.aws|id_(rsa|ed25519|ecdsa)[^\\/]*|[^\\/]*\.(pem|key|p12|pfx|kdbx)|[^\\/]*(token|secret|credential|password)[^\\/]*|chandra\.db[^\\/]*|identity\.key|control\.token)$/i;
const PATHY_KEY = /(path|file|binary|target|bundle|dir|directory|apk|archive|artifact|evidence|image|left|right|input|output|source)/i;
const looksLikePath = s => /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\') || /^\.\.?[\\/]/.test(s);

/** Why these arguments may not be used, or null. Pure apart from resolving real paths. */
export function pathProblem(args, roots = reaRoots()) {
  const found = [];
  const walk = (v, key = '') => {
    if (typeof v === 'string') { if (looksLikePath(v) || (PATHY_KEY.test(key) && /[\\/]/.test(v) && !/^https?:/i.test(v))) found.push(v); }
    else if (Array.isArray(v)) v.forEach(x => walk(x, key));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(args);
  for (const raw of found) {
    let abs = isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);
    try { abs = realpathSync(abs); } catch { /* a path that does not exist yet: judge the name */ }
    if (SECRETY.test(abs)) return `refused: ${raw} looks like a secret (keys, tokens, .env, credentials or Chandra's database are never read by REA tools)`;
    const low = abs.toLowerCase();
    if (!roots.some(r => low === r.toLowerCase() || low.startsWith(r.toLowerCase() + sep) || low.startsWith(r.toLowerCase() + '/')))
      return `refused: ${raw} is outside the folders REA may read (${roots.join(', ')}); set REA_ROOTS to change them`;
  }
  return null;
}

/** A REA MCP server over stdio: newline-delimited JSON-RPC, started lazily, restarted after it dies. */
export function createReaClient({ bin = reaBinary(), spawnImpl = spawn } = {}) {
  let child = null, buf = '', nextId = 0, ready = null;
  const pending = new Map();
  const fail = err => { for (const [, p] of pending) p.reject(err); pending.clear(); };
  function start() {
    if (!bin) throw new Error('REA is not installed (npm i -g rea-agents, or set REA_BIN)');
    child = spawnImpl(process.execPath, [bin, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, NO_COLOR: '1' } });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        const p = pending.get(m.id); if (!p) continue;
        pending.delete(m.id); clearTimeout(p.timer);
        m.error ? p.reject(new Error(m.error.message || 'REA error')) : p.resolve(m.result);
      }
    });
    child.stderr.on('data', () => {}); // REA logs JSON lines on stderr; not needed here
    child.on('exit', code => { child = null; ready = null; fail(new Error(`REA exited (${code})`)); });
    child.on('error', e => { child = null; ready = null; fail(e); });
  }
  function rpc(method, params, timeoutMs = 60_000) {
    return new Promise((res, rej) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); rej(new Error(`REA ${method} timed out after ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
      pending.set(id, { resolve: res, reject: rej, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function ensure() {
    if (ready) return ready;
    start();
    ready = (async () => {
      await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'chandra-fraymus', version: '1.0.0' }, capabilities: {} });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    })();
    try { await ready; } catch (e) { ready = null; throw e; }
    return ready;
  }
  return {
    async listTools() {
      await ensure();
      const tools = []; let cursor;
      do { const r = await rpc('tools/list', cursor ? { cursor } : {}); tools.push(...(r?.tools || [])); cursor = r?.nextCursor; } while (cursor);
      return tools;
    },
    async call(name, args) {
      await ensure();
      return rpc('tools/call', { name, arguments: args || {} }, CALL_TIMEOUT_MS);
    },
    stop() { try { child?.kill(); } catch {} child = null; ready = null; },
    get running() { return !!child; },
  };
}

// REA's schemas total ~200,000 characters (inspect_artifact alone 4,838: byte limits nested four deep). Sent as they
// are, the REA agent's first prompt was ~15,700 tokens and no machine's 16K window could take it (first live run,
// 2026-12-06). Agents get a compact form: top-level options only, short descriptions, small enums, nested objects
// flattened to {type: object}, and OPTIONAL tuning blocks (limits, budgets, policies) left out. REA validates the
// call itself, so nothing an agent sends is lost — it only is not advertised.
const TUNING = /(limit|limits|budget|policy|max_|_max|timeout|retention|cache|digest_algorithm|integrity)/i;
export function compactSchema(schema) {
  if (!schema || schema.type !== 'object') return { type: 'object', properties: {} };
  const required = new Set(schema.required || []);
  const props = {};
  for (const [k, v] of Object.entries(schema.properties || {})) {
    if (!required.has(k) && TUNING.test(k)) continue;
    const p = {};
    const t = Array.isArray(v?.type) ? v.type.find(x => x !== 'null') : v?.type;
    p.type = t || (v?.enum ? 'string' : v?.properties ? 'object' : v?.items ? 'array' : 'string');
    if (v?.description) p.description = String(v.description).slice(0, 160);
    if (Array.isArray(v?.enum) && v.enum.length <= 12) p.enum = v.enum;
    if (p.type === 'array') { const it = v?.items?.type; p.items = { type: Array.isArray(it) ? it.find(x => x !== 'null') || 'string' : it || 'string' }; }
    props[k] = p;
  }
  const out = { type: 'object', properties: props };
  const req = [...required].filter(k => props[k]);
  if (req.length) out.required = req;
  return out;
}

// A REA result is a full signed Evidence record: 14,000–24,000 characters for one PE file (provider, profile, raw and
// normalized results, limitations). Three of them filled a 16K window (live run, 2026-12-06). Agents get a digest:
// the evidence id (so every claim stays traceable), the subject, and the normalized findings with long arrays cut to
// their first items and deep objects summarised. `digestEvidence` keeps it under DIGEST_CHARS.
const DIGEST_CHARS = 3500;
function shrink(v, depth = 0) {
  if (Array.isArray(v)) {
    const head = v.slice(0, depth <= 1 ? 20 : 8).map(x => shrink(x, depth + 1));
    return v.length > head.length ? [...head, `…${v.length - head.length} more`] : head;
  }
  if (v && typeof v === 'object') {
    // an item that names itself is shown by its name (a DLL with its function count, a flag with its state)
    if (depth >= 2 && typeof v.name === 'string') return Array.isArray(v.functions) ? `${v.name} (${v.functions.length})` : v.name;
    if (depth >= 2 && v.property != null && v.state != null) return `${v.property}=${v.state}`;
    if (depth >= 3) return `{${Object.keys(v).slice(0, 6).join(', ')}${Object.keys(v).length > 6 ? ', …' : ''}}`;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (x == null || /^(location|raw|thunk_hex|ilt_rva|iat_rva|iat_va|name_rva|original_first_thunk_rva|first_thunk_rva|time_date_stamp|forwarder_chain|basis|next_probe|confidence)$/.test(k)) continue;
      out[k] = shrink(x, depth + 1);
    }
    return out;
  }
  return typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v;
}
export function digestEvidence(text) {
  let j; try { j = JSON.parse(text); } catch { return text.length > DIGEST_CHARS * 2 ? `${text.slice(0, DIGEST_CHARS * 2)}…` : text; }
  if (j && typeof j.result === 'string') { try { j = JSON.parse(j.result); } catch { /* not nested */ } }
  if (!j || typeof j !== 'object' || !j.evidence_id) {
    const s = JSON.stringify(shrink(j));
    return s.length > DIGEST_CHARS * 2 ? `${s.slice(0, DIGEST_CHARS * 2)}…` : s;
  }
  const id = j.subject?.identity || {};
  const digest = {
    evidence_id: j.evidence_id, operation: j.operation,
    subject: { name: j.subject?.name, format: id.format, architecture: id.architecture, sha256: id.sha256 },
    findings: shrink(j.normalized_result),
    limitations: (j.limitations || j.normalized_result?.limitations || []).slice(0, 3).map(l => typeof l === 'string' ? l.slice(0, 160) : shrink(l, 2)),
    note: 'Digest of a REA evidence record; cite evidence_id. Ask with detail options for more of one part.',
  };
  let s = JSON.stringify(digest);
  if (s.length > DIGEST_CHARS) { digest.findings = shrink(j.normalized_result, 1); s = JSON.stringify(digest); }
  return s.length > DIGEST_CHARS * 2 ? `${s.slice(0, DIGEST_CHARS * 2)}…` : s;
}

const textOf = r => (r?.content || []).map(c => c.type === 'text' ? c.text : JSON.stringify(c).slice(0, 2000)).join('\n');

/** Fleet tools for every REA tool. `client` defaults to a real REA child process. */
export function reaFleetTools(mcpTools, { client, roots } = {}) {
  return mcpTools.map(t => {
    const ask = needsAskFirst(t.name, t.annotations);
    const params = compactSchema(t.inputSchema);
    return {
      name: `rea.${t.name}`.slice(0, 64),
      group: 'rea',
      description: `[REA] ${String(t.description || t.name).slice(0, 320)}${ask ? ' (asks a person first: it runs or attaches to a live program)' : ''}`,
      risk: ask ? 'approval' : 'safe',
      ...(!ask && REA_READ_ONLY.has(t.name) ? { readOnly: true } : {}),
      parameters: params,
      maxResultChars: 14_000,
      execute: async ({ args = {} } = {}) => {
        const bad = pathProblem(args, roots);
        if (bad) return { error: bad };
        const r = await client.call(t.name, args);
        const text = textOf(r);
        if (r?.isError) return { error: text.slice(0, 2000) || 'REA tool error' };
        return digestEvidence(text);
      },
    };
  });
}

// ── Facts for Chandra's own REA protocol (rea-protocol.js) ──────────────────────────────────────────────────────
// Chandra's 8-stage protocol collects facts by code before any model reasons, but it only read text: a binary got a
// hash and nothing else. For binary files it now asks the REA toolkit — file identification, and for PE images the
// imported DLLs/functions and the hardening flags — and each fact names REA's evidence id, so a claim built on it
// can be traced to a signed REA evidence record. Needs no decompiler.
export const BINARY_EXT = new Set(['.exe', '.dll', '.sys', '.ocx', '.so', '.dylib', '.o', '.a', '.elf', '.bin', '.img', '.apk', '.aab', '.ipa', '.jar', '.class', '.dex', '.wasm', '.asar', '.msi', '.node', '.efi', '.fw', '.hex']);
const parseJson = r => { try { return JSON.parse(textOf(r)); } catch { return null; } };

export async function reaFactsFor(absPath, { client = shared } = {}) {
  let own = null;
  const c = client || (own = createReaClient());
  const facts = [];
  try {
    if (pathProblem({ path: absPath })) return facts;
    const art = parseJson(await c.call('inspect_artifact', { path: absPath }));
    const id = art?.subject?.identity;
    if (!id) return facts;
    facts.push({ kind: 'rea', text: `REA identifies ${art.subject.name} as format ${id.format || '?'}, architecture ${id.architecture || '?'}, sha256 ${String(id.sha256 || '').slice(0, 16)}… (REA evidence ${art.evidence_id})`, data: { file: absPath, evidence: art.evidence_id, format: id.format, architecture: id.architecture, sha256: id.sha256 } });
    if (id.format === 'pe') {
      const imp = parseJson(await c.call('inspect_pe_imports', { path: absPath }))?.normalized_result;
      if (imp?.imports) {
        const fnCount = imp.imports.reduce((n, d) => n + (d.functions?.length || 0), 0);
        facts.push({ kind: 'rea', text: `${art.subject.name} imports ${fnCount} functions from ${imp.imports.length} DLLs: ${imp.imports.slice(0, 12).map(d => `${d.name}(${d.functions?.length || 0})`).join(', ')} (REA inspect_pe_imports)`, data: { file: absPath, dlls: imp.imports.map(d => d.name), functions: fnCount } });
        const notable = imp.imports.flatMap(d => (d.functions || []).map(f => f.name)).filter(Boolean).slice(0, 40);
        if (notable.length) facts.push({ kind: 'rea', text: `${art.subject.name} imported function names (first ${notable.length}): ${notable.join(', ')}`, data: { file: absPath, names: notable } });
      }
      const hard = parseJson(await c.call('inspect_binary_hardening', { path: absPath }));
      const rows = hard?.normalized_result?.images?.[0]?.rows;
      if (rows?.length) facts.push({ kind: 'rea', text: `${art.subject.name} hardening: ${rows.map(r => `${r.property}=${r.state}`).join(', ')} (REA evidence ${hard.evidence_id})`, data: { file: absPath, hardening: Object.fromEntries(rows.map(r => [r.property, r.state])) } });
    }
  } catch (e) {
    facts.push({ kind: 'rea', text: `REA could not inspect ${absPath}: ${String(e.message).slice(0, 160)}`, data: { file: absPath, error: true } });
  } finally { own?.stop(); }
  return facts;
}

let shared = null;
const status = { state: 'off', tools: 0, askFirst: 0, error: null, bin: null };
export const reaStatus = () => ({ ...status, roots: reaRoots(), running: !!shared?.running });

/** Start REA at boot and hand its tools to the fleet. Never throws; off under the test runner or REA_ENABLED=0. */
export async function startReaTools({ addFleetTools }) {
  if (process.env.REA_ENABLED === '0' || process.env.NODE_TEST_CONTEXT) { status.state = 'off'; return status; }
  status.bin = reaBinary();
  if (!status.bin) { status.state = 'not_installed'; status.error = 'rea-agents is not installed globally (npm i -g rea-agents)'; return status; }
  try {
    shared = createReaClient({ bin: status.bin });
    const list = await shared.listTools();
    const tools = reaFleetTools(list, { client: shared });
    addFleetTools(tools);
    Object.assign(status, { state: 'ready', tools: tools.length, askFirst: tools.filter(t => t.risk === 'approval').length, error: null });
  } catch (e) {
    Object.assign(status, { state: 'error', error: e.message });
  }
  return status;
}

export function stopReaTools() { shared?.stop(); }

export function installReaRoutes(app) {
  app.get('/api/rea', (_req, res) => res.json(reaStatus()));
}
