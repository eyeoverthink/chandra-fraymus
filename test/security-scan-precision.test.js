// security.scan precision pass (gauntlet r11 gap 3): findings whose source is a constant, a server-side lookup, an
// allow-listed value or a checked path move to the likely-safe tier (low severity, reason shown, listed last). Second
// review ruling: a filter never removes a finding, so every false-positive shape is still LISTED; it is just not in the
// primary tier. Each case has a true-positive twin that must stay in the primary tier. Fixtures are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeSource } from '../server/security/analyze.js';
import { scanRepo } from '../server/security/scan.js';
import { validateSarif } from '../server/security/sarif.js';

const run = (src, file = 'x.js') => analyzeSource(file, src);
const primary = src => run(src).filter(f => f.tier !== 'likely-safe');
const ids = src => primary(src).map(f => f.ruleId);
const supp = src => run(src).filter(f => f.tier === 'likely-safe').map(f => f.ruleId);

const PAIRS = [
  // [name, rule, false-positive shape (likely-safe tier), true-positive twin (primary tier)]
  ['vm: only the code argument is code; tainted data in the context object is not',
    'js/code-injection',
    "function h(req, res) { const data = req.body.doc; const box = { data }; vm.runInContext('JSON.stringify(parse(data))', box); }",
    "function h(req, res) { const box = { lines: req.body.lines }; vm.runInContext('safeEval(lines)', box); }"],
  ['eval of an expression built only from constants, random numbers and a constant table',
    'js/unsafe-eval',
    "function c() { const ops = ['+', '-']; const a = Math.floor(Math.random() * 9); const b = Math.floor(Math.random() * 9);\n const op = ops[Math.floor(Math.random() * 2)];\n const expr = a.toString() + op + b.toString();\n return eval(expr); }",
    "function c(input) { const expr = input.trim(); return eval(expr); }"],
  ['the value of a server-side lookup keyed by request input is server data, not the input',
    'js/path-traversal',
    "app.post('/img', auth, async (req, res) => { const user = sessions.get(req.cookies.token); await fs.writeFile(`uploads/${user.id}.png`, buf); });",
    "app.post('/img', auth, async (req, res) => { const name = req.query.name; await fs.writeFile(`uploads/${name}.png`, buf); });"],
  ['an allow-list ternary yields only listed values or a constant',
    'js/path-traversal',
    "app.post('/img', auth, async (req, res) => { const url = req.body.url; const ext = ['jpg', 'png'].includes(url.split('.').pop()) ? url.split('.').pop() : 'jpg';\n fs.createWriteStream(`up/avatar.${ext}`); });",
    "app.post('/img', auth, async (req, res) => { const url = req.body.url; const ext = url.split('.').pop();\n fs.createWriteStream(`up/avatar.${ext}`); });"],
  ['a resolved path checked against its base directory plus a separator, before use',
    'js/path-traversal',
    "app.use('/files', (req, res, next) => {\n const p = path.resolve('files', req.path);\n if (!p.startsWith(path.resolve('files') + path.sep)) return res.status(403).end();\n fs.readFile(p, 'utf8', (e, d) => res.json({ d }));\n});",
    "app.use('/files', (req, res, next) => {\n const p = path.resolve('files', req.path);\n fs.readFile(p, 'utf8', (e, d) => res.json({ d }));\n});"],
  ['Express route params are always strings: no operator injection in a filter',
    'js/nosql-injection',
    "app.put('/o/:id', auth, async (req, res) => { await orders.update({ _id: req.params.id }, { $set: { done: true } }); });",
    "app.put('/o', auth, async (req, res) => { await orders.update({ _id: req.body.id }, { $set: { done: true } }); });"],
  ['a one-argument update() is an instance/values update, not a query filter',
    'js/nosql-injection',
    "app.post('/me', auth, async (req, res) => { const u = await User.findByPk(req.user.id); await u.update({ username: req.body.username }); });",
    "app.post('/me', auth, async (req, res) => { await users.updateOne({ username: req.body.username }, { $set: { seen: 1 } }); });"],
  ['jwt.verify after an explicit check of the header algorithm',
    'jwt/no-algorithm-pin',
    "function v(t) { if (typeof t !== 'string' || jws.decode(t)?.header?.alg !== 'HS256') return null; return jwt.verify(t, key); }",
    "function v(t) { return jwt.verify(t, key); }"],
  ['MD5 as a file checksum is not a security control',
    'js/weak-hash',
    "for (const f of files) { const content = await fs.readFile(f); const sum = crypto.createHash('md5').update(content).digest('hex'); await fs.writeFile(f + '.md5', sum); }",
    "function store(user, password) { user.hash = crypto.createHash('md5').update(password).digest('hex'); }"],
  ['an EVM contract address is public, not a secret',
    'js/high-entropy-secret',
    "const tokenAddress = '0x" + '36435796Ca9be2bf150CE0dECc2D8Fab5C4d6E13' + "';",
    "const apiToken = '" + 'q8Zr2LmX9vTp4WcYb7NdKs3H' + "';"],
  ['a hash digest or a file read written to the response is not the request string',
    'js/reflected-xss',
    "app.get('/h', (req, res) => { res.send(crypto.createHash('sha256').update(req.query.pw).digest('hex')); });",
    "app.get('/h', (req, res) => { res.send('<p>' + req.query.pw + '</p>'); });"],
];

