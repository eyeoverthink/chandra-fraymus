// bakeoff.mjs in --dry-run: no live server, no app-bench, no GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { sealSuite } = await import('../server/forge/seal.js');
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

const run = (extra, name) => {
  const reportDir = path.join(tmp, `report-${name}`);
  const r = spawnSync(process.execPath, [SCRIPT, '--dry-run', '--base', 'base', '--report-dir', reportDir, ...extra], { encoding: 'utf8', cwd: tmp, env: { ...process.env, CHANDRA_DATA_DIR: '' } });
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
