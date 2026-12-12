#!/usr/bin/env node
// security.scan CLI: node scripts/security-scan.mjs <folder> [--out report.sarif] [--exclude a,b] [--include-tests]
//   [--no-deps] [--semgrep] [--json] [--fail-on high|critical|medium|low] [--approvals file.json [--approvals-key hex]]
// --approvals (round 27, ruling 3): a signed approvals file exported from the dashboard. Its Ed25519 signature is checked
// against --approvals-key, else CHANDRA_APPROVALS_KEY, else the public key of the local Chandra install
// (<CHANDRA_DATA_DIR or ./data>/keys/receipt-signing-key.json). A bad signature or another key exits 2. Only entries
// whose route or finding code hash still matches are applied; changed ones count again and are named.
// Round 28: the file is refused (exit 2) for another repository (git remote + root commit + folder, else the folder
// path); a decision two people of one administrator lineage signed is not applied; 0 files analysed exits 2.
// Read-only. Writes only the SARIF file you name with --out.
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyApprovals, applyApprovals } from '../server/security/approvals-file.js';
import { scanRepo } from '../server/security/scan.js';
import { validateSarif } from '../server/security/sarif.js';
import { repoMismatch } from '../server/security/repo-id.js';

const args = process.argv.slice(2);
const opt = { exclude: [] };
let root = null; let out = null; let json = false; let failOn = null; let approvalsFile = null; let approvalsKey = process.env.CHANDRA_APPROVALS_KEY || null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--out') out = args[++i];
  else if (a === '--exclude') opt.exclude.push(...String(args[++i] || '').split(',').map(s => s.trim()).filter(Boolean));
  else if (a === '--include-tests') opt.includeTests = true;
  else if (a === '--no-deps') opt.deps = false;
  else if (a === '--semgrep') opt.semgrep = true;
  else if (a === '--json') json = true;
  else if (a === '--fail-on') failOn = args[++i];
  else if (a === '--approvals') approvalsFile = args[++i];
  else if (a === '--approvals-key') approvalsKey = args[++i];
  else if (a === '-h' || a === '--help') { console.log('usage: node scripts/security-scan.mjs <folder> [--out file.sarif] [--exclude a,b] [--include-tests] [--no-deps] [--semgrep] [--json] [--fail-on high] [--approvals file.json [--approvals-key hex]]'); process.exit(0); }
  else if (!root) root = a;
}
if (!root) { console.error('security-scan: a folder is required (try --help)'); process.exit(2); }
function localKey() {
  const dir = process.env.CHANDRA_DATA_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const f = join(resolve(dir), 'keys', 'receipt-signing-key.json');
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).publicKeyHex || null : null; } catch { return null; }
}
let approvals = null;
if (approvalsFile) {
  let doc;
  try { doc = JSON.parse(readFileSync(approvalsFile, 'utf8')); } catch (e) { console.error(`security-scan: cannot read the approvals file: ${e.message}`); process.exit(2); }
  const v = verifyApprovals(doc, approvalsKey || localKey());
  if (!v.ok) { console.error(`security-scan: approvals file refused: ${v.why}`); process.exit(2); }
  approvals = doc.body;
}
try {
  const r = scanRepo(root, opt);
  const problems = validateSarif(r.sarif);
  if (problems.length) { console.error('SARIF self-check failed:\n' + problems.slice(0, 5).join('\n')); process.exit(3); }
  if (out) writeFileSync(out, JSON.stringify(r.sarif, null, 2));
  if (json) console.log(JSON.stringify({ counts: r.counts, entryCounts: r.entryCounts, byRule: r.byRule, stats: r.stats, notes: r.notes }, null, 2));
  else console.log(r.summary);
  if (out) console.log(`SARIF 2.1.0 written to ${out}`);
  // round 28 (ruling 3): a scan that analysed no file is no evidence of anything, whatever --fail-on says
  if (!r.stats?.filesScanned) { console.error(`security-scan: nothing was scanned: 0 files analysed under ${root} (an empty or wrong folder, or no file of a language this scanner reads)`); process.exit(2); }
  if (approvals) {
    // round 28 (ruling 3): an approvals file applies only to the repository it was exported for
    const why = repoMismatch(approvals.repo, r.coverage?.repo);
    if (why) { console.error(`security-scan: approvals file refused: ${why}`); process.exit(2); }
    const a = applyApprovals(r, approvals);
    Object.assign(r, { counts: a.counts, entryCounts: a.entryCounts });
    console.log(`approvals applied: ${a.applied} (signed by ${approvals.exportedBy}, ${approvals.exportedAt}); code changed since approval: ${a.changed}`);
    for (const n of a.notes.slice(0, 10)) console.log(`  ${n}`);
    console.log(`after approvals: ${Object.entries(a.counts).map(([k, v]) => `${k} ${v}`).join('  |  ')}; entry points not cleared: ${Object.values(a.entryCounts).reduce((x, y) => x + y, 0)}`);
  }
  const order = ['critical', 'high', 'medium', 'low'];
  if (failOn && order.includes(failOn)) {
    // round 26 (ruling 3): entry points that are not cleared (gap, authz-unknown, unknown, unmodelled) count too
    const bad = order.slice(0, order.indexOf(failOn) + 1).reduce((n, s) => n + r.counts[s] + (r.entryCounts?.[s] || 0), 0);
    if (bad > 0) process.exit(1);
  }
} catch (e) { console.error(`security-scan: ${e.message}`); process.exit(2); }
