// The evidence pack of a security engagement (2026-12-07, R1-07).
//
// One folder a client or auditor can check without Chandra:
//   pack.json       the engagement (with its signed authorisation), every finding mapped to SOC 2 Trust Services
//                   Criteria, every tool receipt of the runs linked to the engagement, the scope decisions, and the
//                   SHA-256 of every evidence file. Written as canonical JSON, so sha256(pack.json) = bodySha256.
//   receipt.json    an SVA-ER/1 receipt signed with Chandra's receipt key: one Merkle entry per authorisation, finding,
//   deliverable.txt tool receipt and file; the deliverable holds bodySha256.
//   files/…         the evidence files themselves.
//   VERIFY.md       how to check it: npx @eyeoverthink/ai-receipt verify receipt.json deliverable.txt --key <key>,
//                   then sha256 of pack.json and of each file.
// Criteria are mapped by rule from the finding's words (CC6.1, CC6.6, CC7.1, CC7.2, CC8.1) and each mapping says which
// word decided; an explicit list is accepted only with known ids. This is a working map, not an auditor's opinion —
// an auditor review is Round 3 (PLAN.md R3-07).
// HIPAA (r11 D6): pack.hipaa maps each 45 CFR 164.312 safeguard to the Chandra control, the evidence observed at build
// time and an honest status with gaps (server/security/hipaa.js); each safeguard is one signed entry, and each finding
// carries the safeguards its words map to.
// Tool receipts come from server/fleet/receipts.js (read only); a run is linked by a finding's runId or by hand.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { getEngagement, checkTarget, scopeEvents } from './scope.js';
import { signDocument, verifyDocument, sha256Hex, shaOf, canonical } from './signed-doc.js';
import { verifyReceipt, publicKey } from '../fleet/receipts.js';
import { hipaaSection, mapFindingToHipaa, hipaaForScan } from './hipaa.js';
import { listScanFindings, findingsSummary } from './findings.js';

db.exec(`CREATE TABLE IF NOT EXISTS engagement_findings (id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, title TEXT NOT NULL, severity TEXT NOT NULL,
  target TEXT NOT NULL, category TEXT, description TEXT, evidence TEXT, criteria TEXT NOT NULL, files TEXT, run_id TEXT, recorded_by TEXT, created_at INTEGER NOT NULL)`);
db.exec(`CREATE TABLE IF NOT EXISTS engagement_runs (engagement_id TEXT NOT NULL, run_id TEXT NOT NULL, linked_at INTEGER NOT NULL, PRIMARY KEY (engagement_id, run_id))`);

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export const PACK_SPEC = 'chandra-evidence-pack/1';
export const ENGAGEMENTS_DIR = join(DATA_DIR, 'security', 'engagements');

/** SOC 2 Trust Services Criteria this pack maps to, with the words that put a finding under each. */
export const CRITERIA = {
  'CC6.1': { name: 'Logical access security: identification, authentication, authorisation, encryption of data', words: /\b(auth\w*|login|password|credential\w*|session|cookie|token|access control|privilege\w*|idor|rbac|permission\w*|encrypt\w*|secret\w*|api key|mfa|2fa)\b/i },
  'CC6.6': { name: 'Boundary protection against threats from outside the system', words: /\b(tls|ssl|https|header\w*|csp|cors|firewall|exposed|open port|ssrf|xss|injection|sqli|csrf|clickjacking|waf|boundary|public endpoint|internet-facing)\b/i },
  'CC7.1': { name: 'Detection of configuration changes and new vulnerabilities', words: /\b(vulnerab\w*|cve-\d+|outdated|patch\w*|misconfig\w*|configuration|dependency|dependencies|version disclosure|default (credentials|config))\b/i },
  'CC7.2': { name: 'Monitoring of system components for anomalies', words: /\b(log|logs|logging|monitor\w*|alert\w*|audit trail|detection|siem|anomal\w*)\b/i },
  'CC8.1': { name: 'Change management: changes are authorised, tested and approved', words: /\b(change management|deploy\w*|ci\/cd|pipeline|unreviewed|code review|release|migration|rollback)\b/i },
};

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
const clip = (s, n) => (s == null ? null : String(s).slice(0, n));
const SAFE_NAME = /^[\w.-]{1,120}$/;
const filesDir = id => join(ENGAGEMENTS_DIR, id, 'files');

