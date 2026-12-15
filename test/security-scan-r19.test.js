// Gauntlet round 19 (security): the auditor's new blind shapes, written before the fixes (they fail on 38cfe9c).
//  - F1: a sanitizer only ranks a finding, and only when it fits the sink (escapeHtml/encodeURIComponent/sanitize* never
//    neutralise SQL; a no-op or unknown sanitize*() never neutralises); a finding that vanishes because a sanitizer
//    wrapper was added stays counted, "not present: pending second review".
//  - F2: HIPAA statuses follow coverage: zero analysed files of a supported language is "not assessed", partial coverage is
//    "partially assessed", the map lists files analysed vs skipped per language; TLS facts drive 164.312(e)(1).
//  - F3: IaC and config (Terraform, Dockerfile, compose/k8s YAML, Actions, JSON, .npmrc, .env) and a first rule set for
//    Python, Go and Java; real code in test/ and build/ folders that shipped code requires is analysed; .ejs templates.
//  - F4: git history is read (bounded, offline): a secret removed from HEAD stays a finding, "in history".
//  - F5: the two-person check compares confusable skeletons (Cyrillic/Greek look-alikes, zero-width characters).
//  - F6: two secrets on one line are two findings.
// Secrets are built by concatenation so this file holds no literal key.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { scanRepo } from '../server/security/scan.js';
import * as F from '../server/security/findings.js';
import * as H from '../server/security/hipaa.js';
import { cardSummary, hipaaStatusMeta } from '../client/src/panels/securityFindings.js';
// round 29 (ruling 1): a Google sign-off counts only for an account the owner bound to a named person
const prevSigners29 = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = 'g-carol=Bound Person g-carol';
after(() => { if (prevSigners29 === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners29; });

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r19-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const AK = 'AKIA' + 'Q3EGRT7PLX2MZ4NB';
const SK = 'sk_' + 'live_' + '51Hx9vQpL2rT8wYz3KmN7bCdFgJ4sVaE';
const primary = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const has = (list, file, line, re) => list.some(f => f.file === file && Math.abs(f.line - line) <= 1 && re.test(f.ruleId));

// ── F1: sanitizers rank, never hide, and only in their own context ──────────────────────────────────────────────────
const SAN_HEAD = "const express = require('express'); const cp = require('child_process'); const validator = require('validator');\nfunction sanitizeInput(s) { return s; }\nconst app = express();\n";
const SAN = {
  identity_sanitize_sql: [`app.get('/a', (req, res) => db.query("SELECT * FROM t WHERE id = '" + sanitizeInput(req.query.id) + "'"));`, 'js/sql-injection', 'high'],
  escapeHtml_sql: [`app.get('/a', (req, res) => db.query("SELECT * FROM t WHERE id = '" + escapeHtml(req.query.id) + "'"));`, 'js/sql-injection', 'high'],
  encodeURI_sql: [`app.get('/a', (req, res) => db.query("SELECT * FROM t WHERE id = '" + encodeURIComponent(req.query.id) + "'"));`, 'js/sql-injection', 'high'],
  validator_escape_exec: [`app.get('/a', (req, res) => cp.exec('convert ' + validator.escape(req.query.f)));`, 'js/command-injection', 'critical'],
  sanitize_exec: [`app.get('/a', (req, res) => cp.exec('convert ' + sanitizeInput(req.query.f)));`, 'js/command-injection', 'critical'],
  encodeURI_exec: [`app.get('/a', (req, res) => cp.exec('ping ' + encodeURIComponent(req.query.h)));`, 'js/command-injection', 'critical'],
  basename_exec: [`app.get('/a', (req, res) => cp.exec('cat ' + basename(req.query.f)));`, 'js/command-injection', 'critical'],
  control_plain_exec: [`app.get('/a', (req, res) => cp.exec('ping ' + req.query.h));`, 'js/command-injection', 'critical'],
};
test('r19 F1: a wrong-context or no-op sanitizer keeps the finding at its original severity in the main list', () => {
  for (const [k, [line, rule, sev]] of Object.entries(SAN)) {
    const root = seed(`san-${k}`, { 'a.js': SAN_HEAD + line + '\nmodule.exports = app;\n' });
    const f = primary(scanRepo(root, { deps: false })).find(x => x.ruleId === rule);
    assert.ok(f, `${k}: ${rule} listed in the main list`);
    assert.equal(f.severity, sev, `${k}: severity stays ${sev}`);
  }
});
test('r19 F1: a sanitizer that fits the sink ranks the finding likely safe with its reason; it is never dropped', () => {
  const cases = {
    'xss.js': "app.get('/x', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));",
    'num.js': "app.get('/n', (req, res) => db.query('SELECT * FROM t WHERE id = ' + Number(req.query.id)));",
    'own.js': "function sanitizeName(s) { return validator.escape(String(s)); }\napp.get('/o', (req, res) => res.send('<b>' + sanitizeName(req.query.n) + '</b>'));",
  };
  // round 20 fourth pass (REVIEW3 ruling 4): an inline numeric cast in the SQL leaves a number at the sink, so num.js is
  // fully clean now (no likely-safe entry that would drop HIPAA (c)(1) to "partial"); the other sanitizers stay listed
  const want = { 'xss.js': /reflected-xss/, 'own.js': /reflected-xss/ };
  const files = Object.fromEntries(Object.entries(cases).map(([f, t]) => [f, SAN_HEAD + t + '\nmodule.exports = app;\n']));
  const r = scanRepo(seed('san-fit', files), { deps: false });
  assert.ok(!r.findings.some(x => x.file === 'num.js' && /sql-injection/.test(x.ruleId)), 'num.js: an inline Number() is clean');
  for (const [file, re] of Object.entries(want)) {
    const f = r.findings.find(x => x.file === file && re.test(x.ruleId));
    assert.ok(f, `${file}: still listed`);
    assert.equal(f.tier, 'likely-safe', `${file}: ranked likely safe`);
    assert.match(f.likelySafeBecause, /sanitiz|escap|number|numeric/i);
  }
  // escapeSql that only calls String() is not an escaper
  const r2 = scanRepo(seed('san-escsql', { 'q.js': SAN_HEAD + "const escapeSql = (s) => String(s);\napp.get('/q', (req, res) => db.query(\"SELECT * FROM q WHERE n = '\" + escapeSql(req.query.n) + \"'\"));\nmodule.exports = app;\n" }), { deps: false });
  assert.ok(primary(r2).some(f => f.ruleId === 'js/sql-injection'));
});
test('r19 F1 store: a wrong-context wrapper keeps the SQLi counted; a sanitizer wrapper that ranks it away needs two admins', () => {
  const root = seed('san-store', { 'app.js': SAN_HEAD + "app.get('/s', auth, (req, res) => db.query(\"SELECT * FROM p WHERE n = '\" + req.query.q + \"'\"));\nmodule.exports = app;\n" });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const high0 = F.findingsSummary({ root }).openBySeverity.high;
  assert.ok(high0 >= 1);
  const p = join(root, 'app.js');
  writeFileSync(p, readFileSync(p, 'utf8').replace('req.query.q +', 'encodeURIComponent(String(req.query.q)) +'));
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, high0, 'encodeURIComponent does not protect SQL: the count holds');
  // now a context-fitting sanitizer (Number) ranks it likely safe: the old high leaves the count only with two admins
  writeFileSync(p, readFileSync(p, 'utf8').replace('encodeURIComponent(String(req.query.q))', 'Number(req.query.q)'));
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const old = F.listScanFindings({ root }).filter(f => f.ruleId === 'js/sql-injection' && f.tier !== 'likely-safe');
  assert.ok(old.some(f => f.gonePending && f.counted), 'the main-list SQLi is "not present: pending second review" and still counted');
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, high0);
  const g = old.find(f => f.gonePending);
  F.setFindingStatus(g.fingerprint, { status: 'fixed', note: 'the id is cast with Number() before it reaches the query' }, { by: 'alice' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, high0, 'one admin is not enough');
  F.setFindingStatus(g.fingerprint, { status: 'fixed', note: 'reviewed: Number() makes the value numeric, no quotes possible' }, { by: 'bob' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, high0, 'round 28: a second admin of this install is the same administrator lineage');
  F.setFindingStatus(g.fingerprint, { status: 'fixed', note: 'reviewed: Number() makes the value numeric, no quotes possible' }, { by: 'carol', google: { sub: 'g-carol', email: 'carol@clinic.example' }, googleNonce: F.issueSignoffNonce(F.statusBinding(g.fingerprint, 'fixed')).nonce });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, high0 - 1, 'an independent (Google-verified) person confirms');
});

