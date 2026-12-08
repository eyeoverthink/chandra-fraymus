// R8 audit 2026-12-08, Vanta gap 3: the release never received the music job's transcript, so its lyric video's sync
// was "not checked". Now the release takes the transcript (the caller's, else the music job's own check.heard), ships it
// in the package (signed by the clearance) and reports a lyric-sync check: word onsets against caption times, ≥ 0.8.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onsetSync, heardWords, lineTimings, SYNC_MIN } from '../server/media/lyric-video.js';
import { synthMusicBed } from '../server/media/commercial.js';
import { writeWavStereo } from '../server/media/sound-pass.js';
import { db } from '../server/db.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const HEARD = JSON.parse(readFileSync(new URL('./fixtures/song-hook/night-bus-home.heard.json', import.meta.url), 'utf8'));
const LYRICS = `[Verse]\nOrange lights are bleeding on the window glass\nEvery stop a story that I let go past\nDriver hums a song he doesn't know he knows\nAnd the city folds its arms and lets me go\n[Pre-Chorus]\nCount the corners, count the signs\nCount the hearts that cross the lines\n[Chorus]\nNight bus home, carry me slow\nThrough the neon and the falling snow\nNight bus home, I'm letting it show\nI was lost but now I know the road\n[Verse]\nStrangers sleeping with their heads against the rain\nSomeone's whispering a lover's name\nI can feel the engine shaking in my chest\nLike a drum that never needs a rest\n[Pre-Chorus]\nCount the corners, count the signs\nCount the hearts that cross the lines\n[Chorus]\nNight bus home, carry me slow\nThrough the neon and the falling snow\nNight bus home, I'm letting it show\nI was lost but now I know the road\n[Bridge]\nAnd if the morning never comes\nI'll keep on riding with the drums\nEvery window is a screen\nPlaying back the night I've been\n[Chorus]\nNight bus home, carry me slow\nThrough the neon and the falling snow\nNight bus home, I'm letting it show\nI was lost but now I know the road\n[Outro]\nNight bus home\nNight bus home`;

test('word onsets against caption times: the R8 single in sync scores ≥ 0.8; captions 3 s late, or spread evenly, fail', () => {
  const heard = heardWords(HEARD);
  const t = lineTimings(LYRICS, { start: 0, end: 148.15, segments: HEARD });
  assert.ok(t.onset.score >= SYNC_MIN && t.onset.ok, t.onset.detail);
  assert.ok(t.onset.onsets > 150, 'ad-libs ("ooh") are not counted, the sung lyric words are');
  assert.ok(t.onset.medianOffsetS <= 0.3);
  const late = t.lines.map(l => ({ ...l, at: l.at + 3, until: l.until + 3, words: l.words.map(w => ({ ...w, at: w.at + 3 })) }));
  const o = onsetSync(late, heard);
  assert.equal(o.ok, false); assert.ok(o.score < 0.5, `3 s late: ${o.score}`);
  // what the R8 release rendered without the transcript: lines spread evenly — measured against what was sung, it fails
  const even = lineTimings(LYRICS, { start: 0, end: 148.15 });
  assert.equal(even.onset.score, null, 'without a transcript there is nothing to measure against');
  const evenScore = onsetSync(even.lines, heard);
  assert.ok(evenScore.score < SYNC_MIN, `evenly spread lines: ${evenScore.score}`);
  // a line left off the screen fails this check (syncCheck, which asks the other way round, would not see it)
  const missing = t.lines.filter(l => !/night bus home, carry me slow/i.test(l.text));
  assert.ok(onsetSync(missing, heard).score < t.onset.score);
});

test('a release from a music job: the transcript is taken from the job, shipped and signed; the lyric-sync check passes', { skip: !hasFfmpeg && 'no ffmpeg' }, async t => {
  const { makeSongRelease, releaseManifest } = await import('../server/media/release.js');
  const dir = mkdtempSync(join(tmpdir(), 'release-sync-'));
  const id = `music-rsync-${Date.now().toString(36)}`;
  t.after(() => { db.prepare(`DELETE FROM music_jobs WHERE id = ?`).run(id); rmSync(dir, { recursive: true, force: true }); });
  // a 36 s song whose (fabricated, in-time) transcript sings four lines
  const lyrics = '[Verse]\nTwo wheels and the open road\nThe wind is all I know\n[Chorus]\nRide on, ride on\nAll the way home';
  const segs = [{ start: 3, end: 7, text: 'Two wheels and the open road' }, { start: 7.5, end: 11, text: 'The wind is all I know' }, { start: 13, end: 16, text: 'Ride on, ride on' }, { start: 16.5, end: 20, text: 'All the way home' }];
  db.prepare(`INSERT INTO music_jobs (id, request, source, status, stage, created_at, check_result) VALUES (?, 'x', 'test', 'completed', 'done', ?, ?)`).run(id, Date.now(), JSON.stringify({ heard: { recall: 1, transcript: segs } }));
  const src = join(dir, 'song.wav'); writeFileSync(src, writeWavStereo(synthMusicBed(36, { bpm: 128, seed: 21 })));
  const r = await makeSongRelease({ source: src, outDir: join(dir, 'out'), base: 'two-wheels', song: { id, title: 'Two Wheels', lyrics, bpm: 128, seed: 7 }, lengths: [15] });
  assert.equal(r.ok, true, r.problems.join('; '));
  // the transcript is in the package and under the clearance
  const tf = r.files.find(f => f.role === 'transcript (what Whisper heard sung)');
  assert.equal(tf?.name, 'two-wheels-transcript.json');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'out', tf.name), 'utf8')).segments.map(s => s.text), segs.map(s => s.text));
  const clearance = JSON.parse(readFileSync(join(dir, 'out', 'two-wheels.clearance.json'), 'utf8'));
  assert.ok(JSON.stringify(clearance.files).includes('two-wheels-transcript.json'), 'the clearance signs the transcript');
  assert.equal(r.verify.ok, true);
  // the sync proof
  const c = r.checks.find(x => x.name === 'lyric sync');
  assert.ok(c, 'a lyric-sync check');
  assert.equal(c.ok, true, c.detail); assert.equal(c.hard, true); assert.ok(c.score >= 0.8, `score ${c.score}`); assert.equal(c.threshold, SYNC_MIN);
  assert.equal(r.lyric.timing, 'heard');
  const m = releaseManifest(r, { title: 'Two Wheels' });
  assert.deepEqual(m.checks, r.checks, 'the review screen gets the check');
  // and without any transcript the check says so, soft: the release is not failed for it
  const r2 = await makeSongRelease({ source: src, outDir: join(dir, 'out2'), base: 'nots', song: { id: 'music-none', title: 'No transcript', lyrics, bpm: 128 }, lengths: [15] });
  const c2 = r2.checks.find(x => x.name === 'lyric sync');
  assert.equal(c2.ok, false); assert.equal(c2.hard, false); assert.equal(c2.score, null); assert.match(c2.detail, /no transcript/);
  assert.equal(r2.ok, true, r2.problems.join('; '));
  assert.equal(r2.files.some(f => /transcript/.test(f.role || '')), false);
});
