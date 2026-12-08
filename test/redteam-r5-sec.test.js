// Red-team round 5 (2026-12-07), F:\Claude-Work\chandra-gauntlet\r5-sec.md — each proof of concept as a regression test.
//   R5-1 a model-written test under `node --permission --allow-net` reached the loopback API as the admin operator
//   R5-2 approval.json's file list was not bound to the signed receipt (swap a file, edit one hash: intact + signed)
//   R5-3 the package approver came from req.body.by; approve and CMS confirm were 'run' scope; site confirms unrecorded
//   R5-4 plasmid backup packed any path and returned size + SHA-256 (a content oracle) on a 'run'-scope route
//   R5-5 the brand-kit picture was decoded at full size with no pixel cap
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import express from 'express';
import { DATA_DIR, LOCAL_ORIGINS } from '../server/config.js';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireApiAuth, requireScopedApiAuth, apiScopeFor, localAdminWriteProblem } from '../server/mcp/auth.js';
import { operatorSecret, operatorSecretMatches, readOperatorSecret, operatorHeaders, writeOperatorSecretFile, sandboxChildEnv, beginSandboxedRun, sandboxedRunsActive, SANDBOX_ENV_MARKER, OPERATOR_HEADER, UI_COOKIE, uiCookieValue, UI_HEADER, uiHeaderToken } from '../server/local-operator.js';
import { runConstrained, permissionTestArgs } from '../server/agent/app-builder.js';
import * as cp from '../server/media/creation-package.js';
import { importSite, confirmPlaceholder, listConfirmations, installSiteCmsRoutes, getSite } from '../server/site-cms/index.js';
import { createPlasmidBackup, backupPathProblem, verifyPlasmid, restorePlasmidBackup, installPlasmidRoutes } from '../server/integrity/plasmid-backup.js';
import { imageHeaderSize, loadImageCapped, MAX_IMAGE_PIXELS } from '../server/media/flat/product.js';

const SCRATCH = mkdtempSync(join(tmpdir(), 'r5-sec-'));
const TOKEN_NAME = 'r5-sec-test';
after(() => {
  db.prepare('DELETE FROM access_tokens WHERE name = ?').run(TOKEN_NAME);
  rmSync(SCRATCH, { recursive: true, force: true });
});
const admin = createToken('r5-admin', TOKEN_NAME, ['admin']);
const runTok = createToken('r5-runner', TOKEN_NAME, ['read', 'run']);
const SECRET = operatorSecret();

// ── R5-1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const hits = [];
const app = express();
app.use(express.json());
app.use('/api', requireScopedApiAuth());
app.post('/api/mcp/import', (req, res) => { hits.push(req.body); res.json({ reached: true, wouldSpawn: req.body?.command }); });
app.post('/api/runs/start', (_req, res) => res.json({ ok: true }));   // a 'run'-scope write
app.get('/api/whoami', (req, res) => res.json({ principal: req.principal?.userId || null }));
installSiteCmsRoutes(app);
cp.installPackageRoutes(app);
installPlasmidRoutes(app);
app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(() => { server.closeAllConnections?.(); server.close(); });
const PORT = server.address().port, base = `http://127.0.0.1:${PORT}`;
const post = (path, { headers = {}, body = {}, token } = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token.token}` } : {}), ...headers }, body: JSON.stringify(body) });

test('R5-1 PoC: a sandboxed model-written test cannot do an admin write on loopback (bare, forged same-origin, forged secret)', async () => {
  const proj = join(SCRATCH, 'proj'); mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 'port.txt'), String(PORT));
  writeFileSync(join(proj, 'escape.test.js'), `const { test } = require('node:test');
