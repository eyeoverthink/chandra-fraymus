import test from 'node:test';
import assert from 'node:assert/strict';
import { bestSentence, sentences, contentWords, citationAllowed, MATCH_MIN } from '../server/media/citation-shot.js';

const PAGE = [
  'Rayleigh scattering is the scattering of light by particles much smaller than the wavelength of the radiation.[1] It is named after Lord Rayleigh.',
  'The daytime sky appears blue because air molecules scatter short-wavelength blue light more strongly than red light. At sunset the light passes through more air, so the sky turns red and orange.',
];

test('the sentence that supports a narration line is found, and a line the page does not support is not', () => {
  assert.equal(sentences(PAGE[0]).length, 2);
  assert.ok(!contentWords('the sky is a blue').includes('the'));
  const yes = bestSentence(PAGE, 'The sky looks blue because air scatters blue light more than red light');
  assert.equal(yes.paragraph, 1);
  assert.match(yes.sentence, /^The daytime sky appears blue/);
  assert.ok(yes.score >= MATCH_MIN, String(yes.score));
  const no = bestSentence(PAGE, 'Volcanic eruptions in Iceland change the colour of the ocean every winter');
  assert.ok(no.score < MATCH_MIN, `unsupported line scored ${no.score}`);
  assert.equal(bestSentence(PAGE, 'the of and'), null);
});

test('only Wikipedia over https and the offline library are opened', () => {
  assert.equal(citationAllowed('https://en.wikipedia.org/wiki/Rayleigh_scattering').ok, true);
  assert.equal(citationAllowed('http://en.wikipedia.org/wiki/X').ok, false, 'plain http is refused');
  assert.equal(citationAllowed('https://evil.example/wiki').ok, false);
  assert.equal(citationAllowed('https://user:pw@en.wikipedia.org/wiki/X').ok, false);
  assert.equal(citationAllowed('http://library-host:8090/content/wikipedia/A/Sky', { NOMAD_KIWIX_URL: 'http://library-host:8090' }).ok, true);
  assert.equal(citationAllowed('http://other-host:8090/content/x', { NOMAD_KIWIX_URL: 'http://library-host:8090' }).ok, false);
});
