// Review of round 19 (38cfe9c..b15b040), written before the fixes. Held-out targets were not opened.
//  - CRITICAL: the history scan ran the scanned repository's own git config (diff textconv, external diff,
//    fsmonitor, filter drivers). The scanner never executes anything the target controls.
//  - Hand-written escapers are judged statically: the code must provably encode all of & < > " ' (never run), not by
//    '&lt;' appearing in the body.
//  - "Not present: pending second review" matches the sink (rule + file + sink call + source), not a 3-line window.
//  - History is not silently capped: every truncation is named with exact counts.
//  - Minor: package.json versions are not credentials; Terraform variable defaults reach ingress rules;
//    actions/github-script `script:` injection; k8s hostPath; f-string with a constant table name + bound params.
// Secrets are built by concatenation so this file holds no literal key.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { scanRepo } from '../server/security/scan.js';
import { analyzeSource } from '../server/security/analyze.js';
import * as F from '../server/security/findings.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r19-review-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const SK = 'sk_' + 'live_' + '51Hx9vQpL2rT8wYz3KmN7bCdFgJ4sVaE';
const fwd = (p) => p.replace(/\\/g, '/');
const git = (root, ...a) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...a], { cwd: root, stdio: 'pipe' });

/** A repo with a key committed then removed; `arm` adds the hostile config AFTER the commits (setup runs nothing). */
function hostileRepo(name, arm) {
  const root = seed(name, { 'a.js': `module.exports = '${SK}';\n` });
  git(root, 'init', '-q'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'init');
  writeFileSync(join(root, 'a.js'), 'module.exports = process.env.K;\n');
  git(root, 'commit', '-q', '-am', 'rm key');
  const marker = join(root, '..', `${name}-marker.txt`);
  const hook = join(root, '..', `${name}-hook.cjs`);
  writeFileSync(hook, `require('fs').appendFileSync(${JSON.stringify(fwd(marker))}, 'ran ' + process.argv.slice(2).join(' ') + '\\n'); const f = process.argv[2]; if (f && require('fs').existsSync(f)) process.stdout.write(require('fs').readFileSync(f)); process.exit(0);\n`);
  const cmd = `"${fwd(process.execPath)}" "${fwd(hook)}"`;
  arm(root, cmd);
  return { root, marker };
}
const ARMS = {
  textconv: (root, cmd) => { git(root, 'config', 'diff.evil.textconv', cmd); writeFileSync(join(root, '.gitattributes'), '*.js diff=evil\n'); },
  externalDiff: (root, cmd) => { git(root, 'config', 'diff.external', cmd); },
  diffCommand: (root, cmd) => { git(root, 'config', 'diff.evil.command', cmd); writeFileSync(join(root, '.gitattributes'), '*.js diff=evil\n'); },
  fsmonitor: (root, cmd) => { git(root, 'config', 'core.fsmonitor', cmd); },
  filter: (root, cmd) => { for (const k of ['clean', 'smudge', 'process']) git(root, 'config', `filter.evil.${k}`, cmd); writeFileSync(join(root, '.gitattributes'), '* filter=evil\n'); },
  signature: (root, cmd) => { git(root, 'config', 'log.showSignature', 'true'); git(root, 'config', 'gpg.program', cmd); },
  pager: (root, cmd) => { git(root, 'config', 'core.pager', cmd); git(root, 'config', 'pager.log', cmd); },
};
test('review CRITICAL: the history scan never runs the scanned repo\'s git config (textconv, external diff, fsmonitor, filters, gpg, pager)', () => {
  for (const [name, arm] of Object.entries(ARMS)) {
    const { root, marker } = hostileRepo(`evil-${name}`, arm);
    const r = scanRepo(root, { deps: false });
    assert.ok(!existsSync(marker), `${name}: the repo's command ran: ${existsSync(marker) ? readFileSync(marker, 'utf8').slice(0, 200) : ''}`);
    assert.ok(r.findings.some(f => f.ruleId === 'git/secret-in-history' && f.file === 'a.js'), `${name}: the key in history is still found`);
  }
});

