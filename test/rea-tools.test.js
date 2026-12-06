// REA (rea-agents) as fleet tools, 2026-12-06: which tools ask first, which paths are refused, and a real call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { needsAskFirst, pathProblem, reaBinary, createReaClient, reaFleetTools } from '../server/rea/rea-tools.js';

test('tools that run, attach to or launch something ask first; file readers do not', () => {
  for (const n of ['start_gdb_session', 'gdb_console', 'instrument_with_frida', 'install_adb_package', 'capture_browser_scenario',
    'execute_rizin_command', 'cutter_command', 'capture_process_scenario', 'act_on_build_computer', 'observe_web_execution']) {
    assert.ok(needsAskFirst(n, {}), `${n} must ask first`);
  }
  for (const n of ['decompile_all', 'procedure_pseudo_code', 'list_strings', 'inspect_pe_imports', 'inspect_artifact', 'xrefs', 'read_bytes']) {
    assert.ok(!needsAskFirst(n, {}), `${n} reads only`);
  }
  assert.ok(needsAskFirst('some_new_tool', { destructiveHint: true }), 'REA marking a tool destructive is honoured');
  assert.ok(!needsAskFirst('open_binary', { destructiveHint: true }), 'opening a file for analysis is session state, not a change');
});

test('paths: secrets and folders outside the roots are refused', () => {
  const roots = ['F:/Claude-Work', 'C:/Windows/System32'].map(p => join(p));
  assert.equal(pathProblem({ path: 'C:/Windows/System32/whoami.exe' }, roots), null);
  assert.match(pathProblem({ path: 'F:/Claude-Work/x/.env' }, roots), /looks like a secret/);
  assert.match(pathProblem({ path: 'F:/Claude-Work/keys/id_ed25519' }, roots), /looks like a secret/);
  assert.match(pathProblem({ file: 'F:/Fraymus-Skill-Lab/chandra-fraymus/data/chandra.db' }, ['F:/Fraymus-Skill-Lab'].map(p => join(p))), /looks like a secret/);
  assert.match(pathProblem({ path: 'C:/Users/someone/Documents/a.exe' }, roots), /outside the folders/);
  assert.match(pathProblem({ inputs: [{ left: { kind: 'path', path: 'D:/elsewhere/b.bin' } }] }, roots), /outside the folders/, 'nested paths are checked too');
  assert.equal(pathProblem({ url: 'https://example.com/app.js', query: 'main' }, roots), null, 'URLs and words are not paths');
});

test('with REA installed: its tools register for the fleet and a real file read works', { skip: !reaBinary() && 'rea-agents not installed' }, async () => {
  const client = createReaClient();
  try {
    const list = await client.listTools();
    assert.ok(list.length > 200, `expected REA's full catalogue, got ${list.length}`);
    const tools = reaFleetTools(list, { client, roots: ['C:/Windows/System32'].map(p => join(p)) });
    const byName = Object.fromEntries(tools.map(t => [t.name, t]));
    assert.equal(byName['rea.start_gdb_session'].risk, 'approval');
    assert.equal(byName['rea.inspect_artifact'].risk, 'safe');
    const out = await byName['rea.inspect_artifact'].execute({ args: { path: 'C:/Windows/System32/whoami.exe' } });
    assert.match(String(out), /"format":"pe"/);
    const refused = await byName['rea.read_bytes']?.execute({ args: { path: 'F:/Fraymus-Skill-Lab/chandra-fraymus/.env' } });
    if (refused) assert.match(refused.error, /secret|outside/);
  } finally { client.stop(); }
});

test('Chandra\'s REA protocol gets facts about a binary from the toolkit, each naming REA evidence', { skip: !reaBinary() && 'rea-agents not installed' }, async () => {
  const { reaFactsFor } = await import('../server/rea/rea-tools.js');
  const facts = await reaFactsFor('C:/Windows/System32/whoami.exe');
  const text = facts.map(f => f.text).join('\n');
  assert.match(text, /format pe, architecture x86_64/);
  assert.match(text, /REA evidence ev_[0-9a-f]{16}/);
  assert.match(text, /imports \d+ functions from \d+ DLLs: ADVAPI32\.dll/);
  assert.match(text, /hardening: .*nx_compat=enabled/);
});

test('agents get a compact schema: tuning blocks dropped, required kept, nested objects flattened', async () => {
  const { compactSchema } = await import('../server/rea/rea-tools.js');
  const s = compactSchema({ type: 'object', required: ['path'], properties: {
    path: { type: 'string', description: 'file' }, detail: { type: ['string', 'null'], enum: ['summary', 'full'] },
    artifact_limits: { type: 'object', properties: { bun: { type: 'object', properties: { payload_bytes: { type: 'integer' } } } } },
    integrity_policy: { type: 'string', enum: ['fail'] }, sources: { type: 'array', items: { type: ['string', 'null'] } } } });
  assert.deepEqual(Object.keys(s.properties), ['path', 'detail', 'sources']);
  assert.deepEqual(s.required, ['path']);
  assert.equal(s.properties.detail.type, 'string');
  assert.deepEqual(s.properties.sources.items, { type: 'string' });
});

test('a REA evidence record reaches the agent as a short digest that keeps the evidence id and the names', async () => {
  const { digestEvidence } = await import('../server/rea/rea-tools.js');
  const imports = Array.from({ length: 12 }, (_, i) => ({ index: i, name: `LIB${i}.dll`, name_rva: 1, functions: [{ name: 'f', hint: 1, iat_rva: 2 }], location: { offset: 1 } }));
  const ev = { evidence_id: 'ev_abc', operation: 'inspect_pe_imports', subject: { name: 'x.exe', identity: { format: 'pe', architecture: 'x86_64', sha256: 'aa' } },
    provider: { id: 'p', name: 'n' }, raw_result: { huge: 'x'.repeat(20000) },
    normalized_result: { format: 'pe32-plus', imports, rows: [{ property: 'nx_compat', state: 'enabled', basis: 'long text', location: {} }] } };
  const d = JSON.parse(digestEvidence(JSON.stringify(ev)));
  assert.equal(d.evidence_id, 'ev_abc');
  assert.equal(d.findings.imports.length, 12);
  assert.equal(d.findings.imports[0], 'LIB0.dll (1)');
  assert.deepEqual(d.findings.rows, ['nx_compat=enabled']);
  assert.ok(JSON.stringify(d).length < 3500, 'the raw result never reaches the agent');
});
