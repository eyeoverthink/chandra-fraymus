// Loudness with a speech-like voice (R3 audit 2026-12-07): the flat tests voiced their lines with sine tones (3 dB
// crest factor), so the path real speech takes — a voice peak-normalised to 0.89 that needs +6 dB and hits the
// true-peak ceiling — was never run, and every real film shipped at −16.3 LUFS; the sound pass shipped −0.8 dBTP over
// a −1 dBTP ceiling and its judge did not look at the peak. Here: formant-filtered pulse trains and noise bursts with a
// crest factor ≥ 15 dB, measured with ffmpeg's ebur128 (not Chandra's own numbers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeFlat } from '../server/media/flat/plan.js';
import { renderFlatFilm, checkFilm, underGraph } from '../server/media/flat/render.js';
import { writeWav } from '../server/media/flat/audio.js';
import { addSoundPass } from '../server/media/sound-pass.js';
import { judgeLoudness, parseEbur128 } from '../server/media/loudness.js';
import { speechLike, crestDb } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
/** The auditor's meter: ebur128 with true peak, read from ffmpeg's own summary. */
const ebur = file => parseEbur128(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr);
const channels = file => Number(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim());

test('the speech-like signal is speech-like: crest factor at least 15 dB, peak 0.89', () => {
  for (const seed of [1, 2, 3]) { const x = speechLike(2.5, { seed }); assert.ok(crestDb(x) >= 15, `seed ${seed}: ${crestDb(x).toFixed(1)} dB`); assert.ok(Math.abs(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0) - 0.89) < 1e-3); }
});

test('judgeLoudness fails a true peak over the ceiling even when the loudness is right', () => {
  assert.equal(judgeLoudness({ integrated: -14.0, truePeak: -0.8, lra: 3 }, 'web').ok, false);
  assert.match(judgeLoudness({ integrated: -14.0, truePeak: -0.8 }, 'web').detail, /over the -1 dBTP ceiling/);
  assert.equal(judgeLoudness({ integrated: -14.2, truePeak: -1.2 }, 'web').ok, true);
  assert.equal(judgeLoudness({ integrated: -16.3, truePeak: -0.9 }, 'web').ok, false, 'the audited film fails on both counts');
  assert.match(underGraph([{ gainDb: -12, duck: true }, { gainDb: -6 }]), /sidechaincompress/);
});

test('a flat film voiced with speech lands at −14 ±1 LUFS, true peak ≤ −1 dBTP, stereo, and passes checkFilm', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'flat-speech-'));
  try {
    const shots = normalizeFlat({ shots: [
      { say: 'A rocket leaves the earth at dawn.', setting: 'space', props: ['rocket'], cast: [{ who: 'nilo', feel: 'surprised' }] },
      { say: 'It costs a fortune in gold coins.', setting: 'room', props: ['coin'], cast: [{ who: 'baron', feel: 'smug' }] },
      { say: 'And nobody knows why it worked.', setting: 'night', props: ['question'], cast: [{ who: 'nilo', feel: 'curious' }] },
    ] }, { seconds: 8 }, { final: true }).shots;
    const wavs = shots.map((_, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.2, { seed: i + 1 }))); return p; });
    const out = join(dir, 'film.mp4');
    const render = await renderFlatFilm({ shots, lineWavs: wavs, format: '1:1', outPath: out, workDir: dir, fps: 8, targetSeconds: 9 });
    const m = ebur(out);
    assert.ok(Math.abs(m.integrated + 14) <= 1, `ebur128: ${m.integrated} LUFS`);
    assert.ok(m.truePeak <= -1, `ebur128: true peak ${m.truePeak} dBTP`);
    assert.equal(channels(out), 2, 'stereo');
    assert.ok(render.loudness.limiter, 'the voice needed the limiter path (that is what this test is for)');
    const verdict = await checkFilm({ shots, format: '1:1', render });
    assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter(c => !c.ok)));
    assert.ok(verdict.checks.some(c => c.name === 'the sound is stereo' && c.ok));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the sound pass over a speech film lands at −14 ±1 LUFS with the true peak under −1 dBTP, and judges both', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sound-speech-'));
  try {
    const voice = join(dir, 'voice.wav'), film = join(dir, 'film.mp4'), out = join(dir, 'film-sound.mp4');
    writeFileSync(voice, writeWav(speechLike(6, { seed: 9 })));
    // a hot film: the speech brought up to about −0.2 dBFS sample peak, so a bare second pass would overshoot the ceiling
    spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=12:duration=6', '-i', voice, '-af', 'volume=0.5dB', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-shortest', film], { windowsHide: true });
    const r = await addSoundPass(film, out, { prompt: 'upbeat savings app', hitAt: 0.1, loudness: 'web' });
    const m = ebur(out);
    assert.ok(Math.abs(m.integrated + 14) <= 1, `ebur128: ${m.integrated} LUFS`);
    assert.ok(m.truePeak <= -1, `ebur128: true peak ${m.truePeak} dBTP`);
    assert.equal(channels(out), 2);
    assert.equal(r.loudness.ok, true, r.loudness.detail);
    assert.deepEqual(r.loudness.problems, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
