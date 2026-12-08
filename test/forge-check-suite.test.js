// scripts/forge/check-suite.mjs on a tiny fixture suite: one passing reference, one failing, suite bytes untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { sealSuite } = await import('../server/forge/seal.js');
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'forge', 'check-suite.mjs');
const SCRATCH_ROOT = 'F:/Claude-Work/model-forge/test-scratch';
fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'check-suite-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const APP = status => `import http from 'node:http';
export function createApp() { return http.createServer((req, res) => { res.statusCode = ${status}; res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); }); }
`;
const ACCEPT = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useApp, call } from './_lib.mjs';
const app = useApp();
test('GET /ping answers 200', async () => { assert.equal((await call(app, 'GET', '/ping')).status, 200); });
`;

// the smallest _lib.mjs the fixture's acceptance tests need (useApp + call), in the shape of the real suite's helper
const LIB = `import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, after } from 'node:test';
const APP_DIR = process.env.APP_DIR;
if (!APP_DIR) throw new Error('APP_DIR is not set');
export function useApp() {
  const app = {};
  before(async () => {
    const { createApp } = await import(pathToFileURL(path.join(APP_DIR, 'src', 'app.js')).href);
    const server = createApp();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    Object.assign(app, { server, base: \`http://127.0.0.1:\${server.address().port}\` });
  });
  after(() => new Promise(resolve => { app.server?.closeAllConnections?.(); app.server ? app.server.close(() => resolve()) : resolve(); }));
  return app;
}
export async function call(app, method, url) {
  const res = await fetch(app.base + url, { method, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  return { status: res.status, text: await res.text() };
}
`;

function buildSuite(root) {
  put(path.join(root, 'acceptance', '_lib.mjs'), LIB);
  for (const [n, status] of [['good', 200], ['bad', 500]]) {
    put(path.join(root, 'specs', `${n}.json`), JSON.stringify({ name: n, spec: `ping ${n}` }));
    put(path.join(root, 'acceptance', `${n}.test.mjs`), ACCEPT);
    put(path.join(root, 'reference', n, 'src', 'app.js'), APP(status));
    put(path.join(root, 'reference', n, 'package.json'), '{"type":"module"}');
  }
  // a fix-a-bug spec's buggy start must not be mistaken for the solution: it is never copied
  put(path.join(root, 'reference', 'good', 'start', 'src', 'app.js'), APP(500));
}

test('check-suite: 1/2 pass, exit 1, suite bytes unchanged, start/ not copied', () => {
  const root = path.join(tmp, 'suite'), work = path.join(tmp, 'work');
  buildSuite(root);
  const before = sealSuite(root).root;
  const run = spawnSync(process.execPath, [SCRIPT, '--root', root, '--work', work], { encoding: 'utf8', timeout: 240_000 });
  const out = `${run.stdout}\n${run.stderr}`;
  assert.match(out, /1\/2 references pass/, out);
  assert.match(out, /good.*PASS/i); assert.match(out, /bad.*FAIL/i);
  assert.equal(run.status, 1, out);
  assert.equal(sealSuite(root).root, before, 'the suite must be byte-identical afterwards');
  assert.ok(fs.existsSync(path.join(work, 'good', 'src', 'app.js')), 'the reference was copied');
  assert.ok(!fs.existsSync(path.join(work, 'good', 'start')), 'start/ is excluded from the copy');
});

test('check-suite: shape problems exit 2 before anything runs', () => {
  const root = path.join(tmp, 'broken');
  put(path.join(root, 'specs', 'x.json'), JSON.stringify({ spec: 'x' }));
  const run = spawnSync(process.execPath, [SCRIPT, '--root', root, '--work', path.join(tmp, 'work2')], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 2, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout + run.stderr, /missing acceptance\/x\.test\.mjs/);
});

test('check-suite: --only with an unknown name exits 2, not a false green', () => {
  const root = path.join(tmp, 'suite3');
  buildSuite(root);
  const run = spawnSync(process.execPath, [SCRIPT, '--root', root, '--work', path.join(tmp, 'work3'), '--only', 'nope'], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, CHANDRA_DATA_DIR: 'F:/does-not-exist-live' } });
  assert.equal(run.status, 2, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /nope/);
  assert.ok(!fs.existsSync('F:/does-not-exist-live'), 'a caller data dir must not leak in');
});

test('check-suite: --only "" and a trailing --only exit 2, not the whole suite', () => {
  const root = path.join(tmp, 'suite4');
  buildSuite(root);
  for (const [i, extra] of [['--only', ''], ['--only']].entries()) {
    const run = spawnSync(process.execPath, [SCRIPT, '--root', root, '--work', path.join(tmp, `work4-${i}`), ...extra], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(run.status, 2, `${JSON.stringify(extra)}: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr, /--only needs/);
    assert.doesNotMatch(run.stdout, /references pass/);
  }
});
