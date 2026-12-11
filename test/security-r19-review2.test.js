// Second review of round 19 (38cfe9c..8a6b743), written before the fixes. Held-out targets were not opened.
//  1. A finding that disappears while its sink is unchanged stays pending (sink site = rule + enclosing function +
//     callee + occurrence), whatever the source spelling became.
//  2-3. Nothing is skipped silently: long lines are scanned in windows, NUL-bearing text blobs in history are read,
//     a `// integrity` comment no longer hides a key, long config lines are read.
//  4. 0 of N code files analysed is "not assessed" even when a config file was read.
//  Recall: GraphQL resolver args, Bun/Response HTML, FastAPI fake Depends + SSRF, gin path, JAX-RS path, Pulumi.
//  Precision: Set allow-list before fetch, local-path redirect check, Helm digest-pinned images.
//  Minor: computed exec names, Reflect.apply on child_process, submodules named.
// Secrets are built by concatenation so this file holds no literal key.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { scanRepo } from '../server/security/scan.js';
import * as F from '../server/security/findings.js';
import * as H from '../server/security/hipaa.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r19-review2-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const SK = 'sk_' + 'live_' + '51Hx9vQpL2rT8wYz3KmN7bCdFgJ4sVaE';
const GH = 'gh' + 'p_' + 'Zq8Lm3Vt7Xk2Rw9Np4Hs6Jd1Fb5Gc0Ya8Ue3';
const git = (root, ...a) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...a], { cwd: root, stdio: 'pipe' });
const main = (r) => r.findings.filter(f => f.tier !== 'likely-safe');
const has = (list, file, re, line) => list.some(f => f.file === file && re.test(f.ruleId) && (line == null || f.line === line));

// ── 1. sink identity survives source rewrites ────────────────────────────────────────────────────────────────────
test('review2: a high whose sink is unchanged stays counted when only its source spelling changes', () => {
  const V1 = "const express = require('express'); const app = express(); const db = require('./db');\napp.get('/u', (req, res) => {\n  db.query(\"SELECT * FROM u WHERE id = '\" + req.query.id + \"'\");\n});\n";
  const variants = {
    destructure: V1.replace("(req, res) => {\n", "({ query }, res) => {\n").replace('req.query.id', 'query.id'),
    concat: V1.replace(`"SELECT * FROM u WHERE id = '" + req.query.id + "'"`, `"SELECT * FROM u WHERE id = '".concat(req.query.id, "'")`),
    join: V1.replace(`"SELECT * FROM u WHERE id = '" + req.query.id + "'"`, `["SELECT * FROM u WHERE id = '", req.query.id, "'"].join('')`),
    cast: V1.replace('req.query.id', 'String(req.query.id)'),
    // a source the scanner cannot follow (a helper from a package): the finding vanishes, the sink does not
    opaque: V1.replace("const db = require('./db');", "const db = require('./db'); const { idOf } = require('some-pkg');").replace('req.query.id', 'idOf(req)'),
  };
  for (const [name, v2] of Object.entries(variants)) {
    const root = seed(`site-${name}`, { 'app.js': V1, 'db.js': 'module.exports = { query() {} };\n' });
    F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
    assert.equal(F.findingsSummary({ root }).openBySeverity.high, 1, name);
    writeFileSync(join(root, 'app.js'), v2);
    F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
    assert.ok(F.findingsSummary({ root }).openBySeverity.high >= 1, `${name}: still counted (found again, or pending second review)`);
  }
  // the sink itself removed: gone
  const root = seed('site-removed', { 'app.js': V1, 'db.js': 'module.exports = { query() {} };\n' });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  writeFileSync(join(root, 'app.js'), "const express = require('express'); const app = express();\napp.get('/u', (req, res) => {\n  res.json({});\n});\n");
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, 0);
});
test('review2 recall: destructured Express request, .concat() and [].join("") build SQL from request input', () => {
  const r = scanRepo(seed('build-shapes', {
    'a.js': "app.get('/a', ({ query }, res) => { db.query(\"SELECT * FROM u WHERE id = '\" + query.id + \"'\"); });\n",
    'b.js': "app.get('/b', (req, res) => { db.query(\"SELECT * FROM u WHERE id = '\".concat(req.query.id, \"'\")); });\n",
    'c.js': "app.get('/c', (req, res) => { db.query([\"SELECT * FROM u WHERE id = '\", req.query.id, \"'\"].join('')); });\n",
  }), { deps: false });
  for (const f of ['a.js', 'b.js', 'c.js']) assert.ok(has(main(r), f, /sql-injection/), f);
});

