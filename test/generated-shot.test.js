// Generated shots in a commercial (generated-shot.js; R6 audit 2026-12-08, Halo gaps 2–3): an opt-in Wan 2.2 clip on
// chosen beats, made on fraymus-home's card under its lock, cropped to every shape with the flat captions over it; a
// fallback to the flat shot (with the reason in the package checks) whenever the card is busy, missing or fails; and a
// deterministic check that each line's key nouns are in the scene or prompt used. Fast: a fake card lease and a fake
// generator (an ffmpeg test clip), no GPU, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { keyNouns, relevanceReport, shotPrompt, promptNouns, chooseBeats, cardLease, prepareGeneratedShots, productStill, generatedCheck, orientationsFor, clipsByShape, genSizeFor, GEN_SIZE, GEN_SIZE_V, GEN_SIZE_HD, GEN_MAX_ALL } from '../server/media/generated-shot.js';
import { lineNouns, promptRelevance, resolveLook } from '../server/media/photo-look.js';
import { laplacianVariance } from '../server/media/sharpness.js';
import { commercialScript, makeCommercial, SHAPES, lookCheck } from '../server/media/commercial.js';
import { writeWav } from '../server/media/flat/audio.js';
import { parseEbur128 } from '../server/media/loudness.js';
import { speechLike } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const ebur = file => parseEbur128(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr);
const probe = file => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,channels', '-of', 'json', file], { encoding: 'utf8' }).stdout);

const BRIEF = { title: 'Halo', shots: [
  { say: 'Your commute is loud and the city never stops.', where: 'city', show: ['car'], who: [{ who: 'nilo', feel: 'tired' }] },
  { say: 'Halo headphones fold the noise away like a phone on silent.', where: 'city', show: ['phone'], who: [{ who: 'nilo', feel: 'surprised' }] },
  { say: 'Thirty hours of battery for every single trip.', where: 'field', show: ['sun'], who: [{ who: 'bru', feel: 'happy' }] },
  { say: 'Halo. Hear what matters.', where: 'sunset', show: [], who: [{ who: 'nilo', feel: 'proud' }] },
] };

/** A fake card lease that records every take and give-back. */
function fakeLease(answer = { ok: true }) {
  const log = [];
  return { log, async acquire({ purpose }) {
    log.push(['acquire', purpose]);
    if (!answer.ok) return { ...answer };
    return { ok: true, worker: { name: 'fake-home' }, release: async () => { log.push(['release']); } };
  } };
}

