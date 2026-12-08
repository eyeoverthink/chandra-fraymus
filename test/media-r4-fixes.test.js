// R4 media fixes (audit 2026-12-07, clients 4 and 6): the commercial script is fitted to the voice actually used
// (faster within 1.08×, else shortened and re-voiced), the 15 s cut is planned before drawing and its failure never
// costs the full-length spots; a song bed keeps its known tempo and a sung bed is cut under the voice; the product is
// shown (a picture with its plain background removed, or a kit prop the brief names); packages are reviewed, approved
// (signed) and zipped; a song release is one call. CPU only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createCanvas } from '@napi-rs/canvas';
import { fitPlan, shortenLine, fitVoicedLines, voicedSeconds, FIT } from '../server/media/commercial-fit.js';
import { commercialScript, makeCommercial, musicBed, knownTempo, synthMusicBed, productNoun, SUNG_BED_EQ } from '../server/media/commercial.js';
import { writeWav } from '../server/media/flat/audio.js';
import { writeWavStereo } from '../server/media/sound-pass.js';
import { findProp, PROPS, PRODUCT_PROPS } from '../server/media/flat/props.js';
import { removeBackground, opaqueBox, loadProduct, productBox } from '../server/media/flat/product.js';
import { shotSvg } from '../server/media/flat/scene.js';
import { LAYOUT } from '../server/media/flat/kit.js';
import { writePackageManifest, commercialManifest, installPackageRoutes, outDirOf, captionPreview } from '../server/media/creation-package.js';
import { speechLike } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const tmp = () => mkdtempSync(join(tmpdir(), 'r4media-'));
const words = s => s.trim().split(/\s+/).length;
/** A voice that speaks 0.42 s a word (slower than FLAT_PACE, like the SAPI voice in the audit). */
const slowVoice = dir => async (text, i, attempt) => { const p = join(dir, `l${i}-${attempt}.wav`); writeFileSync(p, writeWav(speechLike(0.42 * words(text) + 0.15, { seed: i + 1 + attempt * 13 }))); return p; };

test('fitPlan: fits at 1.0, speeds up within 1.08, else says how much voice must go', () => {
  assert.deepEqual(fitPlan([2, 2, 2], 15).tempo, 1);
  const a = fitPlan(Array(9).fill(2.95), 30); assert.equal(a.fits, true); assert.ok(a.tempo > 1 && a.tempo <= FIT.maxTempo, `tempo ${a.tempo}`);
  const b = fitPlan(Array(9).fill(3.4), 30); assert.equal(b.fits, false); assert.ok(b.over > 0);
  // the hold the cut-down needs is in the budget: lead + lines + gaps + 1.5 s + margin
  assert.equal(fitPlan([10, 10, 6.4], 30).fits, true); assert.equal(fitPlan([10, 10, 8.5], 30).tempo > 1, true);
});

test('shortenLine: fillers and -ly adverbs, then a trailing clause, then a trailing phrase; the brand and numbers stay', () => {
  assert.equal(shortenLine('Every morning the city traffic really eats an hour of your life.'), 'Every morning the city traffic eats an hour of your life.');
  assert.equal(shortenLine('We ship them the same day, so they arrive fresh.'), 'We ship them the same day, they arrive fresh.');
  assert.equal(shortenLine('We ship them the same day, they arrive fresh.'), 'We ship them the same day.');
  assert.equal(shortenLine('Grind, pour, and the whole kitchen smells like a cafe.'), null, 'a head under three words is not left');
  assert.equal(shortenLine('Glide past the queue at twenty miles an hour.'), 'Glide past the queue.');
  const b = shortenLine('Meet Northlight, the electric bike built for the commute.', { protect: ['Northlight'] });
  assert.match(b, /Northlight/); assert.ok(words(b) < 9);
  assert.equal(shortenLine('Members save 2000 pounds.'), null, 'numbers and short lines are left alone');
  assert.ok(!/\?$/.test(shortenLine('Why wait in traffic every single day?') || ''), 'never ends on a question mark');
});

