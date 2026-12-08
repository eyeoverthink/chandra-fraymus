// bakeoff.mjs in --dry-run: no live server, no app-bench, no GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { sealSuite, checkSeal } = await import('../server/forge/seal.js');
const lib = await import('../scripts/forge/bakeoff-lib.mjs');
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'forge', 'bakeoff.mjs');
const SCRATCH_ROOT = 'F:/Claude-Work/model-forge/test-scratch';
fs.mkdirSync(SCRATCH_ROOT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(SCRATCH_ROOT, 'bakeoff-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SPECS = ['a', 'b', 'c', 'd', 'e', 'f'];
const resultsFile = (name, passFn, only = SPECS) => {
  const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true });
  const results = only.map(spec => ({ spec, status: 'completed', pass: passFn(spec), seconds: 60, tokensIn: 100, tokensOut: 50 }));
  const file = path.join(dir, 'results.json');
  fs.writeFileSync(file, JSON.stringify({ stamp: name, results }));
  return { dir, file };
};
const BASE = resultsFile('base', () => false), CAND = resultsFile('cand', () => true);

const suite = path.join(tmp, 'suite');
fs.mkdirSync(path.join(suite, 'specs'), { recursive: true });
fs.writeFileSync(path.join(suite, 'specs', 'a.json'), '{"name":"a","spec":"x"}');
const sealed = sealSuite(suite);
const sealFile = path.join(tmp, 'seal.json');
fs.writeFileSync(sealFile, JSON.stringify({ format: 'forge-seal/1', root: sealed.root, leaves: sealed.leaves.map(({ path: p, sha256 }) => ({ path: p, sha256 })) }));

const run = (extra, name, env = {}) => {
  const reportDir = path.join(tmp, `report-${name}`);
  const r = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--base', 'base', '--report-dir', reportDir, ...extra], { encoding: 'utf8', cwd: tmp, env: { ...process.env, CHANDRA_DATA_DIR: '', MODEL_HOSTS: '', CHANDRA_HOME_OLLAMA: '', ...env } });
  const report = fs.existsSync(path.join(reportDir, 'report.md')) ? fs.readFileSync(path.join(reportDir, 'report.md'), 'utf8') : null;
  const posts = [...r.stdout.matchAll(/\[dry-run\] would POST (.+)/g)].map(m => JSON.parse(m[1]));
  return { ...r, report, posts };
};

test('a seal mismatch exits 4', () => {
  fs.writeFileSync(path.join(suite, 'specs', 'a.json'), '{"name":"a","spec":"TAMPERED"}');
  try {
    const r = run(['--hidden', suite, '--seal', sealFile, '--results', `base=${BASE.dir},cand=${CAND.dir}`], 'seal');
    assert.equal(r.status, 4); assert.match(r.stderr, /seal mismatch/); assert.match(r.stderr, /specs\/a\.json/);
  } finally { fs.writeFileSync(path.join(suite, 'specs', 'a.json'), '{"name":"a","spec":"x"}'); }
});

test('dry-run happy path: verdict in the report, artifact sha256 is the file bytes', () => {
  const r = run(['--hidden', suite, '--seal', sealFile, '--results', `base=${BASE.dir},cand=${CAND.dir}`], 'happy');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.report, /\| cand \| 6\/6 \| better \|/);
  const cand = r.posts.find(p => p.subject === 'cand');
  assert.equal(cand.artifactSha256, crypto.createHash('sha256').update(fs.readFileSync(CAND.file)).digest('hex'));
  assert.equal(cand.detail.verdict, 'better'); assert.equal(cand.detail.wins, 6);
  assert.equal(cand.detail.sealRoot, sealed.root); assert.equal(cand.detail.baseIncomplete, undefined);
  assert.equal(cand.timing.wallSeconds, 360);
});

test('a missing base exits 5, scores no candidate and posts nothing', () => {
  const r = run(['--results', `base=${path.join(tmp, 'nope')},cand=${CAND.dir}`], 'nobase');
  assert.equal(r.status, 5);
  assert.match(r.report, /BASE MISSING/);
  assert.match(r.report, /\| cand \| 6\/6 \| unscored \|/);
  assert.equal(r.posts.filter(p => p.subject === 'cand').length, 0);
});

test('an incomplete base flags every candidate and downgrades better, exit 6', () => {
  const r = run(['--results', `base=${BASE.dir}!incomplete,cand=${CAND.dir}`], 'baseinc');
  assert.equal(r.status, 6);
  assert.match(r.report, /BASE INCOMPLETE/);
  const cand = r.posts.find(p => p.subject === 'cand');
  assert.equal(cand.detail.baseIncomplete, true);
  assert.equal(cand.detail.verdict, 'inconclusive'); assert.equal(cand.detail.downgraded, 'base incomplete');
});

