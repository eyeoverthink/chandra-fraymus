// Stems (server/media/stems.js; R6 media audit 2026-12-08, client 6 Vanta gap 1): a master split by Demucs htdemucs on
// the CPU into vocals / drums / bass / other (+ the instrumental), each a 32-bit float WAV at the master's rate, measured,
// and the four summed back against the master with at most −30 dB of residual. The fast tests need nothing installed;
// the slow ones skip cleanly when Demucs is not (CHANDRA_DEMUCS_PY names the venv's python).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demucsConfig, demucsAvailable, insideDir, nullResidualDb, floatWav, decodeStereo, splitStems, STEM_NAMES, STEMS_FOR, stemNamesFor, NULL_LIMIT_DB, RAW_LIMIT_DB, DEMUCS_MODEL, DEMUCS_MODELS, DEMUCS_SHIFTS, DEMUCS_OVERLAP, hfRepoName, sdrDb } from '../server/media/stems.js';
import { multitrackSources } from './helpers/multitrack.js';
import { synthMusicBed } from '../server/media/commercial.js';
import { writeWavStereo } from '../server/media/sound-pass.js';
import { writeWav } from '../server/media/flat/audio.js';
import { makeSongRelease } from '../server/media/release.js';
import { verifyClearance } from '../server/media/clearance.js';
import { speechLike } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const avail = await demucsAvailable();
const noDemucs = !hasFfmpeg ? 'ffmpeg is not installed' : !avail.ok ? `Demucs is not installed here (${avail.reason})` : false;

test('demucsConfig: the venv python and model cache come from the environment, CPU unless cuda is named', () => {
  const c = demucsConfig({ CHANDRA_DEMUCS_PY: 'E:/venvs/demucs/Scripts/python.exe' });
  assert.equal(c.python, 'E:/venvs/demucs/Scripts/python.exe');
  assert.equal(c.models.replace(/\\/g, '/'), 'E:/venvs/demucs/models');
  assert.equal(c.device, 'cpu'); assert.equal(c.download, false);
  assert.equal(demucsConfig({ CHANDRA_DEMUCS_PY: '/x/bin/python', CHANDRA_DEMUCS_MODELS: '/m', CHANDRA_DEMUCS_DEVICE: 'cuda' }).device, 'cuda');
  assert.equal(demucsConfig({ CHANDRA_DEMUCS_DEVICE: 'rm -rf /' }).device, 'cpu');
});

test('insideDir, nullResidualDb, floatWav: the pure pieces', () => {
  assert.equal(insideDir('/pkg/a.wav', '/pkg'), true);
  assert.equal(insideDir('/pkg/sub/a.wav', '/pkg'), true);
  assert.equal(insideDir('/pkg', '/pkg'), false);
  assert.equal(insideDir('/pkg/../etc/passwd', '/pkg'), false);
  assert.equal(insideDir('/other/a.wav', '/pkg'), false);
  const ref = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 7));
  const half = ref.map(x => x / 2);
  assert.equal(nullResidualDb(ref, [half, half]), -Infinity);
  assert.ok(Math.abs(nullResidualDb(ref, [half]) - 10 * Math.log10(0.25)) < 1e-6, 'half missing is −6 dB');
  const b = floatWav(Float32Array.from([0.5, -0.25, 1.5, -2]), 48000);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.equal(b.readUInt16LE(20), 3, 'IEEE float'); assert.equal(b.readUInt16LE(34), 32);
  assert.equal(b.readFloatLE(44 + 8), 1.5, 'a float stem keeps samples over full scale');
});