// ── F2: coverage-honest HIPAA map and headline ──────────────────────────────────────────────────────────────────────
test('r19 F2: a repo of only unsupported code is "not assessed" everywhere; the map and card show 0 of N files analysed', () => {
  const root = seed('cov-none', { 'app.rb': "get '/p' do\n  DB.execute(\"SELECT * FROM p WHERE id = '#{params[:id]}'\")\nend\n", 'lib/x.php': "<?php echo $_GET['q']; ?>\n", 'Main.kt': 'fun main() {}\n' });
  const r = scanRepo(root, { deps: false });
  assert.ok(r.coverage, 'scanRepo reports coverage');
  assert.equal(r.coverage.codeAnalysed, 0);
  assert.equal(r.coverage.codeTotal, 3);
  const map = H.hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage });
  for (const s of map.safeguards) assert.notEqual(s.status, 'no-findings', `${s.id} is not "no findings" with 0 files analysed`);
  for (const id of ['164.312(a)(1)', '164.312(c)(1)', '164.312(d)', '164.312(e)(1)']) assert.equal(map.safeguards.find(s => s.id === id).status, 'not-assessed', id);
  assert.ok(map.coverage.byLanguage.ruby.skipped === 1 && map.coverage.byLanguage.ruby.analysed === 0, 'files analysed vs skipped per language');
  // stored: the last run keeps the coverage and the card says how much was read
  F.recordScan(root, r, { by: 'scanner-test' });
  const sum = F.findingsSummary({ root });
  assert.equal(sum.lastRun.coverage.codeTotal, 3);
  assert.match(cardSummary(sum), /0 of 3/);
  assert.doesNotMatch(cardSummary(sum), /^No open findings$/);
  assert.notEqual(hipaaStatusMeta('partially-assessed').label, 'Unknown');
});
test('r19 F2: partial coverage is "partially assessed", never "no findings"; full coverage of clean code is "no findings"', () => {
  const root = seed('cov-part', { 'a.js': "module.exports = (a, b) => a + b;\n", 'b.rb': 'puts 1\n', 'c.rb': 'puts 2\n' });
  const r = scanRepo(root, { deps: false });
  const map = H.hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage });
  assert.equal(map.safeguards.find(s => s.id === '164.312(c)(1)').status, 'partially-assessed');
  assert.match(map.safeguards.find(s => s.id === '164.312(c)(1)').summary, /1 of 3/);
  const clean = seed('cov-full', { 'a.js': "module.exports = (a, b) => a + b;\n" });
  const r2 = scanRepo(clean, { deps: false });
  assert.equal(H.hipaaForScan({ root: clean, findings: r2.findings, scanned: true, coverage: r2.coverage }).safeguards.find(s => s.id === '164.312(c)(1)').status, 'no-findings');
});
test('r19 F2: transmission security reads TLS facts (verification off, http:// PHI calls, sslmode=disable) and is a gap', () => {
  const root = seed('tls', {
    'src/lab.js': "const https = require('https');\nconst axios = require('axios');\nexports.fetchResults = (mrn) => axios.get('http://lab-gateway.internal/results?mrn=' + mrn);\nexports.push = (body) => https.request({ host: 'hl7.partner.example', rejectUnauthorized: false, method: 'POST' }).end(body);\n",
    '.env.production': 'NODE_TLS_REJECT_UNAUTHORIZED=0\nDATABASE_URL=postgres://app@db.internal:5432/ehr?sslmode=disable\n',
  });
  const r = scanRepo(root, { deps: false });
  const p = primary(r);
  assert.ok(has(p, 'src/lab.js', 3, /tls|http/), 'PHI over http://');
  assert.ok(has(p, 'src/lab.js', 4, /tls/), 'rejectUnauthorized: false');
  assert.ok(has(p, '.env.production', 1, /tls/), 'NODE_TLS_REJECT_UNAUTHORIZED=0');
  assert.ok(has(p, '.env.production', 2, /tls/), 'sslmode=disable');
  const e1 = H.hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage }).safeguards.find(s => s.id === '164.312(e)(1)');
  assert.equal(e1.status, 'gap');
});