test('an incomplete candidate is flagged in its receipt and exits 6', () => {
  const r = run(['--results', `base=${BASE.dir},cand=${CAND.dir}!incomplete`], 'candinc');
  assert.equal(r.status, 6);
  assert.equal(r.posts.find(p => p.subject === 'cand').detail.incomplete, true);
});

test('a dry run never creates or touches a data/ folder in the repo', () => {
  const repoData = path.join(path.dirname(path.dirname(SCRIPT)), '..', 'data');
  const stat = () => { try { return fs.statSync(repoData).mtimeMs; } catch { return null; } };
  const before = stat();
  const r = run(['--results', `base=${BASE.dir},cand=${CAND.dir}`], 'nodata');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(stat(), before, 'repo data/ must not be created or modified');
  if (before === null) assert.ok(!fs.existsSync(repoData));
});

test('a dry run leaves the sealed suite sealed: no runs/ in it, sealStillOk in the report and every receipt', () => {
  const r = run(['--hidden', suite, '--seal', sealFile, '--results', `base=${BASE.dir},cand=${CAND.dir}`], 'sealkept');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(checkSeal(suite, JSON.parse(fs.readFileSync(sealFile, 'utf8'))).ok, true);
  assert.ok(!fs.existsSync(path.join(suite, 'runs')), 'the sealed suite must not get a runs/ folder');
  assert.match(r.report, /Seal still ok after the run: true/);
  assert.ok(r.posts.length >= 2 && r.posts.every(p => p.detail.sealStillOk === true));
});

test('--report-dir inside --hidden is refused before anything is written', () => {
  const inside = path.join(suite, 'report-here');
  const r = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--base', 'base', '--report-dir', inside, '--hidden', suite, '--seal', sealFile,
    '--results', `base=${BASE.dir},cand=${CAND.dir}`], { encoding: 'utf8', cwd: tmp, env: { ...process.env, CHANDRA_DATA_DIR: '', MODEL_HOSTS: '', CHANDRA_HOME_OLLAMA: '' } });
  assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stderr, /inside --hidden/);
  assert.ok(!fs.existsSync(inside));
});

test('a model listed twice in --models posts once', () => {
  const r = run(['--models', 'base,cand,cand,base', '--results', `base=${BASE.dir},cand=${CAND.dir}`], 'dupes');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.posts.map(p => p.subject), ['base', 'cand']);
  assert.equal((r.report.match(/^\| cand \|/gm) || []).length, 1);
});

test('rows served off fraymus-home are unpaired and flagged offHost', () => {
  const dir = path.join(tmp, 'cand-off'); fs.mkdirSync(dir, { recursive: true });
  const results = SPECS.map((spec, i) => ({ spec, status: 'completed', pass: true, seconds: 60, tokensIn: 100, tokensOut: 50,
    hostsSeen: i < 2 ? ['100.99.98.101:11434', '127.0.0.1:11434'] : ['100.99.98.101:11434'] }));
  fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ results }));
  const r = run(['--results', `base=${BASE.dir},cand=${dir}`], 'offhost');
  assert.equal(r.status, 0, r.stderr);
  const cand = r.posts.find(p => p.subject === 'cand');
  assert.equal(cand.detail.offHost, true); assert.equal(cand.detail.offHostRows, 2); assert.deepEqual(cand.detail.offHosts, ['127.0.0.1:11434']);
  assert.equal(cand.detail.wins, 4); assert.equal(cand.detail.unpaired, 2); assert.equal(cand.detail.offHostSpecs, 2);
  assert.match(r.report, /OFF-HOST/); assert.match(r.report, /2 off-host \(127\.0\.0\.1:11434\)/);
  assert.equal(r.posts.find(p => p.subject === 'base').detail.offHost, undefined);
});

