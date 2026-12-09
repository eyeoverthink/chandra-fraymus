// Lyric video, first version (audit 2026-12-07, client 6): a few seconds rendered at 1920×1080 and 1080×1920 over a
// synthetic song, the ASS holding every lyric line inside the safe area; and Make no longer refuses a lyric video
// when a song is given. Synthetic audio only (CPU), no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { renderLyricVideo, lineTimings, buildAss, lyricSections, assText, SIZES, heardWords, syncCheck, sameWord, lineMatch, enforceMinWords, MIN_WORD_SECONDS, DISPLAY_LEAD, vocalActivity, vocalSync, VOCAL_SYNC_MIN } from '../server/media/lyric-video.js';
import { phrasesOf, vocalWordTimes, whisperConfig } from '../server/media/word-times.js';
import { writeWav } from '../server/media/flat/audio.js';
import { createCanvas } from '@napi-rs/canvas';
import { betterToolFor, createFromRequest, getCreation } from '../server/media/make.js';
import { MUSIC_DIR } from '../server/media/music.js';
import { VIDEO_DIR } from '../server/media/video-engine.js';
import { db } from '../server/db.js';
import { existsSync } from 'node:fs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const scratch = name => { assert.notEqual(DATA_DIR, REAL_DATA_DIR); const d = join(DATA_DIR, `lyric-${name}-${Date.now()}`); mkdirSync(d, { recursive: true }); return d; };
const LYRICS = `[Verse]
Two wheels on a gravel road
Wobbled, fell, but kept on going
[Chorus]
Every scrape {a} lesson in motion
Ride on, ride on into the light`;

test('line timing: even over the sound without segments, anchored on Whisper segments when given', () => {
  const even = lineTimings(LYRICS, { start: 2, end: 30 });
  assert.equal(even.timing, 'even'); assert.equal(even.lines.length, 4);
  assert.ok(even.lines[0].at >= 2 && even.lines[3].until <= 30);
  for (let i = 1; i < 4; i++) assert.ok(even.lines[i].at >= even.lines[i - 1].at, 'in order');
  assert.equal(even.lines[0].section, 'Verse'); assert.equal(even.lines[2].section, 'Chorus');
  assert.equal(even.sync.ok, null, 'without a transcript the sync is reported as not checked, not as passed');
  const segs = [{ start: 4, end: 8, text: 'two wheels on a gravel road' }, { start: 15, end: 19, text: 'every scrape a lesson in motion' }];
  const heard = lineTimings(LYRICS, { start: 2, end: 30, segments: segs });
  assert.equal(heard.timing, 'heard'); assert.equal(heard.anchored, 2);
  assert.equal(heard.lines.length, 2, 'the two lines nobody sang are not on screen');
  assert.ok(Math.abs(heard.lines[0].at - 4) < 0.01 && Math.abs(heard.lines[1].at - 15) < 0.01);
  assert.deepEqual(heard.unsung.map(u => u.text), ['Wobbled, fell, but kept on going', 'Ride on, ride on into the light']);
  for (const l of heard.lines) assert.equal(l.words.length, l.text.split(/\s+/).length);
  assert.equal(heard.sync.ok, true, heard.sync.detail);
});

// R3 audit (2026-12-07): the song opened with its chorus and never sang its first verse, yet the verse sat on screen for
// 35 s and only 12 of 24 lines were anchored. Synthetic Whisper segments of that shape: chorus first, a verse, the
// chorus again, the bridge never sung, words a little off ("in the sky" for "and the sky", "I found" for "I've found").
const SONG = `[Verse]
I wobbled, I fell,
But I kept on going,
[Chorus]
Now I'm flying, I'm free,
Two wheels and the sky,
[Verse]
My hands on the handle,
Is the music I've found.
[Chorus]
Now I'm flying, I'm free,
Two wheels and the sky,
[Bridge]
No more fear, no more doubt,
I'm finding my sound.`;
const SUNG = [
  { start: 0, end: 14, text: "Now I'm flying, I'm free Two wheels in the sky" },          // Whisper stretched over the intro
  { start: 16, end: 22, text: 'My hands on the handle Is the music I found' },
  { start: 24, end: 30, text: "Now I'm flying, I'm free Two wheels in the sky" },
  { start: 31, end: 33, text: 'Thank you for watching' },                                   // a hallucinated outro
];

