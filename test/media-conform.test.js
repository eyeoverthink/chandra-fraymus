// Length conform, two-pass loudness and the voice breaker (audit 2026-12-07, client-4-media "Found broken" 1–4).
// Synthetic inputs only (ffmpeg lavfi), in the test run's scratch data folder; no VoiceStudio, no GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { conformLength, probeDuration, CONFORM_TOLERANCE } from '../server/media/conform.js';
import { measureLoudnorm, loudnormSecondPass, measureFileLoudness, judgeLoudness, loudnessTarget } from '../server/media/loudness.js';
import { conformSamples, conformSoundtrack, RATE, writeWav } from '../server/media/flat/audio.js';
import { renderFlatFilm, checkFilm } from '../server/media/flat/render.js';
import { writeFileSync } from 'node:fs';
import { askedSeconds, normalizeFlat } from '../server/media/flat/plan.js';
import { createBreaker, withVoiceRetry, shouldStartDreamReel } from '../server/media/voice-breaker.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const ff = args => { const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { windowsHide: true }); if (r.status !== 0) throw new Error(String(r.stderr)); };
const scratch = name => { assert.notEqual(DATA_DIR, REAL_DATA_DIR); const d = join(DATA_DIR, `media-conform-${name}-${Date.now()}`); mkdirSync(d, { recursive: true }); return d; };
const clipOf = (path, secs) => ff(['-f', 'lavfi', '-i', `color=c=teal:s=160x90:r=24:d=${secs}`, '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${secs}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path]);

test('conformLength: a short clip is held and a long one cut, both to the asked length ±0.05 s', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('length');
  try {
    for (const [secs, target] of [[3, 5], [7, 5], [9.46, 10.13]]) {
      const src = join(dir, `src-${secs}.mp4`), out = join(dir, `out-${secs}.mp4`);
      clipOf(src, secs);
      const before = await probeDuration(src);
      const c = await conformLength(src, out, target);
      const after = await probeDuration(out);
      console.log(`[conform] ${before.toFixed(3)} s -> ${after.toFixed(3)} s (asked ${target}; padded ${c.padded}, trimmed ${c.trimmed})`);
      assert.ok(Math.abs(before - target) > 0.3, 'the input really was off');
      assert.ok(Math.abs(after - target) <= CONFORM_TOLERANCE, `${after} vs ${target}`);
      assert.equal(c.ok, true);
      assert.equal(secs < target ? c.padded > 0 : c.trimmed > 0, true);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('two-pass loudnorm lands a quiet synthetic tone within ±1 LU of −14 (single pass is measured for comparison)', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('loud');
  try {
    // 20 s like the Lumo spot: a quiet tone with a slow swell, so loudness varies the way speech does
    const src = join(dir, 'tone.wav'), one = join(dir, 'one-pass.m4a'), two = join(dir, 'two-pass.m4a');
    ff(['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=20', '-af', "volume='0.05+0.04*sin(2*PI*t/5)':eval=frame", '-c:a', 'pcm_s16le', src]);
    const t = loudnessTarget('web');
    const raw = await measureFileLoudness(src);
    ff(['-i', src, '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000', '-c:a', 'aac', '-b:a', '160k', one]);
    const m = await measureLoudnorm({ inputs: ['-i', src], target: t });
    ff(['-i', src, '-af', `${loudnormSecondPass(t, m)},aresample=48000`, '-c:a', 'aac', '-b:a', '160k', two]);
    const single = await measureFileLoudness(one), double = await measureFileLoudness(two);
    console.log(`[loudness] source ${raw.integrated} LUFS; single-pass ${single.integrated} LUFS; two-pass ${double.integrated} LUFS, TP ${double.truePeak} dBTP`);
    assert.ok(judgeLoudness(double, 'web').ok, `two-pass gave ${double.integrated}`);
    assert.ok(double.truePeak <= -1 + 0.5, `true peak ${double.truePeak}`);
    // broadcast is an option, not the default
    const b = loudnessTarget('broadcast'); assert.equal(b.I, -24); assert.equal(b.TP, -2); assert.equal(loudnessTarget().I, -14);
    const bc = join(dir, 'broadcast.m4a');
    ff(['-i', src, '-af', `${loudnormSecondPass(b, await measureLoudnorm({ inputs: ['-i', src], target: b }))},aresample=48000`, '-c:a', 'aac', bc]);
    const bm = await measureFileLoudness(bc);
    console.log(`[loudness] broadcast two-pass ${bm.integrated} LKFS`);
    assert.ok(judgeLoudness(bm, 'broadcast').ok, `broadcast gave ${bm.integrated}`);
    assert.equal(judgeLoudness({ integrated: -17.2, truePeak: -1.4 }, 'web').ok, false, 'the Lumo master would now fail its check');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the flat soundtrack is conformed in samples: gaps widen first, then the end holds; a long one is cut with a fade', () => {
  const line = secs => ({ samples: new Float32Array(Math.round(secs * RATE)).fill(0.3) });
  const lines = [line(2), line(2.5), line(3)];
  const free = conformSoundtrack(lines, [], null);
  assert.equal(free.conform, null);
  const padded = conformSoundtrack(lines, [], 30);
  assert.equal(padded.mix.length, 30 * RATE);
  assert.ok(padded.conform.gap > 0.22 && padded.conform.gap <= 0.7, `gap ${padded.conform.gap}`);
  assert.ok(padded.conform.hold > 0 && !padded.conform.wordsCut);
  const tight = conformSoundtrack(lines, [], 7.6);
  assert.equal(tight.mix.length, Math.round(7.6 * RATE));
  assert.ok(tight.conform.gap < 0.22, 'gaps tightened before anything is cut');
  const cut = conformSoundtrack(lines, [], 6);
  assert.equal(cut.conform.wordsCut, true, 'a cut that eats words is reported');
  const s = conformSamples(new Float32Array(RATE * 2).fill(0.5), 1);
  assert.equal(s.length, RATE); assert.ok(Math.abs(s[RATE - 1]) < 0.01, 'the cut end fades out');
});

test('rule 12 is hard when the request named a length, and still waived on the last attempt when it did not', () => {
  assert.equal(askedSeconds({ seconds: 30, decided: { seconds: { value: 30, why: 'default length' } } }), null);
  assert.equal(askedSeconds({ seconds: 30, decided: { seconds: { value: 30, why: 'from your words' } } }), 30);
  assert.equal(askedSeconds({ seconds: 30, decided: { seconds: { value: 30, why: 'set explicitly' } } }), 30);
  assert.equal(askedSeconds({ seconds: 30, lengthAsked: false, decided: { seconds: { why: 'set explicitly' } } }), null);
  const shot = (say, where) => ({ say, where, show: ['rocket'], who: [{ who: 'nilo', feel: 'happy' }] });
  const short = { title: 'Lumo', shots: [shot('Lumo lights the rocket at dawn.', 'space'), shot('The rocket climbs past the moon.', 'space'), shot('Lumo waves from the window.', 'room'), shot('Now the stars are close.', 'night')] };
  const named = normalizeFlat(short, { seconds: 30, decided: { seconds: { why: 'from your words' } } }, { final: true });
  assert.equal(named.ok, false); assert.match(named.reason, /Rule 12/);
  const guide = normalizeFlat(short, { seconds: 30 }, { final: true });
  assert.ok(guide.fixes.some(f => /rule 12 not met/.test(f)), 'a default length is still only a guide');
});

test('voice breaker: opens after N failures in the window, fails fast, closes after the cooldown; dream reel waits while open', async () => {
  let t = 0; const now = () => t;
  const br = createBreaker({ threshold: 3, windowMs: 60_000, cooldownMs: 300_000, now, name: 'test' });
  assert.equal(shouldStartDreamReel(br), true);
  br.recordFailure('HTTP 500'); br.recordFailure('HTTP 500');
  assert.equal(br.isOpen(), false);
  t = 120_000; br.recordFailure('HTTP 500');                       // the first two fell out of the window
  assert.equal(br.isOpen(), false, 'old failures do not count');
  br.recordFailure('HTTP 500'); br.recordFailure('HTTP 500');
  assert.equal(br.isOpen(), true); assert.equal(shouldStartDreamReel(br), false);
  assert.equal(br.status().until, 120_000 + 300_000);
  t += 299_000; assert.equal(br.isOpen(), true);
  t += 1_000; assert.equal(br.isOpen(), false, 'closes (half-open) after the cooldown'); assert.equal(shouldStartDreamReel(br), true);
  br.recordFailure('x'); br.recordSuccess(); assert.equal(br.status().failures, 0);

  // retry with backoff against a fake voice: 500, 500, then a line
  const waits = [], sleep = async ms => { waits.push(ms); };
  const br2 = createBreaker({ threshold: 5, now, name: 'test2' });
  let calls = 0;
  const line = await withVoiceRetry(async () => { calls++; if (calls < 3) throw new Error('HTTP 500'); return 'wav'; }, { breaker: br2, sleep });
  assert.equal(line, 'wav'); assert.equal(calls, 3); assert.deepEqual(waits, [2000, 6000]); assert.equal(br2.status().failures, 0);

  // a dead voice: the breaker opens on the third failure and no fourth call is made; the next caller fails fast
  const br3 = createBreaker({ threshold: 3, now, name: 'test3' }); let dead = 0; waits.length = 0;
  await assert.rejects(() => withVoiceRetry(async () => { dead++; throw new Error('HTTP 500'); }, { breaker: br3, sleep }), /HTTP 500/);
  assert.equal(dead, 3); assert.deepEqual(waits, [2000, 6000]); assert.equal(br3.isOpen(), true);
  await assert.rejects(() => withVoiceRetry(async () => { dead++; return 'x'; }, { breaker: br3, sleep }), e => e.breakerOpen === true);
  assert.equal(dead, 3, 'no call while open');
  assert.equal(shouldStartDreamReel(br3), false);
  // a film already in the voice may probe once (no retries); the voice is back, so the breaker closes
  assert.equal(await withVoiceRetry(async () => 'back', { breaker: br3, sleep, probeWhenOpen: true }), 'back');
  assert.equal(br3.isOpen(), false); assert.equal(shouldStartDreamReel(br3), true);
});

test('a flat film asked for 7 s is 7 s on disk, at −14 LUFS, and says so in its checks', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('flat');
  try {
    const voice = (secs, hz) => { const n = Math.round(secs * RATE), out = new Float32Array(n + RATE); for (let i = 0; i < n; i++) out[RATE / 2 + i] = 0.05 * Math.sin(2 * Math.PI * hz * i / RATE) * (0.6 + 0.4 * Math.sin(i / 900)); return out; };
    const shots = normalizeFlat({ shots: [
      { say: 'A rocket leaves the earth at dawn.', setting: 'space', props: ['rocket', 'earth'], cast: [{ who: 'nilo', feel: 'surprised', at: 'left', act: 'hop' }], camera: 'rise' },
      { say: 'It costs a fortune in gold.', setting: 'room', props: ['coin'], cast: [{ who: 'baron', feel: 'smug', at: 'right', act: 'idle' }], camera: 'push' },
      { say: 'And nobody knows why it worked.', setting: 'night', props: ['question'], cast: [{ who: 'nilo', feel: 'curious', at: 'center', act: 'wave' }], camera: 'pan-left' },
    ] }, { seconds: 8 }, { final: true }).shots;
    const wavs = shots.map((_, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(voice(1.1 + i * 0.2, 180 + i * 40))); return p; });
    for (const target of [7, 4.2]) {
      const render = await renderFlatFilm({ shots, lineWavs: wavs, format: '1:1', outPath: join(dir, `film-${target}.mp4`), workDir: dir, fps: 12, targetSeconds: target });
      const verdict = await checkFilm({ shots, format: '1:1', render });
      console.log(`[flat] asked ${target} s: natural ${render.conform.natural} s, on disk ${render.seconds} s; first pass ${render.loudness.firstPass.integrated} LUFS -> ${render.loudness.measured.integrated} LUFS`);
      assert.ok(Math.abs(render.seconds - target) <= 0.05, `${render.seconds}`);
      assert.ok(Math.abs(render.loudness.measured.integrated + 14) <= 1, `${render.loudness.measured.integrated}`);
      for (const name of ['length is what was asked', 'loudness is on target']) assert.ok(verdict.checks.find(c => c.name === name)?.ok, name);
      if (target === 7) assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter(c => !c.ok)));
      else assert.equal(verdict.checks.find(c => c.name === 'no words cut to fit the length').ok, !render.conform.wordsCut);
    }
    const off = await checkFilm({ shots, format: '1:1', render: { file: join(dir, 'film-7.mp4'), seconds: 7, plannedSeconds: 7, targetSeconds: 7, conform: null,
      loudness: { target: { I: -14, TP: -1, LRA: 11 }, firstPass: { integrated: -30 }, measured: { integrated: -17.2, truePeak: -1.4 } }, timeline: { spans: [], captions: [] }, signatures: [], audio: { longestSilence: 0 } } });
    assert.equal(off.checks.find(c => c.name === 'loudness is on target').ok, false, 'a −17.2 LUFS master fails');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});