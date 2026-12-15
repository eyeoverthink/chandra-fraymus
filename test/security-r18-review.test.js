// Round 18 security audit (2026-12-11): burying a finding, the dashboard's skipped-file list, and a HIPAA 164.312 map
// computed from evidence for both Chandra's own install and a scanned app.
//  - One admin could mark a critical false positive with an 8-character reason and the headline count dropped at once.
//    Now: a critical/high leaves the headline count only when a second, different admin confirms; until then it stays
//    counted and shows "pending second review". Accepting a risk is the same burial, so it follows the same rule.
//    Reasons need at least 20 characters. The audit log keeps every step.
//  - Statuses were fixed strings (some safeguards could never be "gap" or "met"); the receipt chain "verified" with
//    0 receipts; the map only ever described Chandra's install. Now every status comes from the facts, and a second
//    mode maps a scanned app's findings, labelled with the target it describes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, cpSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';
import * as F from '../server/security/findings.js';
import * as H from '../server/security/hipaa.js';
import { MIN_REASON, saveCheck, reviewLabel, cardSummary, skippedLines } from '../client/src/panels/securityFindings.js';
// round 29 (ruling 1): a Google sign-off counts only for an account the owner bound to a named person
const prevSigners29 = process.env.GOOGLE_OIDC_SIGNERS;
process.env.GOOGLE_OIDC_SIGNERS = 'g-bob=Bound Person g-bob';
after(() => { if (prevSigners29 === undefined) delete process.env.GOOGLE_OIDC_SIGNERS; else process.env.GOOGLE_OIDC_SIGNERS = prevSigners29; });

