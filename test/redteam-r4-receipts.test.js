// Red-team round 4 (2026-12-07), V-7 and V-9, from poc-deploy-receipt-chain.mjs:
//   V-7 deploy receipts were inserted with no seq/prev_hash, so deleting one left verifyChain() ok; deleting the newest
//       chained row was undetected too (no anchor outside the database).
//   V-9 the requester of a deploy could approve it; routeTarget took any siteDir inside data/ (data/keys); a DPAPI
//       failure fell back to plain key storage silently.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const DATA = mkdtempSync(join(os.tmpdir(), 'chandra-r4-receipts-'));
process.env.CHANDRA_DATA_DIR = DATA;
process.env.CHANDRA_KEY_DPAPI = '0';
const { db } = await import('../server/db.js');
const rc = await import('../server/fleet/receipts.js');
const dep = await import('../server/deploy-site/index.js');
const { sealSecret, KEYS_DIR } = await import('../server/key-store.js');
after(() => { try { db.close(); } catch { /* closed */ } rmSync(DATA, { recursive: true, force: true, maxRetries: 3 }); });

const site = join(DATA, 'sites', 'one'); mkdirSync(site, { recursive: true }); writeFileSync(join(site, 'index.html'), '<h1>x</h1>');
const approve = (n) => rc.receiptForApproval({ approvalId: `a${n}`, runId: 'r1', tool: 'x.y', args: {}, decision: 'approved' });

test('V-7: a deploy receipt is a chained link, and deleting it breaks the chain', async () => {
  approve(1);
  const d = dep.requestDeploy({ siteDir: site, target: { adapter: 'folder', path: join(DATA, 'export'), zip: false }, requestedBy: 'agent:test' });
  const done = await dep.approveDeploy(d.id, { approver: 'dana' });
  approve(2); approve(3);
  const rows = db.prepare('SELECT kind, seq FROM tool_receipts ORDER BY seq').all();
  assert.deepEqual(rows.map(r => `${r.kind}:${r.seq}`), ['approval:1', 'site_deploy:2', 'approval:3', 'approval:4']);
  assert.equal(rc.verifyChain().ok, true, JSON.stringify(rc.verifyChain().problems));
  assert.equal(dep.verifyDeploy(d.id).ok, true);
  db.prepare('DELETE FROM tool_receipts WHERE id = ?').run(done.receiptId);
  const v = rc.verifyChain();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some(p => /missing|deleted/.test(p)), v.problems.join('\n'));
});

test('V-7: deleting the NEWEST receipt is caught by the signed head anchor in data/keys', () => {
  db.prepare('DELETE FROM tool_receipts').run();
  rmSync(join(KEYS_DIR, 'receipt-chain-head.json'), { force: true });
  approve(10); approve(11); approve(12);
  const anchorFile = join(KEYS_DIR, 'receipt-chain-head.json');
  assert.ok(existsSync(anchorFile));
  const a = JSON.parse(readFileSync(anchorFile, 'utf8'));
  assert.equal(a.seq, 3); assert.match(a.sig, /^[0-9a-f]{128}$/);
  assert.equal(rc.verifyChain().ok, true);
  db.prepare('DELETE FROM tool_receipts WHERE seq = (SELECT MAX(seq) FROM tool_receipts)').run();
  const v = rc.verifyChain();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some(p => /anchor says seq 3/.test(p)), v.problems.join('\n'));
});

test('V-7: a forged or edited anchor is reported, not trusted', () => {
  db.prepare('DELETE FROM tool_receipts').run();
  rmSync(join(KEYS_DIR, 'receipt-chain-head.json'), { force: true });
  approve(20); approve(21);
  const file = join(KEYS_DIR, 'receipt-chain-head.json');
  const a = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...a, seq: 1 }));         // roll the anchor back without the key
  const v = rc.verifyChain();
  assert.equal(v.ok, false);
  assert.ok(v.problems.some(p => /not signed/.test(p)), v.problems.join('\n'));
});

test('V-9: the requester cannot approve their own deploy (local single operator excepted, configurable)', async () => {
  const d = dep.requestDeploy({ siteDir: site, target: { adapter: 'folder', path: join(DATA, 'export2'), zip: false }, requestedBy: 'dana@clinic' });
  await assert.rejects(dep.approveDeploy(d.id, { approver: 'Dana@Clinic' }), e => e.status === 403 && /cannot also approve/.test(e.message));
  assert.equal(dep.getDeploy(d.id, false).status, 'pending');
  assert.equal(dep.selfApprovalAllowed('local', {}), true);
  assert.equal(dep.selfApprovalAllowed('local', { CHANDRA_DEPLOY_SELF_APPROVE: 'off' }), false);
  assert.equal(dep.selfApprovalAllowed('dana@clinic', {}), false);
  const ok = await dep.approveDeploy(d.id, { approver: 'sam@clinic' });
  assert.equal(ok.status, 'deployed');
  const l = dep.requestDeploy({ siteDir: site, target: { adapter: 'folder', path: join(DATA, 'export3'), zip: false }, requestedBy: 'local' });
  process.env.CHANDRA_DEPLOY_SELF_APPROVE = 'off';
  try { await assert.rejects(dep.approveDeploy(l.id, { approver: 'local' }), { status: 403 }); } finally { delete process.env.CHANDRA_DEPLOY_SELF_APPROVE; }
  assert.equal((await dep.approveDeploy(l.id, { approver: 'local' })).status, 'deployed');
});

test('V-9: a route siteDir must be a built site, never data/keys', () => {
  mkdirSync(join(DATA, 'keys'), { recursive: true });
  assert.equal(dep.routeTarget({ site: 'one', siteDir: join(DATA, 'keys') }).siteDir, join(dep.SITES_ROOT, 'one'));
  assert.equal(dep.routeTarget({ site: 'one', siteDir: DATA }).siteDir, join(dep.SITES_ROOT, 'one'));
  assert.equal(dep.routeTarget({ site: 'one', siteDir: join(dep.SITES_ROOT, 'one') }).siteDir, join(dep.SITES_ROOT, 'one'));
  const rel = join(DATA, 'site-cms', 'x', 'releases', '1');
  assert.equal(dep.routeTarget({ site: 'x', siteDir: rel }).siteDir, rel);
});

test('V-9: a DPAPI failure refuses to store the key unless plain keys are allowed', { skip: process.platform !== 'win32' && 'DPAPI is Windows only' }, () => {
  const failing = () => { throw new Error('simulated DPAPI failure'); };
  const prev = process.env.CHANDRA_KEY_DPAPI;
  process.env.CHANDRA_KEY_DPAPI = '1';
  try {
    assert.throws(() => sealSecret(Buffer.from('seed'), { dpapiImpl: failing }), /plain key storage is not allowed/);
    process.env.CHANDRA_ALLOW_PLAIN_KEYS = '1';
    assert.deepEqual(sealSecret(Buffer.from('seed'), { dpapiImpl: failing }), { protection: 'acl', hex: Buffer.from('seed').toString('hex') });
  } finally { process.env.CHANDRA_KEY_DPAPI = prev; delete process.env.CHANDRA_ALLOW_PLAIN_KEYS; }
});
