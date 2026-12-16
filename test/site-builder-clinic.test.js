// Site builder beyond hospitality: clinic finder, providers, request form, es interface strings, security headers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { buildSite, copyPrompt, defaultClinicSpec, missingUiStrings, SiteBuildError, UI_STRINGS } from '../server/media/site-builder.js';

const ROOT = mkdtempSync(join(os.tmpdir(), 'site-clinic-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const IMG = join(ROOT, 'img');
const starter = () => defaultClinicSpec({ name: 'Harbor Health', city: 'Port Alder', region: 'OR', requestUrl: 'https://scheduling.harbor.example/request', baseUrl: 'https://www.harbor.example', imageDir: IMG });
const base = await starter();
const clone = () => JSON.parse(JSON.stringify(base));
const OUT = join(ROOT, 'site');
const report = await buildSite(clone(), { outDir: OUT, baseDir: IMG });
const read = p => readFileSync(join(OUT, p), 'utf8');
const ld = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => JSON.parse(m[1]));
const fails = async (spec, re) => {
  await assert.rejects(buildSite(spec, { outDir: join(ROOT, 'bad-' + Math.random().toString(36).slice(2)), baseDir: IMG }), e => e instanceof SiteBuildError && e.problems.some(p => re.test(p)), String(re));
};

test('the clinic starter builds EN + ES with finder, providers and request pages', () => {
  for (const p of ['en/index.html', 'es/index.html', 'en/find-a-clinic/index.html', 'es/buscar-clinica/index.html', 'en/our-clinicians/index.html', 'es/profesionales/index.html', 'en/request-an-appointment/index.html', 'es/pedir-una-cita/index.html']) assert.ok(existsSync(join(OUT, p)), p);
  assert.deepEqual(report.warnings, []);
});

test('clinic finder: one entry per clinic with address, hours, phone and services; a JS-only filter that leaves a plain list without JS', () => {
  const h = read('en/find-a-clinic/index.html');
  assert.equal((h.match(/<li class="clinic" id="clinic-/g) || []).length, 2);
  assert.match(h, /id="clinic-north" data-clinic data-city="port-alder" data-services="family-medicine vaccinations"/);
  assert.match(h, /<address>100 Main Street<br>Port Alder, OR 00000<\/address>/);
  assert.match(h, /<dt>Opening hours<\/dt><dd><ul class="hours"><li>Mon–Fri 8:00 AM–6:00 PM<\/li><li>Sat 9:00 AM–1:00 PM<\/li>/);
  assert.match(h, /<dt>Services<\/dt><dd><ul class="tags"><li>Family medicine<\/li>/);
  // the filter form is hidden in the markup; site.js reveals it. Without JS every clinic is listed.
  assert.match(h, /<form class="finder-controls" data-finder-controls hidden role="search"/);
  assert.match(h, /<label for="cf-clinics-svc">Service<\/label><select id="cf-clinics-svc" data-filter-service><option value="">All services<\/option>/);
  assert.match(h, /role="status" aria-live="polite"/);
  assert.ok(!/<li class="clinic"[^>]*hidden/.test(h));
  const js = read('assets/site.js');
  assert.match(js, /data-finder-controls/); assert.match(js, /c\.hidden=false/);
  // a clinic's CTA opens the request form with the clinic chosen
  assert.match(h, /href="\.\.\/request-an-appointment\/\?clinic=north#request"/);
});

test('JSON-LD: a MedicalClinic per location with address, hours and specialty; a Physician per provider', () => {
  const clinics = ld(read('en/find-a-clinic/index.html')).filter(x => x['@type'] === 'MedicalClinic');
  assert.equal(clinics.length, 2);
  const n = clinics.find(c => c['@id'].endsWith('#clinic-north'));
  assert.equal(n.address['@type'], 'PostalAddress'); assert.equal(n.address.streetAddress, '100 Main Street');
  assert.deepEqual(n.openingHoursSpecification[0], { '@type': 'OpeningHoursSpecification', dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '08:00', closes: '18:00' });
  assert.deepEqual(n.medicalSpecialty, ['PrimaryCare']);
  assert.equal(n.parentOrganization['@id'], 'https://www.harbor.example/#org');
  assert.ok(ld(read('en/find-a-clinic/index.html')).some(x => x['@type'] === 'MedicalOrganization' && x['@id'] === 'https://www.harbor.example/#org'));
  const docs = ld(read('es/profesionales/index.html')).filter(x => x['@type'] === 'Physician');
  assert.equal(docs.length, 2);
  const r = docs.find(d => d.name === 'Dr. Ana Rivera');
  assert.deepEqual(r.knowsLanguage, ['en', 'es']); assert.deepEqual(r.medicalSpecialty, ['PrimaryCare']); assert.equal(r.isAcceptingNewPatients, true);
  assert.equal(r.memberOf['@id'], 'https://www.harbor.example/#clinic-north');
  // round 24: the starter's initials drawing is placeholder art, not the clinician's photo: structured data names no image
  assert.equal(r.image, undefined);
});

test('providers: photo, specialties, languages named in the page language, and a link to the clinic', () => {
  const en = read('en/our-clinicians/index.html'), es = read('es/profesionales/index.html');
  // round 24: placeholder art is decoration (alt=""), never announced as "Placeholder image" on a live page
  assert.match(en, /<li class="provider" id="provider-dr-rivera"><img class="provider__photo"[^>]+alt=""/);
  assert.match(en, /<dt>Languages<\/dt><dd>English, Spanish<\/dd>/);
  assert.match(es, /<dt>Idiomas<\/dt><dd>Inglés, Español<\/dd>/);
  assert.match(en, /<dt>Clinic<\/dt><dd><a href="\.\.\/find-a-clinic\/#clinic-north">Harbor Health North<\/a>/);
  assert.match(en, /\?provider=dr-rivera#request/);
});

test('request form: POST to https, whitelisted labelled fields, a notice, no diagnosis box, no payment wording', () => {
  for (const p of ['en/request-an-appointment/index.html', 'es/pedir-una-cita/index.html']) {
    const h = read(p);
    const form = h.match(/<form class="bform" data-request[\s\S]*?<\/form>/)[0];
    assert.match(form, /action="https:\/\/scheduling\.harbor\.example\/request" method="post"/);
    const names = [...form.matchAll(/\sname="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(names, ['name', 'phone', 'email', 'contactMethod', 'clinic', 'provider', 'visitType', 'preferredDate', 'preferredTime', 'lang', 'website', 'form_ms']);   // + honeypot and time-open (round 5)
    assert.ok(!/<textarea/.test(form), 'no free-text field by default');
    assert.ok(!/diagnos|symptom/i.test(names.join(' ')));
    for (const id of [...form.matchAll(/<(?:input|select) id="([^"]+)"/g)].map(m => m[1])) assert.match(form, new RegExp(`<label for="${id}">`), `label for ${id}`);
    assert.match(form, /<div class="notice" id="rq-request-notice"><h3>/);
    assert.match(form, /aria-describedby="rq-request-notice"/);
    const text = form.replace(/<[^>]+>/g, ' ');
    assert.ok(!/\b(pay|payment|paid|card|deposit|pago|pagar|tarjeta)\b/i.test(text), 'no payment words: ' + text.match(/\b(pay|payment|paid|card|deposit|pago|pagar|tarjeta)\b/i));
  }
  assert.match(read('en/request-an-appointment/index.html'), /<input id="rq-request-name" name="name" type="text" autocomplete="name" maxlength="120" required>/);
  // built-in request-form strings carry no payment wording in any language
  for (const [lang, ui] of Object.entries(UI_STRINGS)) for (const k of ['request', 'submitRequest', 'requestNote', 'noticeTitle', 'yourDetails', 'yourVisit']) assert.ok(!/pay|pago|paiement|tarjeta|carte/i.test(ui[k]), `${lang}.${k}`);
});

test('an http: form target is refused at build time, for the request form and the hotel booking form', async () => {
  const s = clone(); s.pages[3].sections[1].action = 'http://scheduling.harbor.example/request';
  await fails(s, /action must use https:\/\/ \(http: is refused/);
  const g = clone(); g.pages[3].sections[1].method = 'get';
  await fails(g, /method must be POST/);
  const hotel = { brand: { name: 'H' }, baseUrl: 'https://h.example', booking: { engineUrl: 'http://book.h.example/' }, pages: [{ id: 'home', title: 'H', description: 'A hotel page with a booking form for testing.', sections: [{ type: 'hero', title: 'H' }, { type: 'booking', title: 'Book' }] }] };
  await fails(hotel, /booking\.engineUrl .*must use https:\/\//);
});

test('free-text medical fields need an explicit opt-in (and warn); unknown fields, missing notices and payment words fail', async () => {
  const s = clone(); s.pages[3].sections[1].fields = ['name', 'phone', 'reason'];
  await fails(s, /field reason collects free-text health information; set allowMedicalText: true/);
  s.pages[3].sections[1].allowMedicalText = true;
  const r = await buildSite(s, { outDir: join(ROOT, 'optin'), baseDir: IMG });
  assert.equal(r.warnings.length, 1); assert.match(r.warnings[0], /free-text health information/);
  assert.match(readFileSync(join(ROOT, 'optin', 'en/request-an-appointment/index.html'), 'utf8'), /<textarea id="rq-request-reason" name="reason" rows="4" maxlength="500" aria-describedby="rq-request-reason-hint">/);
  const d = clone(); d.pages[3].sections[1].fields = ['name', 'phone', 'diagnosis'];
  await fails(d, /field "diagnosis" is not allowed/);
  const n = clone(); n.pages[3].sections[1].notice = { en: 'Do not send medical details.' };
  await fails(n, /needs a notice for "es"/);
  const p = clone(); p.pages[3].sections[1].note = { en: 'A $20 deposit is due at the visit.', es: 'Se cobra un depósito.' };
  await fails(p, /mentions payment \("deposit"\)/);
  const bad = clone(); bad.pages[2].sections[1].items[0].clinic = 'nowhere';
  await fails(bad, /clinic "nowhere" is not a clinic id/);
});

test('a Spanish page carries no English interface strings; a locale without strings fails the build', async () => {
  assert.deepEqual(missingUiStrings('es'), []); assert.deepEqual(missingUiStrings('fr'), []);
  const en = UI_STRINGS.en, es = UI_STRINGS.es;
  const english = Object.keys(en).filter(k => en[k] !== es[k] && en[k].length > 3).map(k => en[k]);
  for (const p of ['es/index.html', 'es/buscar-clinica/index.html', 'es/profesionales/index.html', 'es/pedir-una-cita/index.html']) {
    const h = read(p);
    const visible = h.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, '\n');
    const attrs = [...h.matchAll(/\s(?:aria-label|data-count|data-none|alt|title|placeholder)="([^"]*)"/g)].map(m => m[1]).join('\n');
    const leaks = english.filter(s => visible.split('\n').some(l => l.trim() === s) || attrs.split('\n').includes(s));
    assert.deepEqual(leaks, [], `${p} shows English chrome`);
    assert.match(h, /<html lang="es"/);
  }
  assert.match(read('es/index.html'), /property="og:locale" content="es_US"/);
  const de = clone(); de.locales = ['en', 'fi'];   // round 6: de has a built-in table now; fi does not
  await fails(de, /locale "fi" has no built-in interface strings/);
});

test('security headers: a _headers file with HSTS, CSP, nosniff, Referrer-Policy and Permissions-Policy, plus a meta CSP on every page', () => {
  const h = read('_headers');
  for (const re of [/Strict-Transport-Security: max-age=\d+; includeSubDomains/, /Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/, /frame-ancestors 'none'/, /form-action 'self' https:\/\/scheduling\.harbor\.example/, /X-Content-Type-Options: nosniff/, /Referrer-Policy: strict-origin-when-cross-origin/, /Permissions-Policy: camera=\(\), microphone=\(\), geolocation=\(\), payment=\(\)/]) assert.match(h, re);
  for (const p of ['en/index.html', 'es/pedir-una-cita/index.html', '404.html']) {
    const page = read(p);
    const csp = page.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    assert.ok(csp, p); assert.ok(!/frame-ancestors/.test(csp[1]), 'frame-ancestors is ignored in meta and only belongs in the header');
  }
  // the hash in the policy is the hash of the one inline script
  const page = read('en/index.html');
  const inline = page.match(/<script>([^<]+)<\/script>/)[1];
  assert.ok(h.includes(`'sha256-${createHash('sha256').update(inline).digest('base64')}'`));
});

test('the copy rewriter takes industry and voice from the spec, not a fixed hotel brief', () => {
  const p = copyPrompt(base);
  assert.match(p, /healthcare copywriter/); assert.match(p, /plain, warm and reassuring/); assert.match(p, /No medical claims/); assert.ok(!/luxury hospitality/.test(p));
  assert.match(copyPrompt({ brand: { name: 'H' } }), /luxury hospitality/);
  assert.match(copyPrompt({ brand: { schemaType: 'Store' }, copy: { industry: 'bike shop', voice: 'cheerful' } }), /bike shop copywriter.*cheerful/);
});