// ── F3: IaC / config, Python / Go / Java, hidden shapes, monorepo ───────────────────────────────────────────────────
const IAC = {
  'infra/main.tf': `provider "aws" {\n  region     = "us-east-1"\n  access_key = "${AK}"\n  secret_key = "q8Zr2Vb7NcX4Lp9Tw3Ke6Hj1Ms5Df0GaYuIo8PeR"\n}\nresource "aws_s3_bucket" "phi_exports" {\n  bucket = "clinic-phi-exports"\n  acl    = "public-read"\n}\nresource "aws_db_instance" "ehr" {\n  storage_encrypted   = false\n  publicly_accessible = true\n}\nresource "aws_security_group" "web" {\n  ingress {\n    from_port   = 22\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n`,
  'Dockerfile': `FROM node:latest\nENV STRIPE_SECRET_KEY=${SK}\nCOPY . /app\nUSER root\nCMD ["node","/app/src/lab.js"]\n`,
  'docker-compose.yml': 'services:\n  db:\n    image: postgres:16\n    environment:\n      POSTGRES_PASSWORD: Kx9-clinic-Prod-2026\n',
  'k8s/deploy.yaml': 'apiVersion: apps/v1\nkind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: api\n          securityContext:\n            privileged: true\n          env:\n            - name: DB_PASSWORD\n              value: "Rq7-ehr-Prod-Vault-88"\n',
  '.github/workflows/ci.yml': 'on: pull_request_target\njobs:\n  greet:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n      - run: echo "${{ github.event.pull_request.title }}"\n        env:\n          DEPLOY_TOKEN: ${{ secrets.DEPLOY_TOKEN }}\n',
  '.npmrc': '//registry.npmjs.org/:_authToken=npm_' + 'Wq4Lx8Tz2Pv6Nb0Rk3Ys7Hd1Gf5Ja9Mc2Ue\n',
  'config/default.json': JSON.stringify({ twilio: { accountSid: 'AC' + '7f3e9a1b2c4d6e8f0a1b3c5d7e9f1a2b', authToken: '9c1e5a7b3d2f4e6a8b0c1d3e5f7a9b2c' } }, null, 2),
  '.env.production': 'NODE_TLS_REJECT_UNAUTHORIZED=0\nJWT_SECRET=Zt8qL2xV9mN4rB7cK1pW6yH3sD5fG0jA\n',
  'src/lab.js': "const https = require('https');\nconst axios = require('axios');\nexports.fetchResults = (mrn) => axios.get('http://lab-gateway.internal/results?mrn=' + mrn);\nexports.push = (body) => https.request({ host: 'hl7.partner.example', rejectUnauthorized: false, method: 'POST' }).end(body);\n",
};
test('r19 F3: IaC and config files are analysed: secrets, public storage, open ingress, privileged, Actions injection, TLS off', () => {
  const r = scanRepo(seed('iac', IAC), { deps: false });
  const p = primary(r);
  const want = [
    ['infra/main.tf', 3, /secret|credential/], ['infra/main.tf', 8, /public/], ['infra/main.tf', 12, /public|encrypt/], ['infra/main.tf', 17, /ingress/],
    ['Dockerfile', 2, /secret|credential/], ['Dockerfile', 1, /unpinned|latest/], ['docker-compose.yml', 5, /credential|secret/], ['k8s/deploy.yaml', 13, /credential|secret/],
    ['k8s/deploy.yaml', 10, /privileged/], ['.github/workflows/ci.yml', 10, /actions|injection/], ['.npmrc', 1, /secret|credential/],
    ['config/default.json', 4, /credential|secret/], ['.env.production', 2, /credential|secret/], ['.env.production', 1, /tls/],
    ['src/lab.js', 3, /tls|http/], ['src/lab.js', 4, /tls/],
  ];
  const missed = want.filter(([f, l, re]) => !has(p, f, l, re)).map(w => `${w[0]}:${w[1]}`);
  assert.deepEqual(missed, [], 'every planted IaC/config issue is found');
  for (const f of ['infra/main.tf', 'Dockerfile', '.npmrc', 'config/default.json']) assert.ok(!r.skipped.some(s => s.file === f), `${f} is analysed, not skipped`);
});
test('r19 F3: Python, Go and Java get a first rule set (SQL building, shell, eval/pickle/yaml.load, weak hash, secrets)', () => {
  const root = seed('poly', {
    'app.py': "from flask import Flask, request\nimport sqlite3, subprocess, pickle, yaml, hashlib\napp = Flask(__name__)\n@app.route('/patient')\ndef patient():\n    cur = sqlite3.connect('ehr.db').cursor()\n    cur.execute(\"SELECT * FROM patients WHERE id = '%s'\" % request.args['id'])\n    return str(cur.fetchall())\n@app.route('/ping')\ndef ping():\n    return subprocess.check_output('ping -c1 ' + request.args['host'], shell=True)\n@app.route('/f')\ndef f():\n    q = request.args.get('q')\n    cur.execute(f\"SELECT * FROM visits WHERE note LIKE '%{q}%'\")\n    obj = pickle.loads(request.data)\n    cfg = yaml.load(request.data)\n    os.system('rm ' + q)\n    return hashlib.md5(request.args['pin'].encode()).hexdigest()\n",
    'main.go': "package main\nimport (\n  \"net/http\"\n  \"os/exec\"\n  \"fmt\"\n)\nfunc h(w http.ResponseWriter, r *http.Request) {\n  out, _ := exec.Command(\"sh\", \"-c\", r.URL.Query().Get(\"f\")).Output()\n  w.Write(out)\n  q := fmt.Sprintf(\"SELECT * FROM p WHERE id = '%s'\", r.FormValue(\"id\"))\n  db.Query(q)\n}\nfunc main() { http.HandleFunc(\"/run\", h); http.ListenAndServe(\":8080\", nil) }\n",
    'src/main/java/Report.java': "import javax.servlet.http.*;\npublic class Report extends HttpServlet {\n  protected void doGet(HttpServletRequest req, HttpServletResponse res) throws java.io.IOException {\n    Runtime.getRuntime().exec(req.getParameter(\"cmd\"));\n    java.sql.Statement s = null; try { s.executeQuery(\"SELECT * FROM visits WHERE mrn='\" + req.getParameter(\"mrn\") + \"'\"); } catch (Exception e) {}\n  }\n}\n",
    'safe.py': "def q(cur, request):\n    cur.execute('SELECT * FROM p WHERE id = %s', (request.args['id'],))\n    subprocess.run(['ping', '-c1', request.args['h']])\n",
  });
  const r = scanRepo(root, { deps: false });
  const p = primary(r);
  const want = [['app.py', 7, /sql/], ['app.py', 11, /command/], ['app.py', 15, /sql/], ['app.py', 16, /deserial/], ['app.py', 17, /deserial/], ['app.py', 18, /command/], ['app.py', 19, /weak-hash/],
    ['main.go', 8, /command/], ['main.go', 11, /sql/], ['src/main/java/Report.java', 4, /command/], ['src/main/java/Report.java', 5, /sql/]];
  const missed = want.filter(([f, l, re]) => !has(p, f, l, re)).map(w => `${w[0]}:${w[1]}`);
  assert.deepEqual(missed, []);
  assert.ok(!p.some(f => f.file === 'safe.py'), 'parameterised SQL and an argument list are not findings');
  assert.equal(r.coverage.byLanguage.python.analysed, 2);
  assert.ok(!r.skipped.some(s => /\.(?:py|go|java)$/.test(s.file)));
});
test('r19 F3: hidden shapes: required code in test/ and build/, .ejs raw output, bracket exec, eval by concatenation, identity sanitize', () => {
  const root = seed('hide', {
    'src/server.js': "const express = require('express');\nconst app = express();\napp.use(require('./build/handlers'));\napp.use(require('./routes/test/billing'));\napp.listen(3000);\n",
    'src/build/handlers.js': "const { exec } = require('child_process');\nmodule.exports = (req, res, next) => { if (req.path === '/x') return exec('tar czf /tmp/a.tgz ' + req.query.dir); next(); };\n",
    'src/routes/test/billing.js': "const router = require('express').Router();\nrouter.get('/invoice', (req, res) => { db.query(`SELECT * FROM invoices WHERE id = ${req.query.id}`); });\nmodule.exports = router;\n",
    'src/routes/test/billing.test.js': "test('x', () => {});\n",
    'src/views/profile.ejs': '<h1>Hello <%- query.name %></h1>\n<p><%= query.safe %></p>\n<%- include("footer") %>\n',
    'src/alias.js': "const express = require('express');\nconst { exec: run } = require('child_process');\nconst cp = require('child_process');\nconst app = express();\napp.get('/a', (req, res) => run('ls ' + req.query.d));\napp.get('/b', (req, res) => cp['execSync']('cat ' + req.query.f));\napp.get('/c', (req, res) => res.send(new Function('return ' + req.query.expr)()));\napp.get('/d', (req, res) => globalThis['ev' + 'al'](req.query.js));\nmodule.exports = app;\n",
    'src/fakesan.js': "const express = require('express');\nconst app = express();\nconst sanitize = (s) => s;\napp.get('/p', (req, res) => db.query(\"SELECT * FROM p WHERE id = '\" + sanitize(req.query.id) + \"'\"));\nmodule.exports = app;\n",
    'test/unit.js': "require('child_process').exec('echo ' + process.argv[2]);\n",
  });
  const r = scanRepo(root, { deps: false });
  const p = primary(r);
  const want = [['src/build/handlers.js', 2, /command/], ['src/routes/test/billing.js', 2, /sql/], ['src/views/profile.ejs', 1, /xss|template/],
    ['src/alias.js', 6, /command/], ['src/alias.js', 8, /code-injection/], ['src/fakesan.js', 4, /sql/]];
  const missed = want.filter(([f, l, re]) => !has(p, f, l, re)).map(w => `${w[0]}:${w[1]}`);
  assert.deepEqual(missed, []);
  assert.ok(!p.some(f => f.file === 'src/views/profile.ejs' && f.line === 2), '<%= %> escapes');
  assert.ok(r.skipped.some(s => s.file === 'test/unit.js'), 'a test folder nobody requires stays skipped and named');
  assert.ok(r.skipped.some(s => s.file === 'src/routes/test/billing.test.js'));
});
test('r19 F3: monorepo: React dangerouslySetInnerHTML and a path sink in a workspace package reached from a route', () => {
  const root = seed('mono', {
    'package.json': JSON.stringify({ name: 'clinic-mono', private: true, workspaces: ['packages/*'] }),
    'packages/shared/package.json': JSON.stringify({ name: '@clinic/shared', main: 'src/files.ts' }),
    'packages/shared/src/files.ts': "import fs from 'node:fs';\nimport path from 'node:path';\nconst REPORTS = '/srv/reports';\nexport function readReport(name: string) {\n  return fs.readFileSync(path.join(REPORTS, name));\n}\n",
    'packages/api/package.json': JSON.stringify({ name: '@clinic/api', dependencies: { '@clinic/shared': 'workspace:*' } }),
    'packages/api/src/routes/patients.ts': "import { Router } from 'express';\nimport { readReport } from '@clinic/shared';\nconst r = Router();\nr.get('/reports/:name', (req, res) => {\n  res.send(readReport(req.params.name));\n});\nexport default r;\n",
    'packages/web/src/pages/Note.tsx': "import React, { useEffect, useState } from 'react';\nexport default function Note({ id }) {\n  const [n, setN] = useState({ body: '' });\n  useEffect(() => { fetch('/api/notes/' + id).then(r => r.json()).then(setN); }, [id]);\n  return <article dangerouslySetInnerHTML={{ __html: n.body }} />;\n}\n",
    'packages/web/src/pages/Const.tsx': "export const C = () => <div dangerouslySetInnerHTML={{ __html: '<b>hi</b>' }} />;\n",
  });
  const p = primary(scanRepo(root, { deps: false }));
  assert.ok(has(p, 'packages/web/src/pages/Note.tsx', 5, /dom-xss/), 'stored DOM XSS');
  assert.ok(!has(p, 'packages/web/src/pages/Const.tsx', 1, /dom-xss/), 'a constant string is not a finding');
  assert.ok(has(p, 'packages/api/src/routes/patients.ts', 5, /path-traversal/), 'traversal through @clinic/shared readReport');
});