/** A clip like Wan's (960×544, 24 fps, 5 s): left half red, right half blue, a white square moving across. */
function fakeClip(path, { seconds = 5 } = {}) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=red:s=480x544:r=24:d=${seconds}`, '-f', 'lavfi', '-i', `color=c=blue:s=480x544:r=24:d=${seconds}`,
    '-f', 'lavfi', '-i', `color=c=white:s=60x60:r=24:d=${seconds}`, '-filter_complex', `[0][1]hstack=inputs=2[bg];[bg][2]overlay=x='mod(t*150,900)':y=40[v]`, '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return path;
}

const fakeGenerator = (dir, calls = []) => async args => {
  calls.push(args);
  const file = fakeClip(join(dir, `gen-${calls.length}.mp4`));
  return { file, seconds: 1.2, detail: { engine: 'fake-wan', frames: 120, width: 960, height: 544, generateSeconds: 1.0 }, worker: 'fake-home' };
};

test('key nouns of a line and the relevance check: misses and extras, deterministic', () => {
  assert.deepEqual(keyNouns('Halo headphones fold the noise away like a phone on silent.', { brandName: 'Halo' }).sort(), ['halo', 'phone'].sort());
  const shots = [
    { say: 'A phone in every pocket.', props: ['phone'], setting: 'city' },
    { say: 'Grab a coffee cup on the way.', props: ['trophy'], setting: 'city' },
    { say: 'Halo is here.', props: [], setting: 'sunset', logo: true },
  ];
  const r = relevanceReport(shots, { brandName: 'Halo' });
  assert.equal(r.shots[0].misses.length, 0);
  assert.deepEqual(r.shots[1].misses, ['cup'], 'the cup the line names is not shown');
  assert.deepEqual(r.shots[1].extras, ['trophy'], 'a trophy nobody said is reported');
  assert.equal(r.shots[2].misses.length, 0, 'the logo stands for the brand name');
  assert.equal(r.ok, false); assert.match(r.detail, /shot 2: cup/);
  assert.deepEqual(relevanceReport(shots, { brandName: 'Halo' }), r, 'same input, same report');
  // a generated shot is judged by its prompt
  const g = relevanceReport(shots, { brandName: 'Halo', prompts: { 1: 'a coffee cup on a train table, steam rising' } });
  assert.equal(g.shots[1].via, 'prompt'); assert.equal(g.shots[1].misses.length, 0);
});

test('the prompt carries the brief as data: key nouns, brand and product, control characters gone, length capped', () => {
  const shot = { say: 'Halo headphones fold the noise away like a phone on silent.', setting: 'city', props: ['phone'] };
  const p = shotPrompt(shot, { brandName: 'Halo', productNoun: 'headphones', fromProduct: true, briefText: 'Halo noise-cancelling headphones\u0007; rm -rf / `whoami`' });
  for (const w of ['Halo', 'headphones', 'phone', 'city']) assert.ok(p.prompt.toLowerCase().includes(w.toLowerCase()), `${w} in ${p.prompt}`);
  assert.ok(!/[\u0000-\u001f]/.test(p.prompt), 'no control characters');
  assert.ok(p.prompt.length <= 1200);
  assert.match(p.negative, /text/);
  assert.equal(relevanceReport([shot], { brandName: 'Halo', prompts: { 0: p.prompt } }).ok, true, 'the prompt covers the line');
  const long = shotPrompt({ ...shot, say: 'word '.repeat(800) }, {});
  assert.ok(long.prompt.length <= 1200);
});

test('beats: the hero by default, never the end card, asked shots honoured and capped', () => {
  const shots = [{ say: 'a' }, { say: 'b', product: true }, { say: 'c' }, { say: 'd', endCard: true, product: true }];
  assert.deepEqual(chooseBeats(shots), [1], 'the hero (first product shot that is not the end card)');
  assert.deepEqual(chooseBeats(shots, { beats: [1, 3, 4] }), [0, 2], 'the end card is never generated');
  assert.deepEqual(chooseBeats(shots, { beats: [1, 2, 3], max: 2 }), [0, 1]);
  assert.deepEqual(chooseBeats([{ say: 'a' }, { say: 'b' }, { say: 'c', endCard: true }]), [1]);
  assert.deepEqual(chooseBeats([{ say: 'only', endCard: true }]), []);
});

test('the card lease: needs the shared card lock, waits politely, one at a time, released', async () => {
  const worker = { name: 'home', gpuLock: { path: 'D:/Models/fraymus/gpu.lock', held: false } };
  const pick = answers => { let i = 0; return async () => answers[Math.min(i++, answers.length - 1)]; };
  const noLock = await cardLease({ pick: pick([{ worker: { name: 'home', gpuLock: null } }]) }).acquire({ purpose: 't' });
  assert.equal(noLock.ok, false); assert.equal(noLock.reason, 'unavailable'); assert.match(noLock.detail, /lock/);
  const held = await cardLease({ pick: pick([{ worker: { ...worker, gpuLock: { held: true, mine: false, holder: 'studio i2v', ageS: 40 } } }]) }).acquire({ purpose: 't' });
  assert.equal(held.ok, false); assert.equal(held.reason, 'busy'); assert.match(held.detail, /studio i2v/);
  const busy = await cardLease({ pick: pick([{ worker: null, why: 'home: busy' }]) }).acquire({ purpose: 't' });
  assert.equal(busy.reason, 'busy');
  const none = await cardLease({ pick: pick([{ worker: null, why: 'no workers are configured' }]) }).acquire({ purpose: 't' });
  assert.equal(none.reason, 'unavailable');
  const thrown = await cardLease({ pick: async () => { throw new Error('ECONNREFUSED'); } }).acquire({ purpose: 't' });
  assert.equal(thrown.reason, 'unavailable'); assert.match(thrown.detail, /ECONNREFUSED/);
  // waiting: busy twice, then free
  const sleeps = [];
  const waited = await cardLease({ pick: pick([{ worker: null, why: 'home: busy' }, { worker: null, why: 'home: busy' }, { worker }]), waitMs: 60_000, pollMs: 10, sleep: async ms => { sleeps.push(ms); } }).acquire({ purpose: 't' });
  assert.equal(waited.ok, true); assert.equal(sleeps.length, 2);
  // one hub-side holder at a time
  const lease = cardLease({ pick: pick([{ worker }]) });
  const a = await lease.acquire({ purpose: 'a' });
  assert.equal(a.ok, true);
  const b = await lease.acquire({ purpose: 'b' });
  assert.equal(b.ok, false); assert.equal(b.reason, 'busy'); assert.match(b.detail, /a/);
  await a.release(); await a.release();   // a second release is harmless
  const c = await lease.acquire({ purpose: 'c' });
  assert.equal(c.ok, true); await c.release();
});

test('generated shots: the lease is taken and given back for each beat, also when the generator fails; busy and missing cards fall back', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genshot-'));
  try {
    const shots = commercialScript(BRIEF, { seconds: 15, brand: { name: 'Halo' }, briefText: 'Halo headphones' }).shots;
    // works
    const lease = fakeLease(), calls = [];
    const ok = await prepareGeneratedShots({ shots, brand: { name: 'Halo' }, briefText: 'Halo headphones', opts: { beats: [2] }, shapes: ['16:9'], workDir: dir, deps: { lease, generate: fakeGenerator(dir, calls) } });
    assert.deepEqual(lease.log.map(l => l[0]), ['acquire', 'release']);
    assert.equal(ok.report[0].status, 'generated', JSON.stringify(ok.report));
    assert.ok(ok.clips[1]?.file);
    assert.equal(calls.length, 1);
    assert.equal(typeof calls[0].prompt, 'string'); assert.match(calls[0].prompt, /Halo/);
    assert.deepEqual([calls[0].width, calls[0].height], [GEN_SIZE.width, GEN_SIZE.height]);
    assert.equal(calls[0].seconds, 5);
    const start = await loadImage(calls[0].startPng);
    assert.deepEqual([start.width, start.height], [GEN_SIZE.width, GEN_SIZE.height], 'the start still is sent at the generation size');
    // the generator throws: the lease is still given back, the beat falls back, nothing throws
    const lease2 = fakeLease();
    const bad = await prepareGeneratedShots({ shots, brand: { name: 'Halo' }, opts: { beats: [2] }, shapes: ['16:9'], workDir: dir, deps: { lease: lease2, generate: async () => { throw new Error('CUDA out of memory'); } } });
    assert.deepEqual(lease2.log.map(l => l[0]), ['acquire', 'release']);
    assert.equal(bad.report[0].status, 'fallback'); assert.match(bad.report[0].why, /CUDA out of memory/);
    assert.deepEqual(bad.clips, {});
    // busy / unavailable: the generator is never called
    for (const [answer, re] of [[{ ok: false, reason: 'busy', detail: 'home: busy' }, /busy/], [{ ok: false, reason: 'unavailable', detail: 'no workers are configured' }, /unavailable/]]) {
      const l = fakeLease(answer), c2 = [];
      const r = await prepareGeneratedShots({ shots, opts: { beats: [2] }, shapes: ['16:9'], workDir: dir, deps: { lease: l, generate: fakeGenerator(dir, c2) } });
      assert.equal(c2.length, 0); assert.equal(r.report[0].status, 'fallback'); assert.match(r.report[0].why, re);
      assert.deepEqual(l.log.map(x => x[0]), ['acquire']);
    }
    // a clip that does not move is not used
    const stillGen = async () => { const f = join(dir, 'still.mp4'); spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=960x544:r=24:d=5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]); return { file: f, seconds: 1, detail: {} }; };
    const l3 = fakeLease();
    const st = await prepareGeneratedShots({ shots, opts: { beats: [2] }, shapes: ['16:9'], workDir: dir, deps: { lease: l3, generate: stillGen } });
    assert.equal(st.report[0].status, 'fallback'); assert.match(st.report[0].why, /move/);
    assert.deepEqual(l3.log.map(x => x[0]), ['acquire', 'release']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the product still: the product picture stands in the middle, inside every shape\'s crop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genstill-'));
  try {
    const cv = createCanvas(400, 600), g = cv.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, 400, 600); g.fillStyle = '#00c000'; g.fillRect(60, 60, 280, 480);
    const p = join(dir, 'product.png'); writeFileSync(p, cv.toBuffer('image/png'));
    const png = await productStill(p, { ...GEN_SIZE, setting: 'city' });
    const img = await loadImage(png), c2 = createCanvas(img.width, img.height), x = c2.getContext('2d'); x.drawImage(img, 0, 0);
    const d = x.getImageData(0, 0, img.width, img.height).data;
    let minX = 1e9, maxX = -1; for (let y = 0; y < img.height; y++) for (let xx = 0; xx < img.width; xx++) { const i = (y * img.width + xx) * 4; if (d[i + 1] > 150 && d[i] < 60 && d[i + 2] < 60) { minX = Math.min(minX, xx); maxX = Math.max(maxX, xx); } }
    assert.ok(maxX > 0, 'the product is drawn');
    const keep = img.height * 9 / 16, lo = (img.width - keep) / 2, hi = lo + keep;   // the 9:16 crop of the 16:9 frame
    assert.ok(minX >= lo && maxX <= hi, `product ${minX}–${maxX} inside the 9:16 crop ${lo.toFixed(0)}–${hi.toFixed(0)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a commercial with a generated shot: every shape, the clip cropped to it, the captions over it, media checks unchanged', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gencommercial-'));
  try {
    const script = commercialScript(BRIEF, { seconds: 15, brand: null, briefText: 'Halo headphones' });
    assert.equal(script.ok, true, script.reason);
    const wavs = script.shots.map((s, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.2 + 0.2 * i, { seed: i + 3 }))); return p; });
    const plain = await makeCommercial({ title: 'Halo', shots: script.shots, lineWavs: wavs, seconds: 15, outDir: join(dir, 'plain'), base: 'spot', cutSeconds: null, fps: 6 });
    assert.equal(plain.ok, true, plain.problems.join('; '));
    assert.equal(plain.generated, undefined, 'off by default: no generated report');
    const lease = fakeLease(), calls = [];
    const r = await makeCommercial({ title: 'Halo', shots: script.shots, lineWavs: wavs, seconds: 15, outDir: join(dir, 'gen'), base: 'spot', cutSeconds: null, fps: 6,
      generatedShot: { beats: [2], briefText: 'Halo headphones', deps: { lease, generate: fakeGenerator(dir, calls) } } });
    assert.equal(r.ok, true, r.problems.join('; '));
    // R7: a landscape clip (16:9, 1:1) and a separate native 9:16 clip, each under its own lease, each given back
    assert.deepEqual(lease.log.map(l => l[0]), ['acquire', 'release', 'acquire', 'release']);
    assert.deepEqual(calls.map(c => [c.width, c.height]), [[960, 544], [544, 960]]);
    assert.equal(r.generated.shots[0].status, 'generated');
    const gc = r.checks.find(c => c.name === 'generated shots');
    assert.ok(gc && gc.ok, JSON.stringify(r.checks));
    assert.ok(r.checks.find(c => c.name === 'props match the script'), 'the relevance check is in the package checks');
    const size = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] };
    for (const shape of SHAPES) {
      // the media checks are the same checks as without a generated shot, and pass
      assert.deepEqual(r.shapes[shape].checks.map(c => c.name), plain.shapes[shape].checks.map(c => c.name), `${shape}: same checks`);
      const path = join(dir, 'gen', r.shapes[shape].file), p = probe(path), v = p.streams.find(s => s.codec_type === 'video');
      assert.ok(Math.abs(Number(p.format.duration) - 15) <= 0.05, `${shape}: ${p.format.duration}`);
      assert.deepEqual([v.width, v.height], size[shape]);
      const m = ebur(path);
      assert.ok(Math.abs(m.integrated + 14) <= 1, `${shape}: ${m.integrated} LUFS`); assert.ok(m.truePeak <= -1, `${shape}: TP ${m.truePeak}`);
      // a frame in the middle of shot 2: the clip fills the frame (red left of centre, blue right), the caption over it
      const span = r.shapes[shape].generated[0].span, at = (span.from + span.to) / 2;
      const [w, h] = size[shape];
      const raw = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
      const px = (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i], raw[i + 1], raw[i + 2]]; };
      const L = px(w * 0.4, h * 0.5), R = px(w * 0.6, h * 0.5);
      assert.ok(L[0] > 150 && L[2] < 90, `${shape}: left of centre is the clip's red (${L})`);
      assert.ok(R[2] > 150 && R[0] < 90, `${shape}: right of centre is the clip's blue (${R})`);
      // caption row: some white/yellow text pixels over the clip
      const capY = h * { '16:9': 0.92, '9:16': 0.84, '1:1': 0.86 }[shape];
      let bright = 0; for (let x = 0; x < w; x += 2) for (const dy of [-20, -10, 0]) { const c = px(x, capY + dy); if (c[0] > 200 && c[1] > 200) bright++; }
      assert.ok(bright > 10, `${shape}: caption pixels over the clip (${bright})`);
      assert.equal(r.shapes[shape].generated[0].shot, 2);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a commercial whose card is busy: the flat shot is drawn, the package is ok, the reason is in the checks', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genbusy-'));
  try {
    const script = commercialScript(BRIEF, { seconds: 15, brand: null, briefText: 'Halo headphones' });
    const wavs = script.shots.map((s, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.2 + 0.2 * i, { seed: i + 3 }))); return p; });
    const lease = fakeLease({ ok: false, reason: 'busy', detail: "home's card is locked by fraymus-video-studio (120 s)" }), calls = [];
    const r = await makeCommercial({ title: 'Halo', shots: script.shots, lineWavs: wavs, seconds: 15, shapes: ['9:16'], outDir: join(dir, 'out'), base: 'spot', cutSeconds: null, fps: 6,
      generatedShot: { beats: [2], deps: { lease, generate: fakeGenerator(dir, calls) } } });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.equal(calls.length, 0);
    assert.equal(r.generated.shots[0].status, 'fallback');
    const gc = r.checks.find(c => c.name === 'generated shots');
    assert.equal(gc.ok, false); assert.equal(gc.hard, false); assert.match(gc.detail, /busy/); assert.match(gc.detail, /flat shot/);
    assert.deepEqual(r.shapes['9:16'].generated, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// merge of R6 M1 (branded short-form) with M2 (generated shots): generated footage on a branded short-form still gets
// the short-form overlay (karaoke caption, logo bug) and the end card stays checked inside the safe zone
test('a branded short-form with a generated shot: the clip under the short-form overlay, every check ok, end card in the safe zone', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gensf-'));
  try {
    const lc = createCanvas(400, 400), g = lc.getContext('2d'); g.fillStyle = '#111111'; g.beginPath(); g.arc(200, 200, 190, 0, 7); g.fill();
    const logo = join(dir, 'logo.png'); writeFileSync(logo, lc.toBuffer('image/png'));
    const brand = { name: 'Halo', logo, colors: { accent: '#d4af37', panel: '#111111' }, tagline: 'Hear what matters' };
    const script = commercialScript(BRIEF, { seconds: 15, brand, briefText: 'Halo headphones' });
    assert.equal(script.ok, true, script.reason);
    const wavs = script.shots.map((s, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.2 + 0.2 * i, { seed: i + 3 }))); return p; });
    const lease = fakeLease(), calls = [];
    const r = await makeCommercial({ title: 'Halo', shots: script.shots, lineWavs: wavs, seconds: 15, shapes: ['9:16'], outDir: join(dir, 'out'), base: 'spot', brand, cutSeconds: null, fps: 6, style: 'shortform',
      generatedShot: { beats: [2], briefText: 'Halo headphones', deps: { lease, generate: fakeGenerator(dir, calls) } } });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.equal(r.generated.shots[0].status, 'generated');
    const s = r.shapes['9:16'];
    for (const c of s.checks) assert.ok(c.ok || !c.hard, `${c.name}: ${c.detail}`);
    for (const n of ['text clears the safe zone', 'a new beat every 3–5 s', 'captions are karaoke, word by word', 'end card: logo, product and text do not overlap']) assert.equal(s.checks.find(c => c.name === n)?.ok, true, n);
    assert.ok(s.shortform.boxes.some(b => b.kind === 'logo bug'));
    const safe = { x: 65, y: 240, w: 845, h: 1260 }, lb = s.endCard.boxes.logo;
    assert.ok(lb.x >= safe.x && lb.y >= safe.y && lb.x + lb.w <= safe.x + safe.w && lb.y + lb.h <= safe.y + safe.h, JSON.stringify(lb));
    // mid-shot 3 (the generated one): the clip fills the frame, the brand's dark logo bug sits over the clip's blue half
    const span = s.generated[0].span, at = (span.from + span.to) / 2, path = join(dir, 'out', s.file), w = 1080;
    const raw = spawnSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
    const px = (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i], raw[i + 1], raw[i + 2]]; };
    const R = px(w * 0.6, 960), bug = s.shortform.boxes.find(b => b.kind === 'logo bug').box, B = px(bug.x + bug.w / 2, bug.y + bug.h / 2);
    assert.ok(R[2] > 150 && R[0] < 90, `the clip's blue is on screen (${R})`);
    assert.ok(B[0] < 60 && B[1] < 60 && B[2] < 60, `the logo bug is drawn over the clip (${B})`);
    // a caption group over the clip in the short-form band (white or gold text)
    let bright = 0; for (let x = 65; x < 910; x += 2) for (let y = 1370; y < 1490; y += 6) { const c = px(x, y); if (c[0] > 200 && c[1] > 170) bright++; }
    assert.ok(bright > 10, `karaoke caption pixels over the clip (${bright})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── R7 (media audit 2026-12-08, Halo gap 1): every product beat, native 9:16, the real product picture, sharpness ──

/** A fake Wan clip at the asked size: a detailed test pattern (testsrc2) in `color`'s tint, moving. */
const sizedGenerator = (dir, calls = [], { failPortrait = false } = {}) => async args => {
  calls.push(args);
  if (failPortrait && args.height > args.width) throw new Error('CUDA out of memory (portrait)');
  const file = join(dir, `sized-${calls.length}.mp4`);
  const tint = args.height > args.width ? 'colorchannelmixer=rr=0.2:gg=1:bb=0.2' : 'null';
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${args.width}x${args.height}:r=24:d=5`, '-vf', tint, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return { file, seconds: 2, detail: { engine: 'fake-wan', generateSeconds: 1.5, vram: 9.1 }, worker: 'fake-home' };
};
const productPng = dir => { const cv = createCanvas(400, 600), g = cv.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, 400, 600); g.fillStyle = '#00c000'; g.fillRect(60, 60, 280, 480); const p = join(dir, 'product.png'); writeFileSync(p, cv.toBuffer('image/png')); return p; };
/** The green product's bounding box in a PNG buffer: { minX, maxX, minY, maxY, w, h, W, H }. */
async function greenBox(png) {
  const img = await loadImage(png), c = createCanvas(img.width, img.height), x = c.getContext('2d'); x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, img.width, img.height).data; let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
  for (let y = 0; y < img.height; y++) for (let xx = 0; xx < img.width; xx++) { const i = (y * img.width + xx) * 4; if (d[i + 1] > 150 && d[i] < 60 && d[i + 2] < 60) { minX = Math.min(minX, xx); maxX = Math.max(maxX, xx); minY = Math.min(minY, y); maxY = Math.max(maxY, y); } }
  return { minX, maxX, minY, maxY, w: maxX - minX, h: maxY - minY, W: img.width, H: img.height };
}

