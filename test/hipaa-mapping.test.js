// Gauntlet r11 D6: the signed evidence pack maps HIPAA 45 CFR 164.312 technical safeguards to the concrete Chandra
// control, the evidence observed when the pack was built, and an honest status (met | partial | gap) with the gaps named.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const H = await import('../server/security/hipaa.js');
const S = await import('../server/security/scope.js');
const E = await import('../server/security/evidence.js');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3_600_000, T0 = Date.now();
const operator = { userId: 'vaughn', scopes: ['admin'], via: 'pat-test', tokenId: 'tok-h' };
const baseFacts = {
  dbEncryptedAtRest: false, dbHeader: 'SQLite format 3', receiptChain: { ok: true, length: 12 }, adminAuditReceipts: 3,
  pairingRequired: true, loopbackTrust: true, requireApiAuth: false, production: false, host: '127.0.0.1', loopbackBind: true,
  patDefaultTtlDays: 90, sealAll: false, phoneBridge: false, receiptKeyProtection: 'dpapi',
};
const byId = (list, id) => list.find(s => s.id === id);

test('every 164.312 standard is mapped, with its implementation specifications marked required or addressable', () => {
  const m = H.hipaaMapping(baseFacts);
  assert.deepEqual(m.map(s => s.id), ['164.312(a)(1)', '164.312(b)', '164.312(c)(1)', '164.312(d)', '164.312(e)(1)']);
  for (const s of m) {
    assert.ok(s.name && s.control && s.control.length > 40, `${s.id} names a concrete control`);
    assert.ok(['met', 'partial', 'gap'].includes(s.status), `${s.id} status`);
    assert.ok(Array.isArray(s.evidence) && s.evidence.length > 0 && s.evidence.every(e => e.what && 'observed' in e));
    assert.ok(Array.isArray(s.where) && s.where.length > 0);
    for (const spec of s.implementationSpecs) assert.ok(['required', 'addressable'].includes(spec.kind), `${s.id} ${spec.name}`);
  }
  const ac = byId(m, '164.312(a)(1)').implementationSpecs.map(x => x.name);
  assert.deepEqual(ac, ['Unique user identification', 'Emergency access procedure', 'Automatic logoff', 'Encryption and decryption']);
  assert.deepEqual(byId(m, '164.312(e)(1)').implementationSpecs.map(x => x.name), ['Integrity controls', 'Encryption']);
});