test('lyric alignment: lines are timed to the words heard; unsung lines are not shown (or grey under the flag); the sync is checked', () => {
  const t = lineTimings(SONG, { start: 0, end: 34, segments: SUNG });
  assert.equal(t.timing, 'heard');
  assert.deepEqual(t.lines.map(l => l.text), ["Now I'm flying, I'm free,", 'Two wheels and the sky,', 'My hands on the handle,', "Is the music I've found.", "Now I'm flying, I'm free,", 'Two wheels and the sky,']);
  assert.equal(t.anchored, 6); assert.equal(t.unsung.length, 4);
  assert.deepEqual(t.unsung.map(u => u.section), ['Verse', 'Verse', 'Bridge', 'Bridge'], 'the written first verse and the bridge were never sung');
  assert.ok(t.lines[0].at > 5, `the first line starts where it was sung, not at the segment's stretched start (${t.lines[0].at.toFixed(2)})`);
  assert.ok(t.lines[0].until <= 14.01 && t.lines[2].at >= 16 - 0.01 && t.lines[4].at >= 24 - 0.01);
  for (let i = 1; i < t.lines.length; i++) assert.ok(t.lines[i].at >= t.lines[i - 1].until - 1e-6, 'no two lines on screen at once');
  assert.ok(t.sync.ok && t.sync.score >= 0.8, t.sync.detail);
  assert.ok(!t.lines.some(l => /wobbled|fear/i.test(l.text)), 'no unsung line on screen');
  // the flag: unsung lines shown grey where their written place left room (the verse before the first chorus)
  const g = lineTimings(SONG, { start: 0, end: 34, segments: SUNG, unsung: 'grey' });
  const grey = g.lines.filter(l => l.sung === false);
  assert.ok(grey.length >= 1 && grey.every(l => !g.lines.some(o => o.sung && o.at < l.until && o.until > l.at)), 'grey lines sit in gaps');
  const ass = buildAss(g, { ...SIZES['16:9'] });
  assert.match(ass, /^Dialogue: 0,.*,Unsung,/m);
  // a sung order the written order cannot take (the chorus heard first, then the first verse) still places the verse
  const reord = lineTimings('[Verse]\nI wobbled I fell\nBut I kept on going\n[Chorus]\nNow I am flying free', { start: 0, end: 20, segments: [{ start: 1, end: 4, text: 'now I am flying free' }, { start: 5, end: 9, text: 'I wobbled I fell but I kept on going' }] });
  assert.equal(reord.anchored, 3, JSON.stringify(reord.lines.map(l => l.text)));
  assert.ok(reord.lines[0].text.startsWith('Now'), 'shown in the order it was heard');
});

test('lyric sync check: text on screen that was not being sung fails it', () => {
  const heard = heardWords([{ start: 0, end: 4, text: 'the wind in my hair' }, { start: 10, end: 14, text: 'two wheels and the sky' }]);
  const right = syncCheck([{ text: 'The wind in my hair', at: 0, until: 4 }, { text: 'Two wheels and the sky', at: 10, until: 14 }], heard);
  assert.equal(right.ok, true, right.detail);
  const wrong = syncCheck([{ text: 'The wind in my hair', at: 10, until: 14 }, { text: 'Two wheels and the sky', at: 0, until: 4 }], heard);
  assert.equal(wrong.ok, false, wrong.detail);
  assert.ok(sameWord('ive', 'i') && sameWord('wheels', 'wheel') && !sameWord('and', 'in'));
  assert.ok(lineMatch(['two', 'wheels', 'and', 'the', 'sky'], ['two', 'wheels', 'in', 'the', 'sky']).f1 >= 0.8);
});

