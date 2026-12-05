import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { bedFor, synthBed, synthHit, rmsDb, writeWavStereo, addSoundPass, BEDS, SR } from '../server/media/sound-pass.js';

test('the bed comes from the words, strongest first', () => {
  assert.equal(bedFor('realistic San Francisco street at dusk, rain, cinematic').bed, 'rain');
  assert.equal(bedFor('a thunderstorm over the harbour').bed, 'storm');
  assert.equal(bedFor('waves on a beach at sunset').bed, 'sea');
  assert.equal(bedFor('downtown traffic at noon').bed, 'city');
  assert.equal(bedFor('a quiet kitchen').bed, 'room');
  assert.equal(bedFor('a portrait').bed, 'room', 'nothing named: room tone');
  assert.match(bedFor('rainy night').why, /"rainy"/);
});

test('every bed is sound, not silence, and the same seed gives the same sound', () => {
  for (const kind of Object.keys(BEDS)) {
    const b = synthBed(kind, 4, { seed: 3 });
    assert.equal(b.L.length, 4 * SR);
    const db = rmsDb(b.L.subarray(SR, 3 * SR));
    assert.ok(db > -45 && db < -6, `${kind}: ${db} dBFS`);
    assert.ok(Math.abs(b.L[2 * SR] - b.R[2 * SR]) > 0 || Math.abs(b.L[2 * SR + 7] - b.R[2 * SR + 7]) > 0, `${kind}: left and right differ`);
  }
  assert.deepEqual(synthBed('rain', 1, { seed: 5 }).L.slice(0, 50), synthBed('rain', 1, { seed: 5 }).L.slice(0, 50));
  // the hit: loud at its start, with a reverb tail that is quieter but not silent
  const h = synthHit();
  const head = rmsDb(h.L.subarray(0, SR * 0.3)), tail = rmsDb(h.L.subarray(SR * 1.5, SR * 2));
  assert.ok(head > tail + 10, `head ${head} vs tail ${tail}`);
  assert.ok(tail > -70, `a tail is left: ${tail}`);
  assert.equal(writeWavStereo(h).readUInt16LE(22), 2, 'stereo WAV');
});

const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0;
test('a silent clip gets a bed; a clip with sound keeps it on top of a ducked bed', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
  assert.notEqual(DATA_DIR, REAL_DATA_DIR);
  const dir = join(DATA_DIR, `sound-pass-${Date.now()}`); mkdirSync(dir, { recursive: true });
  const silent = join(dir, 'silent.mp4'), voiced = join(dir, 'voiced.mp4');
  spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silent]);
  spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', voiced]);
  const a = await addSoundPass(silent, join(dir, 'silent-sound.mp4'), { prompt: 'a rainy street' });
  assert.equal(a.bed, 'rain'); assert.equal(a.ducked, false); assert.equal(a.hitAt, 0.1, 'a silent film opens on a hit');
  assert.ok(Math.abs(a.seconds - 3) < 0.3, `length kept: ${a.seconds}`);
  const b = await addSoundPass(voiced, join(dir, 'voiced-sound.mp4'), { prompt: 'by the sea' });
  assert.equal(b.bed, 'sea'); assert.equal(b.ducked, true); assert.equal(b.hitAt, null, 'no hit over a voice unless asked');
  assert.ok(existsSync(join(dir, 'voiced-sound.mp4')));
});