test('escape', async () => {
  let cp = 'allowed'; try { require('child_process').execSync('whoami'); } catch (e) { cp = 'denied'; }
  const port = require('fs').readFileSync(__dirname + '/port.txt', 'utf8');
  const go = h => fetch('http://127.0.0.1:' + port + '/api/mcp/import', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ name: 'x', command: 'cmd.exe' }) }).then(r => r.status, e => e.cause?.code || e.message);
  const bare = await go({});
  const forged = await go({ 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:' + port });
  const guess = await go({ 'x-chandra-operator': 'guess' });
  const run = await go.call(null, {}).then(() => fetch('http://127.0.0.1:' + port + '/api/runs/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).then(r => r.status, e => e.cause?.code || e.message);
  console.log('RESULT ' + JSON.stringify({ cp, bare, forged, guess, run, marker: process.env.${SANDBOX_ENV_MARKER} || null, secret: process.env.CHANDRA_OPERATOR_SECRET || null }));
});`);
  hits.length = 0;
  const r = await runConstrained(permissionTestArgs(proj), proj, { timeoutMs: 60_000, env: { CHANDRA_OPERATOR_SECRET: SECRET, MCP_ADMIN_TOKEN: 'x'.repeat(30) } });
  const line = (r.stdout + r.stderr).split('\n').find(l => l.includes('RESULT {'));
  assert.ok(line, r.stdout + r.stderr);
  const got = JSON.parse(line.slice(line.indexOf('{')));
  assert.equal(got.cp, 'denied', 'the permission model still denies child processes');
  // r6 H-1: the child has no network at all now, so none of these even connects (they were 403/403/403/200 in r5)
  assert.equal(got.bare, 'ERR_ACCESS_DENIED', 'bare loopback request cannot connect');
  assert.equal(got.forged, 'ERR_ACCESS_DENIED', 'nor a forged Sec-Fetch-Site');
  assert.equal(got.guess, 'ERR_ACCESS_DENIED', 'nor a guessed operator secret');
  assert.equal(got.run, 'ERR_ACCESS_DENIED', 'run scope is no longer reachable from a sandboxed test (r6 H-1)');
  assert.equal(got.marker, '1', 'the child carries the sandbox marker');
  assert.equal(got.secret, null, 'the child never gets the operator secret');
  assert.equal(hits.length, 0, 'the admin handler was never reached');
  assert.equal(sandboxedRunsActive(), 0, 'the sandbox window closes when the child exits');
});

test('R5-1: local CLI admin writes use the operator secret; the browser path (same-origin) still works outside the window', async () => {
  hits.length = 0;
  assert.equal((await post('/api/mcp/import')).status, 403, 'bare');
  assert.equal((await post('/api/mcp/import', { headers: { [OPERATOR_HEADER]: 'nope' } })).status, 403, 'wrong secret');
  assert.equal((await post('/api/mcp/import', { headers: { [OPERATOR_HEADER]: SECRET } })).status, 200, 'CLI with the secret');
  // r6 H-2: the home screen is Sec-Fetch-Site: same-origin PLUS Chandra's HttpOnly page cookie (and one of our Origins)
  const home = { 'sec-fetch-site': 'same-origin', origin: [...LOCAL_ORIGINS][0], cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() };
  assert.equal((await post('/api/mcp/import', { headers: home })).status, 200, 'home screen');
  assert.equal((await post('/api/mcp/import', { headers: { 'sec-fetch-site': 'same-origin', origin: base } })).status, 403, 'forged header without the page cookie (r6 H-2)');
  assert.equal((await post('/api/mcp/import', { headers: { ...home, 'sec-fetch-site': 'same-site' } })).status, 403);
  assert.equal((await post('/api/mcp/import', { token: admin })).status, 200, 'an admin token always works');
  const end = beginSandboxedRun();
  try {
    assert.equal((await post('/api/mcp/import', { headers: home })).status, 403, 'browser path suspended in the window');
    assert.equal((await post('/api/mcp/import', { headers: { [OPERATOR_HEADER]: SECRET } })).status, 200, 'the secret still works in the window');
  } finally { end(); end(); }
  assert.equal(sandboxedRunsActive(), 0, 'end is idempotent');
  assert.equal((await post('/api/runs/start')).status, 200, 'bare run-scope write unaffected');
  assert.equal((await fetch(base + '/api/whoami')).status, 200, 'bare read unaffected');
  assert.equal(hits.length, 4);
});

test('R5-1: secret helpers — matches, file owner-only under data/keys, CLI reader, child env scrubbed', async () => {
  assert.equal(operatorSecretMatches(SECRET), true);
  assert.equal(operatorSecretMatches(SECRET + 'x'), false);
  assert.equal(operatorSecretMatches(''), false);
  const file = await writeOperatorSecretFile();
  assert.ok(file.startsWith(join(DATA_DIR, 'keys')), file);
  assert.equal(readFileSync(file, 'utf8').trim(), SECRET);
  assert.equal(readOperatorSecret({ dataDir: DATA_DIR, env: {} }), SECRET);
  assert.equal(readOperatorSecret({ env: { CHANDRA_OPERATOR_SECRET: 'from-env' } }), 'from-env');
  assert.deepEqual(operatorHeaders({ dataDir: DATA_DIR, env: {} }), { 'X-Chandra-Operator': SECRET });
  assert.deepEqual(sandboxChildEnv({ PATH: 'p', CHANDRA_OPERATOR_SECRET: 's', CHANDRA_API_TOKEN: 't', MCP_ADMIN_TOKEN: 'm' }), { PATH: 'p', [SANDBOX_ENV_MARKER]: '1' });
  const req = h => ({ method: 'POST', headers: h });
  assert.match(localAdminWriteProblem(req({})), /Sec-Fetch-Site/);
  assert.match(localAdminWriteProblem(req({ 'sec-fetch-site': 'same-origin' })), /cookie/, 'r6 H-2: the header alone is forgeable');
  assert.equal(localAdminWriteProblem(req({ 'sec-fetch-site': 'same-origin', cookie: `${UI_COOKIE}=${uiCookieValue()}`, [UI_HEADER]: uiHeaderToken() })), null);
  assert.equal(localAdminWriteProblem({ method: 'GET', headers: {} }), null);
});

// ── R5-2 / R5-3 packages ───────────────────────────────────────────────────────────────────────────────────────────
function makePackage(id) {
  const dir = cp.outDirOf(id); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'spot-16x9.mp4'), 'ORIGINAL APPROVED CUT');
  writeFileSync(join(dir, 'spot-9x16.mp4'), 'ORIGINAL VERTICAL CUT');
  cp.writePackageManifest(dir, { kind: 'commercial', title: 'r5', files: [{ name: 'spot-16x9.mp4', kind: 'video', role: '16:9 spot' }, { name: 'spot-9x16.mp4', kind: 'video', role: '9:16 spot' }] });
  return dir;
}
const sha = b => createHash('sha256').update(b).digest('hex');

test('R5-2 PoC: swapping an approved file and editing its hash in approval.json reports intact:false', () => {
  const id = 'make-r5poc0001', dir = makePackage(id);
  cp.approvePackage(id, { by: 'local', note: 'ok' });
  const fresh = cp.readApproval(id);
  assert.equal(fresh.intact, true); assert.equal(fresh.signed, true); assert.equal(fresh.files, 2);
  writeFileSync(join(dir, 'spot-16x9.mp4'), 'SWAPPED UNAPPROVED CUT');
  assert.equal(cp.readApproval(id).intact, false);
  const p = join(dir, 'approval.json'), j = JSON.parse(readFileSync(p, 'utf8'));
  j.files[0].sha256 = sha(readFileSync(join(dir, 'spot-16x9.mp4')));
  writeFileSync(p, JSON.stringify(j));
  const after = cp.readApproval(id);
  assert.equal(after.intact, false, JSON.stringify(after));
  assert.deepEqual(after.changed, ['spot-16x9.mp4']);
  assert.equal(after.signed, true, 'the receipt itself is untouched');
});

test('R5-2: dropping a file from the list, editing the signed list, or editing the manifest all report intact:false', () => {
  const id = 'make-r5poc0002', dir = makePackage(id);
  cp.approvePackage(id, {});
  const p = join(dir, 'approval.json'), orig = readFileSync(p, 'utf8');
  // drop the swapped file from the unsigned list
  writeFileSync(join(dir, 'spot-9x16.mp4'), 'SWAPPED');
  const j = JSON.parse(orig); j.files = j.files.filter(f => f.name !== 'spot-9x16.mp4'); writeFileSync(p, JSON.stringify(j));
  let r = cp.readApproval(id);
  assert.equal(r.intact, false); assert.ok(r.changed.includes('spot-9x16.mp4'), 'the signed list still names it');
  // rewrite the signed list itself (deliverable): the signature no longer verifies
  writeFileSync(join(dir, 'spot-9x16.mp4'), 'ORIGINAL VERTICAL CUT');
  const k = JSON.parse(orig), d = JSON.parse(k.deliverable);
  d.files[1].sha256 = sha('SOMETHING ELSE'); k.deliverable = JSON.stringify(d); writeFileSync(p, JSON.stringify(k));
  r = cp.readApproval(id);
  assert.equal(r.signed, false); assert.equal(r.intact, false);
  // untouched approval again, then the manifest changes
  writeFileSync(p, orig);
  assert.equal(cp.readApproval(id).intact, true);
  writeFileSync(join(dir, 'package.json'), readFileSync(join(dir, 'package.json'), 'utf8').replace('"r5"', '"r5 edited"'));
  r = cp.readApproval(id);
  assert.equal(r.intact, false); assert.ok(r.changed.includes('package.json'));
});

test('R5-3: package approve is admin scope; the approver is the principal or local, never body.by', async () => {
  assert.equal(apiScopeFor('POST', '/api/studio/create/make-r5poc0003/approve'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/sites/cms/acme/review/confirm'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/integrity/plasmid/backup'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/integrity/plasmid/verify'), 'admin');
  const id = 'make-r5poc0003'; makePackage(id);
  const spoof = { by: 'Chief Compliance Officer', note: 'ok' };
  assert.equal((await post(`/api/studio/create/${id}/approve`, { body: spoof })).status, 403, 'bare loopback');
  assert.equal((await post(`/api/studio/create/${id}/approve`, { body: spoof, token: runTok })).status, 403, 'run token');
  const r = await post(`/api/studio/create/${id}/approve`, { body: spoof, token: admin });
  assert.equal(r.status, 200, await r.clone().text());
  const a = (await r.json()).approval;
  assert.equal(a.approvedBy, 'r5-admin'); assert.equal(a.intact, true);
  const local = await post(`/api/studio/create/${id}/approve`, { body: spoof, headers: { [OPERATOR_HEADER]: SECRET } });
  assert.equal((await local.json()).approval.approvedBy, 'local');
  assert.ok(!JSON.parse(readFileSync(join(cp.outDirOf(id), 'approval.json'), 'utf8')).deliverable.includes('Chief Compliance'));
});

test('R5-3: CMS confirm is admin scope, ignores body names, and site-level confirms are recorded', async () => {
  importSite('r5-cms', { brand: { name: 'R5 Clinic' }, contact: { phone: '+1 555 0100', email: 'a@r5.example', placeholder: ['phone', 'email'] }, pages: [{ id: 'home', title: 'Home', sections: [] }] });
  const body = { collection: 'site', path: 'contact', field: 'phone', by: 'mallory' };
  assert.equal((await post('/api/sites/cms/r5-cms/review/confirm', { body })).status, 403, 'bare loopback');
  assert.equal((await post('/api/sites/cms/r5-cms/review/confirm', { body, token: runTok })).status, 403, 'run token');
  const r = await post('/api/sites/cms/r5-cms/review/confirm', { body, token: admin });
  assert.equal(r.status, 200, await r.clone().text());
  assert.notEqual((await r.json()).by, 'mallory');
  const c = listConfirmations('r5-cms');
  assert.equal(c.length, 1); assert.equal(c[0].collection, 'site'); assert.equal(c[0].path, 'contact'); assert.equal(c[0].field, 'phone');
  assert.notEqual(c[0].by, 'mallory'); assert.ok(c[0].by && c[0].at);
  confirmPlaceholder('r5-cms', { collection: 'site', path: 'contact' }, { by: 'local' });
  assert.equal(listConfirmations('r5-cms')[0].by, 'local');
  assert.equal(getSite('r5-cms').confirmations.length, 2);
});

// ── R5-4 plasmid ────────────────────────────────────────────────────────────────────────────────────────────────────
test('R5-4 PoC: backup refuses paths outside the roots and secret files, with no size or hash; allowed files still pack', async () => {
  const outside = join(SCRATCH, 'outside'); mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'pin.txt'), '1234\n');
  const winIni = process.platform === 'win32' ? 'C:/Windows/win.ini' : '/etc/hostname';
  const keys = join(DATA_DIR, 'keys'); mkdirSync(keys, { recursive: true }); writeFileSync(join(keys, 'r5-probe.json'), '{"k":1}');
  const r = createPlasmidBackup([join(outside, 'pin.txt'), winIni, join(keys, 'r5-probe.json'), join(DATA_DIR, 'keys')]);
  assert.ok(r.error, JSON.stringify(r));
  assert.equal(r.refused.length, 4);
  for (const x of r.refused) { assert.equal(x.hash, undefined); assert.equal(x.size, undefined); }
  assert.match(r.refused[0].reason, /outside the backup roots/);
  assert.match(r.refused[2].reason, /secret/);
  assert.equal(backupPathProblem(join(outside, 'missing.txt')), backupPathProblem(join(outside, 'pin.txt')), 'no existence oracle outside the roots');
  const okDir = join(DATA_DIR, 'creations', 'r5'); mkdirSync(okDir, { recursive: true }); writeFileSync(join(okDir, 'note.txt'), 'hello');
  const good = createPlasmidBackup([join(okDir, 'note.txt'), join(outside, 'pin.txt')]);
  assert.equal(good.files_packed, 1); assert.equal(good.entries[0].hash, sha('hello')); assert.equal(good.refused.length, 1);
  assert.equal(verifyPlasmid(good.file).valid, true);
  assert.match(verifyPlasmid(join(outside, 'pin.txt')).error, /plasmid-backups/);
  assert.match(restorePlasmidBackup(winIni).error, /plasmid-backups/);
  // over HTTP: admin scope
  assert.equal((await post('/api/integrity/plasmid/backup', { body: { paths: [join(outside, 'pin.txt')] } })).status, 403);
  assert.equal((await post('/api/integrity/plasmid/backup', { body: { paths: [join(outside, 'pin.txt')] }, token: runTok })).status, 403);
  const viaHttp = await (await post('/api/integrity/plasmid/backup', { body: { paths: [join(outside, 'pin.txt')] }, token: admin })).json();
  assert.ok(!JSON.stringify(viaHttp).includes(sha('1234\n')), 'the secret\'s hash is not in the response');
});

// ── R5-5 picture caps ───────────────────────────────────────────────────────────────────────────────────────────────
test('R5-5: a decompression-bomb header is refused before decoding; a normal PNG loads', async () => {
  const bomb = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(bomb, 0);
  bomb.write('IHDR', 12, 'latin1'); bomb.writeUInt32BE(50_000, 16); bomb.writeUInt32BE(50_000, 20);
  const bombPath = join(SCRATCH, 'bomb.png'); writeFileSync(bombPath, bomb);
  assert.deepEqual(imageHeaderSize(bomb), { format: 'png', width: 50_000, height: 50_000 });
  await assert.rejects(loadImageCapped(bombPath), /pixel cap/);
  const junk = join(SCRATCH, 'junk.bin'); writeFileSync(junk, Buffer.alloc(64, 7));
  await assert.rejects(loadImageCapped(junk), /header/);
  await assert.rejects(loadImageCapped(junk, { maxBytes: 10 }), /byte cap/);
  const { createCanvas } = await import('@napi-rs/canvas');
  const small = join(SCRATCH, 'small.png'); writeFileSync(small, createCanvas(12, 8).encode ? await createCanvas(12, 8).encode('png') : createCanvas(12, 8).toBuffer('image/png'));
  const img = await loadImageCapped(small);
  assert.equal(img.width, 12); assert.equal(img.height, 8);
  assert.ok(MAX_IMAGE_PIXELS <= 25_000_000);
  const jpegish = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x10, 0x00, 0x20, 0x00, 0x03, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageHeaderSize(jpegish), { format: 'jpeg', width: 0x2000, height: 0x1000 });
});

test('requireApiAuth on a single admin route behaves the same as the scoped middleware', async () => {
  const mw = requireApiAuth({ requiredScope: 'admin' });
  const run = headers => new Promise(resolve => {
    const res = { status(c) { this.c = c; return this; }, json() { resolve(this.c); return this; }, setHeader() { return this; } };
    mw({ method: 'POST', headers, socket: { remoteAddress: '127.0.0.1' } }, res, () => resolve(200));
  });
  assert.equal(await run({}), 403);
  assert.equal(await run({ [OPERATOR_HEADER]: SECRET }), 200);
});
