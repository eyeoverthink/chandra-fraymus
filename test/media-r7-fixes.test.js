// R7 media audit (2026-12-08) fixes, client 6 Vanta:
//  gap 3 — the promo plays the hook: trend packs cut the FULL MIX (fromInstrumental false by default), the 30 s window
//          contains the 15 s hook, a release (or a song file) drives a pack through POST /api/viral/packs, the radar
//          plays the release its settings name, and the review screen lists the packs;
//  gap 2 — song length: a single is made 120–180 s, and a release of a single refuses a shorter song as a problem.
// CPU only; the fixture songs are synthesised here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { hookFrames, pickHookWindow, nestedHookWindow, songHookBed, decodeMono } from '../server/media/song-hook.js';
import { makeTrendPack } from '../server/viral/make-pack.js';
import { releaseSong, releaseTopic, packSummary, addPacksToRelease } from '../server/viral/release-pack.js';
import { installViralRoutes, cleanSettings } from '../server/viral/routes.js';
import { radarSong } from '../server/viral/radar.js';
import { packBase } from '../server/viral/pack-retention.js';
import { writePackageManifest, outDirOf, readPackage } from '../server/media/creation-package.js';
import { wantsSingle, targetSeconds, SINGLE_SECONDS } from '../server/media/music.js';
import { makeSongRelease } from '../server/media/release.js';
import { stemsOf, packsOf, reviewModel } from '../client/src/panels/packageReview.js';
import { writeWavStereo } from '../server/media/sound-pass.js';
import { writeWav } from '../server/media/flat/audio.js';
import { speechLike } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const VOX_HZ = 1234;   // the fixture's "singer": a tone only the vocal part has

function rng(seed) { let a = seed >>> 0 || 1; return () => { a ^= a << 13; a >>>= 0; a ^= a >> 17; a ^= a << 5; a >>>= 0; return a / 4294967296; }; }
/**
 * A fixture song (intro 8, verse 16, chorus 16, verse 16, chorus 16, bridge 12, chorus 16, outro 8 s at 120 BPM):
 * the choruses are the loudest, brightest and repeated material. { mix, inst, vox } mono at `rate`; the vocal is a
 * VOX_HZ tone sung over verses and choruses (not the intro, bridge or outro).
 */
const LAYOUT = [['intro', 8], ['verse', 16], ['chorus', 16], ['verse', 16], ['chorus', 16], ['bridge', 12], ['chorus', 16], ['outro', 8]];
function fixture(rate = 22050) {
  const total = LAYOUT.reduce((s, [, d]) => s + d, 0), n = Math.round(total * rate), inst = new Float32Array(n), vox = new Float32Array(n);
  let t0 = 0, verseN = 0;
  for (const [part, dur] of LAYOUT) {
    const a = Math.round(t0 * rate), len = Math.round(dur * rate), R = rng(part === 'verse' ? 11 + verseN++ : part === 'chorus' ? 99 : 5);
    const roots = part === 'chorus' ? [220, 196, 247, 262] : [165, 147, 175, 131];
    for (let i = 0; i < len && a + i < n; i++) {
      const t = i / rate, beat = t * 2, f = roots[Math.floor(beat / 4) % 4], ph = beat % 1;
      let v = 0;
      if (part === 'intro' || part === 'outro' || part === 'bridge') v = 0.08 * Math.sin(2 * Math.PI * f * t);
      else {
        v += 0.35 * Math.sin(2 * Math.PI * (50 + 60 * Math.exp(-ph * 30)) * ph / 2) * Math.exp(-ph * 8);
        v += 0.12 * Math.sin(2 * Math.PI * f / 2 * t);
        if (part === 'chorus') { v += 0.16 * (2 * ((f * 2 * t) % 1) - 1); if ((beat * 2) % 1 < 0.08) v += 0.12 * (R() * 2 - 1); }
        else v += 0.09 * Math.sin(2 * Math.PI * f * t + Math.sin(2 * Math.PI * 3 * t)) + 0.02 * (R() * 2 - 1);
        vox[a + i] = (part === 'chorus' ? 0.12 : 0.06) * Math.sin(2 * Math.PI * VOX_HZ * t) * (0.6 + 0.4 * Math.sin(Math.PI * ph));
      }
      inst[a + i] = v;
    }
    t0 += dur;
  }
  const mix = inst.map((x, i) => x + vox[i]);
  return { mix, inst, vox, total };
}
const CHORUSES = [[24, 40], [56, 72], [84, 100]];
const stereoFile = (x, f) => { writeFileSync(f, writeWavStereo({ L: new Float32Array(x), R: new Float32Array(x) })); return f; };
/** The share of `x`'s energy at `hz` (Goertzel over the whole signal; a pure tone gives ~0.5 of mean square × 2). */
function toneShare(x, hz, rate = 22050) {
  const w = 2 * Math.PI * hz / rate, c = 2 * Math.cos(w); let s1 = 0, s2 = 0, e = 0;
  for (let i = 0; i < x.length; i++) { const s = x[i] + c * s1 - s2; s2 = s1; s1 = s; e += x[i] * x[i]; }
  const p = s1 * s1 + s2 * s2 - c * s1 * s2;
  return e > 0 ? (2 * p / x.length) / e : 0;
}

