import { test } from 'node:test';
import assert from 'node:assert/strict';
import { framePastedMaterial, PASTE_MIN_CHARS } from '../server/fraymus-os/command-service.js';
import { betterToolFor } from '../server/media/make.js';

const article = 'VibeWorlding is a framework in which multimodal agents infer intent from sketches, speech and gestures and assemble interactive 3D open worlds. ' +
  'Players in the study placed beds, bridges and towers while the system checked placements by geometry. '.repeat(8);

test('pasted material with no request gets the no-action note', () => {
  assert.ok(article.length >= PASTE_MIN_CHARS);
  const framed = framePastedMaterial(article);
  assert.notEqual(framed, article);
  assert.match(framed, /Do not start making/);
});

test('a short message, or one that asks for something, is left alone', () => {
  assert.equal(framePastedMaterial('make a 3d world of Oakland'), 'make a 3d world of Oakland');
  const asked = 'Can you summarise this for me?\n\n' + article;
  assert.equal(framePastedMaterial(asked), asked);
  const askedAtEnd = article + '\n\nWhat do you think of this for Chandra?';
  assert.equal(framePastedMaterial(askedAtEnd), askedAtEnd);
});

test('a look studio.create does not draw names the tool that makes it', () => {
  assert.match(betterToolFor('3D', 'an interactive 3D open world'), /world\.create/);
  assert.match(betterToolFor('3D', 'a 3D model of a robot'), /looks\.avatar/);
  assert.match(betterToolFor('song', 'a song about rain'), /music\.create/);
  assert.match(betterToolFor('photoreal', 'a real street'), /looks\.short_film/);
  assert.equal(betterToolFor('watercolour', 'x'), null);
});