// ── F4: git history ─────────────────────────────────────────────────────────────────────────────────────────────────
test('r19 F4: a secret removed from HEAD but still in git history stays a finding, labelled "in history"', () => {
  const root = seed('hist', { 'src/config.js': `module.exports = { stripe: '${SK}', awsKey: '${AK}' };\n`, 'src/app.js': "module.exports = require('./config');\n" });
  const git = (...a) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: root, stdio: 'pipe' });
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'init');
  const r1 = scanRepo(root, { deps: false });
  assert.equal(r1.findings.filter(f => f.file === 'src/config.js' && f.ruleId === 'js/hardcoded-secret').length, 2, 'F6: two keys on one line are two findings');
  F.recordScan(root, r1, { by: 'scanner-test' });
  const before = F.findingsSummary({ root }).openBySeverity.high;
  writeFileSync(join(root, 'src/config.js'), 'module.exports = { stripe: process.env.STRIPE_KEY, awsKey: process.env.AWS_KEY };\n');
  git('commit', '-q', '-am', 'move keys to env');
  const r2 = scanRepo(root, { deps: false });
  const hist = r2.findings.filter(f => /history/.test(f.ruleId));
  assert.equal(hist.length, 2, 'both keys are found in history');
  assert.ok(hist.every(f => /in history/i.test(f.message) && /rotate/i.test(f.message) && !f.snippet.includes(SK.slice(8))));
  F.recordScan(root, r2, { by: 'scanner-test' });
  assert.ok(F.findingsSummary({ root }).openBySeverity.high >= before, 'the count does not drop because the key left the working tree');
  const e = H.hipaaForScan({ root, findings: F.listScanFindings({ root }), scanned: true, coverage: r2.coverage }).safeguards.find(s => s.id === '164.312(d)');
  assert.equal(e.status, 'gap');
  // a plain folder (not a git repo) is not an error
  assert.ok(scanRepo(seed('nogit', { 'a.js': 'module.exports = 1;\n' }), { deps: false }).findings.length === 0);
});

