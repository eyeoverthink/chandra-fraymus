// Round-10 media audit: a stem split whose raw sum misses its own gate must not report ok. A stub stands in for Demucs
// (cfg.run writes the stems), so this needs only ffmpeg: no install, no GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitStems, decodeStereo, floatWav, stemNamesFor, demucsConfig, DEMUCS_MODEL, DEMUCS_MODELS, RAW_LIMIT_DB } from '../server/media/stems.js';
import { makeSongRelease, releaseManifest } from '../server/media/release.js';
import { synthMusicBed } from '../server/media/commercial.js';
import { writeWavStereo } from '../server/media/sound-pass.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const skip = !hasFfmpeg && 'ffmpeg is not installed';

// each stem is its gain times the mix; the gains sum to `total`, so the raw sum misses the master by 20*log10(|1-total|)
const stubRun = gains => async (args, { work, model }) => {
  const mix44 = args[args.length - 1], mix = await decodeStereo(mix44, 44100), out = join(work, model, 'mix'); mkdirSync(out, { recursive: true });
  for (const n of stemNamesFor(model)) writeFileSync(join(out, `${n}.wav`), floatWav(mix.map(x => x * (gains[n] ?? 0)), 44100));
};
const FAIL6 = { vocals: 0.5, drums: 0.1, bass: 0.1, guitar: 0.0001, piano: 0.0001, other: 0.1 };      // sums to 0.8: about -14 dB
const PASS4 = { vocals: 0.4, drums: 0.3, bass: 0.2, other: 0.1 };                                      // sums to 1: exact

function song(dir, seconds = 8) {
  const f = join(dir, 'bed.wav'); writeFileSync(f, writeWavStereo(synthMusicBed(seconds, { bpm: 120, seed: 9 })));
  const master = join(dir, 'master.wav');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', f, '-ar', '44100', '-c:a', 'pcm_s24le', master], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr)); return master;
}

test('R10: raw sum below the gate is needs_review, not ok; the failing stems are named and the files are kept', { skip, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-gate-'));
  try {
    const input = song(dir);
    const r = await splitStems({ input, packageDir: dir, base: 'fx', cfg: { ...demucsConfig(), model: 'htdemucs_6s', run: stubRun(FAIL6) } });
    assert.ok(r.separation.rawResidualDb > RAW_LIMIT_DB, `raw residual ${r.separation.rawResidualDb} misses the ${RAW_LIMIT_DB} dB gate`);
    assert.equal(r.separation.rawOk, false);
    assert.equal(r.ok, false, 'a failed raw gate is not ok');
    assert.equal(r.status, 'needs_review'); assert.equal(r.needsReview, true);
    assert.ok(r.failingStems.includes('guitar') && r.failingStems.includes('piano') && r.failingStems.includes('other'), r.failingStems.join(','));
    assert.ok(!r.failingStems.includes('vocals'));
    assert.ok(r.problems.some(p => /needs review/.test(p) && /guitar/.test(p)));
    for (const f of r.files) assert.ok(existsSync(join(dir, f.name)), `${f.name} kept`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R10: a split that passes its raw gate is still ok', { skip, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-gate-ok-'));
  try {
    const r = await splitStems({ input: song(dir), packageDir: dir, base: 'fx', cfg: { ...demucsConfig(), model: 'htdemucs', run: stubRun(PASS4) } });
    assert.equal(r.separation.rawOk, true); assert.equal(r.ok, true, r.problems.join('; ')); assert.equal(r.status, 'ok'); assert.deepEqual(r.failingStems, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R10: the release is needs_review (ok false) when the stems miss the gate, with the files kept and the manifest saying so', { skip, timeout: 300_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-gate-rel-'));
  try {
    const out = join(dir, 'pkg');
    const r = await makeSongRelease({ source: song(dir, 32), song: { id: 'fx', title: 'Fixture', instrumental: true, bpm: 120 }, outDir: out, base: 'fx', lyricVideo: false,
      stems: { cfg: { ...demucsConfig(), model: 'htdemucs_6s', run: stubRun(FAIL6) } } });
    assert.equal(r.ok, false);
    assert.equal(r.status, 'needs_review');
    assert.deepEqual(r.needsReview.stems.sort(), ['guitar', 'other', 'piano']);
    assert.equal(r.stems.separation.rawOk, false);
    assert.ok(r.files.filter(f => f.stem).length >= 7 && r.files.filter(f => f.stem).every(f => existsSync(join(out, f.name))), 'stems kept');
    const m = releaseManifest(r, { title: 'Fixture' }); assert.equal(m.ok, false); assert.equal(m.status, 'needs_review');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R10: the default model is a known four-stem model, and with no model named the default is flagged as such', () => {
  assert.ok(DEMUCS_MODELS.includes(DEMUCS_MODEL));
  assert.equal(stemNamesFor(DEMUCS_MODEL).length, 4);
  assert.equal(demucsConfig({ CHANDRA_DEMUCS_PY: 'E:/v/Scripts/python.exe' }).modelIsDefault, true);
  assert.equal(demucsConfig({ CHANDRA_DEMUCS_PY: 'E:/v/Scripts/python.exe', CHANDRA_DEMUCS_MODEL: 'htdemucs' }).modelIsDefault, false);
});
