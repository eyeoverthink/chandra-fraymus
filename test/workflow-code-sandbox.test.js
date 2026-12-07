import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPipeline, setWorkflowCodeExecutor } from '../server/workflow/engine.js';

// The payload from F:\Claude-Work\chandra-gauntlet\scratch-5\vm-escape-poc.mjs: under node:vm it returned the host process.
const ESCAPE = "const p = console.log.constructor('return process')(); console.log('pid=' + p.pid); return p.pid;";
const codeNode = (data) => ({ id: 'c', type: 'code', data });
const unavailableExecutor = {
  kind: 'docker',
  health: async () => ({ available: false, reason: 'test: no sandbox', reasonCode: 'sandbox_config_missing' }),
  run: async () => { throw new Error('run must not be called when health says unavailable'); },
};

function fakeExecutor(calls) {
  return {
    kind: 'docker',
    health: async () => ({ available: true }),
    run: async (args) => {
      calls.push(args);
      return { ok: true, exitCode: 0, stdout: `ran ${args.language} ${args.code.length} bytes\n`, stderr: '', sandboxed: true,
        engine: 'docker', isolation: 'docker-linux', network: false, hostMounts: false, termination: 'exit',
        cleanup: { removed: true, verifiedAbsent: true } };
    },
  };
}

test.afterEach(() => setWorkflowCodeExecutor(undefined));

test('engine no longer uses node:vm for workflow code', () => {
  const src = readFileSync(new URL('../server/workflow/engine.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /runInNewContext|node:vm/);
});

test('vm-escape payload in a code node does not reach the host process', async () => {
  setWorkflowCodeExecutor(unavailableExecutor);
  const out = await runPipeline([codeNode({ code: ESCAPE })], []);
  const r = out.results.c;
  const all = JSON.stringify(out);
  assert.ok(!all.includes(`pid=${process.pid}`), 'host pid leaked');
  assert.ok(!new RegExp(`\\b${process.pid}\\b`).test(all), 'host pid leaked');
  assert.match(r.error, /code execution unavailable: sandbox not configured/);
  assert.equal(out.status, 'failed');
});

test('with no sandbox configured (real config path, empty data dir) the node reports unavailable', async () => {
  // run-tests.mjs points CHANDRA_DATA_DIR at a fresh scratch folder, so data/sandbox-images.json is absent.
  const out = await runPipeline([codeNode({ code: 'console.log(1)' })], []);
  assert.match(out.results.c.text, /^code execution unavailable: sandbox not configured/);
  assert.equal(out.results.c.sandbox.available, false);
  assert.equal(out.status, 'failed');
});

test('an authorized host-mode executor (undefined) is still refused: no host fallback', async () => {
  const out = await runPipeline([codeNode({ code: 'console.log(1)' })], [], { codeExecutor: null });
  assert.match(out.results.c.error, /sandbox not configured/);
});

test('empty code node never executes upstream text', async () => {
  const calls = [];
  setWorkflowCodeExecutor(fakeExecutor(calls));
  // An upstream node whose text is attacker-shaped code. 'preview' produces no text, so use a node that sets text
  // without a model: fraymus_tool echoes its args into texts[].
  const nodes = [
    { id: 'u', type: 'tool:x', data: { tool: 'x', args: { s: ESCAPE } } },
    codeNode({}),
  ];
  const out = await runPipeline(nodes, [{ source: 'u', target: 'c' }]);
  assert.ok(out.results.u.text.includes('constructor'), 'upstream text should carry the payload');
  assert.equal(calls.length, 0, 'nothing may be sent to the executor');
  assert.match(out.results.c.text, /no code authored/);
  assert.ok(!JSON.stringify(out.results.c).includes(String(process.pid)));
});

test('authored javascript is routed to the injected sandbox executor', async () => {
  const calls = [];
  const out = await runPipeline([codeNode({ code: 'console.log(42)', timeoutMs: 99_999 })], [], { codeExecutor: fakeExecutor(calls) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { language: 'javascript', code: 'console.log(42)', timeoutMs: 15_000 });
  assert.equal(out.results.c.text, 'ran javascript 15 bytes');
  assert.equal(out.results.c.sandboxed, true);
  assert.equal(out.status, 'success');
});

test('module-level seam routes to the executor, and an unverified receipt is rejected', async () => {
  const calls = [];
  setWorkflowCodeExecutor(fakeExecutor(calls));
  let out = await runPipeline([codeNode({ code: 'return 1' })], []);
  assert.equal(calls.length, 1);
  assert.equal(out.status, 'success');
  setWorkflowCodeExecutor({ kind: 'docker', health: async () => ({ available: true }),
    run: async () => ({ ok: true, stdout: 'x', stderr: '', sandboxed: false, engine: 'host', network: true, hostMounts: true }) });
  out = await runPipeline([codeNode({ code: 'return 1' })], []);
  assert.match(out.results.c.error, /verified isolated execution receipt/);
});