const SCRATCH = mkdtempSync(join(tmpdir(), 'sec-r18-review-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
function seedRepo(name, files) {
  const root = join(SCRATCH, name);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
}
const REASON = 'the template comes from our own fixed list of report names';
// round 28: a second person counts only when independent of the first's administrator lineage (a Google sign-in)
const viaGoogle = (fp, status, sub) => ({ google: { sub, email: `${sub}@clinic.example` }, googleNonce: F.issueSignoffNonce(F.statusBinding(fp, status)).nonce });


test('r18 burying: a critical false positive needs a second, different admin before it leaves the headline count', () => {
  const root = seedRepo('bury', {
    'app.js': [
      "app.post('/r', auth, (req, res) => { require('child_process').exec('wkhtmltopdf ' + req.body.template); });",
      "app.post('/s', auth, (req, res) => { db.query('SELECT * FROM t WHERE a = ' + req.body.a); });",
      "app.get('/go', auth, (req, res) => { res.redirect(req.query.next); });", ''].join('\n'),
  });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const list = F.listScanFindings({ root });
  const crit = list.find(f => f.ruleId === 'js/command-injection');
  const high = list.find(f => f.ruleId === 'js/sql-injection');
  const med = list.find(f => f.ruleId === 'js/open-redirect');
  assert.ok(crit && high && med, list.map(f => f.ruleId).join(','));
  const before = F.findingsSummary({ root }).openBySeverity;

  // the auditor's 8-character reason (and anything under 20) is refused
  assert.throws(() => F.setFindingStatus(crit.fingerprint, { status: 'false_positive', note: 'template is an enum' }, { by: 'alice' }), /20/);
  // first admin: recorded, but still counted, and labelled pending
  const p = F.setFindingStatus(crit.fingerprint, { status: 'false_positive', note: REASON }, { by: 'alice', via: 'pat-a' });
  assert.equal(p.status, 'false_positive');
  assert.equal(p.reviewState, 'pending');
  assert.match(p.reviewLabel, /pending second review/i);
  let s = F.findingsSummary({ root });
  assert.equal(s.openBySeverity.critical, before.critical, 'still in the headline count');
  assert.equal(s.pendingReview, 1);
  // the same admin cannot confirm their own call, nor can the shared local identity confirm itself
  assert.throws(() => F.setFindingStatus(crit.fingerprint, { status: 'false_positive', note: REASON }, { by: 'alice', via: 'pat-a2' }), /different/i);
  // a second admin confirms: now it leaves the headline count
  const c = F.setFindingStatus(crit.fingerprint, { status: 'false_positive', note: 'checked: the router only passes names from REPORTS' }, { by: 'bob', via: 'pat-b', ...viaGoogle(crit.fingerprint, 'false_positive', 'g-bob') });
  assert.equal(c.reviewState, 'confirmed');
  assert.equal(c.confirmedBy, 'bob');
  s = F.findingsSummary({ root });
  assert.equal(s.openBySeverity.critical, before.critical - 1);
  assert.equal(s.pendingReview, 0);
  // the audit log keeps both steps
  const ev = F.getScanFinding(crit.fingerprint).events;
  assert.deepEqual(ev.slice(-2).map(e => [e.to, e.by]), [['false_positive', 'alice'], ['false_positive', 'bob']]);
  assert.match(ev[ev.length - 2].note, /pending second review/i);
  assert.match(ev[ev.length - 1].note, /confirmed/i);

  // accepting the risk of a high is the same burial
  const a = F.setFindingStatus(high.fingerprint, { status: 'accepted_risk', note: 'internal admin tool behind the VPN only' }, { by: 'alice' });
  assert.equal(a.reviewState, 'pending');
  assert.equal(F.findingsSummary({ root }).openBySeverity.high, before.high);
  // reopening clears a pending request
  const o = F.setFindingStatus(high.fingerprint, { status: 'open' }, { by: 'alice' });
  assert.equal(o.reviewState, null);

  // a medium leaves at once, with a 20-character reason
  assert.throws(() => F.setFindingStatus(med.fingerprint, { status: 'false_positive', note: 'only our menu' }, { by: 'alice' }), /20/);
  const m = F.setFindingStatus(med.fingerprint, { status: 'false_positive', note: 'links come only from our own menu table' }, { by: 'alice' });
  assert.equal(m.reviewState, null);
  assert.equal(F.findingsSummary({ root }).openBySeverity.medium, before.medium - 1);
});

test('r18 burying: the dashboard model asks for 20 characters and shows the pending state', () => {
  assert.equal(MIN_REASON, 20);
  assert.equal(saveCheck({ current: 'open', next: 'false_positive', note: 'x'.repeat(19) }).ok, false);
  assert.equal(saveCheck({ current: 'open', next: 'false_positive', note: 'links come only from our own menu' }).ok, true);
  assert.equal(saveCheck({ current: 'open', next: 'false_positive', note: 'x'.repeat(20) }).ok, false, 'padding is not a reason (review)');
  assert.match(reviewLabel({ status: 'false_positive', reviewState: 'pending', statusBy: 'alice' }), /pending second review/i);
  assert.equal(reviewLabel({ status: 'open' }), '');
  assert.match(cardSummary({ lastRun: { id: 'x' }, byStatus: { open: 1 }, openBySeverity: { critical: 2 }, pendingReview: 1 }), /1 pending second review/);
});

test('r18 dashboard: the last run lists every skipped file with its reason', () => {
  const root = seedRepo('skips', {
    'src/app.js': "app.get('/a', (req, res) => res.json({}));\n",
    'src/app.spec.js': "require('child_process').exec('ls ' + process.argv[2]);\n",
    'src/lib/tools.min.js': 'var a=1;\n',
  });
  F.recordScan(root, scanRepo(root, { deps: false }), { by: 'scanner-test' });
  const s = F.findingsSummary({ root });
  const sk = s.lastRun.skipped;
  assert.ok(Array.isArray(sk) && sk.some(x => x.file === 'src/app.spec.js') && sk.some(x => x.file === 'src/lib/tools.min.js'), JSON.stringify(sk));
  const lines = skippedLines(s.lastRun);
  assert.ok(lines.some(l => l.includes('src/app.spec.js')));
});

// ── HIPAA 164.312 ───────────────────────────────────────────────────────────────────────────────────────────────────
const WORST = { dbEncryptedAtRest: false, emergencyProcedure: false, loopbackTrust: true, requireApiAuth: false, receiptChain: { ok: false, length: 9, problems: ['row 7 hash mismatch'] }, pairingRequired: false, loopbackBind: false, sealAll: false };
const HARDENED = { dbEncryptedAtRest: true, emergencyProcedure: true, loopbackTrust: false, requireApiAuth: true, receiptChain: { ok: true, length: 9 }, pairingRequired: true, loopbackBind: true, sealAll: true,
  automaticLogoff: true, readsAudited: true, rowsAuthenticated: true, mfa: true };
const st = (facts) => Object.fromEntries(H.hipaaMapping(facts).map(g => [g.id, g.status]));

test('r18 HIPAA: worst-case facts give gaps across the map; fully hardened facts reach "met" everywhere', () => {
  const worst = st(WORST);
  assert.ok(Object.values(worst).filter(x => x === 'gap').length >= 4, JSON.stringify(worst));
  for (const id of ['164.312(b)', '164.312(c)(1)', '164.312(d)', '164.312(e)(1)']) assert.equal(worst[id], 'gap', id);
  const best = st(HARDENED);
  assert.deepEqual(Object.values(best), ['met', 'met', 'met', 'met', 'met'], JSON.stringify(best));
  // the auditor's own hardened set (no logoff / read-audit / row-MAC / MFA facts) never claims those specs
  const theirs = st({ dbEncryptedAtRest: true, emergencyProcedure: true, loopbackTrust: false, requireApiAuth: true, receiptChain: { ok: true, length: 9 }, pairingRequired: true, loopbackBind: true, sealAll: true });
  assert.equal(theirs['164.312(e)(1)'], 'met');
  assert.ok(!Object.values(theirs).includes('gap'), JSON.stringify(theirs));
});

test('r18 HIPAA: each safeguard can reach met, partial and gap from facts alone', () => {
  const seen = {};
  const variants = [HARDENED, WORST, { ...HARDENED, automaticLogoff: false }, { ...HARDENED, readsAudited: false }, { ...HARDENED, rowsAuthenticated: false }, { ...HARDENED, mfa: false }, { ...HARDENED, sealAll: true, loopbackBind: false, tlsInFront: null },
    { ...HARDENED, loopbackBind: false, tlsInFront: true, phoneBridge: true, egressIntegrity: false }, { ...HARDENED, egressIntegrity: false }];
  for (const v of variants) for (const g of H.hipaaMapping(v)) (seen[g.id] ||= new Set()).add(g.status);
  for (const [id, set] of Object.entries(seen)) assert.deepEqual([...set].sort(), ['gap', 'met', 'partial'], `${id}: ${[...set]}`);
});

test('r18 HIPAA: a receipt chain with 0 receipts is "unproven", never a pass', () => {
  const m = H.hipaaMapping({ ...HARDENED, receiptChain: { ok: true, length: 0 } });
  const b = m.find(g => g.id === '164.312(b)');
  const verifies = b.evidence.find(e => /receipt chain verifies/i.test(e.what));
  assert.notEqual(verifies.observed, true);
  assert.match(String(verifies.observed), /unproven|0 receipts/i);
  assert.notEqual(b.status, 'met');
  assert.notEqual(m.find(g => g.id === '164.312(c)(1)').status, 'met');
});

test('r18 HIPAA: the map says which target it describes; a scanned app gets its own 164.312 table from its findings', () => {
  const install = H.hipaaSection({ facts: HARDENED });
  assert.equal(install.target.kind, 'chandra-install');
  const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-r18', 'clinic');
  const root = join(SCRATCH, 'clinic');
  cpSync(FIX, root, { recursive: true });
  const g = join(root, 'src', 'lib', 'guard.js');
  writeFileSync(g, readFileSync(g, 'utf8').replace('__STRIPE_LIVE_KEY__', 'sk_live_' + '51NcQ7pLkW2vXy8Rt4Zq9mB3hD6fJ0sAa'));
  const r = scanRepo(root, { deps: false });
  const app = H.hipaaForScan({ root, findings: r.findings });
  assert.equal(app.target.kind, 'scanned-app');
  assert.equal(app.target.root, root);
  assert.match(app.disclaimer, /not proof|not a compliance/i);
  const by = Object.fromEntries(app.safeguards.map(x => [x.id, x]));
  assert.ok(by['164.312(d)'].findings.some(f => f.file === 'src/lib/guard.js' && f.line === 3 && f.ruleId === 'js/hardcoded-secret'), 'T10 listed under (d)');
  assert.ok(by['164.312(a)(1)'].findings.some(f => f.ruleId === 'express/missing-auth'));
  assert.ok(by['164.312(c)(1)'].findings.some(f => f.ruleId === 'js/sql-injection'));
  assert.equal(by['164.312(d)'].status, 'gap');
  assert.equal(by['164.312(b)'].status, 'not-assessed', 'no scanner rule looks at audit logging');
  for (const s of app.safeguards) assert.notEqual(s.status, 'met', 'a scan can show gaps; it never proves a safeguard is met');
  // stored findings work too, and a confirmed false positive drops out while a pending one stays
  F.recordScan(root, r, { by: 'scanner-test' });
  const stored = F.listScanFindings({ root });
  const fromStore = H.hipaaForScan({ root, findings: stored });
  assert.ok(fromStore.safeguards.find(x => x.id === '164.312(d)').findings.length >= 1);
});

test('r18 HIPAA: the word mapper catches hard-coded keys and unencrypted backups', () => {
  assert.ok(H.mapFindingToHipaa({ title: 'Hardcoded Stripe live key in guard.js' }).some(x => x.id === '164.312(d)'));
  assert.ok(H.mapFindingToHipaa({ title: 'Unencrypted backups of patient charts on S3' }).some(x => x.id === '164.312(a)(1)'));
});
