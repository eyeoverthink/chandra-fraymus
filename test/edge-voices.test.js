// edge-tts --list-voices changed from "Name: …" blocks to a table, and the voice list read 0 voices (2026-12-06).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEdgeVoices } from '../server/media/tts-engine.js';

test('reads the table format edge-tts prints now', () => {
  const out = 'Name                              Gender    ContentCategories      VoicePersonalities\r\n'
    + '--------------------------------  --------  ---------------------  ------------------\r\n'
    + 'af-ZA-AdriNeural                  Female    General                Friendly, Positive\r\n'
    + 'en-US-GuyNeural                   Male      News, Novel            Passion\r\n';
  const v = parseEdgeVoices(out);
  assert.deepEqual(v.map(x => [x.name, x.gender, x.locale]), [['af-ZA-AdriNeural', 'Female', 'af-ZA'], ['en-US-GuyNeural', 'Male', 'en-US']]);
});

test('still reads the old Name:/Gender: blocks', () => {
  const v = parseEdgeVoices('Name: en-US-GuyNeural\nGender: Male\nLocale: en-US\n\nName: en-GB-SoniaNeural\nGender: Female\n');
  assert.deepEqual(v.map(x => x.name), ['en-US-GuyNeural', 'en-GB-SoniaNeural']);
  assert.equal(v[0].locale, 'en-US');
});
