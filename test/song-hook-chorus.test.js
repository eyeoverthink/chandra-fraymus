// R8 audit 2026-12-08, Vanta gap 2: the 15 s hook of "Night Bus Home" sat on the outro tag over the fade (132.5–147.5 s)
// and the 30 s window began mid-line, though the choruses start at 41, 81 and 114 s. With the song's own transcript (what
// Whisper heard sung, the music job's check.heard.transcript) the hook is put on the chorus: the 15 s window starts
// within 0.5 s of a chorus line and holds whole lines, the 30 s window nests it on a line boundary, the last 10 % (the
// outro fade) is kept out; without a transcript (or without a chorus) the energy/repetition picker decides as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findChorus, findPreChorus, chorusHookWindow, nestedHookWindow, hookFrames, songHookBed, linesIn, OUTRO_SHARE } from '../server/media/song-hook.js';
import { writeWav } from '../server/media/flat/audio.js';

const HEARD = JSON.parse(readFileSync(new URL('./fixtures/song-hook/night-bus-home.heard.json', import.meta.url), 'utf8'));   // the R8 single, as Whisper heard it
const D = 148.15;                                                                                                            // its master's length
const CHORUS_FIRST = [41, 81, 114];
const near = (t, list, tol = 0.5) => list.some(x => Math.abs(t - x) <= tol);
/** Every chorus line's start (R9: the 15 s hook may start on any chorus line, so that it can END on the chorus's last line). */
const chorusLineStarts = segs => findChorus(segs).instances.flatMap(i => i.lines.map(l => l.start));
const PAPER = JSON.parse(readFileSync(new URL('./fixtures/song-hook/paper-satellites.heard.json', import.meta.url), 'utf8'));   // the R9 single
const PAPER_D = 144.55;

/** A synthetic transcript with a known layout: intro, verse, chorus ×3 at known times, an outro tag. */
function synthetic({ chorusAt = [30, 70, 110], line = 4, tag = true } = {}) {
  const chorus = ['light me up tonight', 'every street is gold', 'light me up tonight', 'never letting go'];
  const segs = [];
  let v = 0;
  const verse = a => ['walking down the avenue', 'counting all the cars', 'nothing feels the same now', 'under city stars'].map((x, i) => ({ start: a + i * line, end: a + (i + 1) * line, text: `${x} ${v}` }));
  segs.push(...verse(chorusAt[0] - 4 * line - 2)); v++;
  for (const [n, a] of chorusAt.entries()) {
    segs.push(...chorus.map((x, i) => ({ start: a + i * line, end: a + (i + 1) * line, text: x })));
    if (n < chorusAt.length - 1) { segs.push(...verse(a + 4 * line + 2)); v++; }
  }
  if (tag) segs.push({ start: 140, end: 142, text: 'light me up' }, { start: 144, end: 146, text: 'light me up' });
  return segs.sort((a, b) => a.start - b.start);
}

test('the chorus of the R8 single: the 4-line run sung three times, at 41, 81 and 114 s; the outro tag is not it', () => {
  const c = findChorus(HEARD);
  assert.equal(c.lines, 4);
  assert.equal(c.count, 3);
  assert.deepEqual(c.instances.map(i => i.start), CHORUS_FIRST);
  assert.match(c.instances[0].lines[0].text, /Night bus home, carry me slow/);
});

test('the 15 s hook of the R8 single starts on a chorus line, ends on the chorus\'s last line (R9), holds whole lines, stays out of the outro', () => {
  const w = chorusHookWindow(HEARD, 15, { duration: D });
  assert.equal(w.by, 'chorus');
  assert.ok(near(w.start, chorusLineStarts(HEARD)), `starts at ${w.start}`);
  // R9: the chorus (17 s) does not fit in 15 s, so the hook holds it to its END ("I was lost but now I know the road")
  assert.equal(w.endsOnChorus, true);
  assert.ok(w.wholeLines.some(l => /I was lost but now I know the road/i.test(l.text)), 'it holds the chorus\'s last line whole');
  assert.ok(w.end <= D * (1 - OUTRO_SHARE) + 1e-9, `ends at ${w.end}, before the outro fade at ${(D * 0.9).toFixed(2)}`);
  assert.ok(w.wholeLines.length >= 3 && w.wholeLines.every(l => l.start >= w.start - 0.5 && l.end <= w.end + 0.5));
  assert.ok(w.wholeLines.some(l => /night bus home/i.test(l.text)), 'it holds the hook line ("Night bus home…") whole');
  // the one line it cuts at its end is faded out from where the last whole line ends
  if (w.cutLine) assert.ok(w.fadeOutFrom > 0 && w.fadeOutFrom <= 15 && Math.abs(w.start + w.fadeOutFrom - Math.max(...w.wholeLines.map(l => l.end))) < 1e-6);
  // the R8 picker's window (132.5–147.5 s) is what this replaces
  assert.ok(w.start < 132);
});

