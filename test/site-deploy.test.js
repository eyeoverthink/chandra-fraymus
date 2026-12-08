// Static-site deploy: folder and local-git targets behind an approval, with a signed receipt; hosted stubs refuse.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import express from 'express';
import { approveDeploy, getDeploy, hashSite, installSiteDeployRoutes, listAdapters, rejectDeploy, requestDeploy, SITES_ROOT, verifyDeploy, zipFolder } from '../server/deploy-site/index.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-deploy-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const SITE = join(ROOT, 'site');
const put = (p, s) => { mkdirSync(join(SITE, p, '..'), { recursive: true }); writeFileSync(join(SITE, p), s); };
put('index.html', '<!doctype html><title>root</title>');
put('en/index.html', '<!doctype html><title>en</title>');
put('assets/site.js', 'console.log(1)');
put('_headers', '/*\n  X-Content-Type-Options: nosniff\n');

test('the site hash is a Merkle root over paths and contents', () => {
  const h = hashSite(SITE);
  assert.equal(h.count, 4); assert.match(h.root, /^[0-9a-f]{64}$/);
  assert.equal(hashSite(SITE).root, h.root, 'deterministic');
  put('en/index.html', '<!doctype html><title>EN</title>');
  assert.notEqual(hashSite(SITE).root, h.root, 'content change changes the root');
  put('en/index.html', '<!doctype html><title>en</title>');
  assert.equal(hashSite(SITE).root, h.root);
});

test('folder deploy: nothing is written until approval; then the files, a zip and a receipt that verifies', async () => {
  const target = { adapter: 'folder', path: join(ROOT, 'dist') };
  const d = requestDeploy({ siteDir: SITE, target, requestedBy: 'agent:test' });
  assert.equal(d.status, 'pending'); assert.equal(d.files, 4);
  assert.ok(!existsSync(target.path), 'a pending deploy writes nothing');
  await assert.rejects(approveDeploy(d.id, {}), /approver is required/);
  const done = await approveDeploy(d.id, { approver: 'Dana (clinic manager)' });
  assert.equal(done.status, 'deployed');
  assert.equal(readFileSync(join(target.path, 'en/index.html'), 'utf8'), '<!doctype html><title>en</title>');
  assert.equal(hashSite(target.path).root, d.siteRoot);
  assert.ok(existsSync(target.path + '.zip'));
  // the stored zip opens: its first local header names a site file and holds its bytes verbatim
  const zip = readFileSync(target.path + '.zip');
  assert.equal(zip.readUInt32LE(0), 0x04034b50); assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50); assert.equal(zip.readUInt16LE(zip.length - 12), 4);
  assert.deepEqual(zip, zipFolder(SITE, hashSite(SITE).files));
  // receipt: signed with Chandra's key, binds root, file count, target, approver and time
  const r = JSON.parse(done.deliverable);
  assert.equal(r.site.merkleRoot, d.siteRoot); assert.equal(r.site.files, 4); assert.equal(r.target.adapter, 'folder'); assert.equal(r.approver, 'Dana (clinic manager)'); assert.ok(Date.parse(r.approvedAt));
  assert.equal(r.requestedBy, 'agent:test'); assert.equal(r.outcome, 'deployed');
  const v = verifyDeploy(d.id);
  assert.equal(v.receipt, 'verified'); assert.equal(v.boundToSite, true); assert.equal(v.targetMatches, true); assert.equal(v.ok, true);
  // tampering with the deployed folder is noticed; tampering with the receipt is noticed
  writeFileSync(join(target.path, 'en/index.html'), 'defaced');
  assert.equal(verifyDeploy(d.id).targetMatches, false);
  const forged = JSON.parse(done.deliverable); forged.approver = 'someone else';
  const { verifyReceipt } = await import('../server/fleet/receipts.js');
  assert.notEqual(verifyReceipt(done.receipt, JSON.stringify(forged)).outcome, 'verified');
  await assert.rejects(approveDeploy(d.id, { approver: 'x' }), /not pending/);
});

test('a site that changed after the request is not deployed', async () => {
  const d = requestDeploy({ siteDir: SITE, target: { adapter: 'folder', path: join(ROOT, 'dist2') } });
  put('assets/site.js', 'console.log(2)');
  await assert.rejects(approveDeploy(d.id, { approver: 'Dana' }), /changed after/);
  assert.equal(getDeploy(d.id).status, 'stale'); assert.ok(!existsSync(join(ROOT, 'dist2')));
  put('assets/site.js', 'console.log(1)');
});

test('a folder that was not made by a deploy is never overwritten', () => {
  const other = join(ROOT, 'precious'); mkdirSync(other); writeFileSync(join(other, 'notes.txt'), 'keep');
  assert.throws(() => requestDeploy({ siteDir: SITE, target: { adapter: 'folder', path: other } }), /not empty and was not made by a site deploy/);
});