test('ASS: every line, karaoke sweeps, no caller braces, margins inside the title-safe area', () => {
  const timed = lineTimings(LYRICS, { start: 1, end: 20 });
  for (const [key, S] of Object.entries(SIZES)) {
    const ass = buildAss(timed, { ...S, title: 'Two Wheels' });
    assert.match(ass, new RegExp(`PlayResX: ${S.w}`));
    for (const l of lyricSections(LYRICS)) assert.ok(ass.includes(assText(l.text).split(' ').slice(-1)[0]), `${key}: ${l.text}`);
    assert.equal((ass.match(/^Dialogue: 0,.*,Lyric,/gm) || []).length, 4);
    assert.match(ass, /\\kf\d+/);
    assert.ok(!ass.includes('{a}'), 'braces from the lyrics are stripped');
    const style = ass.split('\n').find(l => l.startsWith('Style: Lyric')).split(',');
    const [mL, mR, mV] = style.slice(-4, -1).map(Number);
    assert.ok(mL >= S.w * 0.1 && mR >= S.w * 0.1 && mV >= S.h * 0.1, `${key} margins ${mL}/${mR}/${mV}`);
  }
});

test('lyric video renders a few seconds at 1920×1080 and 1080×1920 with the lyrics burned in', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('render');
  try {
    const song = join(dir, 'song.wav');
    // 12 s: 1 s of quiet, then a chord with a beat
    const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1', '-f', 'lavfi', '-i', 'sine=f=220:r=48000:d=11', '-f', 'lavfi', '-i', 'sine=f=330:r=48000:d=11',
      '-filter_complex', '[1:a][2:a]amix=inputs=2,volume=0.6,aformat=channel_layouts=stereo[m];[0:a][m]concat=n=2:v=0:a=1[a]', '-map', '[a]', song], { windowsHide: true });
    assert.equal(r.status, 0, String(r.stderr));
    const t0 = Date.now();
    const v = await renderLyricVideo({ audio: song, lyrics: LYRICS, outDir: dir, base: 'two-wheels', seconds: 4, title: 'Two Wheels' });
    console.log(`[lyric] ${JSON.stringify(v.files)} timing ${v.timing}, sound ${JSON.stringify(v.sound)}, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    for (const [key, S] of Object.entries(SIZES)) {
      const f = v.files[key];
      const p = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', join(dir, f.file)], { windowsHide: true }).stdout);
      const vs = p.streams.find(s => s.codec_type === 'video');
      assert.equal(vs.width, S.w); assert.equal(vs.height, S.h);
      assert.ok(p.streams.some(s => s.codec_type === 'audio'), 'has the song');
      assert.ok(Math.abs(f.seconds - 4) < 0.1, `${key} ${f.seconds} s`);
      const ass = readFileSync(join(dir, f.ass), 'utf8');
      for (const l of lyricSections(LYRICS)) for (const w of assText(l.text).split(' ')) assert.ok(ass.includes(w), `${key} ASS has "${w}"`);
    }
    assert.ok(v.sound.start >= 0.9 && v.sound.start <= 1.1, `sound starts at ${v.sound.start}`);
    assert.ok(v.lines[0].at >= v.sound.start, 'no lyric before the music');
    // the picture is not a flat colour: the subtitles and waveform change it between frames
    const frame = t => spawnSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', join(dir, v.files['16:9'].file), '-frames:v', '1', '-vf', 'scale=64:36', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { windowsHide: true }).stdout;
    const a = frame(0.5), b = frame(3.5); let diff = 0; for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    assert.ok(diff / a.length > 1, `frames differ (${(diff / a.length).toFixed(2)})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Make: a lyric video points at a song instead of refusing outright', () => {
  assert.match(betterToolFor('music video', 'a lyric video for my song'), /song/);
  assert.match(betterToolFor('music video', 'a lyric video for my song'), /studio\.create.*`song`/);
});