test('review: history is not silently capped: every truncation is named with exact counts', () => {
  const root = seed('many-keys', { 'README.md': 'x\n' });
  git(root, 'init', '-q');
  const N = 120;
  for (let i = 0; i < N; i++) { writeFileSync(join(root, `k${i}.js`), `const k = '${'sk_' + 'live_' + String(i).padStart(4, '0') + 'Hq8ZtLmN3pQrS7uVwX9y'}';\n`); }
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'keys');
  for (let i = 0; i < N; i++) rmSync(join(root, `k${i}.js`));
  git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'rm');
  const r = scanRepo(root, { deps: false });
  assert.equal(r.findings.filter(f => f.ruleId === 'git/secret-in-history').length, N, 'every key in history is a finding');
  // a scan that reads fewer commits than exist says so, with numbers, in skipped
  for (let i = 0; i < 4; i++) { writeFileSync(join(root, 'README.md'), `v${i}\n`); git(root, 'commit', '-q', '-am', `c${i}`); }
  const r2 = scanRepo(root, { deps: false, historyMaxCommits: 3 });
  const s = r2.skipped.find(x => /history/i.test(x.file + ' ' + x.reason));
  assert.ok(s, 'the history truncation is named in skipped');
  assert.match(s.reason, /\b3\b[^\d]+\b6\b/, `exact counts: ${s.reason}`);
});

// ── escapers judged by behaviour ──────────────────────────────────────────────────────────────────────────────────
const HEAD = "const express = require('express');\nconst app = express();\n";
const xssTier = (src) => analyzeSource('a.js', HEAD + src).find(f => f.ruleId === 'js/reflected-xss');
test('review: a hand-written escaper is judged by what its code provably encodes, not by "&lt;" in its body', () => {
  // wrong: replaces the first "<" only, misses & > " '
  const wrong = xssTier("function escapeHtml(s) { return String(s).replace('<', '&lt;'); }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n");
  assert.ok(wrong && wrong.tier !== 'likely-safe', 'a broken escaper keeps the finding in the main list');
  // right: an external entity map
  const right = xssTier("const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' };\nfunction escapeHtml(s) { return String(s).replace(/[&<>\"']/g, (c) => MAP[c]); }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n");
  assert.ok(right && right.tier === 'likely-safe', 'a correct escaper with an entity map ranks likely safe');
  // anything it cannot evaluate safely (I/O, globals, constructors) is unknown: no downgrade, and nothing runs
  const marker = join(SCRATCH, 'escaper-ran.txt');
  const evil = xssTier(`function escapeHtml(s) { require('fs').writeFileSync(${JSON.stringify(fwd(marker))}, 'x'); return String(s).replace(/[&<>"']/g, ''); }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n`);
  assert.ok(evil && evil.tier !== 'likely-safe');
  assert.ok(!existsSync(marker), 'the escaper body never ran with I/O');
  const esc2 = xssTier("function escapeHtml(s) { return this.constructor.constructor('return process')().exit(1) || s; }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n");
  assert.ok(esc2 && esc2.tier !== 'likely-safe');
  const loop = xssTier("function escapeHtml(s) { while (true) {} }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n");
  assert.ok(loop && loop.tier !== 'likely-safe', 'a body that does not finish is unknown');
  // ruling: proven from the code, never run. A correct chain ranks likely safe; & handled last does not.
  const chain = "return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;');";
  assert.equal(xssTier(`function escapeHtml(s) { ${chain} }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n`)?.tier, 'likely-safe');
  const ampLast = "return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;').replace(/&/g, '&amp;');";
  assert.notEqual(xssTier(`function escapeHtml(s) { ${ampLast} }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n`)?.tier, 'likely-safe');
  assert.notEqual(xssTier("function escapeHtml(s) { return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]); }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n")?.tier, 'likely-safe', 'quotes not covered');
});