for (const [name, rule, fp, tp] of PAIRS) {
  test(`precision: ${name}`, () => {
    assert.ok(!ids(fp).includes(rule), `${rule} should not be in the primary tier on the false-positive shape: ${JSON.stringify(run(fp))}`);
    assert.ok(supp(fp).includes(rule), `${rule} must still be listed, in the likely-safe tier`);
    for (const f of run(fp).filter(x => x.tier === 'likely-safe')) {
      assert.ok(typeof f.likelySafeBecause === 'string' && f.likelySafeBecause.length > 10);
      assert.equal(f.severity, 'low');
      assert.ok(f.originalSeverity);
    }
    assert.ok(ids(tp).includes(rule), `${rule} must still fire on the true-positive twin`);
  });
}

test('precision: a lookup on a tainted receiver (URLSearchParams of the location) stays tainted', () => {
  const src = "const params = new URLSearchParams(location.search); const next = params.get('next'); document.write(next);";
  assert.ok(ids(src).includes('js/dom-xss'));
  const src2 = "app.get('/f', (req, res) => { const q = new URLSearchParams(req.url); const n = q.get('f'); fs.readFile(n, () => {}); });";
  assert.ok(ids(src2).includes('js/path-traversal'));
});

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'scan-prec-'));
  for (const [rel, text] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}

test('scanRepo: an imported route handler that checks the caller itself is listed as likely safe, not hidden', () => {
  const root = repo({
    'server.js': "import { saveProfile } from './routes/profile.js'\nimport { saveNote } from './routes/notes.js'\napp.post('/profile', saveProfile());\napp.post('/notes', saveNote());\n",
    'routes/profile.js': "export function saveProfile () {\n  return async (req, res, next) => {\n    const me = sessions.get(req.cookies.token)\n    if (!me) { res.status(401).end(); return }\n    await me.update({ name: req.body.name })\n  }\n}\n",
    'routes/notes.js': "export function saveNote () {\n  return async (req, res) => { await Note.create({ text: req.body.text }); res.json({ ok: true }) }\n}\n",
  });
  try {
    const r = scanRepo(root, { deps: false });
    const auth = r.findings.filter(f => f.ruleId === 'express/missing-auth');
    assert.deepEqual(auth.map(f => f.line).sort(), [3, 4], 'both routes are listed (semicolons or not)');
    assert.deepEqual(auth.filter(f => f.tier !== 'likely-safe').map(f => f.line), [4], 'only /notes (no check anywhere) is in the primary tier');
    const s = auth.find(f => f.tier === 'likely-safe');
    assert.ok(s && s.line === 3 && /routes\/profile\.js/.test(s.likelySafeBecause));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scanRepo: a route whose chain has a captcha check is a public form', () => {
  const root = repo({ 'app.js': "app.post('/api/feedback', verifyCaptcha(), saveFeedback)\napp.post('/api/feedback', checkForged(), saveFeedback)\napp.post('/api/orders', saveOrder)\n" });
  try {
    const r = scanRepo(root, { deps: false });
    const auth = r.findings.filter(f => f.ruleId === 'express/missing-auth');
    assert.equal(auth.length, 3, 'all three routes are listed');
    assert.deepEqual(auth.filter(f => f.tier !== 'likely-safe').map(f => f.line), [3]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scanRepo: a vendored library file (licence banner, very long, under assets) is likely safe and still in SARIF; app code is primary', () => {
  const lib = '/*!\n * jQuery JavaScript Library v3.7.1\n * @license MIT\n * Copyright OpenJS Foundation and other contributors\n */\nvar LIB = {};\n' + 'LIB.x = function (a) { return a; };\n'.repeat(2100) + 'LIB.render = function (el, html) { el.innerHTML = html; };\n';
  const root = repo({ 'src/assets/lib/jquery-3.7.1.js': lib, 'src/app/view.js': 'function show(el, html) { el.innerHTML = html; }\n' });
  try {
    const r = scanRepo(root, { deps: false });
    assert.deepEqual(r.findings.map(f => f.file), ['src/app/view.js', 'src/assets/lib/jquery-3.7.1.js'], 'app code first, the likely-safe library finding last');
    assert.ok(r.findings.some(f => f.file === 'src/assets/lib/jquery-3.7.1.js' && f.tier === 'likely-safe' && /vendored/.test(f.likelySafeBecause)));
    assert.deepEqual(validateSarif(r.sarif), []);
    const res = r.sarif.runs[0].results;
    assert.equal(res.length, 2, 'the likely-safe finding is in SARIF too');
    const ls = res.find(x => x.properties.tier === 'likely-safe');
    assert.equal(ls.level, 'note');
    assert.equal(ls.suppressions, undefined, 'never a SARIF suppression (viewers hide those)');
    assert.match(ls.properties.likelySafeBecause, /vendored/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('scanRepo: summary counts likely-safe findings; nothing is hidden', () => {
  const root = repo({ 'a.js': "function c() { const n = Math.floor(Math.random() * 9); return eval(n.toString() + '+1'); }\n" });
  try {
    const r = scanRepo(root, { deps: false });
    assert.equal(r.findings.length, 1);
    assert.equal(r.findings[0].tier, 'likely-safe');
    assert.equal(r.stats.likelySafe, 1);
    assert.match(r.summary, /1 of them likely safe/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('second review: secrets of any length, and literals with an inner quote, are masked in scan results and SARIF', () => {
  const root = repo({ 'a.js': "const token = jwt.sign(p, 'hunter2');\nconst k = crypto.createHmac('sha256', 'it\"s-a-secret-key');\napp.use(session({ secret: 'abc' }));\n" });
  try {
    const r = scanRepo(root, { deps: false });
    const text = JSON.stringify(r.findings) + JSON.stringify(r.sarif);
    for (const lit of ['hunter2', 'it\\"s-a-secret', "'abc'"]) assert.ok(!text.includes(lit), lit + ' leaked');
    assert.ok(r.findings.filter(f => /secret/.test(f.ruleId)).length >= 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
