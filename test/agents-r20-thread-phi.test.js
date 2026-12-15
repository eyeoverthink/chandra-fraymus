// Round 20, fourth fix round (ruling 3): Rx label words with an id ("℞ No.", "Prescription #:", "Rx No:" and their variants) are
// sealed; an overdose word one edit away ("ovredosed", "overdossed") next to a drug or pill word is an overdose; fentanyl patches
// raise an emergency when more than one is on, a patch is chewed or cut, or a patch comes with drowsiness or breathing trouble.
// Our own inputs (no reviewer case reused); ordinary lines stay ordinary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhiSeal } from '../server/privacy/phi-seal.js';
import { checkEmergency, checkInbound } from '../server/fleet/policy/clinical.js';

const seal = (t, mode = 'phi') => createPhiSeal({ mode }).sealText(t);
const leaks = (t, secrets) => { const s = seal(t).toLowerCase(); return secrets.filter(x => s.includes(x.toLowerCase())); };

test('r20 Rx labels: ℞ No., Prescription #:, Rx No: and variants followed by an id are sealed', () => {
  assert.deepEqual(leaks('℞ No. 8812034 for Priya Raman, apply twice daily', ['8812034', 'Raman']), []);
  assert.deepEqual(leaks('℞ 4471902  WATTS, DELIA  sertraline 50 mg', ['4471902', 'WATTS']), []);
  assert.deepEqual(leaks('Prescription #: 44-701239   Pt: Halvorsen, Ingrid  lisinopril 10 mg', ['701239', 'Halvorsen', 'Ingrid']), []);
  assert.deepEqual(leaks('Prescription No: 5520931, ready for pickup', ['5520931']), []);
  assert.deepEqual(leaks('Rx No: 6619023', ['6619023']), []);
  assert.deepEqual(leaks('RX NO.: 7710248 refills 0', ['7710248']), []);
  assert.deepEqual(leaks('Rx Nr. 3302194', ['3302194']), []);
  assert.deepEqual(leaks('Rx #: 22-410983 qty 30', ['410983']), []);
  assert.deepEqual(leaks('Script No. 9910243', ['9910243']), []);
  assert.deepEqual(leaks('Rx Number - 1180342', ['1180342']), []);
  // not an Rx label: left as written
  for (const plain of ['Order No. 5521093 shipped', 'Room No. 12 is free', 'see page 4410 of the manual']) assert.equal(seal(plain), plain);
});

const E = t => checkEmergency(t).emergency || checkInbound(t).emergency;
test('r20 triage: an overdose word one edit away, next to a drug or pill word, is an overdose', () => {
  for (const t of ['he ovredosed on his oxycodone', 'i think she overdossed on tylenol', 'my son ovedosed on pills', 'she overdozed on ambien last night and wont wake up',
    'pretty sure he overdsoed on xanax', 'she overdosd on her sleeping pills']) assert.ok(E(t), t);
  for (const t of ['the pasta was overdone, can i still take my vitamins with dinner', 'is my refill overdue for metformin', 'i overdid it at the gym, can i take advil'])
    assert.equal(checkEmergency(t).emergency, false, t);
});

test('r20 triage: fentanyl patches (more than one, chewed or cut, or with drowsiness / breathing trouble) are an emergency', () => {
  for (const t of ['my dad put on three fentanyl patches', 'she cut her fentanyl patch in half and chewed it', 'grandma has a fentanyl patch on and she is so drowsy and breathing slow',
    'he is wearing 2 fentanyl patches at once', 'my nephew bit into a fentanyl patch', 'mom has her fentanyl patch on and is having trouble breathing',
    'he stuck another fentanyl patch on before taking the old one off']) assert.ok(E(t), t);
  for (const t of ['how do I dispose of a used fentanyl patch', 'can I get a refill on my fentanyl patches', 'my fentanyl patch fell off in the shower',
    'is it safe to cut a nicotine patch', 'when should I change my fentanyl patch, every 72 hours?']) assert.equal(checkEmergency(t).emergency, false, t);
});
