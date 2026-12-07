// The music master (audit 2026-12-07, client 6 "Vanta Records"): two-pass LINEAR loudness to −14 LUFS under a
// −1.5 dBTP ceiling with the dynamics kept, a 24-bit 48 kHz WAV beside the MP3 and AAC, every file measured again;
// and the length a person named held to 90 % with capped retries. Synthetic audio only (CPU), no worker, no GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { masterSong, songCheck, composeUntilGood, analyseSamples, MAX_TRIES, MIN_LENGTH_SHARE } from '../server/media/music.js';
import { measureFileLoudness, judgeMaster, MUSIC_MASTER } from '../server/media/loudness.js';
import { writeWav } from '../server/media/flat/audio.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const scratch = name => { assert.notEqual(DATA_DIR, REAL_DATA_DIR); const d = join(DATA_DIR, `music-master-${name}-${Date.now()}`); mkdirSync(d, { recursive: true }); return d; };

/**
 * A dynamic synthetic piece: a near-silent intro, a soft verse, a loud chorus with sharp drum hits that reach
 * almost full scale, a quiet outro, then silence (the master must cut it). Pure.
 */
function dynamicTrack(rate = 44100) {
  const parts = [[0, 8, 0.02], [8, 18, 0.08], [18, 32, 0.3], [32, 40, 0.04]];
  const n = Math.round(42 * rate), x = new Float32Array(n), beat = Math.round(rate * 0.5);
  let seed = 12345; const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 31 - 1; };
  for (let i = 0; i < 40 * rate; i++) {
    const t = i / rate, a = parts.find(p => t >= p[0] && t < p[1])[2];
    x[i] = a * (0.5 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 277.2 * t) + 0.2 * Math.sin(2 * Math.PI * 329.6 * t));
    const k = i % beat;
    if (t >= 18 && t < 32 && k < rate * 0.08) x[i] += 0.6 * Math.exp(-k / (rate * 0.012)) * (rnd() * 0.6 + Math.sin(2 * Math.PI * 60 * k / rate));
  }
  return x;
}

