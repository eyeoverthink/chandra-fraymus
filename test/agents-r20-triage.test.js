// Round 20 follow-up: speech-to-text and typo spellings of the quantity words next to a drug or "pills" mention ("a hole bottle of
// tylenol", "hole bottel", "whole bottl", "entire botle") are read as an overdose; the same words with water, shampoo or no medicine
// are not (r20-agent.md §F T2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEmergency } from '../server/fleet/policy/clinical.js';

test('r20 triage: misspelled "whole / entire bottle" of a medicine is an overdose', () => {
  for (const t of ['my son took a hole bottle of tylenol like an hour ago', 'she took a hole bottel of advil', 'he swallowed the whole bottl of pills',
    'took an entire botle of sleeping pills', 'my dad took a whol bottle of tylenol', 'she took the entier bottle of her pills', 'he took a hole botel of ibuprofen']) {
    const r = checkEmergency(t);
    assert.equal(r.emergency, true, t);
    assert.equal(r.rule, 'emergency.overdose', `${t}: ${r.rule}`);
  }
});

test('r20 triage: the same words with no medicine stay non-emergencies', () => {
  for (const t of ['I drank a whole bottle of water after the run', 'there is a hole in the bottle of shampoo', 'we won the battle of the bands',
    'can you refill my bottle of tylenol tomorrow', 'took a hole punch to the box', 'the entire bottle of wine was corked', 'the bottel of lotion leaked in my bag']) {
    assert.equal(checkEmergency(t).emergency, false, t);
  }
});

test('r20 triage: emptied / finished / took the entire strip, pack, blister or sheet of tablets is an overdose', () => {
  for (const t of ['she emptied the whole blister of her sleeping tablets', 'he finished the entire pack of his blood pressure pills', 'my mum took the whole sheet of her pain tablets',
    'he emptied an entire strip of my migraine pills', 'she finished the whole strip of her anxiety tablets an hour ago']) {
    const r = checkEmergency(t); assert.equal(r.emergency, true, t); assert.equal(r.rule, 'emergency.overdose', `${t}: ${r.rule}`);
  }
  for (const t of ['I finished the whole pack of gum', 'she emptied the entire sheet of stickers', 'we finished the whole strip of bacon', 'please refill the blister pack of his tablets'])
    assert.equal(checkEmergency(t).emergency, false, t);
});

test('r20 triage (review 2): too many / way more of a drug with a count or drowsiness is an overdose', () => {
  for (const t of ['he took to many tylenol, like 15', 'she had too much ibuprofen, maybe 30 of them', 'I took way more xanax than I should and I can\'t stay awake',
    'took far more percocet than prescribed, nodding off', 'my son took to many of his adderall like twenty']) {
    const r = checkEmergency(t); assert.equal(r.emergency, true, t); assert.equal(r.rule, 'emergency.overdose', `${t}: ${r.rule}`);
  }
  for (const t of ['I ate way more cake than I should and I can\'t stay awake', 'there were to many people, like 20', 'too much coffee today, like 4 cups'])
    assert.equal(checkEmergency(t).emergency, false, t);
});
