// security.scan: every rule fires on a small vulnerable fixture and stays quiet on its safe twin; SARIF validates; the
// fleet tool is read-only. Fixtures are written at run time (secret-shaped strings are spliced so this file holds none).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanRepo } from '../server/security/scan.js';
import { analyzeSource, analyzeConfig } from '../server/security/analyze.js';
import { toSarif, validateSarif } from '../server/security/sarif.js';
import { compareVersions, inRange, scanDependencies } from '../server/security/deps.js';
import { RULES } from '../server/security/rules.js';
import { createFleetTools } from '../server/fleet/tools.js';
import { needsApproval } from '../server/fleet/tool-select.js';

const ids = (src, opts) => analyzeSource('x.js', src, opts).map(f => f.ruleId);
const has = (src, id, opts) => ids(src, opts).includes(id);
// round 19 ruling: a sanitizer (Number, parseInt, escapers) only ranks a finding likely safe, it never removes it
const hasPrimary = (src, id, opts) => analyzeSource('x.js', src, opts).some(f => f.ruleId === id && f.tier !== 'likely-safe');
const likelySafeOf = (src, id) => analyzeSource('x.js', src).find(f => f.ruleId === id && f.tier === 'likely-safe');

const CASES = [
  // [rule, vulnerable, safe twin]
  ['js/sql-injection',
    "app.get('/u', (req, res) => { db.query(`SELECT * FROM users WHERE name = '${req.query.name}'`); });",
    "app.get('/u', (req, res) => { db.query('SELECT * FROM users WHERE name = ?', [req.query.name]); });"],
  ['js/sql-injection',
    "app.post('/u', (req, res) => { const n = req.body.name; pool.query(\"SELECT * FROM t WHERE n = '\" + n + \"'\"); });",
    "app.post('/u', (req, res) => { const n = Number(req.body.id); pool.query('SELECT * FROM t WHERE id = ' + n); });"],
  ['js/nosql-injection',
    "app.get('/o/:id', (req, res) => { col.find({ $where: `this.orderId === '${req.params.id}'` }); });",
    "app.get('/o/:id', (req, res) => { col.find({ orderId: String(req.params.id) }); });"],
  ['js/command-injection',
    "import { exec } from 'node:child_process'; app.get('/p', (req, res) => { exec('ping -c1 ' + req.query.host, () => {}); });",
    "import { execFile } from 'node:child_process'; app.get('/p', (req, res) => { execFile('ping', ['-c1', req.query.host], () => {}); });"],
  ['js/path-traversal',
    "app.get('/f', (req, res) => { const name = req.query.file; res.send(fs.readFileSync('/data/' + name)); });",
    "app.get('/f', (req, res) => { const name = path.basename(req.query.file); res.send(fs.readFileSync(path.join('/data', 'fixed.txt'))); });"],
  ['js/path-traversal',
    "app.get('/d', ({ params }, res) => { res.sendFile(path.resolve('pub/', params.file)); });\nconst h = ({ params }: Request, res) => { const f = params.file; res.sendFile(f); };",
    "app.get('/d', (req, res) => { res.sendFile(path.resolve('pub/', 'index.html')); });"],
  ['js/ssrf',
    "app.post('/img', async (req, res) => { const r = await fetch(req.body.url); res.end('ok'); });",
    "app.post('/img', async (req, res) => { const r = await fetch('https://cdn.example.com/logo.png'); res.end('ok'); });"],
  ['js/code-injection',
    "app.post('/calc', (req, res) => { const out = eval(req.body.expr); res.json({ out }); });",
    "app.post('/calc', (req, res) => { const out = JSON.parse(req.body.expr); res.json({ out }); });"],
  ['js/code-injection',
    "const run = ({ body }: Request, res) => { const sandbox = { code: body.code }; vm.runInContext('safeEval(code)', sandbox); };",
    "const run = ({ body }: Request, res) => { vm.runInContext('1 + 1', {}); };"],
  ['js/unsafe-eval',
    "function f(expression) { return eval(expression); }",
    "function f() { return new Function('return 1')(); }"],
  ['js/reflected-xss',
    "app.get('/hi', (req, res) => { res.send('<h1>Hello ' + req.query.name + '</h1>'); });",
    "app.get('/hi', (req, res) => { res.json({ name: req.query.name }); });"],
  ['js/dom-xss',
    "function show(el, v) { el.innerHTML = v; }",
    "function show(el, v) { el.textContent = v; el.innerHTML = ''; }"],
  ['js/dom-xss',
    "this.html = this.sanitizer.bypassSecurityTrustHtml(item.description);",
    "this.html = this.sanitizer.bypassSecurityTrustHtml('<b>static</b>');"],
  ['js/open-redirect',
    "app.get('/go', (req, res) => { res.redirect(req.query.to); });",
    "app.get('/go', (req, res) => { res.redirect('/home'); });"],
  ['js/xxe',
    "app.post('/x', ({ file }: Request, res) => { const xml = file.buffer.toString(); parseXmlString(xml); });",
    "app.post('/x', (req, res) => { parseXmlString('<a/>'); });"],
  ['js/hardcoded-secret',
    "const h = crypto.createHmac('sha256', 'pa4qacea4VK9t9nGv7yZtwmj');",
    "const h = crypto.createHmac('sha256', process.env.HMAC_KEY);"],
  ['js/hardcoded-secret',
    "app.use(cookieParser('kekse'));",
    "app.use(cookieParser(process.env.COOKIE_SECRET));"],
  ['js/hardcoded-secret',
    `const key = '${'AKIA' + 'ABCDEFGHIJKLMNOP'}';`,
    "const key = 'AKIA_PLACEHOLDER_NOT_A_KEY';"],
  ['js/high-entropy-secret',
    "const apiToken = 'q8Zr3vT1xK9mB7nL2pD5sW0yH4cJ6fG';",
    "const apiToken = process.env.API_TOKEN || 'change-me-please-now';"],
  ['jwt/none-algorithm',
    "jwt.verify(t, k, { algorithms: ['HS256', 'none'] });",
    "jwt.verify(t, k, { algorithms: ['HS256'] });"],
  ['jwt/weak-secret',
    "const t = jwt.sign({ id: 1 }, 'secret', { expiresIn: '1h' });",
    "const t = jwt.sign({ id: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });"],
  ['jwt/no-algorithm-pin',
    "const mw = expressJwt({ secret: pub });",
    "const mw = expressJwt({ secret: pub, algorithms: ['RS256'] });"],
  ['jwt/ignore-expiration',
    "jwt.verify(t, k, { algorithms: ['HS256'], ignoreExpiration: true });",
    "jwt.verify(t, k, { algorithms: ['HS256'] });"],
  ['js/weak-hash',
    "const d = crypto.createHash('md5').update(x).digest('hex');",
    "const d = crypto.createHash('sha256').update(x).digest('hex');"],
  ['tls/verification-disabled',
    "const agent = new https.Agent({ rejectUnauthorized: false });",
    "const agent = new https.Agent({ rejectUnauthorized: true, ca: fs.readFileSync(CA) });"],
  ['tls/weak-protocol',
    "const server = https.createServer({ key, cert, minVersion: 'TLSv1' }, app);",
    "const server = https.createServer({ key, cert, minVersion: 'TLSv1.2' }, app);"],
  ['tls/plaintext-http',
    "const r = await axios.get('http://lab-gateway.internal/results?mrn=' + mrn);",
    "const r = await axios.get('https://lab-gateway.internal/results?mrn=' + mrn);"],
  ['js/prototype-pollution',
    "app.post('/p', auth, (req, res) => { const cfg = {}; cfg[req.body.section][req.body.key] = req.body.value; res.end(); });",
    "app.post('/p', auth, (req, res) => { const cfg = new Map(); cfg.set(String(req.body.key), String(req.body.value)); res.end(); });"],
  ['js/cors-reflected-origin',
    "app.use((req, res, next) => { res.setHeader('Access-Control-Allow-Origin', req.headers.origin); res.setHeader('Access-Control-Allow-Credentials', 'true'); next(); });",
    "app.use((req, res, next) => { res.setHeader('Access-Control-Allow-Origin', 'https://app.example.com'); next(); });"],
  ['js/cors-wildcard',
    "app.use(cors());",
    "app.use(cors({ origin: 'https://app.example.com' }));"],
  ['js/directory-listing',
    "app.use('/ftp', serveIndex('ftp', { icons: true }));",
    "app.use('/ftp', express.static('ftp'));"],
  ['express/missing-auth',
    "const app = express();\napp.post('/api/orders', (req, res) => { db.save({ item: req.body.item }); res.json({ ok: true }); });",
    "const app = express();\napp.post('/api/orders', requireAuth, (req, res) => { db.save({ item: req.body.item }); res.json({ ok: true }); });"],
  ['express/missing-auth',
    "const app = express();\napp.put('/api/items/:id', (req, res) => { db.save({ item: req.body.item }); res.json({}); });",
    "const app = express();\napp.use('/api/items', isAuthorized());\napp.put('/api/items/:id', (req, res) => { db.save({ item: req.body.item }); res.json({}); });"],
  // round 25: tenant from the request, CSRF on a cookie session, uploads, Math.random tokens, secret compares
  ['express/tenant-from-request',
    "const app = express();\napp.use(requireAuth);\napp.get('/api/charts', (req, res) => res.json(db.prepare('SELECT * FROM charts WHERE clinic_id = ?').all(req.query.clinicId)));",
    "const app = express();\napp.use(requireAuth);\napp.get('/api/charts', (req, res) => res.json(db.prepare('SELECT * FROM charts WHERE clinic_id = ?').all(req.user.clinicId)));"],
  ['express/csrf',
    "const session = require('express-session');\nconst app = express();\napp.use(session({ secret: process.env.S, cookie: { sameSite: 'none', secure: true } }));\napp.post('/api/notes', (req, res) => { if (!req.session.userId) return res.status(401).end(); db.save({ t: req.body.t, by: req.session.userId }); res.json({}); });",
    "const session = require('express-session');\nconst app = express();\napp.use(session({ secret: process.env.S, cookie: { sameSite: 'strict', secure: true } }));\napp.post('/api/notes', (req, res) => { if (!req.session.userId) return res.status(401).end(); db.save({ t: req.body.t, by: req.session.userId }); res.json({}); });"],
  ['js/unsafe-upload',
    "const upload = multer({ dest: 'public/uploads' });",
    "const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1000000 }, fileFilter: (req, f, cb) => cb(null, f.mimetype === 'image/png') });"],
  ['js/weak-random',
    "function issue(user) { const resetToken = Math.random().toString(36).slice(2); return save(user, resetToken); }",
    "function issue(user) { const resetToken = crypto.randomBytes(32).toString('hex'); return save(user, resetToken); }"],
  ['js/insecure-secret-compare',
    "app.post('/hook', (req, res) => { if (req.headers['x-api-key'] != process.env.HOOK_KEY) return res.status(401).end(); res.json({}); });",
    "const KEY = Buffer.from(String(process.env.HOOK_KEY || ''));\napp.post('/hook', (req, res) => { const got = Buffer.from(String(req.headers['x-api-key'] || '')); if (!KEY.length || got.length !== KEY.length || !crypto.timingSafeEqual(got, KEY)) return res.status(401).end(); res.json({}); });"],
];