test('Make: "a lyric video" with a finished song is made (both sizes on the shelf); an instrumental or a missing song is refused', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  assert.notEqual(DATA_DIR, REAL_DATA_DIR);
  mkdirSync(MUSIC_DIR, { recursive: true });
  const file = `test-${Date.now()}.wav`;
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=262:r=48000:d=6', '-ac', '2', join(MUSIC_DIR, file)], { windowsHide: true });
  assert.equal(r.status, 0);
  const ins = (id, plan) => db.prepare(`INSERT INTO music_jobs (id, request, source, status, stage, plan, file, created_at, completed_at) VALUES (?, 'test', 'test', 'completed', 'done', ?, ?, ?, ?)`).run(id, JSON.stringify(plan), file, Date.now(), Date.now());
  ins('music-lyrictest', { title: 'Two Wheels', lyrics: LYRICS, instrumental: false });
  ins('music-instrtest', { title: 'Hum', lyrics: '[Instrumental]', instrumental: true });
  assert.equal((await createFromRequest({ request: 'a lyric video for my song', song: 'music-nope' })).reason, 'no_song');
  assert.equal((await createFromRequest({ request: 'a lyric video for my song', song: 'music-instrtest' })).reason, 'no_lyrics');
  const q = await createFromRequest({ request: 'a lyric video for my song', song: 'music-lyrictest' });
  assert.equal(q.accepted, true, q.message);
  let j; for (let i = 0; i < 120; i++) { j = getCreation(q.id); if (['completed', 'error'].includes(j.status)) break; await new Promise(res => setTimeout(res, 500)); }
  assert.equal(j.status, 'completed', j.error);
  assert.equal(j.style, 'lyric video');
  for (const name of Object.values(j.output.files)) assert.ok(existsSync(join(VIDEO_DIR, name)), name);
  assert.ok(Math.abs(j.output.seconds - 6) < 0.1);
});

// ── R9 (media audit 2026-12-08, Vanta gap 3): word minimum, the sweep starts on the word, cover-art background, an
// independent sync proof from the vocal stem, word times from Whisper on the stem ────────────────────────────────

test('R9: every karaoke word is lit ≥ 0.12 s (a missed word flashed for 10 ms); the line keeps its start and end; the sweep waits for the first word', () => {
  const words = [{ word: 'Wrote', at: 10, until: 10.4 }, { word: 'your', at: 10.4, until: 10.41 }, { word: 'name', at: 10.41, until: 10.42 }, { word: 'in', at: 10.42, until: 10.9 }, { word: 'pencil', at: 10.9, until: 11.6 }];
  const m = enforceMinWords(words, { at: 10, until: 11.6 });
  for (const w of m.words) assert.ok(w.until - w.at >= MIN_WORD_SECONDS - 1e-9, `${w.word}: ${(w.until - w.at).toFixed(3)} s`);
  assert.equal(m.words[0].at, 10); assert.ok(Math.abs(m.until - 11.6) < 1e-9, 'the line ends where it did');
  for (let i = 1; i < m.words.length; i++) assert.ok(m.words[i].at >= m.words[i - 1].at);
  // a line too short for its words at the minimum is lengthened
  const tight = enforceMinWords([{ word: 'a', at: 0, until: 0.01 }, { word: 'b', at: 0.01, until: 0.02 }], { at: 0, until: 0.05 });
  assert.ok(tight.until >= 0.24 - 1e-9);
  // in the ASS: no \kf under 12 cs, and a \k of DISPLAY_LEAD before the first word (the line shows early, the sweep does not)
  const timed = lineTimings('[Verse]\nWrote your name in pencil', { start: 0, end: 20, segments: [{ start: 10, end: 11.6, text: 'Wrote your name in pencil', words: words.map(w => ({ word: w.word, start: w.at, end: w.until })) }] });
  const ass = buildAss(timed, SIZES['16:9']), ev = ass.split('\n').find(l => l.includes(',Lyric,'));
  const ks = [...ev.matchAll(/\\kf(\d+)/g)].map(x => Number(x[1]));
  assert.equal(ks.length, 5); assert.ok(Math.min(...ks) >= 12, `kf ${ks}`);
  assert.match(ev, new RegExp(`\\{\\\\k${Math.round(DISPLAY_LEAD * 100)}\\}\\{\\\\kf`));
});