// ── 2-3. nothing skipped silently ────────────────────────────────────────────────────────────────────────────────
test('review2: long lines, NUL-bearing history blobs, `// integrity` comments and long config lines are read', () => {
  const pad = 'x'.repeat(4100);
  const root = seed('nohide', {
    'src/long.js': `const k = '${SK}'; /* ${'z'.repeat(5000)} */\nmodule.exports = k;\n`,
    'src/integrity.js': `const k = '${SK}'; // integrity\nmodule.exports = k;\n`,
    'docs/notes.md': `token: ${GH} ${pad}\n`,
    'nb/min.ipynb': JSON.stringify({ cells: [{ cell_type: 'code', source: [`key = "${GH}"  # ${pad}`] }], nbformat: 4 }),
    'conf/app.yml': `db_password: "S3cr3t-Pr0d-qqqqqqqqqq" # ${'y'.repeat(2100)}\n`,
    'web/index.html': '<script src="x.js" integrity="sha384-oqVuAfXRKap7fdgcCY5uykM6+R9GqQ8K/uxy9rx7HNQlGYl1kPzQho1wx4JwY8wC"></script>\n',
  });
  const r = scanRepo(root, { deps: false, history: false });
  for (const f of ['src/long.js', 'src/integrity.js', 'docs/notes.md', 'nb/min.ipynb']) assert.ok(r.findings.some(x => x.file === f && /secret/.test(x.ruleId)), `${f}: key found`);
  assert.ok(r.findings.some(x => x.file === 'conf/app.yml' && /credential/.test(x.ruleId)), 'long config line read');
  assert.ok(!r.findings.some(x => x.file === 'web/index.html'), 'an SRI integrity hash is not a secret');
  // history: a key on a >4000-char line and a key in a blob with one NUL byte
  const h = seed('hist-nohide', { 'long.js': `module.exports = '${SK}'; /* ${'z'.repeat(4100)} */\n`, 'zero.js': `module.exports = '${GH}';\n// \u0000\n` });
  git(h, 'init', '-q'); git(h, 'add', '-A'); git(h, 'commit', '-q', '-m', 'k');
  for (const f of ['long.js', 'zero.js']) writeFileSync(join(h, f), 'module.exports = process.env.K;\n');
  git(h, 'commit', '-q', '-am', 'rm');
  const rh = scanRepo(h, { deps: false });
  for (const f of ['long.js', 'zero.js']) assert.ok(rh.findings.some(x => x.ruleId === 'git/secret-in-history' && x.file === f), `history ${f}`);
});
test('review2: submodules are named as not read', () => {
  const root = seed('submod', { '.gitmodules': '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n', 'a.js': '1;\n' });
  const r = scanRepo(root, { deps: false, history: false });
  assert.ok(r.skipped.some(s => s.file.startsWith('vendor/lib') && /submodule/i.test(s.reason)));
});

// ── 4. HIPAA ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('review2: 0 of N code files analysed is "not assessed", even with a config file read', () => {
  const root = seed('hipaa-rb', { 'app/a.rb': 'class A; end\n', 'web/x.php': '<?php echo 1;\n', 'config/app.yml': 'port: 80\n' });
  const r = scanRepo(root, { deps: false, history: false });
  const m = H.hipaaForScan({ root, findings: r.findings, scanned: true, coverage: r.coverage });
  for (const id of ['164.312(a)(1)', '164.312(c)(1)', '164.312(d)', '164.312(e)(1)']) assert.equal(m.safeguards.find(s => s.id === id).status, 'not-assessed', id);
});