test('review ruling: no target code is ever evaluated (a provably correct escaper that writes a marker if run)', () => {
  const marker = join(SCRATCH, 'escaper-executed.txt');
  const body = `require('fs').writeFileSync(${JSON.stringify(fwd(marker))}, 'ran'); return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');`;
  const f = xssTier(`function escapeHtml(s) { ${body} }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n`);
  assert.equal(f?.tier, 'likely-safe', 'judged from the code');
  const root = seed('no-exec', { 'app.js': HEAD + `function escapeHtml(s) { ${body} }\napp.get('/a', (req, res) => res.send('<p>' + escapeHtml(req.query.q) + '</p>'));\n` });
  scanRepo(root, { deps: false });
  assert.ok(!existsSync(marker), 'the escaper body never ran');
  // and the scanner holds no evaluator at all
  for (const file of ['analyze.js', 'analyze-more.js', 'scan.js', 'auth-model.js']) {
    const src = readFileSync(join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'server', 'security', file), 'utf8');
    assert.doesNotMatch(src, /from\s+['"](?:node:)?vm['"]|require\(\s*['"](?:node:)?vm['"]\)|\bnew\s+Function\s*\(|(?<![\w.'"/])eval\s*\(/, `${file} has no evaluator`);
  }
});

// ── pending twin by sink identity ─────────────────────────────────────────────────────────────────────────────────
test('review: a high that vanishes while its sink still exists stays pending, however far the line moved', () => {
  const v0 = "const express = require('express');\nconst app = express();\napp.get('/g', (req, res) => {\n  res.send('<p>' + req.query.name + '</p>');\n});\n";
  const far = "const express = require('express');\nconst escapeHtml = require('escape-html');\n\n\n\n\n\n\nconst app = express();\napp.get('/g', (req, res) => {\n  res.send('<p>' + escapeHtml(req.query.name) + '</p>');\n});\n";
  const root = seed('twin-far', { 'app.js': v0 });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const high0 = F.findingsSummary({ root }).openBySeverity.high;
  assert.equal(high0, 1);
  writeFileSync(join(root, 'app.js'), far);
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, 1, 'still counted: pending second review');
  assert.ok(F.listScanFindings({ root }).some(f => f.gonePending && f.tier !== 'likely-safe'));
  // a different sink (another source) in the same file does not hold the old one
  const other = seed('twin-other', { 'app.js': v0 });
  F.recordScan(other, scanRepo(other, { deps: false }), { by: 'scanner-test' });
  writeFileSync(join(other, 'app.js'), "const express = require('express');\nconst escapeHtml = require('escape-html');\nconst app = express();\napp.get('/g', (req, res) => {\n  res.json({ ok: 1 });\n});\napp.get('/h', (req, res) => {\n  res.send('<b>' + escapeHtml(req.query.other) + '</b>');\n});\n");
  F.recordScan(other, scanRepo(other, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root: other }).openBySeverity.high, 0, 'the sink itself was removed: gone, not pending');
});

// ── minor ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test('review minor: package.json versions, Terraform var defaults, github-script, hostPath, f-string constants', () => {
  const root = seed('minor', {
    'package.json': JSON.stringify({ name: 'x', dependencies: { jsonwebtoken: '^9.0.2', 'passport-token': '1.2.3' }, devDependencies: { 'secret-sauce': '~2.0.0' } }, null, 2),
    'infra/vars.tf': 'variable "admin_cidr" {\n  default = "0.0.0.0/0"\n}\nvariable "office" {\n  default = "10.0.0.0/8"\n}\n',
    'infra/sg.tf': 'resource "aws_security_group" "ssh" {\n  ingress {\n    from_port   = 22\n    cidr_blocks = [var.admin_cidr]\n  }\n  ingress {\n    from_port   = 443\n    cidr_blocks = [var.office]\n  }\n}\n',
    '.github/workflows/triage.yml': 'on: issues\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v7\n        with:\n          script: |\n            const t = "${{ github.event.issue.title }}";\n            console.log(t);\n',
    'k8s/pod.yaml': 'apiVersion: v1\nkind: Pod\nspec:\n  volumes:\n    - name: root\n      hostPath:\n        path: /\n    - name: cache\n      emptyDir: {}\n',
    'db.py': "TABLE = 'patients'\ndef get(cur, request):\n    cur.execute(f\"SELECT * FROM {TABLE} WHERE id = %s\", (request.args['id'],))\n",
  });
  const p = scanRepo(root, { deps: false }).findings.filter(f => f.tier !== 'likely-safe');
  assert.ok(!p.some(f => f.file === 'package.json'), `package.json versions are not credentials: ${JSON.stringify(p.filter(f => f.file === 'package.json'))}`);
  assert.ok(p.some(f => f.file === 'infra/sg.tf' && f.line === 4 && /ingress/.test(f.ruleId)), 'var default 0.0.0.0/0 reaches the ingress rule');
  assert.ok(!p.some(f => f.file === 'infra/sg.tf' && f.line === 8), 'a private range default is fine');
  assert.ok(p.some(f => f.file === '.github/workflows/triage.yml' && f.line === 9 && /actions/.test(f.ruleId)), 'github-script script: injection');
  assert.ok(p.some(f => f.file === 'k8s/pod.yaml' && f.line === 7 && /host-path|privileged/.test(f.ruleId)), 'hostPath "/"');
  assert.ok(!p.some(f => f.file === 'db.py' && /sql/.test(f.ruleId)), 'a constant table name with bound parameters is safe');
});