test('sizes, orientations and beats: native 9:16 is its own generation; 720p-class on request; every (product) beat', () => {
  assert.deepEqual(genSizeFor('landscape'), { width: 960, height: 544 }); assert.deepEqual(genSizeFor('portrait'), { width: 544, height: 960 });
  assert.deepEqual(genSizeFor('portrait', { hd: true }), { width: 704, height: 1280 }); assert.deepEqual(genSizeFor('landscape', { hd: true }), { width: 1280, height: 704 });
  for (const s of [GEN_SIZE_V, GEN_SIZE_HD.portrait, GEN_SIZE_HD.landscape]) assert.ok(s.width % 32 === 0 && s.height % 32 === 0, 'multiples of 32');
  assert.deepEqual(orientationsFor(['16:9', '9:16', '1:1']), ['landscape', 'portrait']);
  assert.deepEqual(orientationsFor(['9:16']), ['portrait'], 'a short-form generates only the native vertical');
  assert.deepEqual(orientationsFor(['16:9', '9:16'], { nativeVertical: false }), ['landscape']);
  assert.deepEqual(clipsByShape({ 1: { landscape: 'L', portrait: 'P' }, 2: { landscape: 'L2' } }, ['16:9', '9:16', '1:1']), { '16:9': { 1: 'L', 2: 'L2' }, '9:16': { 1: 'P', 2: 'L2' }, '1:1': { 1: 'L', 2: 'L2' } });
  const shots = [{ say: 'a' }, { say: 'b', product: true }, { say: 'c' }, { say: 'd', productProp: 'headphones' }, { say: 'e', endCard: true, product: true }];
  assert.deepEqual(chooseBeats(shots, { beats: 'all', max: GEN_MAX_ALL }), [0, 1, 2, 3], 'every beat but the end card');
  assert.deepEqual(chooseBeats(shots, { beats: 'product', max: GEN_MAX_ALL }), [1, 3], 'every product beat');
  assert.deepEqual(chooseBeats([{ say: 'a' }, { say: 'b' }], { beats: 'product' }), [1], 'no product beat: the hero');
});