test('the 30 s window of the R8 single nests the 15 s hook and starts on a line boundary; no line is cut at its start', () => {
  const w15 = chorusHookWindow(HEARD, 15, { duration: D }), w = chorusHookWindow(HEARD, 30, { duration: D });
  assert.equal(w.core.start, w15.start); assert.equal(w.core.end, w15.end);
  assert.ok(w.start <= w.core.start && w.end >= w.core.end, 'nested');
  assert.ok(near(w.start, HEARD.map(s => s.start)), `starts within 0.5 s of a heard line (${w.start})`);
  assert.ok(w.end <= D * 0.9 + 1e-9);
  const L = linesIn(HEARD, w.start, w.end);
  assert.ok(!L.cut.some(l => l.start < w.start - 0.5), 'nothing cut at the start');
  // the whole chorus the hook is in is inside the 30 s window, and it starts on the pre-chorus (R9)
  const inst = findChorus(HEARD).instances.find(i => w15.start >= i.start - 0.5 && w15.start <= i.end);
  assert.equal(w.startsOnPreChorus, true); assert.ok(near(w.start, [34]), `on the pre-chorus "Count the corners" (${w.start})`);
  assert.ok(w.start <= inst.start && w.end >= inst.end - 0.5, `the whole chorus ${inst.start}–${inst.end} is in ${w.start}–${w.end}`);
});

test('a synthetic song with choruses at known times: the hook starts on one, never in the last 10 %', () => {
  for (const chorusAt of [[30, 70, 110], [20, 60, 100], [41, 81, 114]]) {
    const segs = synthetic({ chorusAt }), dur = 150;
    const w = chorusHookWindow(segs, 15, { duration: dur });
    assert.ok(near(w.start, chorusLineStarts(segs)), `${chorusAt}: starts at ${w.start}`);
    assert.equal(w.endsOnChorus, true, `${chorusAt}: ends on the chorus's last line`);
    assert.ok(w.end <= dur * 0.9);
    const w30 = chorusHookWindow(segs, 30, { duration: dur });
    assert.ok(w30.start <= w.start && w30.end >= w.end && w30.end <= dur * 0.9 + 1e-9);
  }
});

test('the louder chorus wins when the frames say so; with no chorus or no transcript the energy picker decides', () => {
  const segs = synthetic({ chorusAt: [30, 70, 110] }), rate = 8000, dur = 150;
  // a signal loudest from 70 to 86 s (the second chorus)
  const x = new Float32Array(dur * rate); for (let i = 0; i < x.length; i++) { const t = i / rate; x[i] = (t >= 70 && t < 86 ? 0.6 : 0.1) * Math.sin(2 * Math.PI * 220 * t); }
  const frames = hookFrames(x, rate);
  const w = nestedHookWindow(frames, 15, { duration: dur, segments: segs });
  assert.equal(w.by, 'chorus'); assert.ok(w.start >= 69.5 && w.start <= 86, `the loud chorus: ${w.start}`);
  // no transcript → the energy picker, as before
  assert.equal(nestedHookWindow(frames, 15, { duration: dur }).by, undefined, 'the energy picker (no by: chorus)');
  // a transcript without a repeated run of lines → the energy picker
  const noChorus = Array.from({ length: 20 }, (_, i) => ({ start: 10 + i * 5, end: 14 + i * 5, text: `line number ${i} says something new ${i * 7}` }));
  assert.equal(findChorus(noChorus), null);
  assert.equal(nestedHookWindow(frames, 15, { duration: dur, segments: noChorus }).by, undefined, 'the energy picker (no by: chorus)');
  // a tag repeated alone ("light me up" ×2) is not a chorus
  assert.equal(findChorus([{ start: 1, end: 3, text: 'light me up' }, { start: 4, end: 6, text: 'light me up' }, { start: 7, end: 9, text: 'light me up' }, { start: 10, end: 12, text: 'light me up' }]), null);
});

