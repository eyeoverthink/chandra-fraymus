// clearance.json per song (R3 audit 2026-12-07, client 6 D5): seed, model, lineage hash, file hashes, a lyric
// originality self-check, and an SVA-ER/1 receipt signed with Chandra's own key that verifies offline; a changed file
// or a copied lyric is caught. Recall floor raised to 0.6.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { buildClearance, verifyClearance, lyricOriginality, ngrams } from '../server/media/clearance.js';
import { verifyReceipt } from '../server/fleet/receipts.js';
import { MIN_RECALL, songCheck } from '../server/media/music.js';

const LYRICS = `[Verse]\nMy hands on the handle, my eyes on the road\n[Chorus]\nNow I'm flying, I'm free, two wheels and the sky\nNow I'm flying, I'm free, two wheels and the sky`;

test('lyric originality: shared five-word runs with another song are found; a chorus repeated inside the song counts once', () => {
  assert.equal(ngrams('a b c d e f', 5).size, 2);
  const own = lyricOriginality(LYRICS, [{ id: 'x', lyrics: 'Down by the river where the willows grow' }]);
  assert.equal(own.ok, true); assert.equal(own.worst.share, 0);
  const copied = lyricOriginality(LYRICS, [{ id: 'y', lyrics: "I sang now I'm flying, I'm free, two wheels and the sky all night" }]);
  assert.equal(copied.ok, false); assert.equal(copied.worst.id, 'y'); assert.ok(copied.worst.share > 0.2);
});

test('clearance: signed receipt verifies offline with the pinned key, file hashes match; a changed file fails', () => {
  assert.notEqual(DATA_DIR, REAL_DATA_DIR);
  const dir = join(DATA_DIR, `clearance-${Date.now()}`); mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, 'song.wav'), Buffer.from('RIFF....WAVEfake master'));
    writeFileSync(join(dir, 'song.m4a'), Buffer.from('fake aac'));
    const lineage = { id: 'music-test', plan: { seed: 42 } };
    const c = buildClearance({ song: { id: 'music-test', title: 'Two Wheels' }, model: { name: 'ace-step-1.5-turbo' }, seed: 42, files: [{ path: join(dir, 'song.wav'), role: 'master' }, { path: join(dir, 'song.m4a'), role: 'aac' }],
      lineage, lyrics: LYRICS, recall: 0.66, index: [{ id: 'other', lyrics: 'Down by the river' }] });
    assert.equal(c.spec, 'chandra-clearance/1'); assert.equal(c.seed, 42); assert.match(c.lineageSha256, /^[0-9a-f]{64}$/);
    assert.equal(c.files.length, 2); assert.ok(c.files.every(f => /^[0-9a-f]{64}$/.test(f.sha256)));
    assert.equal(c.lyrics.originality.ok, true);
    assert.ok(c.notProven.length >= 2, 'what it does not prove is written down');
    assert.equal(verifyReceipt(c.receipt, c.deliverable).ok, true, 'the receipt verifies against Chandra\'s key');
    const v = verifyClearance(JSON.parse(JSON.stringify(c)), { dir });
    assert.equal(v.ok, true, v.problems.join('; '));
    writeFileSync(join(dir, 'song.m4a'), Buffer.from('a different file'));
    const bad = verifyClearance(c, { dir });
    assert.equal(bad.ok, false); assert.ok(bad.problems.some(p => /song\.m4a has changed/.test(p)));
    const forged = { ...c, deliverable: c.deliverable.replace('"seed":42', '"seed":43') };
    assert.equal(verifyClearance(forged).ok, false, 'an edited statement does not verify');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a vocal take needs at least 60 % of its lyrics heard', () => {
  assert.equal(MIN_RECALL, 0.6);
  const a = { musicSeconds: 60, soundShare: 1, clippedShare: 0, tempo: { bpm: 120 } };
  assert.equal(songCheck(a, { seconds: 60, bpm: 120, instrumental: false }, { recall: 0.55 }).ok, false);
  assert.equal(songCheck(a, { seconds: 60, bpm: 120, instrumental: false }, { recall: 0.66 }).ok, true);
});
