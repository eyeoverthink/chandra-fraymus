#!/usr/bin/env node
// security.scan CLI: node scripts/security-scan.mjs <folder> [--out report.sarif] [--exclude a,b] [--include-tests]
//   [--no-deps] [--semgrep] [--json] [--fail-on high|critical|medium|low]
// Read-only. Writes only the SARIF file you name with --out.
import { writeFileSync } from 'node:fs';
import { scanRepo } from '../server/security/scan.js';
import { validateSarif } from '../server/security/sarif.js';

const args = process.argv.slice(2);
const opt = { exclude: [] };
let root = null; let out = null; let json = false; let failOn = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--out') out = args[++i];
  else if (a === '--exclude') opt.exclude.push(...String(args[++i] || '').split(',').map(s => s.trim()).filter(Boolean));
  else if (a === '--include-tests') opt.includeTests = true;
  else if (a === '--no-deps') opt.deps = false;
  else if (a === '--semgrep') opt.semgrep = true;
  else if (a === '--json') json = true;
  else if (a === '--fail-on') failOn = args[++i];
  else if (a === '-h' || a === '--help') { console.log('usage: node scripts/security-scan.mjs <folder> [--out file.sarif] [--exclude a,b] [--include-tests] [--no-deps] [--semgrep] [--json] [--fail-on high]'); process.exit(0); }
  else if (!root) root = a;
}
if (!root) { console.error('security-scan: a folder is required (try --help)'); process.exit(2); }
try {
  const r = scanRepo(root, opt);
  const problems = validateSarif(r.sarif);
  if (problems.length) { console.error('SARIF self-check failed:\n' + problems.slice(0, 5).join('\n')); process.exit(3); }
  if (out) writeFileSync(out, JSON.stringify(r.sarif, null, 2));
  if (json) console.log(JSON.stringify({ counts: r.counts, entryCounts: r.entryCounts, byRule: r.byRule, stats: r.stats, notes: r.notes }, null, 2));
  else console.log(r.summary);
  if (out) console.log(`SARIF 2.1.0 written to ${out}`);
  const order = ['critical', 'high', 'medium', 'low'];
  if (failOn && order.includes(failOn)) {
    // round 26 (ruling 3): entry points that are not cleared (gap, authz-unknown, unknown, unmodelled) count too
    const bad = order.slice(0, order.indexOf(failOn) + 1).reduce((n, s) => n + r.counts[s] + (r.entryCounts?.[s] || 0), 0);
    if (bad > 0) process.exit(1);
  }
} catch (e) { console.error(`security-scan: ${e.message}`); process.exit(2); }