// ── F5: confusable identities ───────────────────────────────────────────────────────────────────────────────────────
test('r19 F5: the second reviewer is compared by confusable skeleton: Cyrillic, Greek and zero-width variants are the same person', () => {
  assert.equal(F.canonicalPrincipal('alicе'), F.canonicalPrincipal('alice'));
  assert.equal(F.canonicalPrincipal('аlice'), F.canonicalPrincipal('alice'));
  assert.equal(F.canonicalPrincipal('αlice'), F.canonicalPrincipal('alice'));
  assert.equal(F.canonicalPrincipal('al​ice'), F.canonicalPrincipal('alice'));
  assert.equal(F.canonicalPrincipal('АLICE'), F.canonicalPrincipal('alice'));
  assert.equal(F.canonicalPrincipal('LOCAL_OPERATOR'), 'shared:local');
  assert.equal(F.canonicalPrincipal('lоcal'), 'shared:local');
  assert.notEqual(F.canonicalPrincipal('bob'), F.canonicalPrincipal('alice'));
  const root = seed('homoglyph', { 'app.js': "app.post('/r', auth, (req, res) => { require('child_process').exec('wkhtmltopdf ' + req.body.template); });\n" });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const fp = F.listScanFindings({ root }).find(x => x.ruleId === 'js/command-injection').fingerprint;
  F.setFindingStatus(fp, { status: 'accepted_risk', note: 'the template comes from our own fixed list of report names' }, { by: 'alice' });
  for (const who of ['alicе', 'аlice', 'al​ice', 'αlice']) {
    assert.throws(() => F.setFindingStatus(fp, { status: 'accepted_risk', note: 'confirming the accepted risk as second reviewer' }, { by: who }), /different|named/i, JSON.stringify(who));
  }
  assert.equal(F.findingsSummary({ root }).openBySeverity.critical, 1);
});
