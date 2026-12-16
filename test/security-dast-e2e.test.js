// Sandboxed dynamic verification (DAST), ONE real end-to-end run in Docker (2026-12-12). It runs only when the local
// Docker engine passes the sandbox preflight and CHANDRA_DAST_IMAGE_NODE names a locally installed Node image by its
// sha256 id; otherwise it is skipped with a message (nothing is pulled or installed). The fixture is a tiny Express app
// of this file's own, with one open route and one gated route; its node_modules are copied from this checkout's.
// Expected: the open route is verified-open (a request with no credentials got in), the gated one verified-refused,
// and the container and volume are gone afterwards.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, cpSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { scanRepo } from '../server/security/scan.js';
import { recordScan, scanInventory } from '../server/security/findings.js';
import { createDastDockerRunner } from '../server/security/dast/docker-runner.js';
import { dastImage } from '../server/security/dast/config.js';
import { runDynamic } from '../server/security/dast/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULES = resolve(HERE, '..', 'node_modules');
const img = dastImage();
const runner = img.ok ? createDastDockerRunner({ image: img.image }) : null;
const health = runner ? await runner.health() : { available: false, reason: img.why };
const skip = health.available ? false : `Docker DAST end-to-end skipped: ${health.reason}`;
if (skip) console.log(`# ${skip}`);

/** Copy a package and everything it requires (hoisted or nested) from this checkout's node_modules. */
function copyClosure(name, to, from = MODULES, seen = new Set()) {
  const find = (n, dir) => { for (let d = dir; d.startsWith(MODULES) || d === MODULES; d = dirname(dirname(d))) { const p = join(d, n); if (existsSync(join(p, 'package.json'))) return p; if (d === MODULES) break; } return null; };
  const src = find(name, from);
  if (!src || seen.has(src)) return;
  seen.add(src);
  cpSync(src, join(to, src.slice(MODULES.length)), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
  for (const dep of Object.keys(pkg.dependencies || {})) copyClosure(dep, to, join(src, 'node_modules'), seen);
}

test('end to end in Docker: an open route is verified open, a gated route verified refused, and nothing is left behind', { skip, timeout: 300_000 }, async () => {
  const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
  mkdirSync(PARENT, { recursive: true });
  const root = mkdtempSync(join(PARENT, 'sec-dast-e2e-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'server.js'), [
    "const express = require('express');",
    'const app = express();',
    "const records = { '1001': { id: '1001', name: 'Test Patient', mrn: 'MRN 0001001' } };",
    "function requireAuth(req, res, next) { if (req.headers.authorization !== 'Bearer test-token-a') return res.status(401).json({ error: 'sign in' }); next(); }",
    "app.get('/health', (req, res) => res.json({ ok: true }));",
    "app.get('/open/records/:id', (req, res) => res.json(records[req.params.id] || {}));",
    "app.get('/patients/:id', requireAuth, (req, res) => res.json(records[req.params.id] || {}));",
    "app.listen(Number(process.env.PORT), '127.0.0.1');",
  ].join('\n') + '\n');
  writeFileSync(join(root, 'package.json'), '{"name":"dast-e2e-fixture","private":true,"dependencies":{"express":"4"}}');
  writeFileSync(join(root, '.chandra-security.json'), JSON.stringify({ dynamic: { start: 'node server.js', port: 3000, env: { NODE_ENV: 'test' }, readyPath: '/health',
    params: { id: '1001' }, users: [{ name: 'a', token: 'test-token-a', params: { id: '1001' } }] } }));
  copyClosure('express', join(root, 'node_modules'));
  assert.ok(existsSync(join(root, 'node_modules', 'express', 'package.json')));
  recordScan(root, await scanRepo(root, { history: false, deps: false }));
  const inv = scanInventory(root);
  const run = await runDynamic(root, { reason: 'end-to-end check of the sandboxed dynamic probes', scanId: inv.scanId, codeHash: inv.codeHash }, { by: 'dast-e2e-test', runner });
  const v = (p) => run.verdicts.find(x => x.path === p);
  assert.equal(run.status, 'complete', JSON.stringify(run).slice(0, 2000));
  assert.equal(v('/open/records/:id').verdict, 'verified-open');
  assert.equal(v('/open/records/:id').proof.kind, 'no-credentials');
  assert.equal(v('/patients/:id').verdict, 'verified-refused');
  assert.equal(run.cleanup.confirmed, true);
  assert.match(run.treeHash, /^[a-f0-9]{64}$/);
});
