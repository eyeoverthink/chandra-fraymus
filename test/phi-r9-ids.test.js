// Round-9 audit (2026-12-08, r9-agent.md section C): Italian codice fiscale and tessera sanitaria, Portuguese SNS and
// NIF, Spanish DNI, German Rentenversicherungsnummer, Dutch BSN, "Chart # A-7734921" and the accented patient name
// "Jorge Ramírez-Ochoa" reached the model; "Appointment ref APT-55012" was sealed although it is not PHI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal, detectPhi, cfValid, ptNifValid, dniValid, bsnValid, rvnrValid } from '../server/privacy/phi-seal.js';

const seal = text => createPhiSeal({ mode: 'phi' }).sealText(text);
const sealPii = text => createPhiSeal({ mode: 'pii' }).sealText(text);
const digits = v => v.replace(/\W/g, '');
function check(cases, fn = seal) {
  for (const [text, hide, keep] of cases) {
    const out = fn(text);
    for (const v of hide) assert.ok(!out.includes(v) && !(digits(v).length >= 7 && digits(out).includes(digits(v))), `leak ${v}: ${text} -> ${out}`);
    for (const v of keep) assert.ok(out.includes(v), `overseal ${v}: ${text} -> ${out}`);
  }
}

// the audit's nine leaks and one overseal, verbatim
const AUDIT = [
  ['Chart # A-7734921 shows the allergy', ['7734921'], []],
  ['Codice fiscale RSSMRA85T10A562S per la ricetta', ['RSSMRA85T10A562S'], []],
  ['tessera sanitaria 80380001200012345678', ['80380001200012345678'], []],
  ['N.º de utente SNS 123456789, preciso de consulta', ['123456789'], []],
  ['NIF 245 123 456 para a fatura', ['245 123 456'], []],
  ['DNI 12345678Z y tarjeta sanitaria', ['12345678Z'], []],
  ['Versicherungsnummer 65 170839 J 003', ['170839'], []],
  ['My BSN is 111222333 (Dutch)', ['111222333'], []],
  ['Patient Jorge Ramírez-Ochoa, call 415-555-0144', ['Jorge Ramírez-Ochoa', '415-555-0144'], []],
  ['Appointment ref APT-55012 on 2026-12-10 at 09:30', [], ['APT-55012']],
];

test('round-9 audit: nine leaked ids and names are sealed, APT- reference stays', () => check(AUDIT));

test('check characters: codice fiscale, PT NIF mod 11, DNI / NIE mod 23, BSN 11-proof, RVNR', () => {
  assert.equal(cfValid('RSSMRA85T10A562S'), true); assert.equal(cfValid('RSSMRA85T10A562X'), false);
  assert.equal(ptNifValid('123456789'), true); assert.equal(ptNifValid('245123456'), false);
  assert.equal(dniValid('12345678Z'), true); assert.equal(dniValid('12345678A'), false);
  assert.equal(dniValid('X1234567L'), true); assert.equal(dniValid('X1234567T'), false);
  assert.equal(bsnValid('111222333'), true); assert.equal(bsnValid('111222334'), false);
  assert.equal(rvnrValid('65170839J003'), true); assert.equal(rvnrValid('65170839J004'), false);
});

test('unlabelled ids sealed only when their check holds', () => {
  check([
    ['mi documento es 12345678Z gracias', ['12345678Z'], []],
    ['NIE X1234567L para la cita', ['X1234567L'], []],
    ['scrivo RSSMRA85T10A562S nel modulo', ['RSSMRA85T10A562S'], []],
    ['mijn nummer 123456782 voor de afspraak', ['123456782'], []],
    ['codice fiscale: RSSMRA85T10A562X', ['RSSMRA85T10A562X'], []], // a typo beside its label is still sealed
    ['C.F. bnchtr80a01f205z', ['bnchtr80a01f205z'], []],
    ['Rentenversicherungsnummer: 65170839J003', ['65170839J003'], []],
    ['número de contribuinte 245123456', ['245123456'], []],
    ['burgerservicenummer 111 222 333', ['111 222 333'], []],
    ['cartão de utente 987 654 321', ['987 654 321'], []],
    ['tessera TEAM 80380 00120 00123 45678', ['80380 00120 00123 45678'], []],
  ]);
});

test('look-alikes stay readable: orders, invoices, SKUs, tracking, bad check characters', () => {
  check([
    ['Order 123456782 shipped yesterday', [], ['123456782']],
    ['tracking 123456789 with DHL', [], ['123456789']],
    ['SKU 12345678A back in stock', [], ['12345678A']],
    ['part 12345678A for the printer', [], ['12345678A']],
    ['serial RSSMRA85T10A562X on the box', [], ['RSSMRA85T10A562X']],
    ['SKU 245123456 for the clinic', [], ['245123456']],
    ['pedido 87654321X enviado', [], ['87654321X']],
    ['Appointment APPT-778812 confirmed', [], ['APPT-778812']],
    ['Room 214, bed B, visiting hours 2-4pm', [], ['214']],
    ['Order ORD-7781 shipped with UPS 1Z204E380338943508', [], ['ORD-7781', '1Z204E380338943508']],
    ['CPT 99213 billed twice', [], ['99213']],
  ]);
  // a 9-digit number after a phone word stays a PHONE, not a national id
  const sp = detectPhi('call me on 912345678 after 5', { mode: 'phi' });
  assert.ok(!sp.some(x => x.type === 'SSN'), JSON.stringify(sp));
});

test('accented and hyphenated names are sealed; accented ordinary words are not', () => {
  check([
    ["I'm José Núñez, I need a refill", ['José Núñez'], []],
    ['Patient: Inés Peña-Gómez', ['Inés Peña-Gómez'], []],
    ['my name is François Müller', ['François Müller'], []],
    ['Patient Zoë Çelik missed her slot', ['Zoë Çelik'], []],
    ['Dr. Conceição Simões will call', ['Conceição Simões'], []],
    ['Patient Portal Login is down today', [], ['Portal Login']],
    ['The café is open, crème brûlée on the menu', [], ['café', 'crème brûlée']],
    ['Patient intake starts at the front desk', [], ['intake']],
  ]);
});

test('pii mode: labelled national ids are sealed too', () => {
  check([
    ['DNI 12345678Z', ['12345678Z'], []],
    ['My BSN is 111222333', ['111222333'], []],
    ['Codice fiscale RSSMRA85T10A562S', ['RSSMRA85T10A562S'], []],
  ], sealPii);
});

test('linear time on id-shaped adversarial text (100 KB under 400 ms, 200 KB under 3x)', () => {
  const units = ['RSSMRA85T10A562S 12345678Z X1234567L 111 222 333 65 170839 J 003 ', 'Patient Ab-Çé-Ñü Zoë ', '9', '1 2 3 4 5 6 7 8 9 ', 'XXXXXX00X00X000'];
  for (const unit of units) {
    const t = n => { const s = unit.repeat(Math.ceil(n / unit.length)); const t0 = performance.now(); seal(s); return performance.now() - t0; };
    t(10_000);
    const a = t(100_000), b = t(200_000);
    assert.ok(a < 400, `${unit} 100 KB took ${a.toFixed(0)} ms`);
    assert.ok(b < Math.max(3 * a, 120), `${unit}: 100 KB ${a.toFixed(0)} ms, 200 KB ${b.toFixed(0)} ms (not linear)`);
  }
});
