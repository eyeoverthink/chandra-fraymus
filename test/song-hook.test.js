// Trend pack on the client's song (R6 media audit 2026-12-08, client 6 Vanta gap 2): the hook window is picked by
// energy plus repetition (deterministic), cut to 15/30 s with fades and mastered to −14 LUFS ±1 under −1 dBTP, laid
// under the narration instead of the synth bed, and the pack ends on a release card (cover art, title, "out now" or
// the date) inside the 9:16 safe zone. Fixture songs are synthesised here; CPU only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { hookFrames, pickHookWindow, songHookBed, squareCover, decodeMono } from '../server/media/song-hook.js';
import { makeTrendPack } from '../server/viral/make-pack.js';
import { writeWavStereo } from '../server/media/sound-pass.js';
import { writeWav } from '../server/media/flat/audio.js';
import { parseEbur128 } from '../server/media/loudness.js';
import { speechLike } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const ebur = file => parseEbur128(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr);
const probeSecs = file => Number(JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file], { encoding: 'utf8' }).stdout).format.duration);

function rng(seed) { let a = seed >>> 0 || 1; return () => { a ^= a << 13; a >>>= 0; a ^= a >> 17; a ^= a << 5; a >>>= 0; return a / 4294967296; }; }
/**
 * A fixture song: intro 8 s (soft pad), verse 16 s, chorus 16 s (louder, brighter: saw lead + hats), verse 16 s,
 * chorus 16 s, outro 8 s, at 120 BPM. The two choruses are the same material; the verses differ a little (another
 * seed), so the chorus is both the loudest and the most repeated part. Mono samples at `rate`.
 */
const LAYOUT = [['intro', 8], ['verse', 16], ['chorus', 16], ['verse', 16], ['chorus', 16], ['outro', 8]];
function fixtureSong(rate = 22050) {
  const total = LAYOUT.reduce((s, [, d]) => s + d, 0), x = new Float32Array(Math.round(total * rate));
  let t0 = 0, verseN = 0;
  for (const [part, dur] of LAYOUT) {
    const a = Math.round(t0 * rate), n = Math.round(dur * rate), R = rng(part === 'verse' ? 11 + verseN++ : part === 'chorus' ? 99 : 5);
    const roots = part === 'chorus' ? [220, 196, 247, 262] : [165, 147, 175, 131];
    for (let i = 0; i < n; i++) {
      const t = i / rate, beat = t * 2, bar = Math.floor(beat / 4) % 4, f = roots[bar], ph = beat % 1;
      let v = 0;
      if (part === 'intro' || part === 'outro') v = 0.08 * Math.sin(2 * Math.PI * f * t) * (part === 'outro' ? 1 - i / n : i / n);
      else {
        v += 0.35 * Math.sin(2 * Math.PI * (50 + 60 * Math.exp(-ph * 30)) * ph / 2) * Math.exp(-ph * 8);            // kick
        v += 0.12 * Math.sin(2 * Math.PI * f / 2 * t);                                                             // bass
        if (part === 'chorus') {
          v += 0.16 * (2 * ((f * 2 * t) % 1) - 1);                                                                  // saw lead
          if ((beat * 2) % 1 < 0.08) v += 0.12 * (R() * 2 - 1);                                                       // hats
        } else v += 0.09 * Math.sin(2 * Math.PI * f * t + Math.sin(2 * Math.PI * 3 * t)) + 0.02 * (R() * 2 - 1);
      }
      x[a + i] = v;
    }
    t0 += dur;
  }
  return x;
}

test('the hook window: the chorus (loudest and repeated) is picked, deterministically, for 15 and 30 s', () => {
  const x = fixtureSong(), dur = x.length / 22050, frames = hookFrames(x);
  const choruses = [[24, 40], [56, 72]];
  for (const seconds of [15, 30]) {
    const a = pickHookWindow(frames, seconds, { duration: dur }), b = pickHookWindow(hookFrames(fixtureSong()), seconds, { duration: dur });
    assert.deepEqual(a, b, 'the same song gives the same window');
    assert.ok(a.end <= dur && a.start >= 0 && Math.abs(a.end - a.start - seconds) < 1e-9);
    if (seconds === 15) assert.ok(choruses.some(([s, e]) => a.start >= s - 1e-9 && a.end <= e + 1e-9), `the 15 s window ${a.start}–${a.end} sits inside a chorus`);
    else assert.ok(choruses.some(([s, e]) => Math.min(a.end, e) - Math.max(a.start, s) >= 14), `the 30 s window ${a.start}–${a.end} holds most of a chorus`);
    assert.ok(a.repetition > 0.5, `repetition bonus ${a.repetition}`);
    // its best match is the same material one verse-and-chorus (32 s) away: the repeat that earned the bonus
    assert.ok(a.matchAt != null && Math.abs(Math.abs(a.start - a.matchAt) - 32) <= 1, `its best match (${a.matchAt}) is the repeat 32 s from ${a.start}`);
  }
  // a song shorter than the window gives the whole song and says so
  assert.equal(pickHookWindow(hookFrames(x.subarray(0, 22050 * 10)), 15, { duration: 10 }).short, true);
});