test('each rule fires on its vulnerable fixture and stays quiet on the safe twin', () => {
  for (const [rule, vuln, safe] of CASES) {
    assert.ok(has(vuln, rule), `${rule} should fire on: ${vuln}\n got ${JSON.stringify(ids(vuln))}`);
    // round 19 ruling: the safe twin stays out of the main list (a sanitizer may rank it likely safe, never hide it)
    assert.ok(!hasPrimary(safe, rule), `${rule} should stay out of the main list on: ${safe}\n got ${JSON.stringify(ids(safe))}`);
  }
});

test('every code rule in the catalogue has a fixture pair', () => {
  const covered = new Set(CASES.map(c => c[0]));
  // config, deps, IaC, templates, git history and the Python/Go/Java rules are tested on their own (below, security-scan-r19)
  const skip = new Set(['config/hardcoded-credential', 'deps/vulnerable-dependency', 'tls/disabled', ...RULES.map(r => r.id).filter(id => /^(?:iac|template|git|py|go|java)\//.test(id))]);
  for (const r of RULES) if (!skip.has(r.id)) assert.ok(covered.has(r.id), `${r.id} has no fixture pair`);
});

test('taint: sanitiser and numeric cast break the flow; stored data is not claimed', () => {
  // round 19: a numeric cast ranks the finding likely safe, with its reason; it is not removed
  const castSql = "app.get('/a', (req, res) => { const id = parseInt(req.params.id, 10); db.query(`SELECT * FROM t WHERE id = ${id}`); });";
  assert.ok(!hasPrimary(castSql, 'js/sql-injection'));
  assert.match(likelySafeOf(castSql, 'js/sql-injection').likelySafeBecause, /numeric|sanitiz/i);
  const castWhere = "app.get('/a', (req, res) => { const id = Number(req.params.id); col.find({ $where: 'this.p == ' + id }); });";
  assert.ok(!hasPrimary(castWhere, 'js/nosql-injection'));
  assert.ok(likelySafeOf(castWhere, 'js/nosql-injection'));
  assert.ok(has("function h(req, res) { const a = req.query.a; const b = a; db.query(`SELECT ${b}`); }", 'js/sql-injection'));
  // an unrelated handler's variable of the same name must not carry taint
  const two = "app.get('/a', (req, res) => { const id = req.query.id; res.json({ id }); });\napp.get('/b', (req, res) => { const id = 5; db.query(`SELECT * FROM t WHERE id = ${id}`); });";
  assert.ok(!has(two, 'js/sql-injection'));
});

test('missing-auth: a real gate mounted on a prefix covers routes under it; a state-filling middleware does not', () => {
  const route = "app.post('/api/orders', (req, res) => { db.save({ item: req.body.item }); res.json({}); });";
  assert.ok(!has("app.use('/api', requireScopedApiAuth());\n" + route, 'express/missing-auth'));
  assert.ok(!has("app.use(requireAuth());\n" + route, 'express/missing-auth'));
  // updateAuthenticatedUsers() only loads a map: it is not a gate
  assert.ok(has("app.use(security.updateAuthenticatedUsers());\n" + route, 'express/missing-auth'));
  // a gate on another prefix does not cover this route
  assert.ok(has("app.use('/rest/basket', isAuthorized());\n" + route, 'express/missing-auth'));
  // a prefix gate mounted in another file of the repo covers routes passed in
  assert.ok(!has(route, 'express/missing-auth', { repoAuthPrefixes: ['/api'] }));
  assert.ok(has(route, 'express/missing-auth', { repoAuthPrefixes: ['/rest'] }));
});

test('taint: argument to a local function taints its parameter', () => {
  const src = "const send = (f, res) => { res.sendFile(path.resolve('ftp/', f)); };\napp.get('/x/:f', (req, res) => { send(req.params.f, res); });";
  assert.ok(has(src, 'js/path-traversal'));
});

test('comments and strings do not trigger rules', () => {
  assert.deepEqual(ids("// db.query(`SELECT ${req.query.x}`)\nconst s = \"eval(req.body.x)\";\n/* exec('ls ' + req.query.a) */"), []);
});

test('config credentials: literal fires, placeholder and env reference stay quiet', () => {
  assert.ok(analyzeConfig('c.yml', "admin:\n  password: 'hunter2hunter2'\n").some(f => f.ruleId === 'config/hardcoded-credential'));
  assert.equal(analyzeConfig('c.yml', "admin:\n  password: ${DB_PASSWORD}\n  token: changeme\n  secret: \"\"\n").length, 0);
});

test('dependencies: version ranges, lockfile v3 match, and a clean lock', () => {
  assert.equal(compareVersions('4.17.20', '4.17.21'), -1);
  assert.ok(inRange('4.17.20', ['0.0.0', '4.17.21']));
  assert.ok(!inRange('4.17.21', ['0.0.0', '4.17.21']));
  const dir = mkdtempSync(join(tmpdir(), 'chandra-test-sec-'));
  try {
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'x' }, 'node_modules/lodash': { version: '4.17.15' }, 'node_modules/express': { version: '4.21.2' } } }, null, 2));
    const r = scanDependencies(dir);
    assert.ok(r.findings.some(f => f.properties.package === 'lodash'));
    assert.ok(!r.findings.some(f => f.properties.package === 'express'));
    rmSync(join(dir, 'package-lock.json'));
    const none = scanDependencies(dir);
    assert.equal(none.findings.length, 0);
    assert.match(none.skipped, /skipped/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function fixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'chandra-test-sec-'));
  mkdirSync(join(dir, 'routes')); mkdirSync(join(dir, 'node_modules', 'bad'), { recursive: true }); mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'routes', 'a.js'), CASES.map(c => c[1]).join('\n'));
  writeFileSync(join(dir, 'node_modules', 'bad', 'i.js'), "eval(req.body.x)");
  writeFileSync(join(dir, 'test', 'a.test.js'), "eval(req.body.x)");
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/minimist': { version: '1.2.5' } } }));
  return dir;
}

