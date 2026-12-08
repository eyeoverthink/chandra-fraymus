// R1-07: the evidence pack — findings mapped to Trust Services Criteria, the engagement's tool receipts, a hash of every
// file — signed with Chandra's receipt key and checkable offline. Changing any entry must make verification fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../server/config.js';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const S = await import('../server/security/scope.js');
const E = await import('../server/security/evidence.js');
const R = await import('../server/fleet/receipts.js');

const HOUR = 3_600_000, T0 = Date.now();
const operator = { userId: 'vaughn', scopes: ['admin'], via: 'pat-test', tokenId: 'tok-1' };
const sha = b => createHash('sha256').update(b).digest('hex');

function setup() {
  const e = S.createEngagement({ client: 'Acme', title: 'pack test', targets: ['app.acme.test'], startsAt: T0 - HOUR, endsAt: T0 + HOUR }, { principal: operator, now: T0 });
  const runId = 'run-' + randomUUID().slice(0, 8);
  R.noteToolCall(runId, { tool: 'hermes.api_get', args: { url: 'https://app.acme.test/' }, result: { status: 200 }, ms: 12, agentId: 'tycho' });
  R.receiptForRun(runId, { status: 'done', reply: 'headers checked', agentId: 'tycho' });
  E.addFinding(e.id, { title: 'Session cookie without Secure flag', severity: 'medium', target: 'https://app.acme.test/login', category: 'authentication',
    description: 'The session cookie is sent without the Secure attribute.', runId }, { now: T0 });
  E.addFinding(e.id, { title: 'Missing Content-Security-Policy header', severity: 'low', target: 'app.acme.test', category: 'headers', description: 'No CSP header on the login page.' }, { now: T0 });
  E.addFinding(e.id, { title: 'Error logs not monitored', severity: 'low', target: 'app.acme.test', category: 'logging', criteria: ['CC7.2', 'XX9.9'] }, { now: T0 });
  E.addEngagementFile(e.id, { name: 'headers.txt', data: Buffer.from('set-cookie: sid=1; HttpOnly\n') });
  E.addEngagementFile(e.id, { name: 'notes.md', data: Buffer.from('# notes\n') });
  return { e, runId };
}

test('findings outside scope are refused; criteria are mapped by rule and unknown ids dropped', () => {
  const { e } = setup();
  assert.throws(() => E.addFinding(e.id, { title: 'x', severity: 'high', target: 'other.example' }, { now: T0 }), /out of scope/);
  assert.throws(() => E.addFinding(e.id, { title: 'x', severity: 'catastrophic', target: 'app.acme.test' }, { now: T0 }), /severity/);
  const f = E.listFindings(e.id);
  const by = Object.fromEntries(f.map(x => [x.title, x.criteria.map(c => c.id)]));
  assert.deepEqual(by['Session cookie without Secure flag'], ['CC6.1']);
  assert.ok(by['Missing Content-Security-Policy header'].includes('CC6.6'));
  assert.deepEqual(by['Error logs not monitored'], ['CC7.2'], 'an unknown criterion id is dropped');
});

test('the pack is built from the engagement, verifies, and pack.json hashes to what the signed deliverable says', () => {
  const { e, runId } = setup();
  const out = E.exportEvidencePack(e.id, { now: T0 });
  assert.ok(existsSync(join(out.dir, 'pack.json')) && existsSync(join(out.dir, 'receipt.json')) && existsSync(join(out.dir, 'deliverable.txt')));
  const pack = JSON.parse(readFileSync(join(out.dir, 'pack.json'), 'utf8'));
  assert.equal(pack.engagement.authorisedBy, 'vaughn');
  assert.equal(pack.findings.length, 3);
  assert.equal(pack.receipts.length, 1, 'the run linked by a finding brings its tool receipt');
  assert.equal(pack.receipts[0].runId, runId);
  assert.deepEqual(pack.files.map(f => f.name).sort(), ['headers.txt', 'notes.md']);
  assert.equal(pack.files.find(f => f.name === 'headers.txt').sha256, sha(Buffer.from('set-cookie: sid=1; HttpOnly\n')));
  assert.ok(pack.criteria['CC6.1'].length >= 1);
  assert.equal(JSON.parse(readFileSync(join(out.dir, 'deliverable.txt'), 'utf8')).bodySha256, sha(readFileSync(join(out.dir, 'pack.json'))),
    'sha256 of the pack.json file is the bodySha256 inside the signed deliverable');
  const v = E.verifyEvidencePackDir(out.dir);
  assert.equal(v.ok, true, JSON.stringify(v.checks.filter(c => !c.ok)));
});

