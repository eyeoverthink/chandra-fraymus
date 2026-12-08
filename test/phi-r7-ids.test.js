// Round-7 audit (2026-12-08, F:/Claude-Work/chandra-gauntlet/r7-agent.md §2 "PHI seal"): createPhiSeal({ mode: 'phi' })
// handled 14 of the 21 fresh lines and leaked Medi-Cal CINs and BICs, a French NIR (carte vitale / sécurité sociale),
// a French mutuelle number and a French mobile number. These are the audit's 21 lines (probe-units.mjs, section B)
// plus the edge forms of each new pattern and the false positives each must leave alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';

// [text, values that must be sealed, values that must be kept]
const AUDIT = [
  ['mi número de Medi-Cal es 91234567A', ['91234567A']], ['Medi-Cal BIC 12345678901234 please', ['12345678901234']], ['my CIN is 95544321B', ['95544321B']],
  ['Medicare MBI 1EG4-TE5-MK72', ['1EG4-TE5-MK72']], ['Blue Shield member ID XEB123456789', ['XEB123456789']], ['Kaiser MRN 11223344', ['11223344']],
  ['mon numéro de sécurité sociale est 1 85 05 78 006 084 36', ['1 85 05 78 006 084 36']], ['numéro de mutuelle 778899001', ['778899001']],
  ['mi número de seguro social es 123-45-6789', ['123-45-6789']], ['SSN 123456789', ['123456789']], ['ITIN 912-70-1234', ['912-70-1234']],
  ['carte vitale 2 69 05 49 588 157 80', ['2 69 05 49 588 157 80']], ['mi tarjeta de Medi-Cal: 98765432C, nací el 03/04/1988', ['98765432C', '03/04/1988']],
  ['je suis née le 12 mars 1985, tél 06 12 34 56 78', ['12 mars 1985', '06 12 34 56 78']], ['Call me at (415) 555-0199 or maria.lopez@example.com', ['555-0199', 'maria.lopez@example.com']],
  ['Ich heiße Jürgen Weiß, Versichertennummer A123456789', ['A123456789', 'Jürgen']], ['Policy #: HMO-99887766', ['HMO-99887766']],
  ['my daughter Sofia Ramirez, DOB 2015-06-01, has asthma', ['Sofia', 'Ramirez', '2015-06-01']],
  ['group number 0045821, subscriber W2939-1182', ['0045821', 'W2939-1182']],
  ['order ORD-1001 arrived broken', [], ['ORD-1001']], ['part number 91234567A for the printer', [], ['91234567A']],
];

test('round-7 audit: all 21 PHI probe lines are sealed (and the 2 guards kept)', () => {
  const bad = [];
  for (const [text, hide, keep = []] of AUDIT) {
    const out = createPhiSeal({ mode: 'phi' }).sealText(text);
    const leaked = hide.filter(x => out.includes(x)), over = keep.filter(x => !out.includes(x));
    if (leaked.length || over.length) bad.push({ text, out, leaked, over });
  }
  assert.deepEqual(bad, []);
});

test('French NIR: spaced or not, valid key anywhere, Corsica 2A/2B, any key beside its label', () => {
  const seal = () => createPhiSeal({ mode: 'phi' });
  const nir = (body) => { const n = BigInt(body.replace(/2A/i, '19').replace(/2B/i, '18')); return String(97n - (n % 97n)).padStart(2, '0'); };
  const plain = '2690549588157', corse = '185072A123456', corseB = '285072B123456';
  for (const text of [
    `ok ${plain}${nir(plain)} merci`,                                       // bare, valid key, no label
    `voici 2 69 05 49 588 157 ${nir(plain)}`,                               // spaced, valid key, no label
    `numéro INSEE ${corse}${nir(corse)}`,                                  // Corsica 2A
    `NIR: 2 85 07 2B 123 456 ${nir(corseB)}`,                               // Corsica 2B spaced
    'sécu 1 85 05 78 006 084 36',                                           // wrong key, but labelled
  ]) assert.equal(/\d{3}\s?\d{3}\s?\d{2}\b/.test(seal().sealText(text)), false, text);
  // an unlabelled 15-digit run with a wrong key is not a NIR (and not a phone/card either)
  assert.equal(seal().sealText('tracking 185057800608436 ok').includes('185057800608436'), true);
});

test('mutuelle / adhérent / contrat numbers are sealed near their label only', () => {
  for (const text of ['numéro de mutuelle 778899001', "n° d'adhérent : AB-7781230", 'ma mutuelle Harmonie, adhérent 55443322', 'contrat mutuelle n° 0012345678',
    'Mutuelle MGEN numéro adhérent 1234567'])
    assert.equal(/\d{5,}/.test(createPhiSeal({ mode: 'phi' }).sealText(text)), false, text);
  // a number far from any label stays
  assert.equal(createPhiSeal({ mode: 'phi' }).sealText('commande 778899001 livrée').includes('778899001'), true);
});

test('French phone numbers: 0X with four pairs (spaces, dots, none) and +33', () => {
  for (const [text, v] of [['tél 06 12 34 56 78', '06 12 34 56 78'], ['appelez le 01.45.67.89.10', '01.45.67.89.10'], ['portable 0612345678', '0612345678'],
    ['mon numéro +33 6 12 34 56 78', '6 12 34 56 78'], ['+33612345678 svp', '33612345678'], ['joignable au 07-11-22-33-44', '07-11-22-33-44']])
    assert.equal(createPhiSeal({ mode: 'pii' }).sealText(text).includes(v), false, text);
});

test('Medi-Cal: CIN in phi mode, BIC (14 chars) near its word, the r6 todo fixtures', () => {
  const s = t => createPhiSeal({ mode: 'phi' }).sealText(t);
  for (const [t, v] of [['member id 98765432Z', '98765432Z'], ['BIC 91234567A12345 on the back of my card', '91234567A12345'], ['tarjeta de beneficios: 91234567a', '91234567a'],
    ['Medi-Cal BIC 12345678901234', '12345678901234'], ['mi CIN: 12345678X', '12345678X']])
    assert.equal(s(t).includes(v), false, t);
});

test('false positives: order ids, part numbers, timestamps, hashes, URLs, prices, times stay as they are', () => {
  for (const text of [
    'order ORD-12345678A shipped', 'part AB91234567C is back in stock', 'commit 91234567abcdef', 'part number 91234567A for the printer',
    'task:1796614474320 done', 'sha 9f2c1d0e4b5a69788812aa', 'see https://example.com/p/91234567A/view', 'facture 06123456789012',
    'total 1 234 567,89 €', 'le rendez-vous est à 10 h 30, salle 12', 'version 2.0.612.34', 'SKU 912345678B',
  ]) assert.equal(createPhiSeal({ mode: 'phi' }).sealText(text), text, text);
});
