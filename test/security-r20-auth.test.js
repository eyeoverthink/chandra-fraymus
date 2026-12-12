// Round 20 gauntlet (r20-sec.md finding 2): an unauthenticated PHI route was missed. A sibling router's
// `router.use(requireAuth)` hid missing-auth findings in a router that never mounts it, and an ungated GET of patient
// records was not looked at. Controller ruling 2: missing auth is decided per mounted router object.
// Fixture: test/fixtures/security-r20/auth-probe (copied from the auditor's target, text only).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';
import { hipaaOfRule } from '../server/security/hipaa.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-r20', 'auth-probe');
const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20-auth-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const OPTS = { history: false, deps: false };
const missing = (root) => scanRepo(root, OPTS).findings.filter(f => f.ruleId === 'express/missing-auth');
const main = (list) => list.filter(f => f.tier !== 'likely-safe');
const at = (list, file, line) => list.some(f => f.file === file && f.line === line);

test('auth-probe as built (sibling account router has router.use(requireAuth)): patients.js:12 is a main-list missing-auth', () => {
  assert.match(readFileSync(join(FIX, 'src/routes/account.js'), 'utf8'), /router\.use\(requireAuth\)/);
  const list = missing(FIX);
  assert.ok(at(main(list), 'src/routes/patients.js', 12), JSON.stringify(list.map(f => `${f.file}:${f.line}:${f.tier || ''}`)));
  const f = main(list).find(x => x.file === 'src/routes/patients.js' && x.line === 12);
  assert.ok(hipaaOfRule(f.ruleId).some(([id]) => id === '164.312(a)(1)'));
  // the gated sibling routes and the gated patient route are not flagged
  assert.ok(!at(main(list), 'src/routes/patients.js', 15), '/patients/:id has requireAuth');
  assert.ok(!main(list).some(x => x.file === 'src/routes/account.js'), 'account.js mounts its own gate');
});

test('auth-probe without the sibling gate: patients.js:12 is still flagged, and the account routes now are', () => {
  const root = join(SCRATCH, 'nogate'); cpSync(FIX, root, { recursive: true });
  const p = join(root, 'src/routes/account.js');
  writeFileSync(p, readFileSync(p, 'utf8').replace('router.use(requireAuth);', '// no router-level gate'));
  const list = main(missing(root));
  assert.ok(at(list, 'src/routes/patients.js', 12));
  assert.ok(list.some(x => x.file === 'src/routes/account.js'));
});

test('a gate registered on one router object never covers another router object in the same file', () => {
  const root = seed('two-routers', {
    'auth.js': "module.exports = function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); };\n",
    'app.js': "const express = require('express');\nconst requireAuth = require('./auth');\nconst app = express();\nconst admin = express.Router();\nconst publicApi = express.Router();\nadmin.use(requireAuth);\nadmin.post('/users/:id/delete', (req, res) => res.end());\npublicApi.post('/records/:id', (req, res) => res.end());\napp.use('/admin', admin);\napp.use('/api', publicApi);\nmodule.exports = app;\n",
  });
  const list = main(missing(root));
  assert.ok(at(list, 'app.js', 8), 'publicApi.post is not covered by admin.use(requireAuth)');
  assert.ok(!at(list, 'app.js', 7), 'admin.post is covered by its own router.use');
});

test('app.use(path, [mw...], router) with the gate in an array covers that router; a property require mounts it too', () => {
  const root = seed('array-mount', {
    'auth.js': "exports.requireAuth = function (req, res, next) { if (!req.user) return res.status(401).end(); next(); };\n",
    'routes/notes.js': "const express = require('express');\nconst router = express.Router();\nrouter.post('/notes/:id', (req, res) => res.end());\nmodule.exports = { router };\n",
    'routes/visits.js': "const express = require('express');\nconst router = express.Router();\nrouter.get('/patients/:id/visits', (req, res) => res.json([]));\nmodule.exports = { router };\n",
    'app.js': "const express = require('express');\nconst { requireAuth } = require('./auth');\nconst app = express();\napp.use('/api', [requireAuth], require('./routes/notes').router);\napp.use('/v', require('./routes/visits').router);\nmodule.exports = app;\n",
  });
  const list = main(missing(root));
  assert.ok(!list.some(x => x.file === 'routes/notes.js'), JSON.stringify(list));
  assert.ok(at(list, 'routes/visits.js', 3), 'the ungated mount of a PHI read route is flagged');
});

test('a router that mounts the gate itself (router.use) is not flagged, PHI read route included', () => {
  const root = seed('own-gate', {
    'auth.js': "module.exports = function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); };\n",
    'routes/patients.js': "const express = require('express');\nconst requireAuth = require('../auth');\nconst router = express.Router();\nrouter.use(requireAuth);\nrouter.get('/patients/:id/records', (req, res) => res.json({}));\nrouter.post('/patients/:id', (req, res) => res.end());\nmodule.exports = router;\n",
    'app.js': "const express = require('express');\nconst app = express();\napp.use('/api', require('./routes/patients'));\nmodule.exports = app;\n",
  });
  assert.deepEqual(main(missing(root)), []);
});

test('ungated GET routes that read no protected records are not flagged (no new noise on public pages)', () => {
  const root = seed('public-get', {
    'app.js': "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('hi'));\napp.get('/docs/:page', (req, res) => res.send('doc'));\napp.get('/go', (req, res) => res.redirect('/home'));\nmodule.exports = app;\n",
  });
  assert.deepEqual(main(missing(root)), []);
});