/** A sung-like vocal stem: a voiced tone during each [start, end] (short gaps between words), silence elsewhere. */
function vocalStem(spans, seconds, rate = 16000) {
  const x = new Float32Array(Math.round(seconds * rate));
  for (const [a, z] of spans) for (let i = Math.round(a * rate); i < Math.min(x.length, Math.round(z * rate)); i++) { const t = i / rate; x[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t)); }
  return x;
}
const R9S = [{ start: 3, end: 7, text: 'Two wheels and the open road' }, { start: 7.5, end: 11, text: 'The wind is all I know' }, { start: 13, end: 16, text: 'Ride on, ride on' }, { start: 16.5, end: 20, text: 'All the way home' }];
const R9_LYRICS = '[Verse]\nTwo wheels and the open road\nThe wind is all I know\n[Chorus]\nRide on, ride on\nAll the way home';

test('R9: vocalSync — vocal-stem energy against caption times, no transcript: in time passes, 2 s late or spread evenly fails', () => {
  const rate = 16000, act = vocalActivity(vocalStem(R9S.map(s => [s.start, s.end]), 24, rate), rate);
  const inTime = vocalSync(lineTimings(R9_LYRICS, { start: 0, end: 24, segments: R9S }).lines, act);
  assert.equal(inTime.ok, true, inTime.detail); assert.ok(inTime.score >= VOCAL_SYNC_MIN);
  assert.ok(Math.abs(inTime.onsets.medianLagS) <= 0.15, `median lag ${inTime.onsets.medianLagS}`);
  const late = vocalSync(lineTimings(R9_LYRICS, { start: 0, end: 24, segments: R9S.map(s => ({ ...s, start: s.start + 2, end: s.end + 2 })) }).lines, act);
  assert.equal(late.ok, false, late.detail);
  const even = vocalSync(lineTimings(R9_LYRICS, { start: 0, end: 24 }).lines, act);
  assert.equal(even.ok, false, even.detail);
  assert.equal(vocalSync([], { active: new Uint8Array(100), hop: 0.05 }).score, null, 'a silent stem proves nothing');
});

