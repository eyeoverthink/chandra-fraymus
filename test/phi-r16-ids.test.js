// Round 16 agents audit (2026-12-11, r16-agent.md §2): a New Zealand NHI number ("NHI ZAC5361"), a Canadian postal code and its
// city ("Montréal QC H2X 1L4") and a US ZIP and its city ("Chicago IL 60625") after a sealed street address reached the model in
// clear. HIPAA Safe Harbor counts the city and the ZIP code of an address as identifiers. The cost stays linear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal, detectPhi, nzNhiValid } from '../server/privacy/phi-seal.js';

const seal = (t, mode = 'phi') => createPhiSeal({ mode }).sealText(t);
const leaks = (cases, mode = 'phi') => cases.filter(([t, ...secrets]) => secrets.some(x => seal(t, mode).includes(x))).map(([t]) => t);

test('NZ NHI: the check character is computed for both formats (AAANNNN mod 11, AAANNAA mod 23)', () => {
  assert.equal(nzNhiValid('ZAC5361'), true);
  assert.equal(nzNhiValid('ZBN77VL'), true);
  assert.equal(nzNhiValid('ZAC5362'), false);
  assert.equal(nzNhiValid('ZBN77VK'), false);
  assert.equal(nzNhiValid('IAC5361'), false, 'I and O are never used');
});

test('NZ NHI numbers are sealed beside their label in any case, and bare when the check character is valid (phi mode)', () => {
  assert.deepEqual(leaks([
    ['NHI ZAC5361', 'ZAC5361'], ['NHI: zac5361', 'zac5361'], ['her NHI number is ZBN77VL', 'ZBN77VL'], ['National Health Index ZAC 5361', 'ZAC 5361'],
    ['patient ZAC5361 seen in ED', 'ZAC5361'],
  ]), []);
  assert.deepEqual(leaks([['NHI ZAC5361', 'ZAC5361'], ['nhi no. ZBN77VL', 'ZBN77VL']], 'pii'), []);
  // a code of the same shape that fails the check, or sits after an order / sku word, is left alone
  for (const t of ['ref ZAC5362 shipped', 'sku ZAC5361 in stock', 'order ABC1234 is late', 'flight NZA1234 boarding']) assert.equal(seal(t), t, t);
});

test('a Canadian postal code and the city of the address are sealed; a bare postal code stays', () => {
  assert.deepEqual(leaks([
    ['Mail it to 221 Rue Sainte-Catherine, Montréal QC H2X 1L4', 'H2X 1L4', 'Montréal'],
    ['she lives at 45 Queen Street West, Toronto, ON M5H 2N2', 'M5H 2N2', 'Toronto'],
    ['home address: 12 Main St, Halifax NS B3H1A1', 'B3H1A1', 'Halifax'],
    ['my postal code is K1A 0B1', 'K1A 0B1'],
    ['I live in Vancouver, BC V6B 4Y8', 'V6B 4Y8', 'Vancouver'],
  ], 'pii'), []);
  assert.equal(seal('postal code K1A 0B1, room 4B', 'pii'), 'postal code K1A 0B1, room 4B');
  for (const t of ['part A1B 2C3 is back-ordered', 'room H2X 1L4 is free']) assert.equal(seal(t, 'pii'), t, t);
});

test('a US ZIP / ZIP+4 and the city of the address are sealed in address context; a bare five-digit number stays', () => {
  assert.deepEqual(leaks([
    ['deliver to 4417 N Kedzie Ave Apt 3B, Chicago IL 60625', '60625', 'Chicago'],
    ['address: 500 Market Street, San Francisco, CA 94105-1234', '94105', 'San Francisco'],
    ['I live at 77 Pine Rd, Austin, TX 78701.', '78701', 'Austin'],
    ['patient lives in Springfield, IL 62704', '62704', 'Springfield'],
    ['my zip code is 60625', '60625'],
    ['she lives at 9 Oak Lane, Portland', 'Portland'],
  ], 'pii'), []);
  for (const t of ['order 60625 shipped', 'we have 12345 units', 'IL 60625 is the clinic code', 'zip 60625 is the clinic office']) assert.equal(seal(t, 'pii'), t, t);
});

test('the HL7 and FHIR address shapes the auditor sent stay sealed', () => {
  const hl7 = 'PID|1||884512^^^CLINIC^MR||okonkwo^chidi^a||19820704|M|||12 elm st^^springfield^IL^62704||(217)555-0143';
  const s = seal(hl7);
  for (const v of ['springfield', '62704', '884512', 'okonkwo']) assert.equal(s.includes(v), false, v);
});

test('the new patterns keep the seal linear (100 KB under 400 ms, 200 KB under 3x)', () => {
  const units = { nhi: 'NHI ZAC5361 ', nhiBare: 'ZAC5361 ', caPostal: 'QC H2X 1L4 ', usZip: 'Chicago IL 60625 ', addrTail: '12 Main St, Springfield IL 62704 ',
    caps: 'Aa Bb Cc Dd, ', zips: '12345-6789 ', streets: '1 Elm St, ' };
  for (const [name, unit] of Object.entries(units)) {
    const mk = n => unit.repeat(Math.ceil(n / unit.length));
    detectPhi(mk(2000), { mode: 'phi' });
    const t1 = performance.now(); detectPhi(mk(100_000), { mode: 'phi' }); const a = performance.now() - t1;
    const t2 = performance.now(); detectPhi(mk(200_000), { mode: 'phi' }); const b = performance.now() - t2;
    assert.ok(a < 400, `${name} 100 KB took ${a.toFixed(0)} ms`);
    assert.ok(b < Math.max(3 * a, 400), `${name} 200 KB took ${b.toFixed(0)} ms vs ${a.toFixed(0)} ms for 100 KB`);
  }
});
