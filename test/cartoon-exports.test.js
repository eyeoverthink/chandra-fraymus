// The cartoon jobs reuse the Looks queue, painter, shot joiner and layers helper, and Make's VoiceStudio speaker.
import test from 'node:test';
import assert from 'node:assert/strict';

test('looks and make export the helpers the cartoon jobs use', async () => {
  const L = await import('../server/media/looks/index.js');
  for (const name of ['enqueueLook', 'paintStills', 'joinShots', 'layersWork']) assert.equal(typeof L[name], 'function', name);
  const M = await import('../server/media/make.js');
  assert.equal(typeof M.speakWithVoiceStudio, 'function');
});