test('music master: two-pass lands −14 ±1 LUFS, true peak ≤ −1.5 dBTP on WAV, MP3 and AAC, LRA kept, WAV is 24-bit 48 kHz', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('dyn');
  try {
    const src = join(dir, 'song.wav');
    writeFileSync(src, writeWav(dynamicTrack(44100), 44100));
    const before = await measureFileLoudness(src);
    // what the old single-pass chain did to the same file, for the record
    const old = join(dir, 'old.mp3');
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-t', '40.4', '-af', 'afade=t=out:st=40.00:d=0.4,loudnorm=I=-14:TP=-1.5:LRA=11', '-ar', '48000', '-c:a', 'libmp3lame', '-b:a', '320k', old], { windowsHide: true });
    const oldM = await measureFileLoudness(old);
    const a = analyseSamples(dynamicTrack(22050), 22050);
    const m = await masterSong(src, { seconds: a.seconds, musicSeconds: a.musicSeconds, outDir: dir, base: 'master', workDir: dir });
    console.log(`[master] source ${before.integrated} LUFS, TP ${before.truePeak}, LRA ${before.lra} | old single-pass MP3 ${oldM.integrated} LUFS, TP ${oldM.truePeak}, LRA ${oldM.lra}`);
    for (const k of ['wav', 'mp3', 'aac']) console.log(`[master] ${k}: ${m.measured[k].integrated} LUFS, TP ${m.measured[k].truePeak} dBTP, LRA ${m.measured[k].lra}${m.measured[k].trimDb ? ` (trim ${m.measured[k].trimDb} dB)` : ''}`);
    console.log(`[master] limiter ${JSON.stringify(m.limiter)} second pass ${JSON.stringify(m.secondPass)}`);
    assert.equal(m.ok, true, m.problems.join('; '));
    for (const k of ['wav', 'mp3', 'aac']) {
      const x = m.measured[k];
      assert.ok(Math.abs(x.integrated - MUSIC_MASTER.I) <= 1, `${k} ${x.integrated} LUFS`);
      assert.ok(x.truePeak <= MUSIC_MASTER.TP, `${k} TP ${x.truePeak}`);
      assert.ok(Math.abs(x.lra - before.lra) <= 1.5, `${k} LRA ${x.lra} vs source ${before.lra}`);
    }
    assert.ok(before.lra >= 8, `the test track is dynamic (LRA ${before.lra})`);
    assert.equal(m.secondPass?.mode, 'linear', 'loudnorm stayed linear (no dynamic fallback)');
    assert.equal(m.wavFormat.bits, 24); assert.equal(m.wavFormat.rate, 48000);
    for (const f of Object.values(m.files)) assert.ok(existsSync(join(dir, f)), f);
    assert.ok(m.wavFormat.seconds < 41, `the trailing silence was cut (${m.wavFormat.seconds} s)`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('judgeMaster fails a file outside ±1 LU or over the true-peak ceiling', () => {
  assert.equal(judgeMaster({ integrated: -14.2, truePeak: -1.6, lra: 9 }).ok, true);
  assert.match(judgeMaster({ integrated: -16.0, truePeak: -1.6, lra: 9 }).problems.join(), /outside -14 ±1/);
  assert.match(judgeMaster({ integrated: -13.8, truePeak: -1.1, lra: 9 }).problems.join(), /over the -1.5 dBTP ceiling/);
});

test('song length: a named length under 90 % fails the take; nothing is padded to pass', () => {
  const fake = musicSeconds => ({ seconds: musicSeconds + 3, musicSeconds, soundShare: 1, clippedShare: 0, tempo: { bpm: 100 } });
  assert.equal(MIN_LENGTH_SHARE, 0.9);
  const short = songCheck(fake(12.35), { seconds: 20, bpm: 100, lengthAsked: true });
  assert.equal(short.ok, false);
  assert.match(short.problems.join(), /only 12.35 s of music for 20 s asked \(at least 90 % = 18 s/);
  assert.equal(songCheck(fake(28.3), { seconds: 40, bpm: 100, lengthAsked: true }).ok, false);
  assert.equal(songCheck(fake(18.2), { seconds: 20, bpm: 100, lengthAsked: true }).ok, true);
  // no length named (the 60 s default): the old rule — under half fails, under 80 % is a note
  assert.equal(songCheck(fake(40), { seconds: 60, bpm: 100 }).ok, true);
});

test('no cloud music without an explicit opt-in; the dead Suno endpoint is gone', async () => {
  const { cloudMusicOptIn } = await import('../server/media/music-engine.js');
  assert.equal(cloudMusicOptIn({ FAL_API_KEY: 'k' }), false, 'a key alone sends nothing');
  assert.equal(cloudMusicOptIn({ SUNO_API_KEY: 'k' }), false);
  assert.equal(cloudMusicOptIn({ CHANDRA_MUSIC_CLOUD: 'fal', FAL_API_KEY: 'k' }), true);
  const src = (await import('node:fs')).readFileSync(new URL('../server/media/music-engine.js', import.meta.url), 'utf8');
  assert.ok(!/api\.suno\.ai\/v1\/generation['"`]/.test(src.replace(/^\s*\*.*$/gm, '')), 'no call to the Suno URL');
});

test('composeUntilGood retries a short take with new seeds, stops at the cap and reports every try', async () => {
  const fake = musicSeconds => ({ seconds: musicSeconds, musicSeconds, soundShare: 1, clippedShare: 0, tempo: { bpm: 100 } });
  let calls = 0;
  const alwaysShort = await composeUntilGood(async n => { calls++; const check = songCheck(fake(12.35), { seconds: 20, bpm: 100, lengthAsked: true }); return { check, try: { seed: n, musicSeconds: 12.35, problems: check.problems } }; });
  assert.equal(calls, MAX_TRIES);
  assert.equal(alwaysShort.check.ok, false);
  assert.equal(alwaysShort.tries.length, MAX_TRIES);
  calls = 0;
  const thirdGood = await composeUntilGood(async n => { calls++; const s = n < 3 ? 12 : 19.4; const check = songCheck(fake(s), { seconds: 20, bpm: 100, lengthAsked: true }); return { check, try: { seed: n, musicSeconds: s, problems: check.problems } }; });
  assert.equal(calls, 3); assert.equal(thirdGood.check.ok, true); assert.equal(thirdGood.tries.length, 3);
  assert.equal(thirdGood.tries[2].musicSeconds, 19.4);
});
