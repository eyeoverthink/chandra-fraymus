// Round-8 audit (2026-12-08): non-US health ids (Quebec RAMQ, German KVNR, Spanish NSS, NHS, Ontario / BC numbers) and
// look-alike order / ticket / tracking numbers; and the round-8 security audit's quadratic seal (100 KB took ~40 s).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal, detectPhi, nhsValid, kvnrValid, nssEsValid } from '../server/privacy/phi-seal.js';

const P = [
  ['My NHS number is 943 476 5919', ['943 476 5919'], []], ['NHS no. 9434765919, can I move my slot?', ['9434765919'], []],
  ['nhs 943-476-5919', ['943-476-5919'], []],
  ['Ontario health card 1234-567-890-AB', ['1234-567-890'], []], ['OHIP: 1234 567 890 AB', ['1234 567 890'], []],
  ['carte RAMQ TREM 8501 0112', ['8501 0112'], []], ['BC PHN 9123 456 789', ['9123 456 789'], []],
  ['Meine Krankenversicherungsnummer ist A123456780', ['A123456780'], []], ['KVNR: X 234567891', ['234567891'], []],
  ['Versichertennummer T987654321 bei der TK', ['T987654321'], []],
  ['Mi número de la Seguridad Social es 28 12345678 40', ['12345678'], []], ['NSS: 281234567840', ['281234567840'], []],
  ['NUSS 28/12345678/40, tarjeta sanitaria BBBB123456789012', ['12345678', '123456789012'], []],
  // unlabelled, check digits valid
  ['my number is 943 476 5919 thanks', ['943 476 5919'], []], ['X 234567891', ['234567891'], []], ['TREM 8501 0112 por favor', ['8501 0112'], []],
  // look-alikes that must stay
  ['Order ORD-48213 arrived damaged', [], ['ORD-48213']], ['flight LH1234 lands at 10:05', [], ['LH1234']],
  ['postcode SW1A 1AA, room 4B', [], ['SW1A 1AA']], ['ISBN 978-3-16-148410-0 for the leaflet', [], ['978-3-16-148410-0']],
  ['ticket A12345678 is still open', [], ['A12345678']], ['invoice 2026-004213 total 89.00', [], ['2026-004213']],
  ['call the front desk on extension 4417', [], ['4417']], ['tracking 1Z999AA10123456784', [], ['1Z999AA10123456784']],
  ['your parcel 1Z12345E0205271688 ships today', [], ['1Z12345E0205271688']], ['order number 123456789012 shipped', [], ['123456789012']],
];

test('round-8 ids are sealed and order / ticket / tracking numbers are not (26 lines)', () => {
  for (const [text, seal, keep] of P) {
    const sealed = createPhiSeal({ mode: 'phi' }).sealText(text);
    const digits = v => v.replace(/\D/g, '');
    for (const v of seal) assert.ok(!sealed.includes(v) && !(digits(v).length >= 8 && digits(sealed).includes(digits(v))), `${text} -> ${sealed}`);
    for (const v of keep) assert.ok(sealed.includes(v), `${text} -> ${sealed}`);
  }
});

test('check digits: NHS mod 11, KVNR, Spanish NSS mod 97', () => {
  assert.equal(nhsValid('9434765919'), true); assert.equal(nhsValid('9434765918'), false);
  assert.equal(kvnrValid('X234567891'), true); assert.equal(kvnrValid('X234567892'), false);
  assert.equal(nssEsValid('28', '12345678', '40'), true); assert.equal(nssEsValid('28', '12345678', '41'), false);
  // a phone number after "phone" stays a PHONE even when a DOB label is near
  assert.ok(detectPhi('DOB 1984-03-07, phone 555-013-4477', { mode: 'phi' }).some(s => s.type === 'PHONE'));
});

test('the seal is linear: 100 KB of "1." or "Ab-" seals in well under a second, and 200 KB costs about twice 100 KB', () => {
  createPhiSeal({ mode: 'phi' }).sealText('warm up: Jane Doe, DOB 1984-03-07, phone 555-013-4477, a@b.co');
  for (const unit of ['1.', 'Ab-', 'a.', 'a@a.', 'password: ']) {
    const t = n => { const s = unit.repeat(Math.ceil(n / unit.length)); const t0 = performance.now(); createPhiSeal({ mode: 'phi' }).sealText(s); return performance.now() - t0; };
    t(10_000);
    const a = t(100_000), b = t(200_000);
    assert.ok(a < 400, `${unit} 100 KB took ${a.toFixed(0)} ms`);   // < 100 ms on the dev PC; slack for a busy CI box
    assert.ok(b < Math.max(3 * a, 120), `${unit}: 100 KB ${a.toFixed(0)} ms, 200 KB ${b.toFixed(0)} ms (not linear)`);
  }
});

test('chunked detection still finds values that straddle a chunk edge', () => {
  for (const pad of [4090, 4093, 4095, 4600 - 3]) {
    const text = 'x '.repeat(pad / 2) + 'mail jane.doe@example.com, MRN 00491827, phone 555-013-4477 ' + 'y '.repeat(3000);
    const sealed = createPhiSeal({ mode: 'phi' }).sealText(text);
    for (const v of ['jane.doe@example.com', '00491827', '555-013-4477']) assert.ok(!sealed.includes(v), `${pad}: ${v} leaked`);
  }
});
