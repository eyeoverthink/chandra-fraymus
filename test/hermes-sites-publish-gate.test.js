// Hermes must not land publishable content under data/sites outside invent-fact gates + signed receipts.
// site_publish / scrollpage → ungated /site-drafts only (or refuse if the live slug already exists).
// site_build → Site CMS preview wrap; publish:true is invent-fact gated and only opens a pending deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHermesTools, DRAFTS_DIR, SITES_DIR, writeSite } from '../server/hermes/free-tools.js';
import { assembleSpec, confirmPlaceholder, getSite } from '../server/site-cms/index.js';
import { publishProblems } from '../server/media/site-builder.js';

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
});

test('scrollpage stages an ungated draft, not /sites', async () => {
  const slug = 'gate-scroll';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  rmSync(join(DRAFTS_DIR, slug), { recursive: true, force: true });
  const out = await run('hermes.scrollpage', {
    slug, title: 'Launch', tagline: 't', sections: [{ heading: 'One', body: 'Body' }], cta_label: 'Go', cta_href: '#top',
  });
  assert.equal(out.error, undefined, JSON.stringify(out).slice(0, 300));
  assert.equal(out.ungated, true);
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
  assert.ok(existsSync(join(DRAFTS_DIR, slug, 'index.html')));
  assert.match(readFileSync(join(DRAFTS_DIR, slug, 'index.html'), 'utf8'), /Launch/);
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

test('site_build wraps into CMS preview and does not land live /sites; invent-fact blocks publish:true', async () => {
  const slug = 'gate-cms-wrap';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  const out = await run('hermes.site_build', {
    slug,
    brief: {
      vertical: 'hotel',
      brand: { name: 'Gate Hotels', tagline: 'A test property.' },
      city: 'Nice',
      locales: ['en'],
      bookingUrl: 'https://book.gate.example/availability',
      contact: { phone: '+33 4 00 00 00 00', email: 'stay@gate.example', address: { street: '1 Rue Test', city: 'Nice', postalCode: '06000', country: 'FR' } },
    },
  });
  assert.equal(out.error, undefined, JSON.stringify(out).slice(0, 500));
  assert.equal(out.cms, true);
  assert.equal(out.published, false);
  assert.match(out.previewUrl || out.url, new RegExp(`/api/sites/cms/${slug}/preview/`));
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false, 'bypass closed: no live write');
  assert.ok(out.publishBlocked > 0 || out.publishable === false);
  assert.ok(publishProblems(assembleSpec(slug)).length > 0);

  const blocked = await run('hermes.site_build', {
    slug,
    brief: {
      vertical: 'hotel',
      brand: { name: 'Gate Hotels', tagline: 'A test property.' },
      city: 'Nice',
      locales: ['en'],
      bookingUrl: 'https://book.gate.example/availability',
      contact: { phone: '+33 4 00 00 00 00', email: 'stay@gate.example', address: { street: '1 Rue Test', city: 'Nice', postalCode: '06000', country: 'FR' } },
    },
    publish: true,
    gate: false,
  });
  assert.ok(blocked.error, 'publish:true must refuse while sample facts remain');
  assert.match(blocked.error, /publish blocked/i);
  assert.ok((blocked.problems || []).length > 0);
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
  assert.equal(blocked.cms, true);
});

test('site_build publish:true on an existing CMS site opens a pending deploy only after invent-fact clearance (no silent /sites write)', async () => {
  const slug = 'gate-cms-clear';
  rmSync(join(SITES_DIR, slug), { recursive: true, force: true });
  const built = await run('hermes.site_build', {
    slug, brand_name: 'Clear Inn', city: 'Lyon', tagline: 'A small inn.', booking_url: 'https://book.clear.example',
  });
  assert.equal(built.error, undefined, JSON.stringify(built).slice(0, 400));
  for (const r of getSite(slug).review.filter(x => x.kind === 'placeholder')) confirmPlaceholder(slug, r, { by: 'gate-test' });
  // Clear remaining invent-fact / translation blockers the starter still holds (confirm only covers placeholders).
  let left = publishProblems(assembleSpec(slug));
  if (left.length) {
    // Prefer Hermes publish:true — must still refuse and must not write /sites.
    const refused = await run('hermes.site_build', { slug, publish: true, gate: false });
    assert.ok(refused.error);
    assert.match(refused.error, /publish blocked/i);
    assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
    return;
  }
  const pub = await run('hermes.site_build', { slug, publish: true, gate: false });
  if (pub.error) {
    // Quality gate (Chromium) may be unavailable; invent-fact is already clear — still no live write.
    assert.match(pub.error, /quality gate|Chromium|Chrome|Failed to launch|ENOENT/i);
    assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false);
    return;
  }
  assert.equal(pub.deploy?.status, 'pending');
  assert.equal(existsSync(join(SITES_DIR, slug, 'index.html')), false, 'pending deploy must not write live /sites before approval');
});
