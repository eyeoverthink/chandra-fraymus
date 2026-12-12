// Round 20, second pass (REVIEW.md): command injection across two yarn-workspace CommonJS packages was missed, and a
// parseInt wrapper in another package was not recognised as a sanitizer (a false positive).
// Controller ruling 3: yarn / npm workspaces with require() resolve like the pnpm ESM case, and numeric coercion is a
// SQL sanitizer for that value, also through a wrapper in another package. My own shapes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { scanRepo } from '../server/security/scan.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20b-ws-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const scan = (files) => { const root = join(SCRATCH, `t${n++}`); for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); } return scanRepo(root, { history: false, deps: false }); };
const main = (r, re) => r.findings.filter(f => f.tier !== 'likely-safe' && re.test(f.ruleId));
const L = (...l) => l.join('\n') + '\n';

const exportShapes = {
  'module.exports = function': (body) => `const { execSync } = require('child_process');\nmodule.exports = function run(cmd) {\n  return execSync(${body});\n};\n`,
  'module.exports = { run }': (body) => `const { execSync } = require('child_process');\nfunction run(cmd) {\n  return execSync(${body});\n}\nmodule.exports = { run };\n`,
  'exports.run =': (body) => `const cp = require('child_process');\nexports.run = (cmd) => cp.execSync(${body});\n`,
};
const importShape = {
  'module.exports = function': "const run = require('@legacy/runner');",
  'module.exports = { run }': "const { run } = require('@legacy/runner');",
  'exports.run =': "const runner = require('@legacy/runner');\nconst run = runner.run;",
};

test('yarn (classic object form) and npm workspaces, CommonJS: input through grab() in one package reaches execSync in another', () => {
  for (const [shape, mk] of Object.entries(exportShapes)) for (const ws of ['{"workspaces":{"packages":["packages/*"]}}', '{"workspaces":["packages/*"]}']) {
    const r = scan({
      'package.json': `{"name":"legacy","private":true,${ws.slice(1, -1)}}`,
      'packages/runner/package.json': '{"name":"@legacy/runner","main":"lib/index.js"}',
      'packages/runner/lib/index.js': mk('cmd'),
      'packages/http/package.json': '{"name":"@legacy/http","main":"index.js"}',
      'packages/http/index.js': "module.exports = function grab(req, name) {\n  return req.query[name];\n};\n",
      'packages/svc/package.json': '{"name":"@legacy/svc","main":"index.js"}',
      'packages/svc/index.js': L("const express = require('express');", importShape[shape], "const grab = require('@legacy/http');", "const app = express();", "app.get('/convert', (req, res) => {", "  res.send(run('convert ' + grab(req, 'file')));", "});"),
    });
    const ci = main(r, /command-injection/);
    assert.ok(ci.some(f => f.file === 'packages/svc/index.js' && f.line === (shape === 'exports.run =' ? 7 : 6)), `${shape} / ${ws}: ${JSON.stringify(ci)}`);
  }
});

test('numeric coercion in a wrapper in another package is a SQL sanitizer for that value (no main-list SQLi)', () => {
  const wrappers = [
    "exports.toId = (v) => parseInt(v, 10);",
    "exports.toId = function (v) { return Number(v); };",
    "exports.toId = (v) => Math.trunc(Number(v));",
    "exports.toId = (v) => +v;",
    "exports.toId = (v) => { const n = Number.parseInt(String(v), 10); if (!Number.isInteger(n)) throw new Error('bad id'); return n; };",
    "exports.toId = (v) => { if (!Number.isInteger(v)) throw new TypeError('id'); return v; };",
  ];
  for (const w of wrappers) {
    const r = scan({
      'package.json': '{"name":"m","private":true,"workspaces":["packages/*"]}',
      'packages/util/package.json': '{"name":"@m/util","main":"index.js"}',
      'packages/util/index.js': w + "\nexports.pick = (req, k) => req.query[k];\n",
      'packages/db/package.json': '{"name":"@m/db","main":"index.js"}',
      'packages/db/index.js': "const { Pool } = require('pg');\nconst pool = new Pool();\nexports.runQuery = (sql) => pool.query(sql);\n",
      'packages/api/package.json': '{"name":"@m/api","main":"index.js"}',
      'packages/api/index.js': L("const express = require('express');", "const { toId, pick } = require('@m/util');", "const { runQuery } = require('@m/db');", "const app = express();",
        "app.get('/v', async (req, res) => res.json(await runQuery(`SELECT * FROM visits WHERE id = ${toId(pick(req, 'id'))}`)));",
        "app.get('/w', async (req, res) => res.json(await runQuery(`SELECT * FROM visits WHERE note = '${pick(req, 'q')}'`)));"),
    });
    const sq = main(r, /sql-injection/).map(f => `${f.file}:${f.line}`);
    assert.ok(!sq.includes('packages/api/index.js:5'), `${w}: ${JSON.stringify(sq)}`);
    assert.ok(sq.includes('packages/api/index.js:6'), `the unsanitised twin stays flagged (${w})`);
  }
});

test('a wrapper that only looks numeric on some paths is not a sanitizer', () => {
  const r = scan({
    'util.js': "exports.toId = (v) => { if (v === 'all') return v; return parseInt(v, 10); };\nexports.loose = (v) => parseInt(v, 10) || v;\n",
    'app.js': L("const express = require('express');", "const { toId, loose } = require('./util');", "const db = require('./db');", "const app = express();",
      "app.get('/a', (req, res) => db.query('SELECT * FROM t WHERE id = ' + toId(req.query.id)));",
      "app.get('/b', (req, res) => db.query('SELECT * FROM t WHERE id = ' + loose(req.query.id)));"),
    'db.js': "module.exports = { query: (s) => s };\n",
  });
  const lines = main(r, /sql-injection/).filter(f => f.file === 'app.js').map(f => f.line);
  assert.ok(lines.includes(5) && lines.includes(6), JSON.stringify(lines));
});

test('inline numeric coercion: unary +, Math.trunc and Number.isInteger validation clear the value for SQL', () => {
  const r = scan({ 'app.js': L(
    "const express = require('express');", "const db = require('./db');", "const app = express();",
    "app.get('/a', (req, res) => { const id = +req.query.id; db.query('SELECT * FROM t WHERE id = ' + id); });",
    "app.get('/b', (req, res) => { const id = Math.trunc(req.query.id); db.query(`SELECT * FROM t WHERE id = ${id}`); });",
    "app.get('/c', (req, res) => { const id = Number(req.query.id); if (!Number.isInteger(id)) return res.status(400).end(); db.query('SELECT * FROM t WHERE id = ' + id); });",
    "app.get('/d', (req, res) => { const id = req.query.id; db.query('SELECT * FROM t WHERE id = ' + id); });"),
    'db.js': "module.exports = { query: (s) => s };\n" });
  const lines = main(r, /sql-injection/).map(f => f.line);
  assert.deepEqual(lines, [7], JSON.stringify(lines));
});