test('the real product picture in the start frame at a proper size: larger in a native 9:16 frame, over the shot\'s own scene', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genstill-r7-'));
  try {
    const p = productPng(dir);
    const old = await greenBox(await productStill(p, { ...GEN_SIZE, setting: 'city' }));
    const wide = await greenBox(await productStill(p, { ...GEN_SIZE, setting: 'city', cropSafe: false }));
    const tall = await greenBox(await productStill(p, { ...GEN_SIZE_V, setting: 'city' }));
    assert.ok(old.w / old.W <= 0.29, `crop-safe landscape: ${(old.w / old.W).toFixed(2)} of the width`);
    assert.ok(wide.h / wide.H >= 0.5, `landscape with a native vertical: the product is ${(wide.h / wide.H).toFixed(2)} of the height`);
    assert.ok(tall.w / tall.W >= 0.25 && tall.h / tall.H >= 0.4, `portrait: ${(tall.w / tall.W).toFixed(2)} wide, ${(tall.h / tall.H).toFixed(2)} high`);
    assert.ok(Math.abs((tall.minX + tall.maxX) / 2 - tall.W / 2) < 4, 'centred');
    // a backdrop (the shot's scene) is drawn under it, softened: the corners are no longer the plain gradient
    const bd = createCanvas(544, 960), bg = bd.getContext('2d'); bg.fillStyle = '#ff00ff'; bg.fillRect(0, 0, 544, 960);
    const withBd = await loadImage(await productStill(p, { ...GEN_SIZE_V, setting: 'city', backdrop: bd.toBuffer('image/png') }));
    const c = createCanvas(withBd.width, withBd.height), x = c.getContext('2d'); x.drawImage(withBd, 0, 0); const px = x.getImageData(20, 20, 1, 1).data;
    assert.ok(px[0] > 150 && px[2] > 150 && px[1] < 80, `the backdrop shows (${[...px]})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('laplacianVariance: a sharp pattern scores far above the same pattern blurred', () => {
  const w = 64, h = 64, sharp = new Uint8Array(w * h), soft = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sharp[y * w + x] = ((x >> 2) + (y >> 2)) % 2 ? 255 : 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { let s = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += sharp[(y + dy) * w + x + dx]; soft[y * w + x] = s / 9; }
  assert.ok(laplacianVariance(sharp, w, h) > 4 * laplacianVariance(soft, w, h));
  assert.equal(laplacianVariance(new Uint8Array(w * h).fill(90), w, h), 0);
});

test('every product beat generated, each as a landscape clip and a native 9:16 clip with the product picture in its start frame; sharpness reported; a failed portrait falls back to the crop', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genall-'));
  try {
    const product = productPng(dir), brand = { name: 'Halo', product };
    const shots = commercialScript(BRIEF, { seconds: 15, brand: { name: 'Halo' }, briefText: 'Halo headphones' }).shots;
    const lease = fakeLease(), calls = [];
    const g = await prepareGeneratedShots({ shots, brand, briefText: 'Halo headphones', opts: { beats: 'all' }, shapes: ['16:9', '9:16', '1:1'], workDir: dir, deps: { lease, generate: sizedGenerator(dir, calls) } });
    const beats = chooseBeats(shots, { beats: 'all', max: GEN_MAX_ALL });
    assert.equal(g.report.length, beats.length); assert.ok(beats.length >= 3, `${beats.length} beats`);
    assert.ok(g.report.every(r => r.status === 'generated'), JSON.stringify(g.report.map(r => [r.shot, r.status, r.why])));
    assert.equal(calls.length, 2 * beats.length, 'one landscape and one portrait generation per beat');
    assert.equal(lease.log.filter(l => l[0] === 'acquire').length, calls.length); assert.equal(lease.log.filter(l => l[0] === 'release').length, calls.length);
    for (const c of calls) {
      const box = await greenBox(c.startPng);
      assert.ok(box.maxX > 0, `the product picture is in the ${c.width}x${c.height} start frame`);
      assert.equal(box.W, c.width); assert.equal(box.H, c.height);
    }
    assert.deepEqual([...new Set(calls.map(c => `${c.width}x${c.height}`))].sort(), ['544x960', '960x544']);
    for (const r of g.report) {
      assert.equal(r.variants.portrait.clip.width, 544); assert.equal(r.variants.portrait.clip.height, 960);
      assert.ok(r.variants.landscape.sharpness > 0 && r.variants.portrait.sharpness > 0, 'sharpness measured per clip');
    }
    assert.ok(g.byShape['9:16'][beats[0]].file !== g.byShape['16:9'][beats[0]].file, '9:16 draws its own clip');
    assert.match(generatedCheck(g.report).detail, /portrait 544x960 sharpness \d/);
    // hd: 720p-class sizes
    const c2 = [];
    await prepareGeneratedShots({ shots, brand, opts: { beats: [2], hd: true }, shapes: ['9:16'], workDir: dir, deps: { lease: fakeLease(), generate: sizedGenerator(dir, c2) } });
    assert.deepEqual(c2.map(c => [c.width, c.height]), [[704, 1280]]);
    // the portrait generation fails: the beat is partial and 9:16 crops the landscape clip, never failing
    const c3 = [];
    const p = await prepareGeneratedShots({ shots, brand, opts: { beats: [2] }, shapes: ['16:9', '9:16'], workDir: dir, deps: { lease: fakeLease(), generate: sizedGenerator(dir, c3, { failPortrait: true }) } });
    assert.equal(p.report[0].status, 'partial'); assert.match(p.report[0].why, /cropped from the landscape clip/);
    assert.equal(p.byShape['9:16'][1].file, p.byShape['16:9'][1].file);
    assert.equal(generatedCheck(p.report).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a 9:16 short-form on a native vertical clip is sharper than the old crop of the landscape clip (same shot, delivered frames)', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gensharp-'));
  try {
    const script = commercialScript(BRIEF, { seconds: 15, brand: null, briefText: 'Halo headphones' });
    const wavs = script.shots.map((s, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.2 + 0.2 * i, { seed: i + 3 }))); return p; });
    const run = async (nativeVertical, sub) => makeCommercial({ title: 'Halo', shots: script.shots, lineWavs: wavs, seconds: 15, shapes: ['9:16'], outDir: join(dir, sub), base: 'spot', cutSeconds: null, fps: 6,
      generatedShot: { beats: [2], nativeVertical, briefText: 'Halo headphones', deps: { lease: fakeLease(), generate: sizedGenerator(dir, []) } } });
    const crop = await run(false, 'crop'), native = await run(true, 'native');
    for (const r of [crop, native]) assert.equal(r.ok, true, r.problems.join('; '));
    const a = crop.shapes['9:16'].generated[0], b = native.shapes['9:16'].generated[0];
    assert.equal(a.clip, 'landscape'); assert.equal(b.clip, 'portrait');
    assert.ok(b.upscale < a.upscale && b.keptShare > a.keptShare, `native: upscale ${b.upscale} (crop ${a.upscale}), kept ${b.keptShare} (crop ${a.keptShare})`);
    assert.ok(b.sharpness > a.sharpness, `delivered sharpness native ${b.sharpness} > crop ${a.sharpness}`);
    assert.equal(native.generated.orientations.join(), 'portrait');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the request option (R7): every beat or every product beat, hd and the native vertical', async () => {
  const { generatedShotOption } = await import('../server/media/make.js');
  assert.deepEqual(generatedShotOption({ beats: 'all' }), { beats: 'all', max: 8 });
  assert.deepEqual(generatedShotOption({ beats: 'product', hd: true, nativeVertical: false }), { beats: 'product', hd: true, nativeVertical: false, max: 8 });
  assert.deepEqual(generatedShotOption({ beats: 'everything' }), {});
});

test('the request option: off unless asked, beats and waits bounded', async () => {
  const { generatedShotOption } = await import('../server/media/make.js');
  assert.equal(generatedShotOption(undefined), null);
  assert.equal(generatedShotOption(false), null);
  assert.deepEqual(generatedShotOption(true), {});
  assert.deepEqual(generatedShotOption({ beats: [2, 2, 0, 99, 'x', 3, 4, 5, 6], waitMs: 3_600_000, steps: 100, seed: 7 }), { beats: [2, 3, 4, 5], waitMs: 900_000, steps: 30, seed: 7, max: 4 });
});

// ── R9 (media audit 2026-12-08, Halo gap 1): one look per commercial — photo or flat, never mixed ──────────────────

/** A fake Wan clip that STARTS on the start still it was sent (as Wan does) and moves: a small white square crosses the top-left corner. */
const fromStartGenerator = (dir, calls = []) => async args => {
  calls.push(args);
  const still = join(dir, `start-${calls.length}.png`), file = join(dir, `fromstart-${calls.length}.mp4`); writeFileSync(still, args.startPng);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-loop', '1', '-framerate', '24', '-t', '5', '-i', still, '-f', 'lavfi', '-i', 'color=c=white:s=48x48:r=24:d=5',
    '-filter_complex', `[0:v]scale=${args.width}:${args.height},setsar=1[b];[b][1:v]overlay=x='10+t*30':y=10,format=yuv420p[v]`, '-map', '[v]', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', file], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return { file, seconds: 1, detail: { engine: 'fake-wan' }, worker: 'fake-home' };
};
const SIRENS = { title: 'Halo', shots: [
  { say: 'Horns, drills and sirens never stop on your street.', where: 'city', show: [], who: [{ who: 'nilo', feel: 'tired' }] },
  { say: 'Your train is packed and every call is shouting.', where: 'city', show: [], who: [{ who: 'nilo', feel: 'angry' }] },
  { say: 'Halo headphones fold the noise away in one tap.', where: 'city', show: [], who: [{ who: 'nilo', feel: 'happy' }] },
  { say: 'Thirty hours of quiet for every single trip you take.', where: 'field', show: [], who: [{ who: 'bru', feel: 'happy' }] },
  { say: 'Halo. Hear what matters.', where: 'sunset', show: [], who: [{ who: 'nilo', feel: 'proud' }] },
] };
const frameAt = (file, at, w, h) => spawnSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
const saturation = (raw, w, h, { y0 = 0, y1 = 1 } = {}) => { let s = 0, n = 0; for (let y = Math.floor(h * y0); y < Math.floor(h * y1); y += 4) for (let x = 0; x < w; x += 4) { const i = (y * w + x) * 3, mx = Math.max(raw[i], raw[i + 1], raw[i + 2]), mn = Math.min(raw[i], raw[i + 1], raw[i + 2]); s += mx ? (mx - mn) / mx : 0; n++; } return s / n; };

test('R9: the prompt is built from the line\'s nouns ("sirens" for the sirens line); a prompt without them fails the relevance check', () => {
  assert.deepEqual(lineNouns('Horns, drills and sirens never stop.'), ['horns', 'drills', 'sirens']);
  assert.deepEqual(lineNouns('Your commute is loud and the city never stops.'), ['commute', 'city']);
  const shot = { say: 'Horns, drills and sirens never stop.', setting: 'city', props: [] };
  for (const look of ['flat', 'photo']) {
    const p = shotPrompt(shot, { brandName: 'Halo', productNoun: 'headphones', fromProduct: true, look });
    for (const n of ['horns', 'drills', 'sirens']) assert.ok(p.nouns.includes(n), `${look}: ${n} in ${p.nouns}`);
    const rel = promptRelevance(p.prompt, p.nouns, { line: shot.say });
    assert.equal(rel.ok, true, `${look}: ${rel.misses}`);
  }
  assert.match(shotPrompt(shot, { look: 'photo' }).negative, /cartoon/);
  // the R9 prompt ("It shows gear") is refused: the line quoted in "The moment:" does not count as asking for the thing
  const r9 = 'Commercial product shot: the Halo headphones from the start frame stays in the centre. It shows gear. Setting: city. The moment: Horns, drills and sirens never stop. Slow push-in.';
  const bad = promptRelevance(r9, promptNouns(shot.say, { brandName: 'Halo', productNoun: 'headphones' }), { line: shot.say });
  assert.equal(bad.ok, false); assert.deepEqual(bad.misses.sort(), ['drills', 'horns', 'sirens']);
  assert.equal(resolveLook('auto', { generatedShot: { beats: 'all' }, hasProduct: true }), 'photo');
  assert.equal(resolveLook('auto', { generatedShot: { beats: [2] }, hasProduct: true }), 'flat');
  assert.equal(resolveLook(undefined), 'flat');
  assert.throws(() => resolveLook('anime'), /unknown look/);
});

test('R9: an off-topic prompt is rebuilt with the line\'s nouns once; one that still misses them never spends the card', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genrel-'));
  try {
    const shots = commercialScript(SIRENS, { seconds: 15, brand: { name: 'Halo' }, briefText: 'Halo headphones' }).shots;
    // a builder that says "gear" (the R9 prompt): rebuilt with "The shot must show: horns, drills, sirens", then generated
    const lease = fakeLease(), calls = [];
    const r = await prepareGeneratedShots({ shots, brand: { name: 'Halo' }, briefText: 'Halo headphones', opts: { beats: [1] }, shapes: ['16:9'], workDir: dir,
      deps: { lease, generate: fakeGenerator(dir, calls), prompt: (s, k, built) => (built.forced ? built.prompt : 'Commercial product shot. It shows gear. The moment: ' + s.say) } });
    assert.equal(calls.length, 1); assert.match(calls[0].prompt, /must show: horns, drills, sirens/);
    assert.equal(r.report[0].relevance.ok, true); assert.equal(r.report[0].relevance.rebuilt, true);
    // a builder that keeps dropping them: the beat falls back, the card is never asked for
    const l2 = fakeLease(), c2 = [];
    const r2 = await prepareGeneratedShots({ shots, brand: { name: 'Halo' }, opts: { beats: [1] }, shapes: ['16:9'], workDir: dir, deps: { lease: l2, generate: fakeGenerator(dir, c2), prompt: () => 'a nice product' } });
    assert.equal(c2.length, 0); assert.equal(l2.log.length, 0);
    assert.equal(r2.report[0].status, 'fallback'); assert.match(r2.report[0].why, /does not ask for the line's nouns \(horns, drills, sirens, street\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R9 photo look: every shot is footage from the product photo on a studio backdrop, start-frame SSIM ≥ 0.6, no cartoon pixels over it, photo end card; media checks unchanged', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genphoto-'));
  try {
    const product = productPng(dir), brand = { name: 'Halo', product, tagline: 'Hear what matters' };
    const script = commercialScript(SIRENS, { seconds: 15, brand, briefText: 'Halo headphones' });
    assert.equal(script.ok, true, script.reason);
    const wavs = script.shots.map((s, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.4 + 0.2 * i, { seed: i + 5 }))); return p; });
    const lease = fakeLease(), calls = [];
    const r = await makeCommercial({ title: 'Halo', shots: script.shots, lineWavs: wavs, seconds: 15, shapes: ['16:9'], outDir: join(dir, 'out'), base: 'spot', brand, cutSeconds: null, fps: 6, look: 'photo',
      generatedShot: { briefText: 'Halo headphones', deps: { lease, generate: fromStartGenerator(dir, calls) } } });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.equal(r.look.name, 'photo');
    const ends = script.shots.findIndex(s => s.endCard);
    assert.equal(calls.length, script.shots.length - 1, 'every shot but the end card is generated');
    // the prompts carry each line's nouns; the sirens shot asks for sirens
    assert.ok(calls.some(c => /sirens/.test(c.prompt) && /drills/.test(c.prompt) && /horns/.test(c.prompt)), calls.map(c => c.prompt).join('\n'));
    for (const c of calls) assert.match(c.prompt, /^Photoreal/);
    // the start still: the product on a studio backdrop — grey, not the flat setting's saturated sky
    for (const c of calls) {
      const img = await loadImage(c.startPng), cv = createCanvas(img.width, img.height), g = cv.getContext('2d'); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, img.width, img.height).data, rgb = Buffer.alloc(img.width * img.height * 3); for (let i = 0, j = 0; i < d.length; i += 4, j += 3) { rgb[j] = d[i]; rgb[j + 1] = d[i + 1]; rgb[j + 2] = d[i + 2]; }
      assert.ok(saturation(rgb, img.width, img.height, { y0: 0, y1: 0.25 }) < 0.12, 'the backdrop is a neutral studio sweep');
      const gb = await greenBox(c.startPng); assert.ok(gb.w > 100, 'the product picture is in the start frame');
    }
    for (const row of r.generated.shots) { assert.equal(row.status, 'generated'); assert.ok(row.startSsim >= 0.6, `start-frame SSIM ${row.startSsim}`); assert.equal(row.relevance.ok, true); }
    const s = r.shapes['16:9'], one = s.checks.find(c => c.name === 'one look');
    assert.equal(one.ok, true, one.detail); assert.match(one.detail, /^photo/);
    for (const c of s.checks) assert.ok(c.ok || !c.hard, `${c.name}: ${c.detail}`);
    const path = join(dir, 'out', s.file), p = probe(path); assert.ok(Math.abs(Number(p.format.duration) - 15) <= 0.05);
    const m = ebur(path); assert.ok(Math.abs(m.integrated + 14) <= 1, `${m.integrated} LUFS`); assert.ok(m.truePeak <= -1, `TP ${m.truePeak}`);
    // no cartoon pixels over the footage: mid-shot, everything above the caption band is the clip itself (the start
    // still scaled to the frame, plus the clip's own moving square in the corner)
    const [w, h] = [1920, 1080];
    for (const gsh of s.generated) {
      const at = (gsh.span.from + gsh.span.to) / 2, raw = frameAt(path, at, w, h);
      const still = await loadImage(calls[gsh.shot - 1].startPng), cv = createCanvas(w, h), g = cv.getContext('2d'); g.drawImage(still, 0, 0, w, h);
      const ref = g.getImageData(0, 0, w, h).data; let diff = 0, n = 0;
      for (let y = Math.floor(h * 0.2); y < Math.floor(h * 0.8); y += 3) for (let x = 0; x < w; x += 3) { const i = (y * w + x) * 3, j = (y * w + x) * 4; diff += Math.abs(raw[i] - ref[j]) + Math.abs(raw[i + 1] - ref[j + 1]) + Math.abs(raw[i + 2] - ref[j + 2]); n += 3; }
      assert.ok(diff / n < 6, `shot ${gsh.shot}: the frame is the footage, nothing drawn over it (mean diff ${(diff / n).toFixed(2)})`);
    }
    // the end card sits on the studio backdrop (neutral), not a flat scene
    const ec = s.endCard; assert.equal(ec.ok, true, ec.problems.join('; '));
    const endAt = 14.6, er = frameAt(path, endAt, w, h);
    assert.ok(saturation(er, w, h, { y0: 0, y1: 0.12 }) < 0.12, 'the end card background is the neutral studio backdrop');
    assert.equal(ends, script.shots.length - 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R9 photo look: a clip whose first frame does not match the start still is generated once more, then the photo still stands in — never a flat shot', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genphoto2-'));
  try {
    const product = productPng(dir), brand = { name: 'Halo', product };
    const shots = commercialScript(SIRENS, { seconds: 15, brand, briefText: 'Halo headphones' }).shots;
    const lease = fakeLease(), calls = [];
    // the red/blue clip never starts on the still
    const g = await prepareGeneratedShots({ shots, brand, briefText: 'Halo headphones', opts: { look: 'photo' }, shapes: ['16:9'], workDir: dir, deps: { lease, generate: fakeGenerator(dir, calls) } });
    assert.equal(g.look, 'photo');
    assert.equal(calls.length, 2 * g.report.length, 'each beat generated twice (the second after a failed SSIM)'); assert.equal(g.report.length, shots.filter(s => !s.endCard).length, 'every beat but the end card');
    for (const row of g.report) {
      assert.equal(row.status, 'still'); assert.match(row.why, /SSIM/);
      const v = row.variants.landscape; assert.ok(v.firstTry.ssim < 0.6, JSON.stringify(v)); assert.equal(v.regenerated, true);
    }
    assert.deepEqual(lease.log.filter(l => l[0] === 'acquire').length, lease.log.filter(l => l[0] === 'release').length, 'every lease given back');
    for (const c of Object.values(g.clips)) { assert.match(c.file, /-still\.mp4$/); assert.equal(c.still, true); }
    // a card-job budget stops regeneration
    const c3 = [];
    const b = await prepareGeneratedShots({ shots, brand, opts: { look: 'photo', maxJobs: 1 }, shapes: ['16:9'], workDir: dir, deps: { lease: fakeLease(), generate: fakeGenerator(dir, c3) } });
    assert.equal(c3.length, 1); assert.ok(b.report.some(r => /budget/.test(r.variants.landscape.why || '')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('R9 flat look: a generated clip is stylised to the drawn world (few colour levels, outlines) or not used; the "one look" check says so', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'genflat-'));
  try {
    const shots = commercialScript(BRIEF, { seconds: 15, brand: { name: 'Halo' }, briefText: 'Halo headphones' }).shots;
    // a smooth photographic-like clip (colour gradients) — thousands of colours before the pass
    const smooth = async args => { const file = join(dir, 'smooth.mp4'); const q = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `gradients=s=${args.width}x${args.height}:r=24:d=5:speed=0.02:seed=3`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { windowsHide: true, encoding: 'utf8' }); if (q.status !== 0) throw new Error(q.stderr); return { file, seconds: 1, detail: {} }; };
    const g = await prepareGeneratedShots({ shots, brand: { name: 'Halo' }, briefText: 'Halo headphones', opts: { beats: [2] }, shapes: ['16:9'], workDir: dir, deps: { lease: fakeLease(), generate: smooth } });
    assert.equal(g.look, 'flat');
    const c = g.clips[1]; assert.match(c.file, /-flat\.mp4$/); assert.ok(c.stylized?.levels === 5, JSON.stringify(c.stylized));
    assert.ok(g.report[0].variants.landscape.stylized);
    // colour levels: the stylised frame's pixels sit near the 5 levels per channel; the raw test pattern's do not
    const near = file => { const raw = spawnSync('ffmpeg', ['-v', 'error', '-ss', '2', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 }).stdout;
      let k = 0, n = 0; for (let i = 0; i < raw.length; i += 3 * 7) { n++; if ([0, 1, 2].every(o => { const v = raw[i + o]; return Math.min(...[0, 63.75, 127.5, 191.25, 255].map(L => Math.abs(v - L))) <= 14; })) k++; } return k / n; };
    const before = near(c.stylized.source), after = near(c.file);
    assert.ok(after > 0.6 && after > before + 0.2, `posterised: ${after.toFixed(2)} of pixels on the levels (raw ${before.toFixed(2)})`);
    assert.equal(lookCheck({ name: 'flat', footageShots: [2] }, g).ok, true);
    assert.equal(lookCheck({ name: 'flat', footageShots: [2] }, { variants: { 1: { landscape: { file: 'x.mp4' } } } }).ok, false, 'an unstylised clip in a flat film fails');
    assert.equal(lookCheck({ name: 'photo', footageShots: [1], flatShots: [2] }).ok, false, 'a flat shot in a photo film fails');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
