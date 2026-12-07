// Lyric video, first version (audit 2026-12-07, client 6): a few seconds rendered at 1920×1080 and 1080×1920 over a
// synthetic song, the ASS holding every lyric line inside the safe area; and Make no longer refuses a lyric video
// when a song is given. Synthetic audio only (CPU), no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { renderLyricVideo, lineTimings, buildAss, lyricSections, assText, SIZES } from '../server/media/lyric-video.js';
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
  const segs = [{ start: 4, end: 8, text: 'two wheels on a gravel road' }, { start: 15, end: 19, text: 'every scrape a lesson in motion' }];
  const anchored = lineTimings(LYRICS, { start: 2, end: 30, segments: segs });
  assert.equal(anchored.timing, 'segments'); assert.equal(anchored.anchored, 2);
  assert.ok(Math.abs(anchored.lines[0].at - 4) < 0.01 && Math.abs(anchored.lines[2].at - 15) < 0.01);
  assert.ok(anchored.lines[1].at >= 8 && anchored.lines[1].until <= 15.01, 'the unmatched line sits between its neighbours');
  for (const l of anchored.lines) assert.equal(l.words.length, l.text.split(/\s+/).length);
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