// ── recall ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('review2 recall: GraphQL resolvers, Bun Response HTML, FastAPI, gin, JAX-RS, Pulumi', () => {
  const r = scanRepo(seed('recall', {
    'gql.js': "const resolvers = {\n  Query: {\n    patient: (_, args, ctx) => ctx.db.query(`SELECT * FROM p WHERE id = '${args.id}'`),\n    report: async (parent, { name }) => fs.readFileSync(path.join('/srv/r', name)),\n  },\n};\nmodule.exports = resolvers;\n",
    'bun.ts': "Bun.serve({\n  fetch(req) {\n    const q = new URL(req.url).searchParams.get('q');\n    return new Response('<h1>' + q + '</h1>', { headers: { 'Content-Type': 'text/html' } });\n  },\n});\n",
    'api.py': "from fastapi import FastAPI, Depends\nimport httpx, requests\napp = FastAPI()\ndef current_user(token: str = ''):\n    return {'name': 'anon'}\n@app.delete('/patients/{pid}')\ndef delete_patient(pid: int, user=Depends(current_user)):\n    db.delete(pid)\n@app.get('/fetch')\ndef fetch(url: str):\n    return requests.get(url).text\n@app.get('/fetch2')\nasync def fetch2(target: str):\n    async with httpx.AsyncClient() as c:\n        return (await c.get(target)).text\n",
    'files.go': "package main\nimport (\n  \"os\"\n  \"path/filepath\"\n  \"github.com/gin-gonic/gin\"\n)\nfunc get(c *gin.Context) {\n  f, _ := os.Open(filepath.Join(\"/srv/files\", c.Param(\"name\")))\n  defer f.Close()\n}\n",
    'Res.java': "import javax.ws.rs.*;\nimport java.nio.file.*;\n@Path(\"/files\")\npublic class Res {\n  @GET @Path(\"{name}\")\n  public byte[] get(@PathParam(\"name\") String name) throws Exception {\n    return Files.readAllBytes(Paths.get(\"/srv/files\", name));\n  }\n}\n",
    'infra/index.ts': "import * as aws from '@pulumi/aws';\nconst b = new aws.s3.Bucket('phi', { acl: 'public-read' });\nconst sg = new aws.ec2.SecurityGroup('ssh', {\n  ingress: [{ protocol: 'tcp', fromPort: 22, toPort: 22, cidrBlocks: ['0.0.0.0/0'] }],\n});\n",
  }), { deps: false, history: false });
  const p = main(r);
  const want = [['gql.js', /sql-injection/, 3], ['gql.js', /path-traversal/, 4], ['bun.ts', /xss/, 4], ['api.py', /missing-auth/, 6], ['api.py', /ssrf/, 11], ['api.py', /ssrf/, 15],
    ['files.go', /path-traversal/, 8], ['Res.java', /path-traversal/, 7], ['infra/index.ts', /public-storage/, 2], ['infra/index.ts', /open-ingress/, 4]];
  const missed = want.filter(([f, re, l]) => !has(p, f, re, l)).map(w => `${w[0]}:${w[2]} ${w[1]}`);
  assert.deepEqual(missed, []);
});

// ── precision ────────────────────────────────────────────────────────────────────────────────────────────────────
test('review2 precision: Set allow-list before fetch, local-path redirect check, Helm digest-pinned image', () => {
  const r = scanRepo(seed('precision', {
    'ssrf.js': "const ALLOWED = new Set(['https://lab.example/api', 'https://pharm.example/api']);\napp.get('/p', async (req, res) => {\n  const u = req.query.u;\n  if (!ALLOWED.has(u)) return res.status(400).end();\n  res.json(await (await fetch(u)).json());\n});\n",
    'redir.js': "app.get('/login/done', (req, res) => {\n  const next = String(req.query.next || '/');\n  if (!next.startsWith('/') || next.startsWith('//')) return res.redirect('/');\n  res.redirect(next);\n});\n",
    'chart/templates/deploy.yaml': 'spec:\n  containers:\n    - name: api\n      image: "{{ .Values.image.repository }}@{{ .Values.image.digest }}"\n    - name: side\n      image: "registry.example/side@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"\n',
  }), { deps: false, history: false });
  const p = main(r);
  assert.ok(!has(p, 'ssrf.js', /ssrf/), 'a Set allow-list that rejects first');
  assert.ok(!has(p, 'redir.js', /redirect/), 'a local-path check that rejects //');
  assert.ok(!has(p, 'chart/templates/deploy.yaml', /unpinned/), 'digest-pinned images');
});

