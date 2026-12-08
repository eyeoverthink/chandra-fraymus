// .skin v1: structural validator + the shipped Viral Engine skin.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { validateSkin, loadSkin } from '../server/skins/schema.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skinPath = path.join(root, 'skins', 'viral-engine.skin.json');
const viral = () => JSON.parse(fs.readFileSync(skinPath, 'utf8'));

test('the shipped Viral Engine skin validates', () => {
  const r = validateSkin(viral());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(loadSkin(skinPath).id, 'io.eyeoverthink.skin.viral-engine');
});

test('the JSON Schema file parses and names version 1', () => {
  const s = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'skins', 'skin-v1.schema.json'), 'utf8'));
  assert.equal(s.properties.skin.const, '1');
});

test('a beat on a missing track fails with a named error', () => {
  const s = viral();
  s.beats.push({ id: 'x', track: 'y', step: { use: 'radar.scan' } });
  const r = validateSkin(s);
  assert.equal(r.ok, false);
  assert.ok(r.errors.includes('beat "x" uses unknown track "y"'), r.errors.join('|'));
});

test('a gate with kind "script" fails', () => {
  const s = viral();
  s.beats.find(b => b.id === 'judge').gates.push({ id: 'evil', kind: 'script', use: 'x' });
  const r = validateSkin(s);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => /gate "evil".*kind/.test(e)), r.errors.join('|'));
});

test('a "code" key anywhere fails: skins are data, not code', () => {
  const s = viral();
  s.beats[0].step.options = { nested: [{ code: 'process.exit()' }] };
  const r = validateSkin(s);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => e.includes('skins are data, not code')), r.errors.join('|'));
});

test('structural rules: version, runtime, onFail, when only on publish beats', () => {
  let s = viral(); s.skin = '2';
  assert.ok(validateSkin(s).errors.some(e => /version/.test(e)));
  s = viral(); s.tracks[0].runtime = 'lambda';
  assert.ok(validateSkin(s).errors.some(e => /runtime/.test(e)));
  s = viral(); s.beats.find(b => b.id === 'judge').onFail.action = 'retry';
  assert.ok(validateSkin(s).errors.some(e => /onFail/.test(e)));
  s = viral(); s.beats.find(b => b.id === 'judge').onFail.from = 'nope';
  assert.ok(validateSkin(s).errors.some(e => /onFail/.test(e) && /nope/.test(e)));
  s = viral(); s.beats.find(b => b.id === 'make').when = 'score > 1';
  assert.ok(validateSkin(s).errors.some(e => /"make".*when/.test(e)));
  assert.equal(validateSkin(null).ok, false);
  assert.equal(validateSkin([]).ok, false);
});

test('capabilities: every use must be registered, naming each missing one', () => {
  const r = validateSkin(viral(), { capabilities: new Set(['radar.scan']) });
  assert.equal(r.ok, false);
  for (const name of ['radar.score', 'make.trendPack', 'judge.corroborated', 'judge.blockedCategories',
    'judge.novelty', 'media.checks', 'publish.post', 'model.rubric']) {
    assert.ok(r.errors.includes(`unknown capability: ${name}`), `${name} missing from ${r.errors.join('|')}`);
  }
  assert.ok(!r.errors.includes('unknown capability: radar.scan'));
});

test('capabilities: a complete set passes, model gates need model.rubric only when present', () => {
  const all = new Set(['radar.scan', 'radar.score', 'make.trendPack', 'judge.corroborated', 'judge.blockedCategories',
    'judge.novelty', 'media.checks', 'publish.post', 'model.rubric']);
  assert.equal(validateSkin(viral(), { capabilities: all }).ok, true);
  const s = viral();
  const j = s.beats.find(b => b.id === 'judge');
  j.gates = j.gates.filter(g => g.kind !== 'model');
  all.delete('model.rubric');
  assert.equal(validateSkin(s, { capabilities: all }).ok, true);
});

test('loadSkin throws with the errors joined', () => {
  // the runner's own scratch: scripts/run-tests.mjs points TEMP/TMP/TMPDIR at its per-run folder and removes it after
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skin-'));
  try {
    const p = path.join(dir, 'bad.skin.json');
    fs.writeFileSync(p, JSON.stringify({ skin: '1' }));
    assert.throws(() => loadSkin(p), /id/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('onFail.from may name this beat or an earlier one, never a later one', () => {
  const mk = from => ({
    skin: '1', id: 't', name: 'T', version: '1.0.0', tracks: [{ id: 't', runtime: 'chandra' }],
    beats: [
      { id: 'make', track: 't', step: { use: 'x.make' } },
      { id: 'judge', track: 't', gates: [{ id: 'r', kind: 'rule', use: 'x.rule' }], onFail: { action: 'fork_take', from } },
      { id: 'post', track: 't', step: { use: 'x.post' } },
    ],
  });
  assert.deepEqual(validateSkin(mk('make')).errors, []);
  assert.deepEqual(validateSkin(mk('judge')).errors, [], 'the same beat re-runs its gates');
  const r = validateSkin(mk('post'));
  assert.equal(r.ok, false);
  assert.ok(r.errors.includes('beat "judge" onFail.from must name this or an earlier beat'), r.errors.join('|'));
  const u = validateSkin(mk('ghost'));
  assert.ok(u.errors.some(e => /unknown beat "ghost"/.test(e)), u.errors.join('|'));
  assert.ok(!u.errors.some(e => /this or an earlier/.test(e)), 'an unknown id gets one error, not two');
});

test('the JSON Schema documents the fork direction rule', () => {
  const s = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'skins', 'skin-v1.schema.json'), 'utf8'));
  assert.match(s.properties.beats.items.properties.onFail.properties.from.description, /earlier beat/);
});