// ── gap 3: the hook ──────────────────────────────────────────────────────────────────────────────────────────────

test('nested hook windows: the 30 s window contains the 15 s hook (picked first); the 15 s pick is unchanged', () => {
  const { mix, total } = fixture(), frames = hookFrames(mix);
  const h15 = nestedHookWindow(frames, 15, { duration: total }), alone15 = pickHookWindow(frames, 15, { duration: total });
  assert.deepEqual(h15, alone15, 'a window up to 15 s is the plain pick');
  assert.ok(CHORUSES.some(([s, e]) => h15.start >= s && h15.end <= e), `15 s hook ${h15.start}–${h15.end} is in a chorus`);
  const h30 = nestedHookWindow(frames, 30, { duration: total });
  assert.ok(h30.start <= h15.start + 1e-9 && h30.end >= h15.end - 1e-9, `30 s ${h30.start}–${h30.end} contains 15 s ${h15.start}–${h15.end}`);
  assert.deepEqual(h30.core, { start: h15.start, end: h15.end, score: h15.score });
  assert.ok(Math.abs(h30.end - h30.start - 30) < 1e-9 && h30.start >= 0 && h30.end <= total);
  // within: only starts in the range are scored
  const w = pickHookWindow(frames, 30, { duration: total, within: [10, 12] });
  assert.ok(w.start >= 10 && w.start <= 12, `within [10, 12]: ${w.start}`);
});