test('R9: word times from Whisper on the vocal stem become phrases with words (heardWords reads them); a missing stem or Python says why', async () => {
  const words = [{ word: ' Two', start: 3, end: 3.4 }, { word: 'wheels', start: 3.4, end: 3.9 }, { word: '♪', start: 4, end: 4.1 }, { word: 'and', start: 4.1, end: 4.3 }, { word: 'Ride', start: 13, end: 13.5 }, { word: 'on', start: 13.5, end: 13.9 }];
  const ph = phrasesOf(words);
  assert.equal(ph.length, 2); assert.equal(ph[0].text, 'Two wheels and'); assert.equal(ph[1].start, 13);
  const hw = heardWords(ph); assert.equal(hw.length, 5); assert.ok(hw.every(h => h.timed === 'word'));
  // the real run's garbage chunk: zero-length words stamped far ahead, then a stretch transcribed again — both dropped
  const glitch = phrasesOf([{ word: 'I', start: 80, end: 80.34 }, { word: 'loud', start: 82, end: 82.7 }, { word: 'hearts.', start: 86.52, end: 87.66 }, { word: 'Funny', start: 117.52, end: 117.52 }, { word: 'me', start: 117.52, end: null },
    { word: 'Funny', start: 117.4, end: 117.9 }, { word: 'I', start: 80.05, end: 80.3 }, { word: 'loud', start: 82.1, end: 82.6 }, { word: 'Find', start: 88.18, end: 88.48 }, { word: 'me', start: 88.48, end: 88.8 }, { word: 'say', start: 117.8, end: 118.3 }]);
  assert.deepEqual(glitch.flatMap(p => p.words.map(w => `${w.word}@${w.start}`)), ['I@80', 'loud@82', 'hearts.@86.52', 'Find@88.18', 'me@88.48', 'Funny@117.4'],
    'zero-length and end-less words dropped, the re-transcribed 80–82 s dropped, a stray word ahead does not swallow 88 s on');
  const dir = scratch('words'); const f = join(dir, 'v.wav'); writeFileSync(f, 'x');
  try {
    const ok = await vocalWordTimes(f, { run: async () => words });
    assert.equal(ok.ok, true); assert.equal(ok.words, 5); assert.equal(ok.heardOn, 'vocal stem');
    assert.match((await vocalWordTimes(join(dir, 'missing.wav'))).reason, /not on disk/);
    assert.match((await vocalWordTimes(f, { cfg: { ...whisperConfig({}), python: join(dir, 'no-python.exe') } })).reason, /no Python/);
    assert.match((await vocalWordTimes(f, { run: async () => [] })).reason, /no words/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R9: the lyric video is drawn over the cover art (blurred, drifting, the sharp cover above the lyrics) and proved against the vocal stem', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('cover');
  try {
    const rate = 16000, voc = vocalStem(R9S.map(s => [s.start, s.end]), 24, rate), vf = join(dir, 'vocals.wav');
    writeFileSync(vf, writeWav(voc, rate));
    const song = join(dir, 'song.wav');
    const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', vf, '-f', 'lavfi', '-i', 'sine=f=110:r=16000:d=24', '-filter_complex', '[0:a][1:a]amix=inputs=2,aformat=channel_layouts=stereo[a]', '-map', '[a]', song], { windowsHide: true });
    assert.equal(r.status, 0, String(r.stderr));
    // a two-colour cover: teal left, orange right
    const cv = createCanvas(600, 600), g = cv.getContext('2d'); g.fillStyle = '#10a090'; g.fillRect(0, 0, 300, 600); g.fillStyle = '#f08020'; g.fillRect(300, 0, 300, 600);
    const cover = join(dir, 'cover.png'); writeFileSync(cover, cv.toBuffer('image/png'));
    const v = await renderLyricVideo({ audio: song, lyrics: R9_LYRICS, outDir: dir, base: 'tw', seconds: 3, title: 'Two Wheels', segments: R9S, cover, vocals: vf, sizes: ['16:9', '9:16'] });
    assert.equal(v.vocalSync.ok, true, v.vocalSync.detail); assert.equal(v.ok, true);
    assert.ok(v.minWordSeconds >= MIN_WORD_SECONDS - 1e-9, `min word ${v.minWordSeconds}`);
    for (const [key, S] of Object.entries(SIZES)) {
      const f = v.files[key]; assert.match(f.background.cover, /release cover art/);
      const raw = spawnSync('ffmpeg', ['-v', 'error', '-ss', '1.5', '-i', join(dir, f.file), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
      const px = (x, y) => { const i = (Math.round(y) * S.w + Math.round(x)) * 3; return [raw[i], raw[i + 1], raw[i + 2]]; };
      const b = f.background.coverBox, L = px(b.x + b.side * 0.25, b.y + b.side / 2), R = px(b.x + b.side * 0.75, b.y + b.side / 2);
      assert.ok(L[1] > 120 && L[0] < 60, `${key}: the sharp cover's teal half (${L})`); assert.ok(R[0] > 180 && R[2] < 80, `${key}: its orange half (${R})`);
      // the background is the blurred cover (darkened): teal-ish at the far left, orange-ish at the far right, not a gradient preset
      const FL = px(8, S.h * 0.08), FR = px(S.w - 8, S.h * 0.08);
      assert.ok(FL[1] > FL[0] && FR[0] > FR[2], `${key}: the cover, blurred, behind (${FL} / ${FR})`);
    }
    // the background drifts: two frames differ even where no lyric is shown
    const frame = t => spawnSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', join(dir, v.files['16:9'].file), '-frames:v', '1', '-vf', 'crop=1920:200:0:0,scale=96:10', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { windowsHide: true }).stdout;
    const a = frame(0.2), c = frame(2.8); let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - c[i]);
    assert.ok(d / a.length > 0.3, `the background moves (${(d / a.length).toFixed(2)})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
