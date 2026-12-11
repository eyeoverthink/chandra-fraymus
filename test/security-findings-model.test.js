// The findings dashboard's screen logic (client/src/panels/securityFindings.js): severity and status words a
// non-engineer can read, who made a change in plain words, when a status can be saved (a reason is needed to accept
// a risk or call a finding false), filtering, and the one-line summary on the Command Center card.
import test from 'node:test';
import assert from 'node:assert/strict';
import { severityMeta, statusMeta, needsReason, saveCheck, filterFindings, whoLabel, relTime, cardSummary, hipaaStatusMeta, STATUS_ORDER } from '../client/src/panels/securityFindings.js';

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const F = (o) => ({ fingerprint: 'fp' + Math.random(), ruleId: 'js/sql-injection', ruleName: 'SqlInjection', severity: 'high', file: 'app.js', line: 2, status: 'open', present: true, plain: { what: 'Text typed by a visitor is pasted into a database command.' }, ...o });

test('severity and status are shown as plain words with a colour', () => {
  assert.equal(severityMeta('critical').label, 'Critical');
  assert.equal(severityMeta('low').label, 'Low');
  assert.match(severityMeta('high').color, /^#[0-9a-f]{6}$/i);
  assert.equal(severityMeta('weird').label, 'Unknown');
  assert.deepEqual(STATUS_ORDER, ['open', 'accepted_risk', 'fixed', 'false_positive']);
  assert.equal(statusMeta('accepted_risk').label, 'Accepted risk');
  assert.equal(statusMeta('false_positive').label, 'False positive');
  assert.equal(hipaaStatusMeta('gap').label, 'Gap');
  assert.equal(hipaaStatusMeta('met').label, 'Met');
});

test('a reason is required to accept a risk or call a finding false; nothing to save when unchanged', () => {
  assert.equal(needsReason('accepted_risk'), true);
  assert.equal(needsReason('false_positive'), true);
  assert.equal(needsReason('fixed'), false);
  assert.equal(saveCheck({ current: 'open', next: 'open', note: '' }).ok, false);
  const r = saveCheck({ current: 'open', next: 'false_positive', note: 'no' });
  assert.equal(r.ok, false);
  assert.match(r.why, /reason/i);
  assert.equal(saveCheck({ current: 'open', next: 'false_positive', note: 'the value is a number from our own list' }).ok, true);
  assert.equal(saveCheck({ current: 'open', next: 'fixed', note: '' }).ok, true);
  assert.equal(saveCheck({ current: 'open', next: null, note: '' }).ok, false);
});

test('filters by status, severity and words; findings no longer present sort last', () => {
  const list = [F({ severity: 'low' }), F({ status: 'fixed' }), F({ severity: 'critical', file: 'b.js' }), F({ present: false, severity: 'critical' })];
  assert.equal(filterFindings(list, { status: 'open' }).length, 3);
  assert.equal(filterFindings(list, { status: 'all' }).length, 4);
  assert.equal(filterFindings(list, { status: 'open', severity: 'critical' }).length, 2);
  assert.equal(filterFindings(list, { status: 'all', query: 'b.js' }).length, 1);
  assert.equal(filterFindings(list, { status: 'all', query: 'database' }).length, 4, 'searches the plain explanation too');
  const sorted = filterFindings(list, { status: 'open' });
  assert.equal(sorted[0].severity, 'critical');
  assert.equal(sorted[sorted.length - 1].present, false);
});

test('who changed it, in plain words', () => {
  assert.equal(whoLabel('scanner', null), 'the scanner');
  assert.equal(whoLabel('local-operator', 'browser-page'), 'the owner, on Chandra\'s paired page');
  assert.equal(whoLabel('local-operator', 'browser-page-unpaired'), 'someone on this computer, on Chandra\'s page (pairing off)');
  assert.equal(whoLabel('local-operator', 'operator-secret'), 'the owner, with the local operator secret');
  assert.equal(whoLabel('vaughn', 'my-laptop'), 'vaughn (token "my-laptop")');
  assert.equal(whoLabel(null, null), 'unknown');
});

test('relative time and the Command Center card line', () => {
  assert.equal(relTime(NOW - 30_000, NOW), 'just now');
  assert.equal(relTime(NOW - 5 * 60_000, NOW), '5 min ago');
  assert.equal(relTime(NOW - 3 * 3_600_000, NOW), '3 h ago');
  assert.equal(relTime(NOW - 2 * 86_400_000, NOW), '2 days ago');
  assert.equal(relTime(null, NOW), 'never');
  assert.equal(cardSummary(null), 'Not scanned yet');
  assert.equal(cardSummary({ total: 0, byStatus: { open: 0 }, openBySeverity: {}, lastRun: { at: NOW } }), 'No open findings');
  assert.equal(cardSummary({ total: 5, byStatus: { open: 3 }, openBySeverity: { critical: 1, high: 2, medium: 0, low: 0 }, lastRun: { at: NOW } }), '3 open · 1 critical, 2 high');
});

test('second review: likely-safe findings stay in the list, sort last, carry a badge, and can be filtered', async () => {
  const { LIKELY_SAFE_META, isLikelySafe } = await import('../client/src/panels/securityFindings.js');
  const list = [
    { fingerprint: 'a', status: 'open', severity: 'low', file: 'a.js', line: 1, present: true, tier: 'likely-safe', likelySafeBecause: 'constant source' },
    { fingerprint: 'b', status: 'open', severity: 'low', file: 'b.js', line: 1, present: true, tier: 'primary' },
  ];
  assert.deepEqual(filterFindings(list).map(f => f.fingerprint), ['b', 'a'], 'default list keeps both, likely-safe last');
  assert.deepEqual(filterFindings(list, { tier: 'likely-safe' }).map(f => f.fingerprint), ['a']);
  assert.deepEqual(filterFindings(list, { tier: 'primary' }).map(f => f.fingerprint), ['b']);
  assert.equal(LIKELY_SAFE_META.label, 'Likely safe');
  assert.ok(isLikelySafe(list[0]) && !isLikelySafe(list[1]));
  assert.ok(!STATUS_ORDER.includes('suppressed'));
  assert.match(cardSummary({ lastRun: {}, byStatus: { open: 3 }, openBySeverity: { high: 2 }, openLikelySafe: 1 }), /\+1 likely safe/);
});