/** Criteria for a finding: explicit known ids, else by rule; each with why. */
export function mapCriteria({ title = '', category = '', description = '', criteria = null } = {}) {
  if (Array.isArray(criteria) && criteria.length) {
    const known = [...new Set(criteria.map(String))].filter(c => CRITERIA[c]);
    if (known.length) return known.map(id => ({ id, why: 'set by the person recording the finding' }));
  }
  const text = `${category} ${title} ${description}`;
  return Object.entries(CRITERIA).map(([id, c]) => { const m = text.match(c.words); return m ? { id, why: `matched "${m[0]}"` } : null; }).filter(Boolean);
}

export function linkRun(engagementId, runId, { now = Date.now() } = {}) {
  if (!getEngagement(engagementId)) throw err('no such engagement', 404);
  if (!runId) return;
  db.prepare('INSERT OR IGNORE INTO engagement_runs (engagement_id, run_id, linked_at) VALUES (?, ?, ?)').run(String(engagementId), clip(runId, 120), now);
}

/** Record a finding. Its target must be in scope now — a finding about a system nobody authorised is refused. */
export function addFinding(engagementId, f = {}, { now = Date.now(), recordedBy = null } = {}) {
  const e = getEngagement(engagementId);
  if (!e) throw err('no such engagement', 404);
  const title = clip(f.title, 300)?.trim();
  if (!title) throw err('a finding needs a title');
  const severity = String(f.severity || '').toLowerCase();
  if (!SEVERITIES.includes(severity)) throw err(`severity must be one of ${SEVERITIES.join(', ')}`);
  const scope = checkTarget(engagementId, f.target, { now, purpose: 'finding' });
  if (!scope.allowed) throw err(`finding target refused: ${scope.reason}`, 403);
  const files = (Array.isArray(f.files) ? f.files : []).map(String).filter(n => SAFE_NAME.test(n)).slice(0, 50);
  const criteria = mapCriteria(f);
  const id = 'fnd-' + randomUUID().slice(0, 12);
  db.prepare(`INSERT INTO engagement_findings (id, engagement_id, title, severity, target, category, description, evidence, criteria, files, run_id, recorded_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, e.id, title, severity, clip(f.target, 500), clip(f.category, 80), clip(f.description, 8000), clip(f.evidence, 8000),
    JSON.stringify(criteria), JSON.stringify(files), clip(f.runId, 120), clip(recordedBy, 120), now);
  if (f.runId) linkRun(e.id, f.runId, { now });
  return listFindings(e.id).find(x => x.id === id);
}

export function listFindings(engagementId) {
  return db.prepare('SELECT * FROM engagement_findings WHERE engagement_id = ? ORDER BY created_at ASC, rowid ASC').all(String(engagementId)).map(r => ({
    id: r.id, title: r.title, severity: r.severity, target: r.target, category: r.category, description: r.description, evidence: r.evidence,
    criteria: JSON.parse(r.criteria), files: JSON.parse(r.files || '[]'), runId: r.run_id, recordedBy: r.recorded_by, createdAt: r.created_at,
    hipaa: mapFindingToHipaa({ title: r.title, category: r.category || '', description: r.description || '' }),
  }));
}

/** Store an evidence file for the engagement (bare name, ≤ 25 MB). */
export function addEngagementFile(engagementId, { name, data }) {
  if (!getEngagement(engagementId)) throw err('no such engagement', 404);
  const n = String(name || '');
  if (!SAFE_NAME.test(n) || n.startsWith('.')) throw err('file name must be a bare name of letters, digits, . _ -');
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  if (buf.length > 25 * 1024 * 1024) throw err('file over 25 MB');
  mkdirSync(filesDir(engagementId), { recursive: true });
  writeFileSync(join(filesDir(engagementId), n), buf);
  return { name: n, bytes: buf.length, sha256: sha256Hex(buf) };
}

function engagementFiles(engagementId) {
  const dir = filesDir(engagementId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(n => SAFE_NAME.test(n) && statSync(join(dir, n)).isFile()).sort()
    .map(n => { const b = readFileSync(join(dir, n)); return { name: n, bytes: b.length, sha256: sha256Hex(b) }; });
}

function engagementReceipts(engagementId) {
  const runs = db.prepare('SELECT run_id FROM engagement_runs WHERE engagement_id = ? ORDER BY linked_at ASC').all(String(engagementId)).map(r => r.run_id);
  if (!runs.length) return [];
  let rows = [];
  try { rows = db.prepare(`SELECT id, kind, run_id, approval_id, receipt, deliverable, created_at FROM tool_receipts WHERE run_id IN (${runs.map(() => '?').join(',')}) ORDER BY created_at ASC, id ASC`).all(...runs); }
  catch (e) { console.error('[security] receipts:', e.message); }
  return rows.map(r => ({ id: r.id, kind: r.kind, runId: r.run_id, approvalId: r.approval_id, createdAt: r.created_at, receipt: JSON.parse(r.receipt), deliverable: r.deliverable }));
}

/** The signed entries of a pack, recomputed from its body: what the verifier compares with the receipt. */
export function packEntries(pack) {
  return [
    { kind: 'engagement.authorisation', data: { engagementId: pack.engagement.id, sha256: shaOf(pack.engagement.authorisation) } },
    ...pack.findings.map(f => ({ kind: 'finding', data: { findingId: f.id, sha256: shaOf(f) } })),
    ...pack.receipts.map(r => ({ kind: 'tool.receipt', data: { receiptId: r.id, sha256: shaOf(r.receipt), deliverableSha256: sha256Hex(String(r.deliverable)) } })),
    ...pack.files.map(f => ({ kind: 'file', data: { name: f.name, sha256: f.sha256, bytes: f.bytes } })),
    ...(pack.hipaa?.safeguards || []).map(h => ({ kind: 'hipaa.safeguard', data: { id: h.id, status: h.status, sha256: shaOf(h) } })),
    ...(pack.hipaaApp?.safeguards || []).map(h => ({ kind: 'hipaa.app.safeguard', data: { id: h.id, status: h.status, sha256: shaOf(h) } })),
  ];
}

/** Build the pack body (not signed, not written). */
export function buildEvidencePack(engagementId, { now = Date.now(), scanRoot = null } = {}) {
  const e = getEngagement(engagementId, { full: true });
  if (!e) throw err('no such engagement', 404);
  const findings = listFindings(e.id);
  const criteria = Object.fromEntries(Object.keys(CRITERIA).map(id => [id, findings.filter(f => f.criteria.some(c => c.id === id)).map(f => f.id)]));
  const events = scopeEvents(e.id, { limit: 10_000 });
  return JSON.parse(canonical({
    spec: PACK_SPEC, builtAt: new Date(now).toISOString(), publicKey: publicKey(),
    engagement: e, findings, criteria,
    criteriaNames: Object.fromEntries(Object.entries(CRITERIA).map(([k, v]) => [k, v.name])),
    unmapped: findings.filter(f => !f.criteria.length).map(f => f.id),
    receipts: engagementReceipts(e.id),
    scope: { allowed: events.filter(x => x.allowed).length, refused: events.filter(x => !x.allowed).length, refusedTargets: events.filter(x => !x.allowed).slice(-50) },
    files: engagementFiles(e.id),
    hipaa: hipaaSection({ now }),
    // round 18: the scanned application's own 164.312 table, from its stored scan findings, labelled with its target
    ...(scanRoot ? { hipaaApp: hipaaForScan({ root: scanRoot, findings: listScanFindings({ root: scanRoot }), now, scanned: !!findingsSummary({ root: scanRoot }).lastRun, coverage: findingsSummary({ root: scanRoot }).lastRun?.coverage ?? null }) } : {}),
  }));
}

/** Build, sign and write the pack folder. Returns { dir, id, verification }. */
export function exportEvidencePack(engagementId, { now = Date.now(), scanRoot = null } = {}) {
  const pack = buildEvidencePack(engagementId, { now, scanRoot });
  const id = `${pack.engagement.id}-${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 4)}`;
  const signed = signDocument({ spec: PACK_SPEC, id, body: pack, entries: packEntries(pack), signedAt: pack.builtAt });
  const dir = join(ENGAGEMENTS_DIR, pack.engagement.id, 'packs', id);
  mkdirSync(join(dir, 'files'), { recursive: true });
  writeFileSync(join(dir, 'pack.json'), signed.bodyText);
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify(signed.receipt, null, 1));
  writeFileSync(join(dir, 'deliverable.txt'), signed.deliverable);
  writeFileSync(join(dir, 'public-key.txt'), signed.publicKey.publicKeyHex + '\n');
  for (const f of pack.files) writeFileSync(join(dir, 'files', f.name), readFileSync(join(filesDir(pack.engagement.id), f.name)));
  writeFileSync(join(dir, 'VERIFY.md'), verifyText(signed.publicKey.publicKeyHex));
  return { id, dir, files: pack.files.length, findings: pack.findings.length, receipts: pack.receipts.length, verification: verifyEvidencePackDir(dir) };
}

const verifyText = key => `# Checking this evidence pack offline

1. The signature (no Chandra needed):
   npx @eyeoverthink/ai-receipt verify receipt.json deliverable.txt --key ${key}
   It must end with "OUTCOME: verified". The key must be the one you received from Chandra's operator out of band.
2. The pack is the one signed: sha256 of pack.json must equal "bodySha256" in deliverable.txt.
3. Each file in files/ must have the sha256 listed for it in pack.json ("files"), and each finding, file and tool
   receipt in pack.json is one signed entry in receipt.json (entry data = its sha256).
4. Each tool receipt inside pack.json ("receipts") verifies on its own the same way (save receipt and deliverable).
5. HIPAA 45 CFR 164.312: pack.json "hipaa" maps each technical safeguard to the Chandra control, the evidence observed
   when the pack was built ("facts") and a status (met / partial / gap) with the gaps named. Each safeguard is one signed
   entry (kind hipaa.safeguard, data = id, status and sha256 of the safeguard), so a gap cannot be edited into "met".

What this proves: Chandra's process signed exactly this pack. It does not prove the findings are correct or complete,
and the criteria and HIPAA mappings are working maps, not an auditor's opinion.
`;

/** Check a pack folder: signature, body, entries, every file, every embedded receipt, the authorisation. */
export function verifyEvidencePackDir(dir) {
  const read = f => readFileSync(join(dir, f), 'utf8');
  let pack, receipt, deliverable;
  try { pack = JSON.parse(read('pack.json')); receipt = JSON.parse(read('receipt.json')); deliverable = read('deliverable.txt'); }
  catch (e) { return { ok: false, checks: [{ name: 'pack folder readable', ok: false, detail: e.message }] }; }
  const v = verifyDocument({ spec: PACK_SPEC, body: pack, receipt, deliverable, entries: packEntries });
  const checks = [...v.checks];
  const fileBytes = readFileSync(join(dir, 'pack.json'));
  try { checks.push({ name: 'sha256(pack.json) is the signed bodySha256', ok: sha256Hex(fileBytes) === JSON.parse(deliverable).bodySha256 }); }
  catch (e) { checks.push({ name: 'sha256(pack.json) is the signed bodySha256', ok: false, detail: e.message }); }
  const onDisk = existsSync(join(dir, 'files')) ? readdirSync(join(dir, 'files')).sort() : [];
  const listed = (pack.files || []).map(f => f.name).sort();
  checks.push({ name: 'the files folder holds exactly the listed files', ok: canonical(onDisk) === canonical(listed) });
  for (const f of pack.files || []) {
    const p = join(dir, 'files', basename(f.name));
    checks.push({ name: `file ${f.name}`, ok: existsSync(p) && sha256Hex(readFileSync(p)) === f.sha256 });
  }
  for (const r of pack.receipts || []) {
    let out; try { out = verifyReceipt(r.receipt, r.deliverable); } catch (e) { out = { outcome: e.message }; }
    checks.push({ name: `tool receipt ${r.id}`, ok: out.outcome === 'verified' && out.deliverable === 'verified', detail: out.outcome });
  }
  const a = pack.engagement?.authorisation;
  if (a) {
    const av = verifyDocument({ spec: 'chandra-engagement/1', body: a.body, receipt: a.receipt, deliverable: a.deliverable,
      entries: b => [{ kind: 'engagement.authorised', data: { engagementId: b.id, authorisedBy: b.authorisedBy, authenticated: b.authenticated } }] });
    checks.push({ name: 'engagement authorisation is signed', ok: av.ok });
    checks.push({ name: 'authoriser in the pack is the one signed', ok: a.body?.authorisedBy === pack.engagement.authorisedBy && a.body?.id === pack.engagement.id });
  } else checks.push({ name: 'engagement authorisation present', ok: false });
  return { ok: checks.every(c => c.ok), checks };
}

/** Check a pack sent as JSON ({ pack, receipt, deliverable }); files are checked only by their listed hashes. */
export function verifyEvidencePack({ pack, receipt, deliverable }) {
  return verifyDocument({ spec: PACK_SPEC, body: pack, receipt, deliverable, entries: packEntries });
}

export const packDirFor = (engagementId, packId) => {
  if (!/^eng-[\w-]{1,80}$/.test(String(packId)) || !/^eng-[\w-]{1,40}$/.test(String(engagementId))) return null;
  const d = join(ENGAGEMENTS_DIR, String(engagementId), 'packs', String(packId));
  return existsSync(join(d, 'pack.json')) ? d : null;
};