test('splitStems refuses an input outside the package folder before anything runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-guard-'));
  try {
    const outside = join(tmpdir(), 'not-in-package.wav');
    await assert.rejects(splitStems({ input: outside, packageDir: dir }), /inside the package folder/);
    await assert.rejects(splitStems({ input: join(dir, '..', 'x.wav'), packageDir: dir }), /inside the package folder/);
    writeFileSync(join(dir, 'm.wav'), floatWav(new Float32Array(10), 48000));
    await assert.rejects(splitStems({ input: join(dir, 'm.wav'), packageDir: dir, base: '../evil' }), /plain file stem/);
    // Demucs missing: a clear reason, never a crash
    const none = await demucsAvailable({ python: join(dir, 'no-python.exe'), models: dir, device: 'cpu' });
    assert.equal(none.ok, false); assert.match(none.reason, /not installed/);
    await assert.rejects(splitStems({ input: join(dir, 'm.wav'), packageDir: dir, cfg: { python: join(dir, 'no-python.exe'), models: dir, device: 'cpu' } }), /not installed/);
    // cuda is refused (the GPU lease is not taken here), before Python is even looked for
    const cuda = demucsConfig({ CHANDRA_DEMUCS_PY: join(dir, 'no-python.exe'), CHANDRA_DEMUCS_DEVICE: 'cuda' });
    await assert.rejects(splitStems({ input: join(dir, 'm.wav'), packageDir: dir, cfg: cuda }), /CHANDRA_DEMUCS_DEVICE=cuda is refused: a GPU split must hold the GPU lease/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A 12 s fixture song in `dir`: the synthesised bed (drums, bass, chords, pluck) and a speech-like voice on top, 48 kHz. */
function fixtureSong(dir, seconds = 12) {
  const bed = synthMusicBed(seconds, { bpm: 120, seed: 9 }), bedFile = join(dir, 'fx-bed.wav'); writeFileSync(bedFile, writeWavStereo(bed));
  const voice = speechLike(seconds - 1, { rate: 24000, seed: 4 }), voiceFile = join(dir, 'fx-voice.wav'); writeFileSync(voiceFile, writeWav(voice));
  const master = join(dir, 'master.wav');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', bedFile, '-i', voiceFile, '-filter_complex', '[0:a]volume=0.5[b];[1:a]aresample=48000,pan=stereo|c0=c0|c1=c0,adelay=500|500,volume=0.55[v];[b][v]amix=inputs=2:normalize=0:duration=first[m]', '-map', '[m]', '-ar', '48000', '-c:a', 'pcm_s24le', master], { windowsHide: true });
  assert.equal(r.status, 0, String(r.stderr));
  return { master, bedFile, voiceFile };
}
const corr = (a, b) => { let ab = 0, aa = 0, bb = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; } return ab / Math.sqrt(aa * bb || 1); };

test('slow: Demucs stems — four float WAVs at the master rate that sum back to it (residual ≤ −30 dB), measured, vocals found', { skip: noDemucs, timeout: 20 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-'));
  try {
    const { master, voiceFile, bedFile } = fixtureSong(dir);
    const r = await splitStems({ input: master, packageDir: dir, base: 'fx' });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.deepEqual(r.files.map(f => f.stem), [...STEM_NAMES, 'instrumental']);
    assert.ok(!readdirSync(dir).some(n => n.startsWith('.stems-')), 'the work folder is gone');
    // the null test, independently: decode the files as written and sum them
    const ref = await decodeStereo(master, 48000), parts = [];
    for (const n of STEM_NAMES) {
      const f = join(dir, `fx-stem-${n}.wav`), b = readFileSync(f);
      assert.equal(b.readUInt16LE(20), 3, `${n} is float`); assert.equal(b.readUInt32LE(24), 48000, `${n} is at the master's rate`);
      const x = await decodeStereo(f, 48000); assert.equal(x.length, ref.length, `${n} is as long as the master`); parts.push(x);
    }
    const res = nullResidualDb(ref, parts);
    assert.ok(res <= NULL_LIMIT_DB, `stems sum back with ${res.toFixed(1)} dB of residual`);
    assert.ok(r.null.residualDb <= NULL_LIMIT_DB && r.null.ok);
    assert.ok(Number.isFinite(r.separation.rawResidualDb), 'the separation\'s own residual is reported');
    // the instrumental is the master without the vocals
    const inst = await decodeStereo(join(dir, 'fx-instrumental.wav'), 48000);
    assert.ok(nullResidualDb(ref, [inst, parts[0]]) <= NULL_LIMIT_DB);
    // loudness-checked: every file measured, none clips
    for (const f of r.files) { assert.ok(Number.isFinite(f.measured.integrated), `${f.name} measured`); assert.equal(f.truePeakOk, true, `${f.name}: ${f.measured.truePeak} dBTP`); }
    // real separation, not a copy: the vocal stem follows the voice, the instrumental follows the bed
    const mono = x => { const m = new Float32Array(x.length / 2); for (let i = 0; i < m.length; i++) m[i] = (x[2 * i] + x[2 * i + 1]) / 2; return m; };
    const voice = mono(await decodeStereo(voiceFile, 48000)), delayed = new Float32Array(ref.length / 2); delayed.set(voice.subarray(0, delayed.length - 24000), 24000);
    const bed = mono(await decodeStereo(bedFile, 48000)), vox = mono(parts[0]), instM = mono(inst);
    const cv = corr(vox, delayed), cb = corr(vox, bed), ib = corr(instM, bed);
    r.fixture = { voiceCorr: +cv.toFixed(3), bedCorr: +cb.toFixed(3), instBedCorr: +ib.toFixed(3) };
    assert.ok(cv > cb, `the vocal stem follows the voice (${cv.toFixed(2)}) more than the bed (${cb.toFixed(2)})`);
    assert.ok(ib > 0.8, `the instrumental follows the bed (${ib.toFixed(2)})`);
    console.log('[stems]', JSON.stringify({ null: r.null, separation: r.separation, fixture: r.fixture }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('slow: a release with stems: the stems are in the manifest and the signed clearance, and the notes give the null residual', { skip: noDemucs, timeout: 20 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-release-'));
  try {
    const { master } = fixtureSong(dir, 32);
    const out = join(dir, 'pkg');
    const r = await makeSongRelease({ source: master, song: { id: 'fx', title: 'Fixture', instrumental: true, bpm: 120 }, outDir: out, base: 'fx', lyricVideo: false, stems: true });
    assert.equal(r.ok, true, r.problems.join('; '));
    const stems = r.files.filter(f => f.stem);
    assert.deepEqual(stems.map(f => f.stem), [...STEM_NAMES, 'instrumental']);
    for (const f of stems) { assert.ok(existsSync(join(out, f.name))); assert.ok(Number.isFinite(f.measured?.integrated)); }
    assert.ok(r.stems.null.residualDb <= NULL_LIMIT_DB);
    const clearance = JSON.parse(readFileSync(join(out, 'fx.clearance.json'), 'utf8'));
    for (const f of stems) assert.ok(clearance.files.some(c => c.path === f.name || String(c.path).endsWith(f.name) || c.name === f.name), `${f.name} is in the clearance`);
    assert.equal(verifyClearance(clearance, { dir: out }).ok, true);
    assert.ok(r.notes.some(n => /Stems split by Demucs htdemucs/.test(n)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a release that asks for stems where Demucs is not installed says so as a problem (the rest is still made)', { skip: !hasFfmpeg && 'ffmpeg is not installed', timeout: 10 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-none-'));
  try {
    const { master } = fixtureSong(dir, 32);
    const r = await makeSongRelease({ source: master, song: { id: 'fx', title: 'Fixture', instrumental: true, bpm: 120 }, outDir: join(dir, 'pkg'), base: 'fx', lyricVideo: false, stems: { cfg: { python: join(dir, 'no-python.exe'), models: dir, device: 'cpu' } } });
    assert.equal(r.ok, false);
    assert.ok(r.problems.some(p => /^stems: Demucs is not installed/.test(p)), r.problems.join('; '));
    assert.ok(r.files.some(f => /master/.test(f.role)) && !r.files.some(f => f.stem));
    // and without `stems` nothing about stems appears (unchanged behaviour)
    const plain = await makeSongRelease({ source: master, song: { id: 'fx', title: 'Fixture', instrumental: true, bpm: 120 }, outDir: join(dir, 'pkg2'), base: 'fx', lyricVideo: false });
    assert.equal(plain.ok, true, plain.problems.join('; ')); assert.equal(plain.stems, undefined); assert.ok(!plain.files.some(f => f.stem));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── R7 (media audit 2026-12-08, Vanta gap 2): the gate is Demucs's own sum; separation quality on a known multitrack ──

test('demucsConfig (R7): model, shifts and overlap from the environment, only known models, bounded settings', () => {
  const c = demucsConfig({ CHANDRA_DEMUCS_PY: 'E:/v/Scripts/python.exe', CHANDRA_DEMUCS_MODEL: 'htdemucs_ft', CHANDRA_DEMUCS_SHIFTS: '2', CHANDRA_DEMUCS_OVERLAP: '0.5' });
  assert.equal(c.model, 'htdemucs_ft'); assert.equal(c.shifts, 2); assert.equal(c.overlap, 0.5);
  const d = demucsConfig({ CHANDRA_DEMUCS_PY: 'E:/v/Scripts/python.exe', CHANDRA_DEMUCS_MODEL: '../../evil', CHANDRA_DEMUCS_SHIFTS: '99', CHANDRA_DEMUCS_OVERLAP: '' });
  assert.equal(d.model, DEMUCS_MODEL); assert.equal(d.shifts, DEMUCS_SHIFTS); assert.equal(d.overlap, DEMUCS_OVERLAP);
  assert.ok(DEMUCS_MODELS.includes(DEMUCS_MODEL));
  assert.equal(hfRepoName('htdemucs'), 'HTDemucs'); assert.equal(hfRepoName('htdemucs_ft'), 'HTDemucs-ft');
  assert.equal(RAW_LIMIT_DB, -30);
  const ref = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 5));
  assert.ok(Math.abs(sdrDb(ref, ref.map(x => x * 0.5)) - 20 * Math.log10(2)) < 1e-6, 'half the source is 6.02 dB SDR');
  assert.equal(sdrDb(ref, ref), Infinity);
});

test('slow: separation quality on a known synthetic multitrack — each stem ≥ 6 dB SDR against its source; the raw gate is reported', { skip: noDemucs, timeout: 30 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-sdr-'));
  try {
    const src = await multitrackSources(dir, { seconds: 20 });
    const r = await splitStems({ input: src.mix, packageDir: dir, base: 'mt' });
    const sdr = {};
    for (const n of STEM_NAMES) sdr[n] = sdrDb(await decodeStereo(src[n], 44100), await decodeStereo(join(dir, `mt-stem-${n}.wav`), 44100));
    console.log('[stems sdr]', JSON.stringify({ sdr, separation: r.separation }));
    for (const n of STEM_NAMES) assert.ok(sdr[n] >= 6, `${n}: ${sdr[n].toFixed(1)} dB SDR`);
    // the gate is on Demucs's own sum: reported, and when it passes the 'other' stem is Demucs's own (not mix − the rest)
    assert.ok(Number.isFinite(r.separation.rawResidualDb)); assert.equal(r.separation.rawLimitDb, RAW_LIMIT_DB);
    assert.equal(r.separation.rawOk, r.separation.rawResidualDb <= RAW_LIMIT_DB);
    const other = r.files.find(f => f.stem === 'other');
    if (r.separation.rawOk) { assert.equal(other.fallback, undefined); assert.equal(r.warnings.length, 0); assert.ok(Math.abs(r.null.residualDb - r.separation.rawResidualDb) < 0.5, 'the files sum back as Demucs made them'); }
    else { assert.match(other.fallback, /mix − vocals − drums − bass/); assert.ok(r.warnings.some(w => /gate -30 dB/.test(w))); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── R9 (media audit 2026-12-08, Vanta gap 2): six stems (htdemucs_6s: guitar and piano), shifts ≥ 2 by default ──────

test('R9: htdemucs_6s is a known model with six stems; the default averages 2 shifts', () => {
  assert.ok(DEMUCS_MODELS.includes('htdemucs_6s'));
  assert.deepEqual(stemNamesFor('htdemucs_6s'), ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']);
  assert.deepEqual(stemNamesFor('htdemucs'), STEM_NAMES); assert.deepEqual(STEMS_FOR.htdemucs_ft, STEM_NAMES);
  assert.equal(hfRepoName('htdemucs_6s'), 'HTDemucs-6s');
  assert.ok(DEMUCS_SHIFTS >= 2);
  assert.equal(demucsConfig({ CHANDRA_DEMUCS_PY: 'E:/v/Scripts/python.exe', CHANDRA_DEMUCS_MODEL: 'htdemucs_6s' }).model, 'htdemucs_6s');
});

const no6s = noDemucs || (!(await demucsAvailable({ ...demucsConfig(), model: 'htdemucs_6s' })).ok && 'the htdemucs_6s model is not in the cache');
test('slow: six stems with htdemucs_6s — six float WAVs and the instrumental, the raw gate on all six, a fallback names every stem it subtracts', { skip: no6s, timeout: 30 * 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stems-6s-'));
  try {
    const src = await multitrackSources(dir, { seconds: 12 });
    const r = await splitStems({ input: src.mix, packageDir: dir, base: 'six', cfg: { ...demucsConfig(), model: 'htdemucs_6s', shifts: 2 } });
    assert.deepEqual(r.files.map(f => f.stem), ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'instrumental']);
    assert.deepEqual(r.separation.stems, ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']); assert.equal(r.separation.shifts, 2);
    for (const f of r.files) assert.ok(existsSync(join(dir, f.name)));
    assert.ok(r.null.ok, `the six files sum back: ${r.null.residualDb} dB`);
    const other = r.files.find(f => f.stem === 'other');
    if (r.separation.rawOk) assert.equal(other.fallback, undefined);
    else { assert.equal(other.fallback, 'mix − vocals − drums − bass − guitar − piano'); assert.match(r.separation.otherMethod, /guitar − piano/); }
    console.log('[stems 6s]', JSON.stringify(r.separation));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