test('host guard: an operator MODEL_HOSTS naming another machine, or a public CHANDRA_HOME_OLLAMA, exits 8 before any run', () => {
  const cases = [
    { MODEL_HOSTS: 'home=qwen3:14b@http://100.99.98.101:11434, local' },
    { MODEL_HOSTS: 'kvm2=qwen3:4b@http://100.72.161.48:11434' },
    { CHANDRA_HOME_OLLAMA: 'http://8.8.8.8:11434' },
  ];
  for (const [i, env] of cases.entries()) {
    const reportDir = path.join(tmp, `report-guard-${i}`);
    const r = spawnSync(process.execPath, [SCRIPT, '--hidden', suite, '--seal', sealFile, '--models', 'base', '--base', 'base', '--report-dir', reportDir],
      { encoding: 'utf8', cwd: tmp, env: { ...process.env, CHANDRA_DATA_DIR: '', MODEL_HOSTS: '', CHANDRA_HOME_OLLAMA: '', ...env } });
    assert.equal(r.status, 8, `${JSON.stringify(env)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /host guard/);
    assert.ok(!fs.existsSync(path.join(reportDir, 'bench')), 'nothing copied, nothing run');
  }
});

test('bakeoff-lib: MODEL_HOSTS guard, home address, off-host marking', () => {
  const home = lib.homeOllama({});
  assert.equal(home, 'http://100.99.98.101:11434');
  assert.equal(lib.homeOllama({ CHANDRA_HOME_OLLAMA: 'http://192.168.1.20:11434/' }), 'http://192.168.1.20:11434');
  assert.equal(lib.homeOllama({ CHANDRA_HOME_OLLAMA: 'http://fraymus-home.tail1234.ts.net:11434' }), 'http://fraymus-home.tail1234.ts.net:11434');
  for (const bad of ['http://8.8.8.8:11434', 'http://127.0.0.1:11434', 'http://example.com', 'ftp://10.0.0.2', 'http://100.128.0.1', 'nope']) {
    assert.throws(() => lib.homeOllama({ CHANDRA_HOME_OLLAMA: bad }), /CHANDRA_HOME_OLLAMA/, bad);
  }
  assert.deepEqual(lib.foreignModelHosts('', home), []);
  assert.deepEqual(lib.foreignModelHosts(undefined, home), []);
  assert.deepEqual(lib.foreignModelHosts('home=qwen3:14b@http://100.99.98.101:11434|slots=2', home), []);
  assert.deepEqual(lib.foreignModelHosts('home=a@http://100.99.98.101:11434, local|ctx=8192, vps=b@http://10.1.1.1:11434, junk', home),
    ['local|ctx=8192', 'vps=b@http://10.1.1.1:11434', 'junk']);
  assert.equal(lib.homeModelHosts(home), 'home=qwen3:14b@http://100.99.98.101:11434|slots=1|keep=10m|ctx=16384');
  assert.deepEqual(lib.foreignModelHosts(lib.homeModelHosts(home), home), []);
  const m = lib.markOffHost([{ spec: 'a', hostsSeen: ['100.99.98.101:11434'] }, { spec: 'b', hostsSeen: ['127.0.0.1:11434'] }, { spec: 'c' }], home);
  assert.deepEqual(m.rows.map(r => r.offHost === true), [false, true, false]);
  assert.deepEqual(m.offHosts, ['127.0.0.1:11434']);
  assert.deepEqual(lib.dedupe(['b', 'a', 'b', 'c', 'a']), ['b', 'a', 'c']);
});

test('bakeoff-lib: the bench copy holds exactly specs/ and acceptance/, never reference/', () => {
  const src = path.join(tmp, 'copy-src');
  const put = (rel, body) => { const p = path.join(src, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  put('specs/a.json', '{"spec":"a"}'); put('specs/nested/b.json', '{"spec":"b"}');
  put('acceptance/a.test.mjs', 'export {};\n'); put('acceptance/_lib.mjs', 'export {};\n');
  put('reference/a/src/app.js', 'secret answer'); put('README.md', 'top-level file');
  const before = sealSuite(src).root;
  const dest = path.join(tmp, 'copy-dest', 'bench');
  lib.copyBenchSuite(src, dest);
  const list = d => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => path.relative(d, path.join(e.parentPath ?? e.path, e.name)).replace(/\\/g, '/')).sort();
  assert.deepEqual(list(dest), ['acceptance/_lib.mjs', 'acceptance/a.test.mjs', 'specs/a.json', 'specs/nested/b.json']);
  assert.ok(!fs.existsSync(path.join(dest, 'reference')));
  assert.equal(fs.readFileSync(path.join(dest, 'specs/a.json'), 'utf8'), '{"spec":"a"}');
  assert.equal(sealSuite(src).root, before, 'the source is untouched');
  assert.throws(() => lib.copyBenchSuite(src, dest), /already exists/);
  fs.rmSync(path.join(src, 'acceptance'), { recursive: true });
  assert.throws(() => lib.copyBenchSuite(src, path.join(tmp, 'copy-dest2')), /acceptance/);
});