test('a script too long for the voice is fitted before drawing: shortened, re-voiced, the end card held, the 15 s cut planned', async () => {
  const dir = tmp();
  try {
    const shots = commercialScript({ title: 'Northlight', shots: [
      { say: 'Every morning the city traffic really eats an hour of your life.', where: 'city', show: ['car'], who: ['nilo'] },
      { say: 'Horns, queues and red lights, all before your coffee.', where: 'city', show: ['car'], who: ['nilo'] },
      { say: 'Meet Northlight, the electric bike built for the commute.', where: 'city', show: ['logo'], who: ['nilo'] },
      { say: 'Glide past the queue at twenty miles an hour.', where: 'city', show: ['gust'], who: ['nilo'] },
      { say: 'No sweat, no parking fees, no waiting for the bus.', where: 'city', show: ['coin'], who: ['zee'] },
      { say: 'Plug it in at home and it is completely full by breakfast.', where: 'room', show: ['lightbulb'], who: ['dot'] },
      { say: 'One charge carries you through the whole working week.', where: 'field', show: ['chart'], who: ['bru'] },
      { say: 'It folds in seconds and fits beside your desk.', where: 'room', show: ['bike'], who: ['nilo'] },
      { say: 'Northlight. Ride home early. Test ride one this weekend.', where: 'sunset', show: ['logo'], who: ['nilo'] },
    ] }, { seconds: 30, brand: { name: 'Northlight', logo: 'logo.png' }, briefText: 'Northlight e-bikes for commuters' }).shots;
    const before = shots.reduce((s, x) => s + 0.42 * words(x.say) + 0.15, 0);
    assert.ok(before > 30, `the synthetic voice runs ${before.toFixed(1)} s: too long, as in the audit`);
    const steps = [];
    const r = await fitVoicedLines({ shots, voiceLine: slowVoice(dir), seconds: 30, cutSeconds: 15, workDir: dir, protect: ['Northlight'], onStep: s => steps.push(s) });
    assert.equal(r.ok, true, r.fit.reason);
    assert.ok(r.fit.rounds.length > 0 && steps.length > 0, 'lines were shortened and voiced again');
    assert.ok(r.fit.tempo >= 1 && r.fit.tempo <= FIT.maxTempo);
    const voiced = r.lineWavs.reduce((s, w) => s + voicedSeconds(w), 0);
    assert.ok(FIT.lead + voiced + FIT.gap * (r.shots.length - 1) + FIT.minHold <= 30 + 1e-6, `voiced ${voiced.toFixed(2)} s + gaps + 1.5 s hold fits 30 s`);
    assert.equal(r.fit.cut.ok, true, r.fit.cut.reason); assert.ok(r.fit.cut.endHold >= 1.5, `end card holds ${r.fit.cut.endHold} s`);
    assert.ok(r.shots.every(s => s.say.includes('Northlight') || !shots.find(o => o.say.includes('Northlight') && o === s)), 'the brand is kept');
    assert.match(r.shots.at(-1).say, /Northlight/);
    if (r.fit.tempo > 1) assert.ok(r.lineWavs.every(w => /-x1\.\d{3}\.wav$/.test(w)), 'sped-up copies are what the renderer gets');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a cut-down that cannot be made is reported on its own and the full-length spot is kept', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = tmp();
  try {
    const s = commercialScript({ title: 'Brewhaus', shots: [
      { say: 'Mornings start slow without good coffee.', where: 'room', show: ['cup'], who: ['nilo'] },
      { say: 'Brewhaus roasts fresh beans every week.', where: 'city', show: ['cup'], who: ['bru'] },
      { say: 'Brewhaus. Better mornings start today.', where: 'sunset', show: ['logo'], who: ['nilo'] },
    ] }, { seconds: 10, briefText: 'Brewhaus coffee' });
    const wavs = s.shots.map((x, i) => { const p = join(dir, `v${i}.wav`); writeFileSync(p, writeWav(speechLike(2.2, { seed: i + 3 }))); return p; });
    // a 4 s cut of a 10 s spot cannot keep whole lines and the end card: planSpotCut throws inside
    const r = await makeCommercial({ title: 'Brewhaus', shots: s.shots, lineWavs: wavs, seconds: 10, shapes: ['1:1'], outDir: dir, base: 'brew', cutSeconds: 4, fps: 10 });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.equal(r.cutdownOk, false); assert.match(r.cutdownProblems[0], /cut-down could not be made/);
    assert.ok(existsSync(join(dir, 'brew-1x1.mp4')) && existsSync(join(dir, 'brew.srt')), 'the full spot and its captions are on disk');
    const m = commercialManifest(r, { title: 'Brewhaus' });
    assert.equal(m.ok, true); assert.equal(m.cutdownOk, false); assert.ok(m.notes.some(n => /failed on its own/.test(n)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the song bed uses the tempo the song record knows (not re-detected); a sung bed is cut at 1–4 kHz and ducked harder', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  assert.equal(knownTempo({ plan: { bpm: 128 }, check: { tempoMatches: true, analysis: { tempo: { bpm: 85.6 } } } }), 128);
  assert.equal(knownTempo({ plan: { bpm: 120 }, check: { tempoMatches: false, analysis: { tempo: { bpm: 96.04 } } } }), 96.04);
  assert.equal(knownTempo({ plan: {} }), null);
  const dir = tmp();
  try {
    const song = join(dir, 'song.wav'); writeFileSync(song, writeWavStereo(synthMusicBed(40, { bpm: 128, seed: 9 })));
    const sung = await musicBed({ music: song, seconds: 30, workDir: dir, song: { bpm: 128, vocals: true } });
    assert.equal(sung.bpm, 128); assert.equal(sung.tempoFrom, "the song's record");
    assert.equal(sung.duck, 'hard'); assert.ok(sung.extraUnderLU > 0); assert.match(sung.treatment, /1–4 kHz/); assert.match(sung.file, /bed-sung-eq\.wav$/);
    assert.match(SUNG_BED_EQ, /f=1400.*f=2800/);
    const instr = join(dir, 'instr.wav'); writeFileSync(instr, writeWavStereo(synthMusicBed(40, { bpm: 128, seed: 4 })));
    const pref = await musicBed({ music: song, seconds: 30, workDir: dir, song: { bpm: 128, vocals: true, instrumental: instr } });
    assert.equal(pref.vocals, false); assert.equal(pref.duck, true); assert.match(pref.treatment, /instrumental/); assert.equal(pref.source, 'instr.wav');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the product: kit props for what commercials sell, picked from the brief\'s nouns, on the hero shot and the end card', async () => {
  for (const p of ['bike', 'phone', 'bottle', 'shoe', 'parcel', 'cup', 'laptop']) assert.ok(PROPS[p], p);
  assert.ok(PRODUCT_PROPS.includes('car'));
  assert.equal(findProp('e-bikes'), 'bike'); assert.equal(findProp('sneakers'), 'shoe'); assert.equal(findProp('smartphone'), 'phone'); assert.equal(findProp('coffee'), 'cup'); assert.equal(findProp('package'), 'parcel');
  assert.equal(productNoun('Northlight e-bikes for city commuters'), 'bike');
  // every new prop draws as valid SVG
  const { loadImage } = await import('@napi-rs/canvas');
  for (const p of ['bike', 'phone', 'bottle', 'shoe', 'parcel', 'cup', 'laptop']) await loadImage(Buffer.from(shotSvg({ setting: 'city', props: [p], cast: [{ who: 'nilo', feel: 'happy', act: 'idle' }], camera: 'still', label: '', say: '' }, 0.5, { format: '16:9', dur: 2 })));
  const c = commercialScript({ shots: [
    { say: 'City traffic eats a whole hour of every single morning.', where: 'city', show: ['car'], who: ['nilo'] },
    { say: 'Glide past the long queue on two quiet wheels instead.', where: 'city', show: ['gust'], who: ['nilo'] },
    { say: 'Meet Northlight, built for the commute and charged at home.', where: 'city', show: ['gust'], who: ['nilo'] },
    { say: 'Northlight. Ride home early. Book a test ride this weekend.', where: 'sunset', show: ['logo'], who: ['nilo'] },
  ] }, { seconds: 15, brand: { name: 'Northlight', logo: 'logo.png' }, briefText: 'Northlight e-bikes for commuters' });
  assert.equal(c.ok, true, c.reason);
  assert.equal(c.product.prop, 'bike'); assert.equal(c.product.hero, 3, 'the first line naming the brand is the hero');
  // the hero shows the bike as a scene prop; the end card shows it in its own product box (endcard.js), not as a prop
  assert.ok(c.shots[2].props.includes('bike') && c.shots[3].productProp === 'bike' && c.shots[3].endCard && !c.shots[3].props.length);
  const withPic = commercialScript({ shots: c.shots.map(s => ({ say: s.say, where: s.setting, show: s.props, who: s.cast.map(m => m.who) })) }, { seconds: 15, brand: { name: 'Northlight', logo: 'logo.png', product: 'bike.png' }, briefText: 'Northlight e-bikes' });
  assert.ok(withPic.shots[2].product && withPic.shots.at(-1).product, 'the product picture is on the hero and the end card');
  assert.ok(withPic.shots[2].cast.every(m => m.at !== 'center'), 'the cast stands beside the product');
  // the product box stands on the ground line, centred, smaller on the end card (under the logo)
  const b = productBox('16:9', 1920, 1080, 2, { ground: LAYOUT['16:9'].ground }), e = productBox('16:9', 1920, 1080, 2, { ground: LAYOUT['16:9'].ground, endCard: true });
  assert.equal(b.cx, 960); assert.equal(b.bottom, 1080 * LAYOUT['16:9'].ground); assert.ok(e.size < b.size);
});

test('product picture: a plain background is removed on the CPU (a white label inside survives); transparency is kept as it is', async () => {
  const w = 60, h = 40, d = new Uint8ClampedArray(w * h * 4).fill(255);
  const px = (x, y, rgb) => { const i = (y * w + x) * 4; d[i] = rgb[0]; d[i + 1] = rgb[1]; d[i + 2] = rgb[2]; };
  for (let y = 10; y < 30; y++) for (let x = 15; x < 45; x++) px(x, y, [200, 30, 30]);           // a red product
  for (let y = 16; y < 24; y++) for (let x = 24; x < 36; x++) px(x, y, [255, 255, 255]);         // its white label
  const r = removeBackground(d, w, h);
  assert.equal(r.plain, true); assert.deepEqual(r.background, [255, 255, 255]);
  assert.equal(d[(0 * w + 0) * 4 + 3], 0, 'the border is gone');
  assert.equal(d[(20 * w + 30) * 4 + 3], 255, 'the white label inside the product is kept');
  assert.deepEqual(opaqueBox(d, w, h), { x: 15, y: 10, w: 30, h: 20 });
  const dir = tmp();
  try {
    const cv = createCanvas(300, 200), g = cv.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 300, 200); g.fillStyle = '#2f86d6'; g.fillRect(100, 40, 100, 140);
    const f = join(dir, 'pack.png'); writeFileSync(f, cv.toBuffer('image/png'));
    const p = await loadProduct(f); assert.match(p.method, /plain background removed/); assert.equal(p.width, 100); assert.equal(p.height, 140);
    const t = createCanvas(100, 100), tg = t.getContext('2d'); tg.fillStyle = '#e63946'; tg.beginPath(); tg.arc(50, 50, 30, 0, 7); tg.fill();
    const f2 = join(dir, 'alpha.png'); writeFileSync(f2, t.toBuffer('image/png'));
    assert.equal((await loadProduct(f2)).method, 'its own transparency');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** The names and CRCs a stored zip's central directory lists. */
function zipEntries(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])), n = buf.readUInt16LE(end + 10); let at = buf.readUInt32LE(end + 16); const out = [];
  for (let i = 0; i < n; i++) { const len = buf.readUInt16LE(at + 28), size = buf.readUInt32LE(at + 24); out.push({ name: buf.slice(at + 46, at + 46 + len).toString('utf8'), size }); at += 46 + len + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32); }
  return out;
}

test('package routes: manifest with measured numbers and captions preview, files served, a stored zip of the package, a signed approval that notices a change', async () => {
  const id = `make-test${Date.now().toString(36)}`, out = outDirOf(id); mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'spot-16x9.mp4'), Buffer.alloc(2048, 7)); writeFileSync(join(out, 'spot-16x9-15s.mp4'), Buffer.alloc(1024, 9));
  writeFileSync(join(out, 'spot.srt'), '1\n00:00:00,250 --> 00:00:01,100\nMeet Northlight\n\n2\n00:00:01,100 --> 00:00:02,000\nthe bike\n');
  const r = { ok: true, seconds: 30, cutdownOk: true, cutdownProblems: [], problems: [], shapes: { '16:9': { file: 'spot-16x9.mp4', seconds: 30, measured: { integrated: -14, truePeak: -1.5, lra: 3 }, passed: true } },
    cutdown: { seconds: 15, shapes: { '16:9': { file: 'spot-16x9-15s.mp4', seconds: 15, measured: { integrated: -14.1, truePeak: -3, lra: 2 }, loudnessOk: true, lengthOk: true } } }, captions: { srt: 'spot.srt', vtt: 'missing.vtt' }, music: { kind: 'synth' } };
  const m = writePackageManifest(out, commercialManifest(r, { title: 'Northlight', job: id }));
  assert.deepEqual(m.files.map(f => f.name), ['spot-16x9.mp4', 'spot-16x9-15s.mp4', 'spot.srt'], 'a file not on disk is not listed');
  assert.deepEqual(captionPreview(readFileSync(join(out, 'spot.srt'), 'utf8')).map(c => c.text), ['Meet Northlight', 'the bike']);
  const app = express(); app.use(express.json()); installPackageRoutes(app);
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const pkg = await (await fetch(`${base}/api/studio/create/${id}/package`)).json();
    assert.equal(pkg.kind, 'commercial'); assert.equal(pkg.files[0].measured.integrated, -14); assert.equal(pkg.files[1].measured.truePeak, -3);
    assert.equal(pkg.captionsPreview['spot.srt'].length, 2); assert.equal(pkg.approval, null);
    const f = await fetch(`${base}/api/studio/create/${id}/files/spot-16x9.mp4`); assert.equal(f.status, 200); assert.equal((await f.arrayBuffer()).byteLength, 2048);
    assert.equal((await fetch(`${base}/api/studio/create/${id}/files/..%2F..%2Fdb.sqlite`)).status, 404);
    assert.equal((await fetch(`${base}/api/studio/create/${id}/files/other.mp4`)).status, 404, 'only the package\'s own files');
    assert.equal((await fetch(`${base}/api/studio/create/not-a-job/package`)).status, 400);
    const ap = await (await fetch(`${base}/api/studio/create/${id}/approve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ by: 'client', note: 'ship it' }) })).json();
    assert.equal(ap.ok, true); assert.equal(ap.approval.approved, true); assert.equal(ap.approval.intact, true); assert.equal(ap.approval.signed, true); assert.equal(ap.approval.files, 3);
    const z = await fetch(`${base}/api/studio/create/${id}/package.zip`);
    assert.equal(z.status, 200); assert.equal(z.headers.get('content-type'), 'application/zip'); assert.match(z.headers.get('content-disposition'), /northlight-package\.zip/);
    const entries = zipEntries(Buffer.from(await z.arrayBuffer()));
    assert.deepEqual(entries.map(e => e.name), ['spot-16x9.mp4', 'spot-16x9-15s.mp4', 'spot.srt', 'package.json', 'approval.json']);
    assert.equal(entries[0].size, 2048);
    writeFileSync(join(out, 'spot-16x9.mp4'), Buffer.alloc(2048, 8));
    const after = await (await fetch(`${base}/api/studio/create/${id}/package`)).json();
    assert.equal(after.approval.intact, false); assert.deepEqual(after.approval.changed, ['spot-16x9.mp4']);
  } finally { srv.close(); rmSync(join(out, '..'), { recursive: true, force: true }); }
});

test('song release in one call: master, the lossless original kept, 15/30 s cuts as audio and 9:16 videos, lyric video, verified clearance', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const { makeSongRelease, releaseManifest } = await import('../server/media/release.js');
  const dir = tmp();
  try {
    const src = join(dir, 'song.wav'); writeFileSync(src, writeWavStereo(synthMusicBed(36, { bpm: 128, seed: 21 })));
    const lyrics = '[Verse]\nTwo wheels and the open road\nThe wind is all I know\n[Chorus]\nRide on, ride on\nAll the way home';
    const r = await makeSongRelease({ source: src, outDir: join(dir, 'out'), base: 'two-wheels', song: { id: 'music-test', title: 'Two Wheels', lyrics, bpm: 128, seed: 7 } });
    assert.equal(r.ok, true, r.problems.join('; '));
    const names = r.files.map(f => f.name);
    for (const n of ['two-wheels.wav', 'two-wheels.mp3', 'two-wheels.m4a', 'two-wheels-generated.wav', 'two-wheels-15s.wav', 'two-wheels-15s.m4a', 'two-wheels-30s.wav', 'two-wheels-30s.m4a',
      'two-wheels-15s-9x16.mp4', 'two-wheels-30s-9x16.mp4', 'two-wheels-lyric-16x9.mp4', 'two-wheels-lyric-9x16.mp4', 'two-wheels.clearance.json']) assert.ok(names.includes(n), `${n} in the package`);
    assert.equal(r.lossless, 'two-wheels-generated.wav');
    assert.deepEqual(readFileSync(join(dir, 'out', r.lossless)), readFileSync(src), 'the generated file is kept byte for byte');
    for (const s of [15, 30]) {
      const v = r.files.find(f => f.name === `two-wheels-${s}s-9x16.mp4`);
      assert.ok(Math.abs(v.seconds - s) < 0.05, `${s} s video is ${v.seconds} s`); assert.equal(v.shape, '9:16');
      assert.ok(Math.abs(v.measured.integrated + 14) <= 1 && v.measured.truePeak <= -1, `${s} s video ${JSON.stringify(v.measured)}`);
      const p = JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'json', join(dir, 'out', v.name)], { encoding: 'utf8' }).stdout).streams.find(x => x.width);
      assert.deepEqual([p.width, p.height], [1080, 1920]);
    }
    assert.equal(r.verify.ok, true, r.verify.problems?.join('; ')); assert.equal(r.clearance.files, r.files.length - 1, 'every file but the clearance itself is signed');
    assert.ok(r.notes.some(n => /lossless file the song was generated as is kept/.test(n)));
    const m = releaseManifest(r, { title: 'Two Wheels' }); assert.equal(m.kind, 'release'); assert.equal(m.files.length, r.files.length);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
