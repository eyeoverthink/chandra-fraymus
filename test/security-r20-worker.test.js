// Round 20 gauntlet (r20-sec.md finding 1): the dashboard's worker path dropped `coverage` and `sinkSites`, so every
// dashboard scan stored coverage = NULL, the panel's coverage warning never showed, the HIPAA map could never say
// "no scanner findings", and the sink-twin guard in recordScan ran against an empty set.
// Controller ruling 1: the worker passes the whole scanRepo result through, and a test compares the two key sets.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import '../server/db.js';
import { scanRepo } from '../server/security/scan.js';
import * as F from '../server/security/findings.js';
import * as H from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20-worker-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const OPTS = { history: false, deps: false };

const JS_APP = {
  'src/app.js': "const express = require('express');\nconst app = express();\nconst db = require('./db');\napp.get('/u', (req, res) => { db.query(\"SELECT * FROM u WHERE id = '\" + req.query.id + \"'\"); res.end(); });\nmodule.exports = app;\n",
  'src/db.js': "module.exports = { query: (s) => s };\n",
};

test('worker result has exactly the keys scanRepo returns (they cannot drift again)', async () => {
  const root = seed('keys', JS_APP);
  const direct = scanRepo(root, OPTS);
  const viaWorker = await F.scanInWorker(root, OPTS);
  assert.deepEqual(Object.keys(viaWorker).sort(), Object.keys(direct).sort());
  assert.deepEqual(viaWorker.coverage, direct.coverage);
  assert.deepEqual([...viaWorker.sinkSites].sort(), [...direct.sinkSites].sort());
  assert.ok(viaWorker.sinkSites.length > 0, 'the sink list the burial guard uses is carried');
  assert.deepEqual(viaWorker.findings.map(f => `${f.ruleId}:${f.file}:${f.line}`), direct.findings.map(f => `${f.ruleId}:${f.file}:${f.line}`));
  assert.ok(viaWorker.sarif?.runs?.[0]?.tool?.driver?.version, 'the SARIF driver version is still present');
});

test('dashboard scan of 40 Ruby + 1 JS files stores coverage "1 of 41", shows the warning, and HIPAA is never "no findings"', async () => {
  const files = { 'app/server.js': "const http = require('http');\nhttp.createServer((q, s) => s.end('ok')).listen(3000);\n" };
  for (let i = 0; i < 40; i++) files[`app/models/m${i}.rb`] = `class M${i}\n  def find(params)\n    User.where("name = '#{params[:n]}'")\n  end\nend\n`;
  const root = seed('ruby', files);
  const result = await F.scanInWorker(root, OPTS);
  F.recordScan(root, result, { by: 'dashboard' });
  const last = F.findingsSummary({ root }).lastRun;
  assert.ok(last.coverage, 'coverage is stored for a dashboard scan');
  assert.equal(last.coverage.codeAnalysed, 1);
  assert.equal(last.coverage.codeTotal, 41);
  // the panel shows its warning on exactly this condition (SecurityFindingsPanel.jsx data-testid="coverage-warning")
  assert.ok(last.coverage.codeTotal > 0 && last.coverage.codeAnalysed < last.coverage.codeTotal, 'panel coverage warning shows');
  const h = H.hipaaForScan({ root, findings: F.listScanFindings({ root }), scanned: true, coverage: last.coverage });
  for (const s of h.safeguards) assert.notEqual(s.status, 'no-findings', `${s.id} must not read "no findings" at 1 of 41`);
  const a1 = h.safeguards.find(s => s.id === '164.312(a)(1)');
  assert.match(a1.status, /^(?:not-assessed|partially-assessed|partial)$/);
});

test('a clean, fully covered JS repo scanned from the dashboard can read "no scanner findings"', async () => {
  // round 20 fifth pass: a raw http.createServer handler is an unmodelled entry point now, so the clean repo is a library
  const root = seed('clean', { 'src/index.js': "const util = require('./util');\nmodule.exports = { add: util };\n", 'src/util.js': 'module.exports = (a, b) => a + b;\n' });
  const result = await F.scanInWorker(root, OPTS);
  F.recordScan(root, result, { by: 'dashboard' });
  const last = F.findingsSummary({ root }).lastRun;
  assert.equal(last.coverage.codeAnalysed, 2);
  const h = H.hipaaForScan({ root, findings: F.listScanFindings({ root }), scanned: true, coverage: last.coverage });
  // round 21 (ruling 2): a library with 0 entry points is never good news for access control; integrity still reads clean
  assert.equal(h.safeguards.find(s => s.id === '164.312(a)(1)').status, 'partially-assessed');
  assert.match(h.safeguards.find(s => s.id === '164.312(a)(1)').summary, /0 entry points/);
  assert.equal(h.safeguards.find(s => s.id === '164.312(c)(1)').status, 'no-findings');
});

test('the sink-twin guard works on the dashboard path: a high whose sink is unchanged stays pending', async () => {
  const root = seed('twin', JS_APP);
  F.recordScan(root, await F.scanInWorker(root, OPTS), { by: 'dashboard' });
  const before = F.listScanFindings({ root }).filter(f => f.ruleId === 'js/sql-injection' && f.status === 'open');
  assert.equal(before.length, 1);
  // a no-op rewrite of the source that hides the flow from the matcher but keeps the same sink call
  writeFileSync(join(root, 'src/app.js'), JS_APP['src/app.js'].replace('req.query.id', 'pick(req)') + 'function pick(r) { return String(r).slice(0); }\n');
  const second = await F.scanInWorker(root, OPTS);
  assert.ok(second.sinkSites.length > 0);
  F.recordScan(root, second, { by: 'dashboard' });
  const after2 = F.listScanFindings({ root }).filter(f => f.ruleId === 'js/sql-injection');
  assert.ok(after2.some(f => f.status !== 'fixed'), 'not closed as fixed while the same sink is still there');
});
