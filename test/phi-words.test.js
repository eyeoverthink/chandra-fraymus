// Identifiers written in words and nicknames of a known subject (server/privacy/phi-words.js via phi-seal.js), round-4
// agent audit 2026-12-07 S1: 7 of 13 unusual PHI forms reached the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal, detectPhi } from '../server/privacy/phi-seal.js';
import { spelledSpans, nameVariants, initialsOf } from '../server/privacy/phi-words.js';

const sealed = (text, opts = { mode: 'phi' }) => createPhiSeal(opts).sealText(text);

test('spelled-out phone numbers (EN/ES, "oh", "double", mixed digits)', () => {
  for (const t of ['call me at five five five, two one two, nine eight seven six', 'my cell is four one five, double five, oh one nine nine', 'mi número es cinco cinco cinco dos uno dos nueve ocho siete seis', 'text 555 two one two 9876'])
    assert.ok(detectPhi(t).some(s => s.type === 'PHONE'), t);
});

test('dates of birth and dates in words', () => {
  assert.doesNotMatch(sealed('Birthday is the seventh of March, nineteen fifty-two.'), /seventh|fifty/);
  assert.doesNotMatch(sealed('born nineteen eighty-four'), /eighty/);
  assert.doesNotMatch(sealed('DOB March fourth 1984'), /fourth|1984/);
  assert.doesNotMatch(sealed('nació el siete de marzo de mil novecientos cincuenta y dos'), /siete de marzo/);
  assert.ok(spelledSpans('the appointment is on March fourth', { mode: 'phi' }).some(s => s.type === 'DATE'));
});

test('SSN last four and member numbers in words', () => {
  for (const t of ['His SSN ends in 6-6-0-1.', 'last four of my social are six six oh one', 'SSN ending in 6601', 'últimos cuatro del seguro social: seis seis cero uno'])
    assert.doesNotMatch(sealed(t, { mode: 'pii' }), /6-6-0-1|six six|6601|seis seis/, t);
  assert.doesNotMatch(sealed('Member number is M B R seven seven four one two.'), /seven seven|M B R/);
  assert.doesNotMatch(sealed('policy number X Y two two nine one'), /two two nine/);
});

test('plain numbers and counts are left alone', () => {
  for (const t of ['I need two or three appointments', 'take two pills twice a day', 'room 12 at 3 pm', 'ticket T-1001', 'version 1.2.3', '2026-12-08T10:00 works'])
    assert.equal(spelledSpans(t, { mode: 'pii' }).length, 0, t);
});

test('nicknames, cognates and initials of the subject are sealed; common words are not', () => {
  const seal = createPhiSeal({ mode: 'phi', subject: { name: 'Roberto Alvarez', aliases: ['Robert Alvarez'] } });
  const out = seal.sealText("It's Bobby. He goes by Beto, Rob booked it, R.A. signed. Will you rob the bank? Bob will call.");
  assert.doesNotMatch(out, /Bobby|Beto|\bRob\b|R\.A\.|\bBob\b/);
  assert.match(out, /Will you rob the bank/);
  const liz = createPhiSeal({ mode: 'pii', subject: 'Elizabeth Moreno' }).sealText('Liz and Betty and Beth said hi; elizabeth too');
  assert.doesNotMatch(liz, /Liz|Betty|Beth|elizabeth/);
  assert.ok(nameVariants('William').includes('Bill'));
  assert.deepEqual(initialsOf('Roberto Alvarez').slice(0, 2), ['R.A.', 'R. A.']);
});