test('squareCover: a square PNG', () => {
  const b = squareCover({ title: 'Two Wheels', artist: 'Vanta Records' });
  assert.equal(b.toString('ascii', 1, 4), 'PNG'); assert.equal(b.readUInt32BE(16), 1000); assert.equal(b.readUInt32BE(20), 1000);
});

/** The fixture song as a 48 kHz stereo WAV file. */
function writeFixture(dir) {
  const m = fixtureSong(48000), L = new Float32Array(m), R = new Float32Array(m);
  const f = join(dir, 'fixture-song.wav'); writeFileSync(f, writeWavStereo({ L, R })); return f;
}

test('songHookBed: the chorus cut to 15 s with fades, −14 LUFS ±1, true peak ≤ −1 dBTP, exactly 15 s, the same window every time', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 5 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-bed-'));
  try {
    const song = writeFixture(dir);
    const a = await songHookBed({ song, seconds: 15, outFile: join(dir, 'a.wav'), workDir: dir });
    const b = await songHookBed({ song, seconds: 15, outFile: join(dir, 'b.wav'), workDir: dir });
    assert.equal(a.start, b.start); assert.ok([[24, 40], [56, 72]].some(([s, e]) => a.start >= s && a.end <= e), `${a.start}–${a.end}`);
    for (const f of [a.file, b.file]) {
      assert.ok(Math.abs(probeSecs(f) - 15) <= 0.02, `${basename(f)} is ${probeSecs(f)} s`);
      const m = ebur(f); assert.ok(Math.abs(m.integrated + 14) <= 1, `${m.integrated} LUFS`); assert.ok(m.truePeak <= -1, `${m.truePeak} dBTP`);
    }
    assert.equal(a.judged.ok, true, a.judged.detail);
    // the fades: the first and last 50 ms are much quieter than the middle
    const x = await decodeMono(a.file), r = 22050, rms = (s, e) => { let q = 0; for (let i = s; i < e; i++) q += x[i] * x[i]; return Math.sqrt(q / (e - s)); };
    const w = Math.round(r * 0.05), mid = rms(7 * r, 8 * r), head = rms(0, w), tail = rms(x.length - w, x.length);
    assert.ok(head < mid * 0.5 && tail < mid * 0.2, `faded in and out: first 50 ms ${head.toFixed(4)}, last 50 ms ${tail.toFixed(4)}, middle ${mid.toFixed(4)}`);
    // an instrumental is cut on the same window (the stems are aligned to the master)
    const c = await songHookBed({ song, instrumental: song, seconds: 15, outFile: join(dir, 'c.wav'), workDir: dir });
    assert.equal(c.start, a.start); assert.equal(c.fromInstrumental, false, 'the same file is not called an instrumental');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── the pack ─────────────────────────────────────────────────────────────────────────────────────────────────────
const TOPIC = { key: 'two-wheels-single', label: 'Vanta Records drops synth-pop single Two Wheels', score: 80, signals: [{ source: 'stub', url: 'https://example.invalid/a', title: 'Two Wheels single out Friday' }] };
const HOOKS = ['Nobody tells you how scary the first ride is', 'This synth-pop single is about falling off a bike', 'Vanta just dropped a song for every late learner'];
const pool = async (messages, o = {}) => {
  if (o.label === 'viral-hooks') return JSON.stringify({ hooks: HOOKS });
  if (o.label === 'viral-script') return JSON.stringify({ lines: [{ say: 'Two Wheels is the new single from Vanta Records', where: 'city' }, { say: 'Bright synths and a chorus built for the open road', where: 'sunset' }, { say: 'It lands this Friday on every streaming service', where: 'room' }], caption: 'Two Wheels by Vanta Records is out Friday.', hashtags: ['synthpop', 'newmusic'] });
  return JSON.stringify({ score: 0.7 });
};
const speak = dir => async (text, wav) => { writeFileSync(wav, writeWav(speechLike(Math.max(1.4, text.split(/\s+/).length / 2.9), { seed: text.length }))); return wav; };

test('makeTrendPack with a song: the hook bed and a release card go to makeCommercial (the synth bed is not used)', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 5 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-song-'));
  try {
    const song = writeFixture(dir), seen = [];
    const fake = async args => { seen.push(args); return { ok: true, problems: [], music: { kind: 'song' }, shapes: { '9:16': { file: `${args.base}-9x16.mp4`, seconds: 15, measured: {}, checks: [], endCard: { ok: true, boxes: { logo: { x: 300, y: 500, w: 400, h: 400 } }, problems: [] } } } }; };
    const r = await makeTrendPack(TOPIC, { voice: 'warm', platforms: ['tiktok'], outDir: dir, pool, makeCommercial: fake, speak: speak(dir), song: { file: song, title: 'Two Wheels', artist: 'Vanta Records', date: 'Friday', bpm: 120, vocals: true } });
    const a = seen[0];
    assert.ok(a.music && existsSync(a.music) && basename(a.music).includes('-song-15s'), 'the hook bed is the music');
    assert.equal(a.song.excerpt, true); assert.equal(a.song.vocals, true); assert.equal(a.song.bpm, 120);
    assert.equal(a.lraMax, 8, 'R9: the pack asks for its loudness range to be capped at 8 LU');
    assert.equal(a.brand.tagline, 'Two Wheels - out Friday'); assert.ok(existsSync(a.brand.logo), 'a cover is on disk (generated)');
    const last = a.shots.at(-1); assert.equal(last.endCard, true); assert.equal(last.logo, true); assert.deepEqual(last.props, []);
    assert.equal(r.music.kind, 'song'); assert.ok(r.music.judged.ok);
    assert.equal(r.releaseCard.ok, true); assert.equal(r.releaseCard.generatedCover, true);
    // without a song the call is unchanged: no music, no brand, no release card
    const plain = []; await makeTrendPack(TOPIC, { voice: 'warm', platforms: ['tiktok'], outDir: dir, pool, makeCommercial: async x => { plain.push(x); return fake(x); }, speak: speak(dir) });
    assert.equal(plain[0].music, undefined); assert.equal(plain[0].brand, undefined); assert.ok(!plain[0].shots.some(s => s.endCard));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slow: a real 15 s trend pack on the song — every check passes, the bed is the song\'s chorus, the release card sits in the safe zone', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 15 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pack-song-real-'));
  try {
    const song = writeFixture(dir);
    const r = await makeTrendPack(TOPIC, { voice: 'warm', platforms: ['tiktok'], outDir: dir, pool, speak: speak(dir), fps: 10, song: { file: song, title: 'Two Wheels', artist: 'Vanta Records', bpm: 120, vocals: false } });
    assert.equal(r.video.ok, true, r.video.problems.join('; '));
    for (const c of r.video.checks) assert.ok(c.ok || !c.hard, `${c.name}: ${c.detail}`);
    const byName = Object.fromEntries(r.video.checks.map(c => [c.name, c]));
    for (const n of ['length is what was asked', 'loudness is on target', 'text clears the safe zone', 'a new beat every 3–5 s', 'end card: logo, product and text do not overlap']) assert.equal(byName[n]?.ok, true, `${n}: ${byName[n]?.detail}`);
    assert.equal(r.music.kind, 'song'); assert.equal(r.music.bed.kind, 'song');
    assert.ok([[24, 40], [56, 72]].some(([s, e]) => r.music.window.start >= s && r.music.window.end <= e), `window ${JSON.stringify(r.music.window)}`);
    const m = ebur(r.video.path); assert.ok(Math.abs(m.integrated + 14) <= 1, `${m.integrated} LUFS`); assert.ok(m.truePeak <= -1, `${m.truePeak} dBTP`);
    // R9 (Vanta gap 3: a 30 s pack measured 18.7 LU): the loudness range is capped at 8 LU, measured on the video
    assert.equal(byName['loudness range']?.ok, true, byName['loudness range']?.detail); assert.ok(m.lra <= 8, `LRA ${m.lra}`);
    assert.ok(Math.abs(probeSecs(r.video.path) - 15) <= 0.05);
    // the release card: present, checked, the cover art box inside the safe zone, the tagline says "out now"
    assert.equal(r.releaseCard.ok, true, r.releaseCard.problems.join('; '));
    assert.equal(r.releaseCard.tagline, 'Two Wheels - out now');
    const cov = r.releaseCard.boxes.logo; assert.ok(cov.x >= 65 && cov.y >= 240 && cov.x + cov.w <= 910 && cov.y + cov.h <= 1500, JSON.stringify(cov));
    assert.ok(existsSync(join(dir, r.releaseCard.frame)), 'the release card frame is written');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