// ── minor ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('review2 minor: computed exec names and Reflect.apply on child_process', () => {
  const r = scanRepo(seed('computed', {
    'indirect.js': "const express = require('express'); const app = express(); const cp = require('child_process');\nconst m = 'ex' + 'ec';\napp.get('/c', (req, res) => { cp[m]('ls ' + req.query.d); });\n",
    'reflect.js': "const express = require('express'); const app = express(); const cp = require('child_process');\napp.get('/c', (req, res) => { Reflect.apply(cp.exec, cp, ['ls ' + req.query.d]); });\n",
  }), { deps: false, history: false });
  assert.ok(has(main(r), 'indirect.js', /command-injection/, 3));
  assert.ok(has(main(r), 'reflect.js', /command-injection/, 2));
});

// ── re-review of 9d9d43d ─────────────────────────────────────────────────────────────────────────────────────────
test('review2b: bracket-access source plus the same sink moved into a renamed function stays counted', () => {
  const V1 = "const db = require('./db');\nfunction getUser(req, res) {\n  db.query(\"SELECT * FROM u WHERE id = '\" + req.query.id + \"'\");\n}\nmodule.exports = { getUser };\n";
  const V2 = "const db = require('./db');\nfunction listUser(req, res) {\n  db.query(\"SELECT * FROM u WHERE id = '\" + req['query']['id'] + \"'\");\n}\nmodule.exports = { listUser };\n";
  const root = seed('rename-bracket', { 'app.js': V1, 'db.js': 'module.exports = { query() {} };\n' });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, 1);
  writeFileSync(join(root, 'app.js'), V2);
  const r2 = scanRepo(root, { deps: false });
  assert.ok(has(main(r2), 'app.js', /sql-injection/, 3), 'req[\'query\'][\'id\'] is request input');
  F.recordScan(root, r2, { by: 'scanner-test' });
  assert.ok(F.findingsSummary({ root }).openBySeverity.high >= 1, 'still counted');
  // the source the scanner cannot follow, in a renamed function: the same sink shape keeps the old finding pending
  const V3 = V2.replace("req['query']['id']", 'opaque(req)').replace("const db = require('./db');", "const db = require('./db'); const { opaque } = require('pkg');");
  const root3 = seed('rename-opaque', { 'app.js': V1, 'db.js': 'module.exports = { query() {} };\n' });
  F.recordScan(root3, scanRepo(root3, { deps: false }), { by: 'scanner-test' });
  writeFileSync(join(root3, 'app.js'), V3);
  F.recordScan(root3, scanRepo(root3, { deps: false }), { by: 'scanner-test' });
  assert.equal(F.findingsSummary({ root: root3 }).openBySeverity.high, 1, 'pending second review');
  assert.ok(F.listScanFindings({ root: root3 }).some(f => f.gonePending));
});
test('review2b precision: fixed-URL table, filepath.Base earlier, Java normalize + startsWith on separate lines rank likely safe', () => {
  const r = scanRepo(seed('precision2', {
    'u.js': "const URLS = { lab: 'https://lab.example/api', rx: 'https://rx.example/api' };\napp.get('/p', async (req, res) => { res.json(await (await fetch(URLS[req.query.k])).json()); });\n",
    'f.go': "package main\nimport (\"os\"; \"path/filepath\"; \"github.com/gin-gonic/gin\")\nfunc get(c *gin.Context) {\n  name := filepath.Base(c.Param(\"name\"))\n  f, _ := os.Open(filepath.Join(\"/srv/files\", name))\n  defer f.Close()\n}\n",
    'R.java': "public class R {\n  public byte[] get(@PathParam(\"name\") String name) throws Exception {\n    Path p = Paths.get(\"/srv/files\").resolve(name).normalize();\n    if (!p.startsWith(Paths.get(\"/srv/files\"))) throw new SecurityException(\"bad\");\n    return Files.readAllBytes(p);\n  }\n}\n",
  }), { deps: false, history: false });
  for (const [file, re] of [['u.js', /ssrf/], ['f.go', /path-traversal/], ['R.java', /path-traversal/]]) {
    const f = r.findings.find(x => x.file === file && re.test(x.ruleId));
    assert.ok(f, `${file}: still listed`); assert.equal(f.tier, 'likely-safe', file);
  }
});
