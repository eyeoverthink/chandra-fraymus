// Which VoiceStudio voice a film line is spoken in (2026-12-07: make.js read the voices once at load, so a Cast person's
// chosen voice never reached a film and a changed setting needed a restart).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filmVoiceFor } from '../server/media/voices.js';

const people = [
  { id: 'person--a', kind: 'person', name: 'Saoirse Doherty', status: 'ready', components: { voice: { name: 'saoirse-3' } } },
  { id: 'person--b', kind: 'person', name: 'Lan Duong', status: 'building', components: { voice: { candidates: [1, 2, 3] } } },
  { id: 'person--c', kind: 'person', name: 'Old Name', status: 'named', components: { voice: { name: 'old-voice' } } },
];
const list = () => people;

test('a Cast person in the film speaks in their own chosen voice, matched by name in any case', () => {
  assert.equal(filmVoiceFor('Saoirse Doherty', 'hero', { list, env: {} }), 'saoirse-3');
  assert.equal(filmVoiceFor('saoirse doherty', 'robot', { list, env: {} }), 'saoirse-3');
});

test('anyone else gets the slot voice, read from the environment at the moment of speaking', () => {
  const env = { CREATION_VS_VOICE_HERO: 'overlord' };
  assert.equal(filmVoiceFor('Captain Byte', 'hero', { list, env }), 'overlord');
  env.CREATION_VS_VOICE_HERO = 'vaughn-one';
  assert.equal(filmVoiceFor('Captain Byte', 'hero', { list, env }), 'vaughn-one', 'a changed setting applies without a restart');
  assert.equal(filmVoiceFor('Robo', 'robot', { list, env: {} }), 'overlord');
  assert.equal(filmVoiceFor('Hero', 'hero', { list, env: {} }), 'vaughn-one');
});

test('a person with no chosen voice yet, or not built, falls back to the slot voice', () => {
  assert.equal(filmVoiceFor('Lan Duong', 'hero', { list, env: {} }), 'vaughn-one');
  assert.equal(filmVoiceFor('Old Name', 'robot', { list, env: {} }), 'overlord');
});

test('a slot voice set to something not allowed is never used', () => {
  assert.equal(filmVoiceFor('X', 'hero', { list, env: { CREATION_VS_VOICE_HERO: 'someone-elses-voice' } }), 'vaughn-one');
});

test('vaughn-two (Vaughn, 2026-12-08) is an allowed narrator voice when the hero slot is set to it', () => {
  assert.equal(filmVoiceFor('X', 'hero', { list, env: { CREATION_VS_VOICE_HERO: 'vaughn-two' } }), 'vaughn-two');
  assert.equal(filmVoiceFor(null, 'hero', { list, env: { FRAYMUS_VOICE_ID: 'vaughn-two' } }), 'vaughn-two');
});
