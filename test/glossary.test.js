// Vaughn's words → what they mean in Chandra → the tools that do it (2026-12-06: "wire common language into the
// agents so they know what I mean if I ask for anything related to what we are building, now and previously").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { GLOSSARY, matchGlossary, glossaryPins, glossaryBlock } from '../server/fleet/glossary.js';

const ids = text => matchGlossary(text).map(e => e.id);

test('every tool the glossary names is a real tool in server/', () => {
  const src = [];
  const walk = d => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (f.endsWith('.js')) src.push(readFileSync(p, 'utf8')); } };
  walk('server');
  const all = src.join('\n');
  const missing = [...new Set(GLOSSARY.flatMap(e => e.tools))].filter(t => !all.includes(`'${t}'`) && !all.includes(`"${t}"`) && !all.includes(`\`${t}\``));
  assert.deepEqual(missing, []);
  assert.ok(GLOSSARY.length >= 40, 'covers what was built, now and before');
});

test('the way Vaughn asks reaches the right tools', () => {
  const cases = [
    ['form a band to fix the parser', 'band.form'],
    ['how did the bands do on their gigs today?', 'band.list'],
    ['turn her around so we get the side and back views', 'looks.cast_views'],
    ['make me a 30 second 8-bit short about a lighthouse keeper', 'studio.create'],
    ['a realistic short film of a rainy street at night', 'looks.short_film'],
    ['build a walkable 3d city of 100 Grand Ave Oakland', 'world.create'],
    ['make a platform game from this picture', 'game.create'],
    ['make a song about the sea', 'music.create'],
    ['restyle this picture in woodblock', 'looks.convert'],
    ['film my camera take as a real street', 'world.film_take'],
    ['trim the first 2 seconds and make it vertical', 'looks.edit_clip'],
    ['show me the receipts for what agents did', 'receipts.status'],
    ['reverse engineer this binary', 'rea_run'],
    ['what does the offline library say about first aid', 'nomad.library_search'],
    ['how far is Bell Rock from Sedona', 'map.find_place'],
    ['what is the weather doing', 'weather.now'],
    ['work the dream backlog', 'dreams.status'],
    ['make me a tool that checks ISBNs', 'skill.make'],
    ['how far are we from AGI', 'agi_progress'],
    ['check my inbox', 'email.inbox'],
    ['create agents that can review pull requests', 'agent_forge'],
    ['make a 3d model of this character and rig it', 'looks.character_rig'],
    ['build an app for a todo list with auth', 'app.propose'],
    ['use the app builder for a multi-file app', 'app.propose'],
    ['scaffold an app from this milestone build spec', 'app.propose'],
  ];
  for (const [said, tool] of cases) assert.ok(glossaryPins(said).includes(tool), `${said} → ${tool} (got ${glossaryPins(said).join(', ')})`);
});

test('everyday sentences do not trigger anything', () => {
  for (const s of ['take a look at this and tell me what you think', 'thanks, that is great', 'can you explain that again?']) assert.deepEqual(ids(s), [], s);
});

test('people are known by name, and the prompt note says what the words mean', () => {
  const block = glossaryBlock('build Lan Duong again', { people: () => [{ name: 'Lan Duong', id: 'person--elias-vire', status: 'building' }] });
  assert.match(block, /Lan Duong/); assert.match(block, /person--elias-vire/); assert.match(block, /cast\.person/);
  const b2 = glossaryBlock('form a band and play a gig');
  assert.match(b2, /What Vaughn's words mean here/); assert.match(b2, /band\.form/);
  assert.ok(b2.length < 1600, `prompt note stays short (${b2.length})`);
  assert.equal(glossaryBlock('thanks'), '');
});
