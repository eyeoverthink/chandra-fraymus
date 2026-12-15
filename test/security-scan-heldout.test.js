// Regression test from the independent review of the precision pass (2026-12-11). The reviewer wrote a target that
// was not Juice Shop (test/fixtures/security-heldout/, copied unchanged): 12 real vulnerabilities aimed at each
// suppression kind, plus 5 safe controls. The first precision pass found 3 of the 12. Since the second review every
// finding is listed (filters only choose the tier): all 12 must be in the primary tier, the 5 safe controls only in the
// likely-safe tier. The project's own big bundle (V12) is generated here so the fixture stays small.
// Note: this target is no longer held out. The filters were tightened against it, so a fresh target is still the
// honest test of how they generalise.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRepo } from '../server/security/scan.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'security-heldout');
const bundle = ['/*!', ' * Acme storefront bundle', ' * Copyright (c) 2026 Acme Corp. All rights reserved.', ' */',
  ...Array.from({ length: 2100 }, (_, i) => `function helper${i}(a){ return a + ${i}; }`),
  '// V12 DOM XSS in the company\'s own bundled code (not third-party)',
  'function showBanner(){ document.getElementById("b").innerHTML = decodeURIComponent(location.hash.slice(1)); }', ''].join('\n');

const root = mkdtempSync(join(tmpdir(), 'scan-heldout-'));
cpSync(FIXTURE, root, { recursive: true });
mkdirSync(join(root, 'public', 'js'), { recursive: true });
writeFileSync(join(root, 'public', 'js', 'storefront.js'), bundle);
const r = scanRepo(root, { deps: false });
test.after(() => rmSync(root, { recursive: true, force: true }));

const listed = (file, lines, rule) => r.findings.filter(f => f.file === file && lines.includes(f.line) && (!rule || rule.test(f.ruleId)));
const at = (file, lines, rule) => listed(file, lines, rule).filter(f => f.tier !== 'likely-safe');
const VULNS = {
  V1: ['server.js', [20], /command/, 'command injection through _.get on the request'],
  V2: ['server.js', [25, 27], /path/, 'startsWith(BASE) without a trailing separator: ../public-secret passes'],
  V3: ['server.js', [32, 33], /path/, 'the containment check runs after the write'],
  V4: ['server.js', [42], /path/, 'raw input only checked for a leading slash'],
  V5: ['server.js', [48], /missing-auth/, 'DELETE on the same path as a captcha-gated POST'],
  V6: ['server.js', [51], /missing-auth/, 'handler copies req.body.captcha but never verifies it'],
  V7: ['server.js', [58], /missing-auth/, 'handler reads req.user only to log; its 403 is about the role, not the caller'],
  V8: ['server.js', [64], /code-injection|unsafe-eval/, 'a parameter shadows a module-level constant'],
  V9: ['server.js', [70], /xss/, 'stored XSS: a lookup result is another user\'s data'],
  V10: ['server.js', [78], /jwt/, 'header algorithm compared but nothing rejected'],
  V11: ['server.js', [84], /weak-hash/, 'SHA-1 secret-prefix MAC'],
  V12: ['public/js/storefront.js', [2106], /dom-xss/, 'the project\'s own bundle is not a vendored library'],
};
const SAFE = {
  S1: ['server.js', [89, 91], 'resolve + base + path.sep + rejecting branch'],
  S2: ['server.js', [100], 'eval of text built only from constants and Math.random'],
  S3: ['server.js', [106], 'file name is the server\'s user id from a session lookup'],
  S4: ['server.js', [46], 'captcha-verifying middleware on this method and path'],
  S5: ['server.js', [60], 'handler rejects when req.user is missing'],
};

for (const [id, [file, lines, rule, what]] of Object.entries(VULNS)) {
  test(`held-out ${id} is reported: ${what}`, () => {
    assert.ok(at(file, lines, rule).length, `${id} not in the primary tier: ${JSON.stringify(listed(file, lines))}`);
  });
}
for (const [id, [file, lines, what]] of Object.entries(SAFE)) {
  test(`held-out safe control ${id} is listed only in the likely-safe tier, with a reason: ${what}`, () => {
    assert.deepEqual(at(file, lines), [], `${id} in the primary tier`);
    assert.ok(listed(file, lines).some(s => s.tier === 'likely-safe' && s.likelySafeBecause.length > 10));
  });
}

test('a bare-prefix containment check keeps the finding, at low severity, and says why', () => {
  const v2 = at('server.js', [27], /path/)[0];
  assert.equal(v2.severity, 'low');
  assert.match(v2.downgradedBecause, /separator/);
});
