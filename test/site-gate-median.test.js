// Lighthouse performance depends on machine load (2026-12-08: a 3-language skincare site scored 64–70 on three pages in
// a batch run and 100 on the same pages twice when run alone). A failing performance score is re-run and judged on the
// median of three; the load-independent categories (accessibility, best practices, SEO) stay single-run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsLighthouseRetry, medianScores } from '../server/media/site-builder.js';

const T = { performance: 95, accessibility: 95, 'best-practices': 95, seo: 95 };

test('only a performance score under its threshold asks for more runs', () => {
  assert.equal(needsLighthouseRetry({ performance: 64, accessibility: 100, 'best-practices': 100, seo: 100 }, T), true);
  assert.equal(needsLighthouseRetry({ performance: 100, accessibility: 80, 'best-practices': 100, seo: 100 }, T), false, 'accessibility is not load-dependent');
  assert.equal(needsLighthouseRetry({ performance: 95, accessibility: 100, 'best-practices': 100, seo: 100 }, T), false);
});

test('the median of three runs decides each category', () => {
  const runs = [{ performance: 64, accessibility: 100, 'best-practices': 100, seo: 100 }, { performance: 100, accessibility: 100, 'best-practices': 100, seo: 100 }, { performance: 98, accessibility: 100, 'best-practices': 96, seo: 100 }];
  assert.deepEqual(medianScores(runs), { performance: 98, accessibility: 100, 'best-practices': 100, seo: 100 });
  // a real regression stays a failure: two of three runs under the threshold
  assert.equal(medianScores([{ performance: 60 }, { performance: 70 }, { performance: 99 }]).performance, 70);
});
