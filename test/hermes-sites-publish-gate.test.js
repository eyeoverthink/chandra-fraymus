// Hermes must not land publishable content under data/sites outside invent-fact gates + signed receipts.
// site_publish / scrollpage → ungated /site-drafts only (or refuse if the live slug already exists).
// site_build → Site CMS preview wrap; publish:true is invent-fact gated and only opens a pending deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHermesTools, DRAFTS_DIR, SITES_DIR, writeSite, listArtifacts } from '../server/hermes/free-tools.js';
import { assembleSpec, confirmPlaceholder, createClinicSite, getSite } from '../server/site-cms/index.js';
import { publishProblems } from '../server/media/site-builder.js';
import { backupPathProblem } from '../server/integrity/plasmid-backup.js';
import { DATA_DIR } from '../server/config.js';

const tools = createHermesTools();
const tool = name => tools.find(t => t.name === name);
const run = async (name, args, ctx = { agentId: 'gate-test' }) => {
  const r = await tool(name).execute({ args }, ctx);
  return r.result ?? r;
};

test('writeSite / site_publish never write live /sites; drafts are stamped ungated', async () => {
  const slug = 'gate-raw-html';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  rmSync(join(DRAFTS_DIR, slug), { recursive: true, force: true });
  const out = await run('hermes.site_publish', { slug, html: '<!doctype html><title>Raw</title><h1>Hi</h1>' });
  assert.equal(out.error, undefined, JSON.stringify(out).slice(0, 300));
  assert.equal(out.ungated, true);
  assert.equal(out.published, false);
  assert.match(out.url, /\/site-drafts\/gate-raw-html\/$/);
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
  assert.ok(existsSync(join(DRAFTS_DIR, slug, 'index.html')));
  const meta = JSON.parse(readFileSync(join(DRAFTS_DIR, slug, 'site.json'), 'utf8'));
  assert.equal(meta.ungated, true);
  assert.equal(meta.published, false);
  const shelf = listArtifacts({ kind: 'site', q: slug, limit: 20 });
  assert.ok(shelf.artifacts.some(a => a.id === slug && a.ungated && /site-drafts/.test(a.url)));
});

test('scrollpage stages an ungated draft, not /sites; rewrite replaces stale files atomically', async () => {
  const slug = 'gate-scroll';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  rmSync(join(DRAFTS_DIR, slug), { recursive: true, force: true });
  const out = await run('hermes.scrollpage', {
    slug, title: 'Launch', tagline: 't', sections: [{ heading: 'One', body: 'Body' }], cta_label: 'Go', cta_href: '#top',
  });
  assert.equal(out.error, undefined, JSON.stringify(out).slice(0, 300));
  assert.equal(out.ungated, true);
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
  writeFileSync(join(DRAFTS_DIR, slug, 'stale.css'), 'body{color:red}');
  const again = writeSite(slug, [{ path: 'index.html', content: '<!doctype html><title>New</title>' }]);
  assert.equal(again.error, undefined, JSON.stringify(again));
  assert.equal(existsSync(join(DRAFTS_DIR, slug, 'stale.css')), false, 'omitted files must not remain');
  assert.match(readFileSync(join(DRAFTS_DIR, slug, 'index.html'), 'utf8'), /New/);
});

test('Hermes refuses to stage a draft over a live /sites slug (receipt tree protected)', () => {
  const slug = 'gate-live-occupied';
  mkdirSync(join(SITES_DIR, slug), { recursive: true });
  writeFileSync(join(SITES_DIR, slug, 'index.html'), '<!doctype html><title>Live</title>');
  const out = writeSite(slug, [{ path: 'index.html', content: '<!doctype html><title>Overwrite</title>' }]);
  assert.match(out.error, /live publish tree|invent-fact|receipt/i);
  assert.equal(readFileSync(join(SITES_DIR, slug, 'index.html'), 'utf8'), '<!doctype html><title>Live</title>');
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
});