test('git-local deploy: the site becomes a commit on a branch of a local bare repo, receipted', async () => {
  const repo = join(ROOT, 'site.git');
  assert.throws(() => requestDeploy({ siteDir: SITE, target: { adapter: 'git-local', repo: 'https://github.com/x/y.git' } }), /URLs are refused/);
  const d = requestDeploy({ siteDir: SITE, target: { adapter: 'git-local', repo, create: true, branch: 'gh-pages' } });
  const done = await approveDeploy(d.id, { approver: 'Dana' });
  assert.equal(done.status, 'deployed', done.error);
  const git = (...a) => execFileSync('git', ['--git-dir', repo, ...a], { encoding: 'utf8' }).trim();
  assert.equal(git('show', 'gh-pages:en/index.html'), '<!doctype html><title>en</title>');
  assert.deepEqual(git('ls-tree', '-r', '--name-only', 'gh-pages').split('\n').sort(), ['_headers', 'assets/site.js', 'en/index.html', 'index.html']);
  assert.match(git('log', '-1', '--format=%B', 'gh-pages'), new RegExp(`site-root: ${d.siteRoot}`));
  assert.equal(JSON.parse(done.deliverable).target.commit, done.result.commit);
  assert.equal(verifyDeploy(d.id).ok, true);
  // a second deploy stacks on the first
  put('en/new.html', 'x');
  const d2 = requestDeploy({ siteDir: SITE, target: { adapter: 'git-local', repo, branch: 'gh-pages' } });
  const done2 = await approveDeploy(d2.id, { approver: 'Dana' });
  assert.equal(done2.result.parent, done.result.commit);
  rmSync(join(SITE, 'en/new.html'));
});

test('hosted adapters are stubs: refused without a token in the environment, and never call out', async () => {
  assert.ok(listAdapters().some(a => a.name === 'netlify' && a.stub));
  const saved = { n: process.env.NETLIFY_AUTH_TOKEN, c: process.env.CLOUDFLARE_API_TOKEN };
  delete process.env.NETLIFY_AUTH_TOKEN; delete process.env.CLOUDFLARE_API_TOKEN;
  assert.throws(() => requestDeploy({ siteDir: SITE, target: { adapter: 'netlify', siteId: 's1', token: 'pasted-in-body' } }), /NETLIFY_AUTH_TOKEN in the server environment/);
  assert.throws(() => requestDeploy({ siteDir: SITE, target: { adapter: 'cloudflare-pages', project: 'p' } }), /CLOUDFLARE_API_TOKEN/);
  // with a token it may be requested, still needs approval, and the stub then refuses without any network call
  const realFetch = globalThis.fetch; let called = false; globalThis.fetch = async () => { called = true; throw new Error('no'); };
  process.env.NETLIFY_AUTH_TOKEN = 'test-token';
  try {
    const d = requestDeploy({ siteDir: SITE, target: { adapter: 'netlify', siteId: 's1' } });
    assert.equal(d.status, 'pending'); assert.ok(!JSON.stringify(d).includes('test-token'));
    const done = await approveDeploy(d.id, { approver: 'Dana' });
    assert.equal(done.status, 'failed'); assert.match(done.error, /stub/); assert.equal(called, false);
    assert.equal(JSON.parse(done.deliverable).outcome, 'failed');
  } finally { globalThis.fetch = realFetch; if (saved.n) process.env.NETLIFY_AUTH_TOKEN = saved.n; else delete process.env.NETLIFY_AUTH_TOKEN; if (saved.c) process.env.CLOUDFLARE_API_TOKEN = saved.c; }
});

test('reject closes a request and writes nothing', () => {
  const d = requestDeploy({ siteDir: SITE, target: { adapter: 'folder', path: join(ROOT, 'dist3') } });
  assert.equal(rejectDeploy(d.id, { approver: 'Dana', reason: 'not yet' }).status, 'rejected');
  assert.ok(!existsSync(join(ROOT, 'dist3')));
});