test('songHookBed takes the transcript: the bed is cut on the chorus, the cut line faded, length and loudness as before', { skip: spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-chorus-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rate = 22050, dur = 150, x = new Float32Array(dur * rate);
  for (let i = 0; i < x.length; i++) { const tt = i / rate; x[i] = (tt > 130 ? 0.5 : 0.2) * Math.sin(2 * Math.PI * (tt > 130 ? 330 : 220) * tt); }   // loudest in the outro: the old picker's trap
  const song = join(dir, 'song.wav'); writeFileSync(song, writeWav(x, rate));
  const segs = synthetic({ chorusAt: [30, 70, 110] });
  const r = await songHookBed({ song, seconds: 15, outFile: join(dir, 'bed.wav'), workDir: dir, segments: segs });
  assert.equal(r.window.by, 'chorus');
  assert.ok(near(r.start, chorusLineStarts(segs)), `on a chorus, not the loud outro (${r.start})`);
  assert.ok(r.end <= dur * 0.9);
  assert.ok(Math.abs(r.measured.integrated - -14) <= 1, `${r.measured.integrated} LUFS`);
  const old = await songHookBed({ song, seconds: 15, outFile: join(dir, 'bed-old.wav'), workDir: dir });
  assert.equal(old.window.by, undefined, 'the energy picker (no by: chorus)');
  assert.ok(old.start > 120, `without the transcript the loud outro wins (${old.start}): the R8 failure, reproduced`);
});

// ── R9 (media audit 2026-12-08, Vanta gap 3): "Paper Satellites" — the 15 s hook cut the chorus's 4th line; the 30 s
// window skipped the pre-chorus (18.5 s) and ended mid-verse ────────────────────────────────────────────────────

test('R9: the 15 s hook of "Paper Satellites" holds the chorus to its end (≥ 46.2 s − the fade); the 30 s window starts on the pre-chorus (18.5 ± 0.5 s)', () => {
  const ch = findChorus(PAPER); assert.deepEqual(ch.instances.map(i => i.start), [27.8, 73.8, 110.6]);
  const pre = findPreChorus(ch); assert.ok(pre, 'a pre-chorus'); assert.deepEqual(pre.instances.map(i => i.start), [18.5, 64.6]); assert.equal(pre.lines, 2);
  const w15 = chorusHookWindow(PAPER, 15, { duration: PAPER_D });
  assert.ok(w15.end >= 46.2 - 1.2, `the whole chorus: ends at ${w15.end}`); assert.equal(w15.endsOnChorus, true);
  assert.ok(w15.wholeLines.some(l => /find me in the static/i.test(l.text)), 'the 4th chorus line is whole');
  assert.ok(!w15.wholeLines.some(l => /mother called me/i.test(l.text)), 'no verse line after it is kept whole');
  assert.ok(near(w15.start, chorusLineStarts(PAPER)));
  const w30 = chorusHookWindow(PAPER, 30, { duration: PAPER_D });
  assert.ok(Math.abs(w30.start - 18.5) <= 0.5, `starts on the pre-chorus (${w30.start})`); assert.equal(w30.startsOnPreChorus, true);
  assert.ok(w30.start <= w15.start && w30.end >= w15.end, 'nested');
  assert.ok(w30.wholeLines.some(l => /higher than the wires/i.test(l.text)) && w30.wholeLines.some(l => /find me in the static/i.test(l.text)), 'pre-chorus and the whole chorus');
  // no pre-chorus in a song without one: the 30 s window behaves as before
  assert.equal(findPreChorus(findChorus(synthetic())), null);
});