test('site_build wraps into CMS preview and does not land live /sites; invent-fact blocks publish:true; overwrite needs replace', async () => {
  const slug = 'gate-cms-wrap';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  const out = await run('hermes.site_build', {
    slug,
    brief: {
      vertical: 'hotel',
      brand: { name: 'Gate Hotels', tagline: 'A test property.' },
      city: 'Nice',
      locales: ['en'],
      bookingUrl: 'https://book.gate-demo.com/availability',
      contact: { phone: '+33 4 00 00 00 00', email: 'stay@gate-demo.com', address: { street: '1 Rue Test', city: 'Nice', postalCode: '06000', country: 'FR' } },
    },
  });
  assert.equal(out.error, undefined, JSON.stringify(out).slice(0, 500));
  assert.equal(out.cms, true);
  assert.equal(out.published, false);
  assert.match(out.previewUrl || out.url, new RegExp(`/api/sites/cms/${slug}/preview/`));
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false, 'bypass closed: no live write');
  assert.ok(out.publishBlocked > 0 || out.publishable === false);
  assert.ok(publishProblems(assembleSpec(slug)).length > 0);

  const noReplace = await run('hermes.site_build', {
    slug,
    brief: {
      vertical: 'hotel',
      brand: { name: 'Gate Hotels', tagline: 'A test property.' },
      city: 'Nice',
      locales: ['en'],
      bookingUrl: 'https://book.gate-demo.com/availability',
      contact: { phone: '+33 4 00 00 00 00', email: 'stay@gate-demo.com', address: { street: '1 Rue Test', city: 'Nice', postalCode: '06000', country: 'FR' } },
    },
  });
  assert.match(noReplace.error || '', /already exists|replace:true/i);

  const blocked = await run('hermes.site_build', {
    slug,
    replace: true,
    brief: {
      vertical: 'hotel',
      brand: { name: 'Gate Hotels', tagline: 'A test property.' },
      city: 'Nice',
      locales: ['en'],
      bookingUrl: 'https://book.gate-demo.com/availability',
      contact: { phone: '+33 4 00 00 00 00', email: 'stay@gate-demo.com', address: { street: '1 Rue Test', city: 'Nice', postalCode: '06000', country: 'FR' } },
    },
    publish: true,
  });
  assert.ok(blocked.error, 'publish:true must refuse while sample facts remain');
  assert.match(blocked.error, /publish blocked/i);
  assert.ok((blocked.problems || []).length > 0);
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
  assert.equal(blocked.cms, true);
});

test('site_build publish:true opens a pending deploy after invent-fact clearance without writing /sites', async () => {
  const slug = 'gate-cms-clear';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  await createClinicSite(slug, {
    name: 'Clear Clinic', city: 'Portland', region: 'OR',
    requestUrl: 'https://intake.clear-demo.com/request', baseUrl: 'https://www.clear-health-clinics.com', email: 'care@clear-health-clinics.com',   // round 22: a reserved site address blocks publishing
  });
  for (const r of getSite(slug).review.filter(x => x.kind === 'placeholder')) confirmPlaceholder(slug, r, { by: 'gate-test' });
  assert.deepEqual(publishProblems(assembleSpec(slug)), []);
  const pub = await run('hermes.site_build', { slug, publish: true, skip_lighthouse: true });
  assert.equal(pub.error, undefined, JSON.stringify(pub).slice(0, 500));
  assert.equal(pub.deploy?.status, 'pending');
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false, 'pending deploy must not write live /sites before approval');
  const again = await run('hermes.site_build', { slug, publish: true, skip_lighthouse: true });
  assert.equal(again.deploy?.id, pub.deploy.id, 'retry must reuse the pending deploy, not open a duplicate');
});

test('site-drafts are inside the plasmid backup allowlist', () => {
  const draft = join(DATA_DIR, 'site-drafts', 'backup-probe', 'index.html');
  mkdirSync(dirname(draft), { recursive: true });
  writeFileSync(draft, '<!doctype html><title>d</title>');
  assert.equal(backupPathProblem(draft), null);
  rmSync(join(DATA_DIR, 'site-drafts', 'backup-probe'), { recursive: true, force: true });
});
