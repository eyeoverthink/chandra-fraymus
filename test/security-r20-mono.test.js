// Round 20 gauntlet (r20-sec.md finding 3): taint across workspace packages. `runQuery("..." + req.query.term)`,
// imported from the workspace package @meridian/db whose runQuery(sql) is `pool.query(sql)`, was missed 3 of 3:
// the SQL text is the parameter itself (a pass-through wrapper), so no string building is visible inside the package.
// Controller ruling 4. Fixture: test/fixtures/security-r20/mono (the 3 missed files and the db package, text only).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-r20', 'mono');
const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r20-mono-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seed(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const OPTS = { history: false, deps: false };
const sqli = (root) => scanRepo(root, OPTS).findings.filter(f => f.tier !== 'likely-safe' && f.ruleId === 'js/sql-injection');

test('mono: the 3 cross-package SQL injections through @meridian/db runQuery are found at the call site', () => {
  const list = sqli(FIX);
  for (const file of ['apps/billing-svc/src/utils/billing-79.ts', 'apps/referrals-svc/src/lib/adapters/referrals-65.ts', 'packages/messaging-lib/src/lib/adapters/messaging-321.ts']) {
    const f = list.find(x => x.file === file);
    assert.ok(f, `${file}: ${JSON.stringify(list.map(x => x.file))}`);
    assert.equal(f.line, 5);
    assert.match(f.message, /runQuery/);
    assert.match(f.message, /packages\/db\/src\/index\.ts/);
  }
  assert.ok(!list.some(x => x.file.startsWith('packages/db/')), 'the wrapper itself is not a finding');
});

const DB_PKG = {
  'package.json': '{"name":"acme","private":true,"workspaces":["packages/*","apps/*"]}',
  'packages/db/package.json': '{"name":"@acme/db","exports":{".":{"import":"./src/index.ts","require":"./dist/index.js"}}}',
  'packages/db/src/index.ts': "export * from './query';\nexport { safeQuery as runSafe } from './safe';\n",
  'packages/db/src/query.ts': "import { Pool } from 'pg';\nconst pool = new Pool();\nexport async function execSql(text: string) {\n  const q = text;\n  return pool.query(q);\n}\n",
  'packages/db/src/safe.ts': "import { Pool } from 'pg';\nconst pool = new Pool();\nexport async function safeQuery(text: string, args: unknown[]) {\n  return pool.query(text, args);\n}\n",
};

test('workspace package resolved through conditional exports and a barrel (export * / export { a as b } from)', () => {
  const root = seed('barrel', { ...DB_PKG,
    // a second, harmless execSql elsewhere: the name is not unique, so only the barrel can lead to the right body
    'packages/metrics/package.json': '{"name":"@acme/metrics","main":"src/index.ts"}',
    'packages/metrics/src/index.ts': "export function execSql(text: string) {\n  return text.length;\n}\n",
    'apps/api/package.json': '{"name":"@acme/api"}',
    'apps/api/src/routes.ts': "import { Router } from 'express';\nimport { execSql, runSafe } from '@acme/db';\nexport const r = Router();\nr.get('/find', async (req, res) => {\n  res.json(await execSql(`SELECT * FROM charts WHERE mrn = '${req.query.mrn}'`));\n});\nr.get('/safe', async (req, res) => {\n  res.json(await runSafe('SELECT * FROM charts WHERE mrn = $1', [req.query.mrn]));\n});\n",
  });
  const list = sqli(root);
  assert.ok(list.some(f => f.file === 'apps/api/src/routes.ts' && f.line === 5), JSON.stringify(list));
  assert.ok(!list.some(f => f.line === 8), 'bound parameters through the wrapper are not flagged');
});

test('no false positives through pass-through wrappers: constant SQL, server-side values, parameterised calls', () => {
  const root = seed('clean', { ...DB_PKG,
    'apps/jobs/package.json': '{"name":"@acme/jobs"}',
    'apps/jobs/src/nightly.ts': "import { execSql } from '@acme/db';\nconst TABLES = ['visits', 'claims'];\nexport async function nightly() {\n  for (const t of TABLES) await execSql('VACUUM ' + t);\n  await execSql(`SELECT count(*) FROM visits WHERE day = '${new Date().toISOString().slice(0, 10)}'`);\n}\n",
    'apps/jobs/src/route.ts': "import { Router } from 'express';\nimport { execSql } from '@acme/db';\nexport const r = Router();\nr.get('/count', async (req, res) => res.json(await execSql('SELECT count(*) FROM visits')));\n",
  });
  assert.deepEqual(sqli(root).map(f => `${f.file}:${f.line}`), []);
});
