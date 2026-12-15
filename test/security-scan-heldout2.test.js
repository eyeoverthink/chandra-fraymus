// Second blind held-out target from the second review (2026-12-11), copied into test/fixtures/security-heldout2/:
// Express routers split across files, controllers, a middleware factory, a repository layer, a Koa router and public/
// bundles. 14 real vulnerabilities, 6 safe controls; the 2,100-line bundles are rebuilt here from their first lines.
// Ruling: a precision filter never hides a finding. Every vulnerability the base scanner finds (12 of 14: V4, a
// destructured parameter, and V14, a minified bundle, are missed by the base scanner too) must be listed AND in the
// primary tier; the safe controls may be listed, but only in the likely-safe tier.
// This target was blind when written; the filters were then fixed against it, so it is a regression test now.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-heldout2');
const B = n => readFileSync(join(FIX, '_bundles', n), 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
const key = JSON.parse(B('answer-key.json'));
const root = mkdtempSync(join(tmpdir(), 'scan-heldout2-'));
cpSync(join(FIX, 'src'), join(root, 'src'), { recursive: true });
cpSync(join(FIX, 'package.json'), join(root, 'package.json'));
mkdirSync(join(root, 'public', 'js'), { recursive: true }); mkdirSync(join(root, 'public', 'lib'), { recursive: true });
writeFileSync(join(root, 'public', 'js', 'chart.js'), [B('chart.head.txt'), ...Array.from({ length: 2100 }, (_, i) => `  function series${i + 1}(d) { return d.map(function (v) { return v * ${i + 1}; }); }`), '})();', ''].join('\n'));
writeFileSync(join(root, 'public', 'lib', 'lodash.js'), [B('lodash.head.txt'), ...Array.from({ length: 2099 }, (_, i) => `  function baseHelper${i + 2}(a) { return a == null ? ${i + 2} : a; }`), '}.call(this));', ''].join('\n'));
writeFileSync(join(root, 'public', 'js', 'stats.min.js'), B('stats.min.txt') + '\n');
const r = scanRepo(root, { deps: false });
test.after(() => rmSync(root, { recursive: true, force: true }));

const F = r.findings.map(f => ({ ...f, file: f.file.replaceAll('\\', '/') }));
const inR = (f, k) => f.file === k.file && f.line >= k.lines[0] && f.line <= k.lines[1];
const BASE_MISSES = new Set(['V4', 'V14']);

for (const v of key.vulns.filter(v => !BASE_MISSES.has(v.id))) {
  test(`heldout2 ${v.id} is listed in the primary tier: ${v.what}`, () => {
    const hits = F.filter(f => inR(f, v) && f.ruleId.startsWith(v.rule));
    assert.ok(hits.length, `${v.id} not listed at all`);
    assert.ok(hits.some(f => f.tier !== 'likely-safe'), `${v.id} only in the likely-safe tier: ${hits.map(f => f.likelySafeBecause).join(' | ')}`);
  });
}
for (const s of key.safe) {
  test(`heldout2 safe control ${s.id} is not in the primary tier: ${s.what}`, () => {
    assert.deepEqual(F.filter(f => inR(f, s) && f.tier !== 'likely-safe').map(f => `${f.ruleId}@${f.line}`), []);
  });
}
test('heldout2: nothing the scanner finds is dropped (no suppressed list; likely-safe findings are in findings and SARIF)', () => {
  assert.equal(r.suppressed, undefined);
  // round 26 (ruling 3): uncleared entry points are SARIF results of their own, next to every finding
  assert.equal(r.sarif.runs[0].results.length, r.findings.length + r.entryResults.length);
  assert.equal(r.stats.likelySafe, F.filter(f => f.tier === 'likely-safe').length);
});