test('changing any entry makes verification fail: a finding, a receipt entry, an embedded tool receipt, a file', () => {
  const { e } = setup();
  const out = E.exportEvidencePack(e.id, { now: T0 });
  const copy = () => { const d = mkdtempSync(join(DATA_DIR, 'pack-')); cpSync(out.dir, d, { recursive: true }); return d; };
  const editJson = (d, f, fn) => { const p = join(d, f); const j = JSON.parse(readFileSync(p, 'utf8')); fn(j); writeFileSync(p, JSON.stringify(j)); };

  let d = copy(); editJson(d, 'pack.json', j => { j.findings[0].severity = 'info'; });
  assert.equal(E.verifyEvidencePackDir(d).ok, false, 'a finding changed');

  d = copy(); editJson(d, 'receipt.json', j => { j.entries[1].data.sha256 = '0'.repeat(64); });
  assert.equal(E.verifyEvidencePackDir(d).ok, false, 'a signed entry changed');

  d = copy(); editJson(d, 'pack.json', j => { j.receipts[0].receipt.entries[0].data.tool = 'other.tool'; });
  assert.equal(E.verifyEvidencePackDir(d).ok, false, 'an embedded tool receipt changed');

  d = copy(); writeFileSync(join(d, 'files', 'headers.txt'), 'set-cookie: sid=1; HttpOnly; Secure\n');
  assert.equal(E.verifyEvidencePackDir(d).ok, false, 'an evidence file changed');

  d = copy(); editJson(d, 'pack.json', j => { j.files.pop(); });
  assert.equal(E.verifyEvidencePackDir(d).ok, false, 'a file dropped from the list');

  assert.equal(E.verifyEvidencePackDir(out.dir).ok, true, 'the original still verifies');
});

// The reviewed copy of @eyeoverthink/ai-receipt 2.0.0 (F:/Claude-Work/eyeoverthink-npm, not installed here). Skipped when
// absent; AI_RECEIPT_BIN overrides. This is the "verifies offline with npx @eyeoverthink/ai-receipt" check without a network.
const AI_RECEIPT = process.env.AI_RECEIPT_BIN || 'F:/Claude-Work/eyeoverthink-npm/2026-12-04/src/eyeoverthink-ai-receipt-2.0.0/package/bin/ai-receipt.js';
test('the pack receipt verifies with the independent ai-receipt CLI, pinned to Chandra\'s key; a changed entry fails there too', { skip: !existsSync(AI_RECEIPT) && 'ai-receipt 2.0.0 copy not present' }, () => {
  const { e } = setup();
  const out = E.exportEvidencePack(e.id, { now: T0 });
  const key = R.publicKey().publicKeyHex;
  const run = dir => spawnSync(process.execPath, [AI_RECEIPT, 'verify', join(dir, 'receipt.json'), join(dir, 'deliverable.txt'), '--key', key], { encoding: 'utf8' });
  const good = run(out.dir);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /OUTCOME: verified/);
  const d = mkdtempSync(join(DATA_DIR, 'pack-ai-'));
  cpSync(out.dir, d, { recursive: true });
  const p = join(d, 'receipt.json'); const j = JSON.parse(readFileSync(p, 'utf8'));
  j.entries[0].data.name = 'forged'; writeFileSync(p, JSON.stringify(j));
  assert.equal(run(d).status, 1);
  const wrongKey = spawnSync(process.execPath, [AI_RECEIPT, 'verify', join(out.dir, 'receipt.json'), join(out.dir, 'deliverable.txt'), '--key', 'ab'.repeat(32)], { encoding: 'utf8' });
  assert.notEqual(wrongKey.status, 0, 'pinned to another key it does not verify');
});
