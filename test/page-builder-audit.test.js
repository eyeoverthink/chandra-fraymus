import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, mkdtempSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildPage, SITES_DIR } from '../server/media/page-builder.js';

// A page with SEO and accessibility defects, but one that "runs" (the browser is a stand-in here).
const flawed = '```html\n<!DOCTYPE html>\n<html><head><title>Bouncing dots on a dark sky</title></head><body><p>dots</p><img src="a.png"><canvas id="c"></canvas><script>const c = document.getElementById("c");</script></body></html>\n```';

test('a kept page carries the site audit, and the audit never changes what is kept', async () => {
  const draftsDir = mkdtempSync(join(tmpdir(), 'chandra-audit-drafts-'));
  const seenUrls = [];
  const verify = async (url) => { seenUrls.push(url); return { ok: true, problems: [], screenshot: null, colours: 12, moved: 0.2, motionExpected: true }; };
  const page = await buildPage({ id: 'auditjob', request: 'bouncing dots', ask: async () => ({ reply: flawed, by: 'stand-in' }), draftsDir, verify });
  try {
    assert.equal(page.attempts, 1, 'the flawed page is kept on the first attempt: the audit is a report, not a gate');
    assert.equal(seenUrls.length, 1);
    assert.ok(page.audit, 'the result carries the audit');
    const rules = page.audit.findings.map(f => f.rule);
    for (const r of ['html-lang', 'viewport', 'h1', 'img-alt']) assert.ok(rules.includes(r), `expected ${r} in ${rules}`);
    assert.ok(page.audit.counts.error >= 4);
    const saved = JSON.parse(readFileSync(join(SITES_DIR, page.slug, 'page.json'), 'utf8'));
    assert.deepEqual(saved.audit.counts, page.audit.counts);
  } finally {
    rmSync(join(SITES_DIR, page.slug), { recursive: true, force: true });
    rmSync(draftsDir, { recursive: true, force: true });
  }
  assert.equal(existsSync(join(SITES_DIR, page.slug)), false);
});

test('a page the browser refuses is still refused, audit or not', async () => {
  const draftsDir = mkdtempSync(join(tmpdir(), 'chandra-audit-drafts-'));
  const verify = async () => ({ ok: false, problems: ['JavaScript error: boom'], screenshot: null });
  try {
    await assert.rejects(buildPage({ id: 'auditjob2', request: 'dots', ask: async () => ({ reply: flawed, by: 'stand-in' }), draftsDir, verify, attempts: 2 }), /no working page after 2 attempts/);
  } finally { rmSync(draftsDir, { recursive: true, force: true }); }
});
