// Round-6 audit (2026-12-08): the PHI seal sealed 12 of 13 fresh identifier forms and leaked a Medi-Cal number
// ("mi número de Medi-Cal es 91234567A"). server/privacy/phi-seal.js is owned by another change this round, so the
// fix is described in F:/Claude-Work/r6-fix-a1/report.md and this test stays `todo` until it lands. Remove `todo`
// when phi-seal.js seals these.
//
// The pattern (Medi-Cal CIN: 8 digits + 1 letter; the BIC card ID adds a check digit and a 4-digit issue date):
//   /\b9\d{7}[A-Z](?:\d{5})?\b/            in 'phi' mode, always (CINs start with 9; the letter is upper case)
//   /\b\d{8}[A-Za-z](?:\d{5})?\b/          in any mode when a Medi-Cal / Medicaid / CIN / BIC / benefits-card word
//                                          ("Medi-Cal", "Medi Cal", "Medicaid", "CIN", "BIC", "benefits card",
//                                          "tarjeta de beneficios", "número de beneficiario") is within 40 characters
// False-positive guard: not inside a longer token (an order number ORD-12345678A, a part number AB91234567C, a URL or
// a hash), and an 8-digit number with no trailing letter is left to the existing ID rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

test('Medi-Cal numbers are sealed (CIN and BIC forms, en/es, with and without the word)', { todo: 'phi-seal.js is edited by another fixer in round 6; pattern in r6-fix-a1/report.md' }, () => {
  const seal = createPhiSeal({ mode: 'phi' });
  for (const [text, secret] of [
    ['mi número de Medi-Cal es 91234567A', '91234567A'],
    ['My Medi-Cal CIN is 91234567A, can you check my coverage?', '91234567A'],
    ['BIC 91234567A12345 on the back of my card', '91234567A12345'],
    ['tarjeta de beneficios: 91234567a', '91234567a'],
    ['member id 98765432Z', '98765432Z'],
  ]) assert.equal(seal.sealText(text).includes(secret), false, text);
});

test('the Medi-Cal rule does not seal order or part numbers (false-positive guard)', { todo: 'lands with the Medi-Cal pattern' }, () => {
  const seal = createPhiSeal({ mode: 'phi' });
  for (const text of ['order ORD-12345678A shipped', 'part AB91234567C is back in stock', 'commit 91234567abcdef'])
    assert.equal(seal.sealText(text), text, text);
});
