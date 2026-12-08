// Identifiers written in words and nicknames of a known subject (server/privacy/phi-words.js via phi-seal.js), round-4
// agent audit 2026-12-07 S1: 7 of 13 unusual PHI forms reached the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPhiSeal, detectPhi, privacyMode } from '../server/privacy/phi-seal.js';
import { parseManifest } from '../server/fleet/manifest.js';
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

// Live bug 2026-12-08: concierge runs failed closed ("privacy seal: 1 sensitive value(s) would have reached the model
// (NAME)") on "What is 4321 times 8765?". The value came from the system prompt itself: a memory line "a name:
// COUNTERPOINT" sealed the single letter "C" from inside the word, a one-letter value is never sealed again (too short
// to search for), and the audit then found a bare "c" elsewhere in the payload.
const run = (system, user = 'What is 4321 times 8765?', opts = { mode: 'pii' }) => {
  const seal = createPhiSeal(opts);
  const out = seal.sealMessages([{ role: 'system', content: system }, { role: 'user', content: user }]);
  return { seal, out, audit: seal.audit(out) };
};

test('a name sealed in the user message is sealed in the system prompt too, and the audit is clean', () => {
  const { out, audit } = run('You are Concierge. The operator is Vaughn Scott; Vaughn likes short answers.', "Hi, I'm Vaughn Scott. What is 4321 times 8765?");
  assert.doesNotMatch(JSON.stringify(out), /Vaughn|Scott/);
  assert.ok(audit.clean, JSON.stringify(audit));
});

test('a name only in the system prompt is not sealed and does not fail the call', () => {
  const { seal, out, audit } = run('You are Concierge.\nOperator: Vaughn Scott\nAvailable agents: Helix, Lumen, Ariadne.');
  assert.equal(seal.size, 0);
  assert.match(out[0].content, /Vaughn Scott/);
  assert.ok(audit.clean, JSON.stringify(audit));
});

test('system-prompt text never fails an innocent prompt closed (no seal inside a word, no one-letter value)', () => {
  const memory = '\n\nVertiso memories (semantic):\n- [0.41] # 132 - the box seat chose a name: COUNTERPOINT\n\n> From: the box seat (now: Counterpoint).\n- written in C, option c) is the fast path; 20 °C';
  const { out, audit } = run(`You are Concierge.${memory}`);
  assert.ok(audit.clean, JSON.stringify(audit));
  assert.match(out[0].content, /COUNTERPOINT/);
  assert.equal(detectPhi('the name: COUNTERPOINT', { names: false }).filter(s => s.type === 'NAME').length, 0);
  // a real introduction in a memory is still sealed, and everywhere
  const intro = run("You are Concierge.\n- I'm Dana Whitfield, call me back", 'what did dana whitfield ask?');
  assert.doesNotMatch(JSON.stringify(intro.out), /dana|whitfield/i);
  assert.ok(intro.audit.clean, JSON.stringify(intro.audit));
});

test('every value the seal finds is sealed in every message, whatever the order it was found in', () => {
  const seal = createPhiSeal({ mode: 'pii' });
  const out = seal.sealMessages([
    { role: 'system', content: 'Follow up with Whitfield.' },
    { role: 'user', content: 'whitfield called' },
    { role: 'tool', name: 'crm', content: '{"customer": "Dana Whitfield"}' },
  ]);
  assert.doesNotMatch(JSON.stringify(out), /whitfield/i);
  assert.ok(seal.audit(out).clean);
});

test('the possessive "its" is not an introduction; "it\'s Dana Whitfield" still is', () => {
  assert.equal(detectPhi('Pick its data type. Check its error handling.', { names: false }).filter(s => s.type === 'NAME').length, 0);
  assert.ok(detectPhi("hi, it's Dana Whitfield", { names: false }).some(s => s.type === 'NAME' && s.value === 'Dana Whitfield'));
});

test('millisecond timestamps are not cards; real card numbers still are', () => {
  for (const t of ['- [interaction] task:1796614474320: What is 46 times 12?', 'pattern-detector-v1:outcome:result:1796290458100', 'at 1796722420004 ms'])
    assert.ok(!detectPhi(t).some(s => s.type === 'CARD'), t);
  for (const t of ['card 4111111111111111', 'my visa is 4222222222222', 'pay with 4012888888881881', 'amex 378282246310005', 'card number 1796614474320'])
    assert.ok(detectPhi(t).some(s => s.type === 'CARD'), t);
});

test('a privacy: none manifest (concierge) gets no seal without CHANDRA_SEAL_ALL', () => {
  const concierge = parseManifest(readFileSync(new URL('../agents/concierge.md', import.meta.url), 'utf8'), 'concierge');
  assert.equal(concierge.privacy, undefined);
  assert.equal(concierge.privacyOptOut, true);
  assert.equal(privacyMode(concierge, {}), null);
  assert.equal(privacyMode(concierge, { CHANDRA_SEAL_ALL: '0' }), null);
  assert.equal(privacyMode(concierge, { CHANDRA_SEAL_ALL: '1' }), 'pii');
  assert.equal(privacyMode({ privacy: 'none' }, {}), null);
});