test('the signed receipt binds the quality gate (pages, axe counts, Lighthouse minimums, gate JSON hash) and site.json', async () => {
  put('site.json', JSON.stringify({ spec: { brand: { name: 'x' } } }));
  const gate = { ok: true, pages: ['/', '/en/', '/fr/'], at: '2026-12-07T10:00:00.000Z', thresholds: { performance: 95 }, failures: [],
    axe: { pages: 3, violations: 1, critical: 0, serious: 0, moderate: 1, minor: 0, list: [] }, noJs: [{ page: '/', hidden: 0 }],
    lighthouse: { formFactor: 'mobile', runs: [{ page: '/', scores: {}, lcpMs: 900, cls: 0 }, { page: '/en/', scores: {}, lcpMs: 1010, cls: 0.01 }], min: { performance: 98, accessibility: 100, 'best-practices': 100, seo: 100 } } };
  try {
    const d = requestDeploy({ siteDir: SITE, target: { adapter: 'folder', path: join(ROOT, 'dist-gate') }, requestedBy: 'cms', gate });
    assert.equal(d.meta.gate.pages, 3);
    const done = await approveDeploy(d.id, { approver: 'local' });
    const r = JSON.parse(done.deliverable);
    assert.equal(r.gate.ok, true); assert.equal(r.gate.pages, 3);
    assert.deepEqual(r.gate.axe, { pages: 3, violations: 1, critical: 0, serious: 0, moderate: 1, minor: 0 });
    assert.deepEqual(r.gate.lighthouse.min, { performance: 98, accessibility: 100, 'best-practices': 100, seo: 100 });
    assert.equal(r.gate.lighthouse.maxLcpMs, 1010); assert.equal(r.gate.noJsHidden, 0);
    const { createHash } = await import('node:crypto');
    assert.equal(r.gate.sha256, createHash('sha256').update(JSON.stringify(gate)).digest('hex'));
    assert.equal(r.site.siteJsonSha256, createHash('sha256').update(readFileSync(join(SITE, 'site.json'))).digest('hex'));
    assert.equal(verifyDeploy(d.id).ok, true);
    // changing the gate numbers after signing breaks the receipt
    const forged = JSON.parse(done.deliverable); forged.gate.axe.violations = 0;
    const { verifyReceipt } = await import('../server/fleet/receipts.js');
    assert.notEqual(verifyReceipt(done.receipt, JSON.stringify(forged)).outcome, 'verified');
    // a deploy with no gate says so (null), rather than leaving the field out
    const d2 = requestDeploy({ siteDir: SITE, target: { adapter: 'folder', path: join(ROOT, 'dist-nogate') } });
    assert.equal(JSON.parse((await approveDeploy(d2.id, { approver: 'local' })).deliverable).gate, null);
  } finally { rmSync(join(SITE, 'site.json'), { force: true }); }
});

test('routes: targets are confined under the data folder; the approver is the principal or "local", never the body', async () => {
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.headers['x-test-principal']) req.principal = { name: req.headers['x-test-principal'] }; next(); });
  installSiteDeployRoutes(app);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, b, h = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(b) }).then(async r => ({ status: r.status, body: await r.json() }));
  try {
    mkdirSync(join(SITES_ROOT, 'route-test'), { recursive: true }); writeFileSync(join(SITES_ROOT, 'route-test', 'index.html'), 'hi');
    const r = await post('/api/sites/deploy', { site: 'route-test', target: { adapter: 'folder', path: 'C:/Windows/evil', name: '../../x' } });
    assert.equal(r.status, 201);
    assert.ok(r.body.target.path.includes('site-exports'), r.body.target.path); assert.ok(!r.body.target.path.includes('Windows'));
    assert.equal(r.body.requestedBy, 'local');
    // a name in the body is ignored: an unauthenticated loopback approval is recorded as 'local'
    const ok = await post(`/api/sites/deploy/${r.body.id}/approve`, { approver: 'Mallory (CEO)' });
    assert.equal(ok.status, 200); assert.equal(ok.body.check.ok, true);
    assert.equal(ok.body.approver, 'local'); assert.equal(JSON.parse(ok.body.deliverable).approver, 'local');
    // with an authenticated principal, the principal is the approver, whatever the body says
    const r2 = await post('/api/sites/deploy', { site: 'route-test', target: { adapter: 'folder', name: 'route-test-2' } }, { 'x-test-principal': 'dana@clinic' });
    // r4 V-9: the requester cannot approve their own deploy; another principal can
    const self = await post(`/api/sites/deploy/${r2.body.id}/approve`, { approver: 'Mallory (CEO)' }, { 'x-test-principal': 'dana@clinic' });
    assert.equal(self.status, 403, JSON.stringify(self.body)); assert.match(self.body.error, /cannot also approve/);
    const ok2 = await post(`/api/sites/deploy/${r2.body.id}/approve`, { approver: 'Mallory (CEO)' }, { 'x-test-principal': 'sam@clinic' });
    assert.equal(JSON.parse(ok2.body.deliverable).approver, 'sam@clinic'); assert.equal(JSON.parse(ok2.body.deliverable).requestedBy, 'dana@clinic');
    assert.equal((await fetch(`${base}/api/sites/deploy/adapters`).then(x => x.json())).adapters.length, 4);
  } finally { server.close(); }
});