test('every source file a control cites exists in this repository (the map is not fiction)', () => {
  for (const s of H.hipaaMapping(baseFacts)) for (const w of s.where) {
    const file = w.split(/[:#\s]/)[0];
    assert.ok(existsSync(join(ROOT, file)), `${s.id} cites ${file}, which does not exist`);
  }
});

test('gaps are named honestly: plaintext SQLite, opt-in PHI sealing, open loopback reads, no emergency procedure', () => {
  const m = H.hipaaMapping(baseFacts);
  const ac = byId(m, '164.312(a)(1)');
  assert.notEqual(ac.status, 'met');
  assert.ok(ac.gaps.some(g => /not encrypted at rest/i.test(g)));
  assert.ok(ac.gaps.some(g => /emergency/i.test(g)));
  assert.ok(ac.gaps.some(g => /GET|read/i.test(g) && /owner/i.test(g)), 'open loopback reads are listed as the owner\'s pending decision');
  const tx = byId(m, '164.312(e)(1)');
  assert.ok(tx.gaps.some(g => /PHI sealing/i.test(g) && /opt-in|off/i.test(g)));
  const sealed = H.hipaaMapping({ ...baseFacts, sealAll: true });
  assert.ok(!byId(sealed, '164.312(e)(1)').gaps.some(g => /PHI sealing/i.test(g) && /off/i.test(g)));
});

test('status follows the observed evidence: a broken receipt chain turns audit controls into a gap', () => {
  // review 2026-12-11: PHI reads are not audited, so even a verifying chain is only partial, never met
  assert.equal(byId(H.hipaaMapping(baseFacts), '164.312(b)').status, 'partial');
  const broken = byId(H.hipaaMapping({ ...baseFacts, receiptChain: { ok: false, length: 12, problems: ['x'] } }), '164.312(b)');
  assert.equal(broken.status, 'gap');
  const noPair = byId(H.hipaaMapping({ ...baseFacts, pairingRequired: false }), '164.312(d)');
  assert.ok(noPair.gaps.some(g => /pairing/i.test(g)));
});

test('observeControls reads real state: the test database file is plain SQLite, so not encrypted at rest', () => {
  const f = H.observeControls();
  assert.equal(f.dbEncryptedAtRest, false);
  assert.match(f.dbHeader, /^SQLite format 3/);
  assert.equal(typeof f.receiptChain.ok, 'boolean');
  assert.equal(typeof f.pairingRequired, 'boolean');
});

test('findings are mapped to safeguards by their words', () => {
  const m = H.mapFindingToHipaa({ title: 'Session token accepted without expiry', category: 'authentication' });
  assert.ok(m.some(x => x.id === '164.312(d)'));
  assert.ok(H.mapFindingToHipaa({ title: 'API served over plain HTTP, no TLS' }).some(x => x.id === '164.312(e)(1)'));
  assert.ok(H.mapFindingToHipaa({ title: 'Admin actions are not logged' }).some(x => x.id === '164.312(b)'));
});

test('the signed evidence pack carries the HIPAA map; each safeguard is a signed entry and editing one fails verification', () => {
  const e = S.createEngagement({ client: 'Clinic', title: 'hipaa pack', targets: ['clinic.test'], startsAt: T0 - HOUR, endsAt: T0 + HOUR }, { principal: operator, now: T0 });
  E.addFinding(e.id, { title: 'Session cookie without Secure flag', severity: 'medium', target: 'clinic.test', category: 'authentication' }, { now: T0 });
  const out = E.exportEvidencePack(e.id, { now: T0 });
  assert.equal(out.verification.ok, true, JSON.stringify(out.verification.checks.filter(c => !c.ok)));
  const pack = JSON.parse(readFileSync(join(out.dir, 'pack.json'), 'utf8'));
  assert.match(pack.hipaa.spec, /164\.312/);
  assert.equal(pack.hipaa.safeguards.length, 5);
  assert.match(pack.hipaa.disclaimer, /not a compliance opinion|not an auditor/i);
  assert.ok(pack.findings[0].hipaa.some(x => x.id === '164.312(d)'));
  const receipt = JSON.parse(readFileSync(join(out.dir, 'receipt.json'), 'utf8'));
  assert.equal(receipt.entries.filter(x => x.kind === 'hipaa.safeguard').length, 5);
  assert.match(readFileSync(join(out.dir, 'VERIFY.md'), 'utf8'), /164\.312/);
  // claim a gap is met: the signature check must fail
  const forged = JSON.parse(readFileSync(join(out.dir, 'pack.json'), 'utf8'));
  forged.hipaa.safeguards[0].status = 'met';
  forged.hipaa.safeguards[0].gaps = [];
  writeFileSync(join(out.dir, 'pack.json'), JSON.stringify(forged));
  assert.equal(E.verifyEvidencePackDir(out.dir).ok, false);
});

test('review 2026-12-11: an empty or truncated database file is "unknown", never "encrypted"; a written break-glass procedure changes (a)(1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hipaa-hdr-'));
  try {
    writeFileSync(join(dir, 'chandra.db'), '');
    assert.equal(H.observeControls({ dataDir: dir }).dbEncryptedAtRest, null);
    writeFileSync(join(dir, 'chandra.db'), 'SQLite');
    assert.equal(H.observeControls({ dataDir: dir }).dbEncryptedAtRest, null);
    writeFileSync(join(dir, 'chandra.db'), Buffer.alloc(64, 0x7a));
    assert.equal(H.observeControls({ dataDir: dir }).dbEncryptedAtRest, true, 'a full non-SQLite header reads as encrypted');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const ac = facts => H.hipaaMapping(facts).find(s => s.id === '164.312(a)(1)');
  assert.equal(ac({ ...baseFacts, emergencyProcedure: false }).status, 'gap');
  const better = ac({ ...baseFacts, emergencyProcedure: true, requireApiAuth: true });
  assert.equal(better.status, 'partial');
  assert.ok(!better.gaps.some(g => /emergency/i.test(g)));
});