test('songHookBed plays the full mix by default (fromInstrumental false; the singer is in the bed); the instrumental only when asked', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 5 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r7-hook-'));
  try {
    const f = fixture(48000), song = stereoFile(f.mix, join(dir, 'song.wav')), inst = stereoFile(f.inst, join(dir, 'inst.wav'));
    const full = await songHookBed({ song, instrumental: inst, seconds: 15, outFile: join(dir, 'full.wav'), workDir: dir });
    assert.equal(full.fromInstrumental, false); assert.equal(full.source, 'song.wav');
    const onlyInst = await songHookBed({ song, instrumental: inst, useInstrumental: true, seconds: 15, outFile: join(dir, 'inst-bed.wav'), workDir: dir });
    assert.equal(onlyInst.fromInstrumental, true); assert.equal(onlyInst.start, full.start, 'the same window either way');
    const vFull = toneShare(await decodeMono(full.file), VOX_HZ), vInst = toneShare(await decodeMono(onlyInst.file), VOX_HZ);
    assert.ok(vFull > 0.02 && vFull > 50 * vInst, `the vocal is in the full-mix bed (${vFull.toFixed(4)} of its energy) and not in the instrumental bed (${vInst.toFixed(6)})`);
    // the vocal's level over the bed window, as the audit's test asks (vocal RMS above −30 dBFS)
    const vox = f.vox.subarray(Math.round(full.start * 48000), Math.round(full.end * 48000));
    const rms = Math.sqrt(vox.reduce((s, x) => s + x * x, 0) / vox.length);
    assert.ok(20 * Math.log10(rms) > -30, `vocal RMS over the window ${(20 * Math.log10(rms)).toFixed(1)} dBFS`);
    // 30 s on the same song contains the 15 s window
    const b30 = await songHookBed({ song, seconds: 30, outFile: join(dir, 'b30.wav'), workDir: dir });
    assert.ok(b30.start <= full.start && b30.end >= full.end, `30 s ${b30.start}–${b30.end} ⊇ 15 s ${full.start}–${full.end}`);
    assert.deepEqual([b30.window.core.start, b30.window.core.end], [full.start, full.end]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const TOPIC = { key: 'two-wheels', label: 'Vanta Records single Two Wheels is out', score: 90, signals: [{ source: 'stub', url: 'https://example.invalid/a', title: 'Two Wheels out Friday' }] };
const HOOKS = ['Nobody tells you how scary the first ride is', 'This synth-pop single is about falling off a bike', 'Vanta just dropped a song for every late learner'];
const LINES30 = ['Two Wheels is the new single from Vanta Records', 'Bright synths and a chorus built for the open road', 'It is about the first wobbly ride without help',
  'The hook lands right when the drums come in', 'Vanta recorded it in one long weekend', 'It lands this Friday on every streaming service'];
const pool = async (messages, o = {}) => {
  if (o.label === 'viral-hooks') return JSON.stringify({ hooks: HOOKS });
  if (o.label === 'viral-script') { const more = /exactly (\d+) more lines/.exec(messages[0].content)?.[1] || 3; return JSON.stringify({ lines: LINES30.slice(0, Number(more)).map(say => ({ say, where: 'city' })), caption: 'Two Wheels by Vanta Records is out Friday.', hashtags: ['synthpop', 'newmusic'] }); }
  return JSON.stringify({ score: 0.7 });
};
const speak = async (text, wav) => { writeFileSync(wav, writeWav(speechLike(Math.max(1.4, text.split(/\s+/).length / 2.9), { seed: text.length }))); return wav; };
const fakeCommercial = seen => async args => { seen.push(args); return { ok: true, problems: [], music: { kind: 'song' }, shapes: { '9:16': { file: `${args.base}-9x16.mp4`, seconds: args.seconds, measured: {}, checks: [], endCard: { ok: true, boxes: {}, problems: [] } } } }; };

test('the 15 s and 30 s packs on one song: full mix by default, ducked under the narration, and the 30 s window contains the 15 s window', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 5 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r7-packs-'));
  try {
    const f = fixture(48000), song = stereoFile(f.mix, join(dir, 'song.wav')), inst = stereoFile(f.inst, join(dir, 'inst.wav')), seen = [];
    const p15 = await makeTrendPack(TOPIC, { platforms: ['tiktok'], outDir: dir, pool, speak, seconds: 15, makeCommercial: fakeCommercial(seen), song: { file: song, instrumental: inst, title: 'Two Wheels', bpm: 120, vocals: true } });
    const p30 = await makeTrendPack({ ...TOPIC, key: 'two-wheels-30' }, { platforms: ['tiktok'], outDir: dir, pool, speak, seconds: 30, makeCommercial: fakeCommercial(seen), song: { file: song, instrumental: inst, title: 'Two Wheels', bpm: 120, vocals: true } });
    assert.equal(p15.music.fromInstrumental, false); assert.equal(p30.music.fromInstrumental, false);
    // sung bed → commercial.js musicBed ducks it hard under the voice (the vocals are kept, not dropped)
    assert.equal(seen[0].song.vocals, true); assert.equal(seen[1].song.vocals, true);
    const w15 = p15.music.window, w30 = p30.music.window;
    assert.ok(w30.start <= w15.start && w30.end >= w15.end, `pack30 ${JSON.stringify(w30)} contains pack15 ${JSON.stringify(w15)}`);
    assert.deepEqual(w30.core, { start: w15.start, end: w15.end });
    // asked for, the instrumental still works
    const pi = await makeTrendPack({ ...TOPIC, key: 'two-wheels-inst' }, { platforms: ['tiktok'], outDir: dir, pool, speak, seconds: 15, makeCommercial: fakeCommercial(seen), song: { file: song, instrumental: inst, useInstrumental: true, title: 'Two Wheels' } });
    assert.equal(pi.music.fromInstrumental, true); assert.equal(seen[2].song.vocals, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── gap 3: the song from a release drives the pack ────────────────────────────────────────────────────────────────

/** A minimal song-release package in DATA_DIR/creations/<id>/out: the master (the fixture song) and its manifest. */
function fakeRelease(id, { stems = true } = {}) {
  const out = outDirOf(id); mkdirSync(out, { recursive: true });
  const f = fixture(48000);
  stereoFile(f.mix, join(out, 'two-wheels.wav'));
  if (stems) { stereoFile(f.inst, join(out, 'two-wheels-instrumental.wav')); stereoFile(f.vox, join(out, 'two-wheels-stem-vocals.wav')); }
  writeFileSync(join(out, '..', 'lineage.json'), JSON.stringify({ result: { analysis: { tempo: 120 } } }));
  writePackageManifest(out, { kind: 'release', title: 'Two Wheels', job: id, ok: true, problems: [], notes: [], captions: {},
    files: [{ name: 'two-wheels.wav', kind: 'audio', role: 'master (24-bit WAV)', seconds: f.total },
      ...(stems ? [{ name: 'two-wheels-instrumental.wav', kind: 'audio', role: 'instrumental (all but the vocals, 32-bit float WAV)', stem: 'instrumental' }, { name: 'two-wheels-stem-vocals.wav', kind: 'audio', role: 'stem: vocals (32-bit float WAV)', stem: 'vocals' }] : [])] });
  return out;
}

test('releaseSong: the master, instrumental and tempo of a song-release package; refusals are 4xx with a reason', () => {
  const id = 'make-r7song01', out = fakeRelease(id);
  try {
    const s = releaseSong(id);
    assert.equal(s.file, join(out, 'two-wheels.wav')); assert.equal(s.instrumental, join(out, 'two-wheels-instrumental.wav'));
    assert.equal(s.vocals, true); assert.equal(s.bpm, 120); assert.equal(s.title, 'Two Wheels'); assert.equal(s.outDir, out);
    assert.throws(() => releaseSong('../etc'), e => e.status === 400);
    assert.throws(() => releaseSong('make-nosuch99'), e => e.status === 404);
    // the radar's song: from the settings' release, never throwing
    assert.equal(radarSong(id).song.file, s.file); assert.deepEqual(radarSong(''), {}); assert.match(radarSong('make-nosuch99').why, /synth bed was used/);
    assert.equal(cleanSettings({ release: id }).release, id); assert.equal(cleanSettings({ release: '' }).release, '');
    assert.throws(() => cleanSettings({ release: 'rm -rf /' }), /song-release job id/);
    const t = releaseTopic({ title: 'Two Wheels', artist: 'Vanta Records', date: 'Friday' }, 30, 'release-x');
    assert.equal(t.key, 'release-x-30s'); assert.match(t.label, /Vanta Records - Two Wheels new single/); assert.match(t.signals[0].title, /out Friday/);
    // retention knows a pack's song files
    for (const n of ['pack-a-b-0123abcd-song-15s.wav', 'pack-a-b-0123abcd-cover.png', 'pack-a-b-0123abcd-9x16-endcard.png', 'pack-a-b-0123abcd.pack.json']) assert.equal(packBase(n), 'pack-a-b-0123abcd', n);
  } finally { rmSync(join(out, '..'), { recursive: true, force: true }); }
});

test('addPacksToRelease: the packs and their files go into the release package (replacing a pack of the same length)', () => {
  const id = 'make-r7song02', out = fakeRelease(id, { stems: false });
  try {
    for (const n of ['p15-9x16.mp4', 'p15-9x16-endcard.png', 'p15-cover.png', 'p15-song-15s.wav']) writeFileSync(join(out, n), 'x');
    const p = { seconds: 15, video: 'p15-9x16.mp4', ok: true, checks: [{ name: 'loudness is on target', ok: true, hard: true, detail: '−14.0 LUFS' }], loudness: { integrated: -14 },
      music: { file: 'p15-song-15s.wav', window: { start: 24, end: 39, core: null }, fromInstrumental: false }, releaseCard: { frame: 'p15-9x16-endcard.png', cover: 'p15-cover.png', tagline: 'Two Wheels - out now', ok: true, problems: [] } };
    addPacksToRelease(id, [p]); const m = addPacksToRelease(id, [p]);
    assert.equal(m.packs.length, 1, 'made twice, listed once');
    assert.deepEqual(m.files.filter(f => f.pack).map(f => f.name).sort(), ['p15-9x16-endcard.png', 'p15-9x16.mp4', 'p15-cover.png', 'p15-song-15s.wav']);
    assert.equal(readPackage(id).packs[0].video, 'p15-9x16.mp4');
    assert.ok(m.files.some(f => f.role === 'master (24-bit WAV)'), 'the release files are kept');
  } finally { rmSync(join(out, '..'), { recursive: true, force: true }); }
});

test('slow: POST /api/viral/packs renders a 15 s pack on a given release — full mix, all checks, listed in the release package and served', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 15 * 60_000 }, async () => {
  const id = 'make-r7route1', out = fakeRelease(id);
  const app = express(); app.use(express.json());
  const { packs } = installViralRoutes(app, { packDeps: { pool, speak, fps: 10 } });
  const { installPackageRoutes } = await import('../server/media/creation-package.js'); installPackageRoutes(app);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`, post = body => fetch(`${base}/api/viral/packs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({})).status, 400, 'no song named');
    assert.equal((await post({ release: '../../x' })).status, 400);
    assert.equal((await post({ release: 'make-nosuch99' })).status, 404);
    assert.equal((await post({ release: id, seconds: 20 })).status, 400);
    const r = await post({ release: id, seconds: 15, artist: 'Vanta Records', date: 'Friday' });
    assert.equal(r.status, 202); const { id: jobId } = await r.json();
    assert.equal((await post({ release: id, seconds: 15 })).status, 409, 'one pack job at a time');
    await packs.idle();
    const job = await (await fetch(`${base}/api/viral/packs/${jobId}`)).json();
    assert.equal(job.status, 'done', job.error || '');
    const p = job.result.packs[0];
    assert.equal(p.seconds, 15); assert.equal(p.ok, true, p.problems.join('; '));
    for (const c of p.checks) assert.ok(c.ok || !c.hard, `${c.name}: ${c.detail}`);
    assert.equal(p.music.fromInstrumental, false, 'the full mix, vocals and all');
    assert.ok(CHORUSES.some(([s, e]) => p.music.window.start >= s && p.music.window.end <= e), JSON.stringify(p.music.window));
    assert.equal(p.releaseCard.ok, true); assert.equal(p.releaseCard.tagline, 'Two Wheels - out Friday');
    // listed in the release's package, and the package's file route serves the pack video
    const pkg = await (await fetch(`${base}/api/studio/create/${id}/package`)).json();
    assert.equal(pkg.packs.length, 1); assert.ok(pkg.files.some(f => f.name === p.video && f.pack === 15));
    const v = await fetch(`${base}/api/studio/create/${id}/files/${p.video}`); assert.equal(v.status, 200); assert.ok(Number(v.headers.get('content-length')) > 10_000);
    // the review screen's Packs section
    const m = reviewModel(pkg, id);
    assert.equal(m.packs.length, 1); assert.equal(m.packs[0].music.fullMix, true); assert.equal(m.packs[0].failedHard.length, 0);
    assert.ok(!m.groups.some(g => g.files.some(f => f.name === p.video)), 'the pack video is in Packs, not in the release groups');
    assert.equal((await (await fetch(`${base}/api/viral/packs`)).json()).jobs[0].id, jobId);
  } finally {
    server.closeAllConnections?.(); await new Promise(r => server.close(r));
    rmSync(join(out, '..'), { recursive: true, force: true });
  }
});

// ── the review screen model ───────────────────────────────────────────────────────────────────────────────────────

test('review model: the stems say Demucs\'s own residual and whether other is the fallback; packs are listed with checks, window and release card', () => {
  const s = stemsOf({ separation: { model: 'htdemucs', rawResidualDb: -29.01, rawLimitDb: -30, rawOk: false } }, [{ role: 'stem: other (FALLBACK: mix − vocals − drums − bass; 32-bit float WAV)' }]);
  assert.equal(s.raw, '−29.0 dB'); assert.equal(s.rawOk, false); assert.equal(s.fallback, true); assert.match(s.text, /missed — the 'other' stem is the fallback/);
  const ok = stemsOf({ separation: { model: 'htdemucs_ft', rawResidualDb: -31.2, rawLimitDb: -30, rawOk: true } }, []);
  assert.equal(ok.rawOk, true); assert.equal(ok.fallback, false); assert.match(ok.text, /passed/);
  assert.equal(stemsOf(null, []), null);
  const packs = packsOf([{ seconds: 30, video: 'p30.mp4', ok: true, checks: [{ name: 'a', ok: true, hard: true }, { name: 'b', ok: false, hard: false, detail: 'soft' }], music: { window: { start: 20, end: 50, core: { start: 24, end: 39 } }, fromInstrumental: false, judged: { ok: true } }, releaseCard: { frame: 'p30-end.png', tagline: 'T - out now', ok: true } },
    { seconds: 15, video: 'p15.mp4', ok: false, checks: [{ name: 'loudness is on target', ok: false, hard: true, detail: '−16 LUFS' }] }], n => `/f/${n}`);
  assert.deepEqual(packs.map(p => p.seconds), [15, 30]);
  assert.deepEqual(packs[0].failedHard, ['loudness is on target']);
  assert.equal(packs[1].video, '/f/p30.mp4'); assert.equal(packs[1].music.window, '20.0–50.0 s'); assert.equal(packs[1].music.hook, '24.0–39.0 s'); assert.equal(packs[1].music.fullMix, true);
  assert.equal(packs[1].releaseCard.frame, '/f/p30-end.png'); assert.equal(packs[1].checks[0].name, 'b', 'failed checks first');
  assert.equal(packSummary({ video: { path: 'x/p-9x16.mp4', ok: true, checks: [] }, hook: 'h' }, 15).video, 'p-9x16.mp4');
});

// ── gap 2: song length ────────────────────────────────────────────────────────────────────────────────────────────

test('a single is made 120–180 s (150 s unless a length is named); other songs keep their default', () => {
  assert.equal(wantsSingle('a synth-pop single about learning to ride a bike'), true);
  assert.equal(wantsSingle('a full-length song for the label'), true);
  assert.equal(wantsSingle('a lo-fi beat'), false);
  const s = targetSeconds('a synth-pop single for Vanta Records');
  assert.ok(s.seconds >= SINGLE_SECONDS.min && s.seconds <= SINGLE_SECONDS.max, `${s.seconds} s`); assert.equal(s.lengthAsked, true, 'held to ≥ 90 %');
  assert.equal(targetSeconds('a single, 2:30 long').seconds, 150);
  assert.equal(targetSeconds('a 3 minute single').seconds, 180);
  assert.equal(targetSeconds('a lo-fi beat').seconds, 60); assert.equal(targetSeconds('a lo-fi beat').lengthAsked, false);
});

test('a release of a single refuses a song under the minimum as a reported problem (not a crash), and makes nothing', { skip: !hasFfmpeg && 'no ffmpeg', timeout: 5 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'r7-short-'));
  try {
    const f = fixture(48000), song = stereoFile(f.mix.subarray(0, 48000 * 40), join(dir, 'short.wav'));
    const out = join(dir, 'pkg');
    const r = await makeSongRelease({ source: song, song: { id: 's', title: 'Short', instrumental: true, bpm: 120 }, outDir: out, base: 'short', lyricVideo: false, minSeconds: 120 });
    assert.equal(r.ok, false); assert.equal(r.refused, true);
    assert.match(r.problems[0], /^length: the song is 40\.\d s; a full-length single needs at least 120 s/);
    assert.deepEqual(r.files, []); assert.ok(!existsSync(join(out, 'short.wav')), 'nothing mastered');
    const { releaseManifest } = await import('../server/media/release.js');
    assert.equal(releaseManifest(r, { title: 'Short' }).refused, true);
    // configurable: a lower minimum lets it through
    const ok = await makeSongRelease({ source: song, song: { id: 's', title: 'Short', instrumental: true, bpm: 120 }, outDir: join(dir, 'pkg2'), base: 'short', lyricVideo: false, minSeconds: 30, lengths: [15] });
    assert.equal(ok.refused, undefined); assert.ok(ok.files.length > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the release preset asks for the minimum only when the brief says single (CHANDRA_RELEASE_MIN_SECONDS, default 120)', async () => {
  const { releaseMinSeconds } = await import('../server/media/make.js');
  assert.equal(releaseMinSeconds({}), 120); assert.equal(releaseMinSeconds({ CHANDRA_RELEASE_MIN_SECONDS: '150' }), 150); assert.equal(releaseMinSeconds({ CHANDRA_RELEASE_MIN_SECONDS: 'x' }), 120);
  assert.ok(readFileSync(new URL('../server/media/make.js', import.meta.url), 'utf8').includes('...(wantsSingle(text) ? { minSeconds: releaseMinSeconds() } : {})'));
});