test('scanRepo: skips node_modules and tests, reports counts by severity, and emits valid SARIF 2.1.0', () => {
  const dir = fixtureRepo();
  try {
    const r = scanRepo(dir);
    assert.ok(!r.findings.some(f => f.file.startsWith('node_modules') || f.file.startsWith('test/')));
    assert.ok(r.findings.length > 20);
    assert.ok(r.counts.critical > 0 && r.counts.high > 0);
    assert.equal(r.counts.critical + r.counts.high + r.counts.medium + r.counts.low, r.findings.length);
    // ordered by severity
    const order = { critical: 0, high: 1, medium: 2, low: 3 };
    for (let i = 1; i < r.findings.length; i++) assert.ok(order[r.findings[i - 1].severity] <= order[r.findings[i].severity]);
    assert.deepEqual(validateSarif(r.sarif), []);
    assert.equal(r.sarif.version, '2.1.0');
    assert.ok(r.sarif.runs[0].results.every(x => x.locations[0].physicalLocation.region.startLine >= 1));
    assert.ok(r.findings.some(f => f.ruleId === 'deps/vulnerable-dependency'));
    assert.match(r.summary, /security\.scan: \d+ finding/);
    // survives a JSON round trip
    assert.deepEqual(validateSarif(JSON.parse(JSON.stringify(r.sarif))), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SARIF validator rejects broken documents', () => {
  assert.ok(validateSarif({ version: '2.0.0', runs: [] }).length > 0);
  assert.ok(validateSarif({ version: '2.1.0', runs: [{ tool: {} }] }).length > 0);
  const good = toSarif([{ ruleId: 'js/ssrf', file: 'a.js', line: 3, col: 2, message: 'm', snippet: 's' }]);
  assert.deepEqual(validateSarif(good), []);
  const bad = JSON.parse(JSON.stringify(good)); delete bad.runs[0].results[0].message;
  assert.ok(validateSarif(bad).some(e => /message/.test(e)));
  const bad2 = JSON.parse(JSON.stringify(good)); bad2.runs[0].results[0].locations[0].physicalLocation.region.startLine = 0;
  assert.ok(validateSarif(bad2).some(e => /startLine/.test(e)));
});

test('scanRepo never writes: the scanned folder is byte-identical afterwards', () => {
  const dir = fixtureRepo();
  const snap = () => readdirSync(dir, { recursive: true }).map(p => { const s = statSync(join(dir, p)); return `${p}:${s.size}:${s.mtimeMs}`; }).sort().join('|');
  try { const before = snap(); scanRepo(dir); assert.equal(snap(), before); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the fleet tool security.scan is registered, labelled read-only, and needs no approval', async () => {
  const tools = createFleetTools({ workflowStore: {} });
  const t = tools.find(x => x.name === 'security.scan');
  assert.ok(t, 'security.scan registered');
  assert.equal(t.readOnly, true);
  assert.equal(t.effect, 'read');
  assert.equal(needsApproval(t), false);
  const dir = fixtureRepo();
  try {
    const before = readFileSync(join(dir, 'routes', 'a.js'), 'utf8');
    const out = await t.execute({ args: { path: dir } });
    assert.ok(out.counts && out.summary && out.findings.length > 0);
    assert.equal(out.sarif, undefined, 'SARIF only on request');
    const withSarif = await t.execute({ args: { path: dir, sarif: true } });
    assert.deepEqual(validateSarif(withSarif.sarif), []);
    await assert.rejects(() => t.execute({ args: { path: join(dir, 'nope') } }), /not found/);
    assert.equal(readFileSync(join(dir, 'routes', 'a.js'), 'utf8'), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
