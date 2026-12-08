// Grounded-claims checker for site copy and ad scripts (R1-10). No model, no network: pure rules + word grounding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { checkClaims, findRegulated, reviewClaims, claimsToolDefinition, installClaimsRoutes } from '../server/commerce/claims-check.js';

const here = dirname(fileURLToPath(import.meta.url));
const labelled = JSON.parse(readFileSync(join(here, 'fixtures', 'claims-labelled.json'), 'utf8')).claims;

const SHEET = `Lumina Night Serum — product sheet
Volume: 30 ml glass dropper bottle.
Key ingredients: 2% niacinamide, squalane and hyaluronic acid.
Lumina Night Serum hydrates skin for up to 24 hours (internal consumer test, n=32).
In an 8-week consumer study, 87% of users said their skin looked smoother.
Dermatologist tested on sensitive skin.
Fragrance-free and vegan.
Price: $38.`;

const COPY = `Meet Lumina Night Serum, a 30 ml bottle of overnight calm.
It hydrates skin for up to 24 hours.
87% of users said their skin looked smoother after 8 weeks.
Lumina is the best serum on the market.
It works twice as fast as other serums.
It hydrates skin for 72 hours straight.
Lumina cures acne and heals eczema.
Clinically proven to fade dark spots.
Dermatologist tested on sensitive skin.
Shop now and treat your skin tonight.`;

const byText = (r, s) => r.claims.find(c => c.text.includes(s));

test('supported, unsupported and regulated claims are told apart on a product sheet', () => {
  const r = checkClaims(COPY, SHEET);
  // supported: every number traces to a source line
  for (const s of ['30 ml bottle', 'up to 24 hours', '87% of users', 'Dermatologist tested']) {
    const c = byText(r, s);
    assert.ok(c, `claim found: ${s}`);
    assert.equal(c.verdict, 'supported', `${s}: ${c.why}`);
    for (const n of c.numbers) assert.ok(n.sourceLine && n.sourceLine.includes(n.value), `${s}: number ${n.value} traced`);
  }
  // unsupported: a superlative, a comparison, and a number the sheet does not hold
  assert.equal(byText(r, 'best serum').verdict, 'unsupported');
  assert.ok(byText(r, 'best serum').types.includes('superlative'));
  assert.equal(byText(r, 'twice as fast').verdict, 'unsupported');
  assert.ok(byText(r, 'twice as fast').types.includes('comparison'));
  const h72 = byText(r, '72 hours');
  assert.equal(h72.verdict, 'unsupported');
  assert.equal(h72.numbers.find(n => n.value === '72').sourceLine, null);
  assert.match(h72.why, /72/);
  // regulated: drug claims and an unsourced endorsement
  const drug = byText(r, 'cures acne');
  assert.equal(drug.verdict, 'regulated');
  assert.deepEqual(drug.regulated.map(x => x.term).sort(), ['cure', 'heal']);
  assert.ok(drug.regulated.every(x => x.category === 'drug'));
  const clin = byText(r, 'Clinically proven');
  assert.equal(clin.verdict, 'regulated');
  // "treat your skin" is a figure of speech, not a drug claim; "Shop now" is not a claim at all
  const shop = byText(r, 'Shop now');
  assert.ok(!shop || shop.verdict === 'not_a_claim', 'treat yourself is not flagged');
  assert.equal(r.summary.flagged, r.claims.filter(c => c.verdict === 'unsupported' || c.verdict === 'regulated').length);
  assert.ok(r.summary.flagged >= 5);
});

test('a regulated word is allowed when the source says it about the same thing', () => {
  const sheet = 'The cream was clinically proven to improve skin hydration in a 4-week study of 40 adults.';
  const r = checkClaims('Clinically proven to improve skin hydration in 4 weeks.', sheet);
  assert.equal(r.claims[0].verdict, 'supported', r.claims[0].why);
  assert.ok(r.claims[0].regulated.length >= 1, 'still lists the regulated term');
  // the same word with no source is flagged
  assert.equal(checkClaims('Clinically proven to improve skin hydration in 4 weeks.', 'Contains glycerin.').claims[0].verdict, 'regulated');
});

test('drug-claim detection on the labelled set: recall >= 95%, false positives <= 10%', () => {
  let tp = 0, fn = 0, fp = 0, tn = 0; const missed = [], wrong = [];
  for (const { text, drug } of labelled) {
    const hit = findRegulated(text).some(x => x.category === 'drug');
    if (drug && hit) tp++; else if (drug) { fn++; missed.push(text); }
    else if (hit) { fp++; wrong.push(text); } else tn++;
  }
  const recall = tp / (tp + fn), fpr = fp / (fp + tn);
  assert.ok(labelled.length >= 60);
  assert.ok(recall >= 0.95, `recall ${recall} missed: ${missed.join(' | ')}`);
  assert.ok(fpr <= 0.10, `false-positive rate ${fpr}: ${wrong.join(' | ')}`);
});

test('the review stage gets issues and is held back by a drug claim', () => {
  const content = { product: { title: 'Lumina', description: '<p>Lumina cures acne.</p><p>It hydrates skin for up to 24 hours.</p>' } };
  const out = reviewClaims({ approved: true, score: 9, issues: [] }, content, SHEET);
  assert.equal(out.approved, false);
  assert.ok(out.issues.some(i => /cure/.test(i)));
  assert.ok(out.claimsCheck.summary.regulated >= 1);
  // without a product sheet only regulated words are reported (no sheet = nothing to ground numbers on)
  const noSheet = reviewClaims({ approved: true, score: 9, issues: [] }, { blog: { body: 'Hydrates for 24 hours. Soft skin.' } }, '');
  assert.equal(noSheet.approved, true);
  assert.equal(noSheet.issues.length, 0);
  assert.equal(noSheet.claimsCheck.mode, 'regulated_only');
});

test('fleet tool and route', async () => {
  const tool = claimsToolDefinition();
  assert.equal(tool.name, 'commerce.check_claims');
  assert.equal(tool.risk, 'safe');
  const r = await tool.execute({ args: { copy: COPY, sources: SHEET } });
  assert.ok(r.summary.flagged >= 5);
  const bad = await tool.execute({ args: { copy: '' } });
  assert.ok(bad.error);

  const routes = {};
  const app = { post: (p, h) => { routes[p] = h; }, get: (p, h) => { routes['GET ' + p] = h; } };
  installClaimsRoutes(app);
  const call = (body) => new Promise((resolve, reject) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    routes['/api/commerce/claims-check']({ body }, res, reject);
  });
  const ok = await call({ copy: COPY, sources: SHEET });
  assert.equal(ok.code, 200);
  assert.ok(ok.body.claims.length >= 9);
  const no = await call({ sources: SHEET });
  assert.equal(no.code, 400);
  assert.ok(no.body.error);
  assert.ok(routes['GET /api/commerce/claims-check/rules']);
});
