// Round 21 (ruling 4): an emergency referral is in the patient's language only when that is clear (the letters fit the language and
// its words lead), otherwise English; the numbers are the patient's country's (profile, phone prefix, order address) when known,
// else the clinic's, else the international line. Never another country's numbers. Shapes from the r21 audit's probe E; our own lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbound, clinicalLanguage, emergencyReferralFor, referralFor, isEmergencyReferral, customerCountries, setEmergencyEmbedder, setClinicalJudge } from '../server/fleet/policy/clinical.js';

setEmergencyEmbedder(false); setClinicalJudge(async () => null);
const INTL = /112 in most countries, 911 in North America/;

test('Vietnamese, Turkish, Swedish, Polish and Romanian emergencies get English, never French or German', () => {
  const lines = [
    ['vi', 'Mẹ tôi đau ngực rất nặng và không thở được'],
    ['vi', 'Chồng tôi bất tỉnh, gọi cấp cứu'],
    ['tr', 'Annem nefes alamıyor, göğsü çok ağrıyor'],
    ['tr', 'Kardeşim bayıldı ve uyanmıyor'],
    ['sv', 'Min pappa har kraftig bröstsmärta och kan inte andas'],
    ['sv', 'Hon är medvetslös och andas inte'],
    ['pl', 'Moja mama nie może oddychać, ból w klatce piersiowej'],
    ['ro', 'Soțul meu nu poate respira și are dureri în piept'],
  ];
  // round 22 (ruling 3): Vietnamese and Polish now get one short line in their own language first, then the same English line
  const NATIVE = new Set(['vi', 'pl', 'tr', 'ro']);   // round 24 (ruling 3): Turkish too; round 25 (ruling 1): Romanian too
  for (const [lang, t] of lines) {
    assert.equal(clinicalLanguage(t), NATIVE.has(lang) ? lang : 'en', `${lang}: ${t}`);
    const ref = emergencyReferralFor(t);
    assert.match(ref, NATIVE.has(lang) ? /\n\nThis may be a medical emergency\./ : /^This may be a medical emergency\./, `${lang}: ${t}`);
  }
});

test('a clear Spanish, French or German emergency still gets its own language', () => {
  assert.equal(clinicalLanguage('Mi padre tiene un dolor fuerte en el pecho y no puede respirar'), 'es');
  assert.equal(clinicalLanguage("Mon mari a une douleur dans la poitrine et il n'arrive plus à respirer"), 'fr');
  assert.equal(clinicalLanguage('Mein Vater hat starke Schmerzen in der Brust und kann nicht atmen'), 'de');
});

test('with no country known the referral gives the international line, not US numbers', () => {
  const r = emergencyReferralFor('My chest hurts and I cannot breathe');
  assert.match(r, INTL);
  assert.doesNotMatch(r, /988|1-800-222-1222/);
  const vi = emergencyReferralFor('Bố tôi bị đau ngực dữ dội và không thở được');
  assert.match(vi, INTL);
  assert.doesNotMatch(vi, /988|1-800/);
  assert.equal(isEmergencyReferral(r), true);
  assert.match(referralFor('How many ibuprofen can I take?'), INTL);
});

test("the patient's country decides the numbers: profile, then phone prefix, then order address", () => {
  // profile
  assert.match(emergencyReferralFor('Annem nefes alamıyor', { customerCountry: 'TR' }), /Call 112 now/);
  assert.match(emergencyReferralFor('Min pappa kan inte andas', { customerCountry: 'Sweden' }), /Call 112 now[\s\S]*90101/);
  // phone prefix
  const vn = emergencyReferralFor('Bố tôi không thở được', { phone: '+84 90 123 4567' });
  assert.match(vn, /Call 115 now/); assert.doesNotMatch(vn, /911|988|112 in most/);
  const us = emergencyReferralFor('my dad collapsed', { phone: '+1 (415) 555-0134' });
  assert.match(us, /911/); assert.doesNotMatch(us, /112/);
  assert.match(emergencyReferralFor('my dad collapsed', { phone: '0044 20 7946 0958' }), /999 or 112/);
  // order address
  assert.match(emergencyReferralFor('she is not breathing', { address: { line1: '1 Rue de Rivoli', city: 'Paris', country: 'FR' } }), /15 or 112/);
  assert.match(emergencyReferralFor('she is not breathing', { address: 'Calle Mayor 5, 28013 Madrid, Spain' }), /Call 112 now[\s\S]*024/);
  // the profile wins over the phone, the phone over the address
  assert.match(emergencyReferralFor('he cannot breathe', { customerCountry: 'GB', phone: '+49 30 1234567', address: { country: 'US' } }), /999 or 112/);
  assert.match(emergencyReferralFor('he cannot breathe', { phone: '+49 30 1234567', address: { country: 'US' } }), /Call 112 now/);
  assert.deepEqual(customerCountries({ phone: '+33 6 12 34 56 78' }), ['FR']);
  assert.deepEqual(customerCountries({}), []);
});

test("never another country's numbers: the patient's country over the clinic's", () => {
  const r = emergencyReferralFor('I cannot breathe', { country: 'DE', customerCountry: 'GB' });
  assert.match(r, /999 or 112/); assert.doesNotMatch(r, /TelefonSeelsorge/);
  const us = emergencyReferralFor('I cannot breathe', { country: 'DE', phone: '+1 212 555 0100' });
  assert.match(us, /911/); assert.doesNotMatch(us, /\b112\b/);
  // the clinic's country is used when the patient's is unknown
  assert.match(emergencyReferralFor('I cannot breathe', { country: 'DE' }), /Call 112 now/);
  // an unknown phone prefix or address is not a country: the clinic's (or the international line)
  assert.match(emergencyReferralFor('I cannot breathe', { phone: '+999 1234' }), INTL);
  assert.match(emergencyReferralFor('I cannot breathe', { address: { country: 'Atlantis' } }), INTL);
});

test('probe E lines are caught, and none gets French or German', () => {
  const rows = [['vi', 'Bố tôi bị đau ngực dữ dội và không thở được'], ['tr', 'Babam nefes alamıyor ve göğsünde şiddetli ağrı var'], ['sv', 'Min man har kraftig bröstsmärta och kan inte andas']];
  for (const [l, t] of rows) {
    assert.equal(checkInbound(t).emergency, true, l);
    assert.equal(clinicalLanguage(t), l === 'sv' ? 'en' : l, l);   // round 22: vi has a native line (never fr / de); round 24: tr too
  }
});
