// Cartoon show jobs with stand-in machines: style refs → series, sheets, scenes, episodes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const dir = mkdtempSync(join(tmpdir(), 'cartoon-jobs-'));
mkdirSync(join(dir, 'media'), { recursive: true });
process.env.CHANDRA_DATA_DIR = dir;
test.after(async () => { try { (await import('../server/db.js')).db.close(); } catch (_) { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
const sharp = createRequire(import.meta.url)('sharp');
const C = await import('../server/media/cartoon/index.js');
const { SITCOM_2D } = await import('../server/media/cartoon/plan.js');
const { getSeries } = await import('../server/media/series.js');
const { lookJob } = await import('../server/media/looks/index.js');

export async function waitJob(job, ms = 20_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const j = lookJob(job.id); if (j.status === 'done' || j.status === 'error') return j; await new Promise(r => setTimeout(r, 25)); }
  throw new Error('job did not finish');
}
let n = 0;
/** A stand-in painter: one flat picture per item, saved on the shelf like paintStills does. */
export const flatPainter = (colour = { r: 230, g: 170, b: 60 }) => async items => Promise.all(items.map(async it => {
  const path = join(dir, 'media', `${Date.now()}-${n++}.png`);
  await sharp({ create: { width: it.width || 640, height: it.height || 360, channels: 3, background: colour } })
    .composite([{ input: { create: { width: 120, height: 200, channels: 3, background: { r: 40, g: 120, b: 120 } } }, left: 100, top: 80 }]).png().toFile(path);
  return { ok: true, path, paintedOn: 'stand-in', prompt: it.prompt };
}));

test('style job paints original refs and makes a series from them with the written style', async () => {
  const seen = [];
  const job = C.startCartoonStyle({ name: 'Cold Storage Test', count: 5, deps: { paint: async (items, ...r) => { seen.push(...items); return flatPainter()(items, ...r); } } });
  const done = await waitJob(job);
  assert.equal(done.status, 'done', done.error);
  const s = getSeries(done.result.series);
  assert.ok(s, 'series stored');
  assert.equal(done.result.refs.length, 5);
  assert.equal(seen.length, 5);
  assert.ok(s.style.includes(SITCOM_2D.style), 'the written style is the series style');
  assert.ok(s.measured?.palette?.length > 0, 'palette measured from the refs');
  assert.equal(s.described, null, 'no vision description');
});

test('style job refuses when the painter fails every picture', async () => {
  const job = C.startCartoonStyle({ name: 'Broken Test', count: 3, deps: { paint: async items => items.map(() => ({ ok: false, error: 'card busy' })) } });
  const done = await waitJob(job);
  assert.equal(done.status, 'error'); assert.match(done.error, /card busy/);
});

// ── Task 5: sheets ─────────────────────────────────────────────────────────────────────────────────
const grey = { r: 128, g: 128, b: 128 };
/** A stand-in sheet painter: k figures (rectangles) on grey, with wide gaps. */
const sheetPainter = k => async items => Promise.all(items.map(async it => {
  const W = it.width || 1536, H = it.height || 768, path = join(dir, 'media', `${Date.now()}-${n++}.png`);
  const boxes = k === 1 ? [{ left: 200, w: 1100 }] : Array.from({ length: k }, (_, i) => ({ left: Math.round((i + 0.5) * W / k) - 100, w: 200 }));
  await sharp({ create: { width: W, height: H, channels: 3, background: grey } })
    .composite(boxes.map((b, i) => ({ input: { create: { width: b.w, height: H - 200, channels: 3, background: { r: 30 + i * 30, g: 25, b: 40 } } }, left: b.left, top: 100 }))).png().toFile(path);
  return { ok: true, path, paintedOn: 'stand-in' };
}));
const reader = seen => async () => ({ seen, note: null });
let series = null;
test('a character sheet with three cartoon figures becomes a cast entry with three views and a sheet', async () => {
  series = (await waitJob(C.startCartoonStyle({ name: 'Sheet Test', count: 2, deps: { paint: flatPainter() } }))).result.series;
  const job = C.startCartoonSheet({ series, kind: 'robot', name: 'Unit', answers: { build: 'boxy, 108 cm', outfit: 'teal metal body' },
    deps: { paint: sheetPainter(3), readCartoonView: reader({ figures: 1, kinds: ['robot'], style: 'cartoon' }) } });
  const done = await waitJob(job);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.result.views.length, 3);
  assert.ok(done.result.sheet);
  const { getCast } = await import('../server/media/series.js');
  assert.equal(getCast(done.result.cast).views.length, 3);
});
test('a sheet painted as one blob fails and says how many figures it found', async () => {
  const done = await waitJob(C.startCartoonSheet({ series, kind: 'person', name: 'Hal', answers: { age: '38', presentation: 'man', hair: 'short brown', outfit: 'green cardigan' },
    deps: { paint: sheetPainter(1), readCartoonView: reader({ figures: 1, kinds: ['person'], style: 'cartoon' }) } }));
  assert.equal(done.status, 'error'); assert.match(done.error, /found 1 figure\(s\), wanted 3/);
});
test('a panel read as a photograph is refused after three attempts, with the reason', async () => {
  const done = await waitJob(C.startCartoonSheet({ series, kind: 'person', name: 'Hal Photo', answers: { age: '38', presentation: 'man', hair: 'short brown', outfit: 'green cardigan' },
    deps: { paint: sheetPainter(3), readCartoonView: reader({ figures: 1, kinds: ['person'], style: 'photograph' }) } }));
  assert.equal(done.status, 'error'); assert.match(done.error, /photograph/); assert.match(done.error, /3 attempts/);
});
test('a panel the vision model could not read is unchecked, so the sheet fails', async () => {
  const done = await waitJob(C.startCartoonSheet({ series, kind: 'product', name: 'laptop', answers: { what: 'old silver laptop', size: '36 cm', colours: 'silver' },
    deps: { paint: sheetPainter(2), readCartoonView: async () => ({ seen: null, note: 'no reading: the vision model answered 500' }) } }));
  assert.equal(done.status, 'error'); assert.match(done.error, /unchecked|no reading/);
});
test('a location plate with nobody in it is kept as one view', async () => {
  const done = await waitJob(C.startCartoonSheet({ series, kind: 'location', name: 'garage', answers: { place: 'a cluttered garage' },
    deps: { paint: flatPainter(grey), readCartoonView: reader({ figures: 0, kinds: [], style: 'cartoon' }) } }));
  assert.equal(done.status, 'done', done.error); assert.equal(done.result.views.length, 1); assert.ok(done.result.area);
});
test('an outfit edit repaints below the head and keeps the head pixels', async () => {
  const made = await waitJob(C.startCartoonSheet({ series, kind: 'person', name: 'Hal', answers: { age: '38', presentation: 'man', hair: 'short brown', outfit: 'green cardigan' },
    deps: { paint: sheetPainter(3), readCartoonView: reader({ figures: 1, kinds: ['person'], style: 'cartoon' }) } }));
  assert.equal(made.status, 'done', made.error);
  const inpaint = async png => { const m = await sharp(png).metadata(); return sharp({ create: { width: m.width, height: m.height, channels: 3, background: { r: 20, g: 200, b: 20 } } }).png().toBuffer(); };
  const done = await waitJob(C.startCartoonOutfit({ cast: made.result.cast, outfit: 'a yellow raincoat', deps: { inpaint, readCartoonView: reader({ figures: 1, kinds: ['person'], style: 'cartoon' }) } }));
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.result.views.length, 3);
  for (const c of done.result.checks) assert.ok(c.headDiff < 3, `head changed by ${c.headDiff}`);
  assert.ok(done.result.checks.every(c => c.bodyDiff > 20), 'the body was repainted');
});

// ── Task 6: scene stills ───────────────────────────────────────────────────────────────────────────
const sheetOf = async (kind, name, answers, k) => (await waitJob(C.startCartoonSheet({ series, kind, name, answers, deps: { paint: k ? sheetPainter(k) : flatPainter(grey), readCartoonView: reader(k ? { figures: 1, kinds: [kind === 'robot' ? 'robot' : 'person'], style: 'cartoon' } : { figures: 0, kinds: [], style: 'cartoon' }) } }))).result.cast;
test('a scene still stands the man and the robot on the plate at scale; a repaint that loses a figure fails the scale check', async () => {
  const place = await sheetOf('location', 'scene garage', { place: 'a garage' }, 0);
  const hal = await sheetOf('person', 'Hal Scene', { age: '38', presentation: 'man', hair: 'brown', outfit: 'green cardigan' }, 3);
  const unit = await sheetOf('robot', 'Unit Scene', { build: 'boxy' }, 3);
  const keep = async png => sharp(png).removeAlpha().png().toBuffer();
  const done = await waitJob(C.startCartoonScene({ series, location: place, cast: [hal, unit], deps: { repaint: keep, readCartoonView: reader({ figures: 2, kinds: ['person', 'robot'], style: 'cartoon' }) } }));
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.result.placements.length, 2);
  const [h, u] = done.result.scale.measured;
  assert.ok(Math.abs(u / h - 0.6) < 0.09, `measured ratio ${u / h}`);
  assert.ok(done.result.still);
  const { getCast } = await import('../server/media/series.js');
  const plateFile = join(dir, 'media', getCast(place).views[0]);
  const lose = async () => sharp(plateFile).png().toBuffer();
  const bad = await waitJob(C.startCartoonScene({ series, location: place, cast: [hal, unit], deps: { repaint: lose, readCartoonView: reader({ figures: 2, kinds: [], style: 'cartoon' }) } }));
  assert.equal(bad.status, 'error'); assert.match(bad.error, /scale|height/);
});
test('a scene naming a cast entry that does not exist is refused before any work', () => {
  assert.throws(() => C.startCartoonScene({ series, location: 'nope', cast: [] }), /location/);
});

// ── Task 7: tools and routes ──────────────────────────────────────────────────────────────────────
test('cartoon tools are offered to agents', () => {
  const names = C.createCartoonTools().map(t => t.name);
  for (const n of ['cartoon.style', 'cartoon.sheet', 'cartoon.outfit', 'cartoon.scene', 'cartoon.status']) assert.ok(names.includes(n), n);
  for (const t of C.createCartoonTools()) assert.equal(t.parameters.type, 'object');
});
test('a sheet for a series that does not exist answers 404 with an error message', async () => {
  const express = (await import('express')).default;
  const app = express(); app.use(express.json()); C.installCartoonRoutes(app);
  const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/cartoon/sheet`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ series: 'no-such-series', kind: 'robot', name: 'Unit' }) });
    assert.equal(r.status, 404); assert.ok((await r.json()).error);
    const s = await fetch(`http://127.0.0.1:${srv.address().port}/api/cartoon`); assert.equal(s.status, 200);
  } finally { srv.close(); }
});

// ── Task 8: episodes ──────────────────────────────────────────────────────────────────────────────
const { spawnSync } = await import('node:child_process');
const { writeWav } = await import('../server/media/flat/audio.js');
const story = (over = {}) => JSON.stringify({
  title: 'Cold Storage',
  characters: [
    { name: 'Hal', kind: 'person', answers: { age: '38', presentation: 'man', hair: 'short brown', outfit: 'green cardigan', build: '180 cm' } },
    { name: 'Unit', kind: 'robot', answers: { build: 'boxy, 108 cm', outfit: 'teal metal body' } },
  ],
  props: [{ name: 'laptop', answers: { what: 'old silver laptop', size: '36 cm', colours: 'silver' } }],
  locations: [{ name: 'garage', answers: { place: 'a cluttered garage' } }],
  beats: ['remembers', 'searches', 'admits', 'realises'],
  parts: [
    { shots: [
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'wide', actions: ['Hal opens a box'], speaker: 'Unit', line: 'This is a long line that the robot says.' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'medium', actions: ['Unit rolls in'], speaker: 'Hal', line: 'Where is it?' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: ['laptop'], camera: 'medium', actions: ['Unit shows a photo'], speaker: 'Unit', line: 'I sold it.' },
    ] },
    { shots: [
      { location: 'garage', cast: ['Hal'], props: [], camera: 'close-up', actions: ['Hal freezes'], speaker: 'Hal', line: 'My Bitcoin.' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'medium', actions: ['Unit tilts'], speaker: 'Unit', line: 'Twelve dollars.' },
      { location: 'garage', cast: ['Hal', 'Unit'], props: [], camera: 'wide', actions: ['Hal sits'], speaker: null, line: '' },
    ] },
  ],
  ...over,
});
const episodePainter = async items => Promise.all(items.map(it => /three views/.test(it.prompt) ? sheetPainter(3)([it]).then(r => r[0]) : /shown twice/.test(it.prompt) ? sheetPainter(2)([it]).then(r => r[0]) : flatPainter(grey)([it]).then(r => r[0])));
// sheet panels (narrow) hold one figure; a wide picture holds figures only where the dark sheet figures were placed (a plate has none)
const episodeReader = async png => {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width < 1300) return { seen: { figures: 1, kinds: ['person'], style: 'cartoon' }, note: null };
  let dark = 0; for (let i = 0; i < data.length; i += 3) if (data[i] + data[i + 1] + data[i + 2] < 180) dark++;
  return { seen: { figures: dark / (info.width * info.height) > 0.01 ? 3 : 0, kinds: [], style: 'cartoon' }, note: null };
};
const wanClip = async (startPng, spec) => {
  const out = join(dir, `clip-${n++}.mp4`);
  spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=teal:s=${spec.width}x${spec.height}:r=24:d=${spec.seconds}`, '-pix_fmt', 'yuv420p', out]);
  return out;
};
const speakSeconds = text => /long line/.test(text) ? 7 : 2;
const speak = async text => ({ buf: writeWav(new Float32Array(Math.round(speakSeconds(text) * 24000)).fill(0.1), 24000), ext: 'wav' });
const copyThrough = async (i, _s, o) => { (await import('node:fs')).copyFileSync(i, o); return {}; };
const baseDeps = { paint: episodePainter, readCartoonView: episodeReader, repaint: async png => sharp(png).removeAlpha().png().toBuffer(), i2v: wanClip, speak, grade: copyThrough, sound: async (i, o) => { (await import('node:fs')).copyFileSync(i, o); return {}; }, voices: { robot: 'overlord', man: 'test-man' }, allowed: new Set(['vaughn-one', 'overlord', 'test-man']) };
const probe = f => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout);

test('an episode whose story never checks out is refused before any painting or filming', async () => {
  let painted = 0, filmed = 0;
  const bad = story({ parts: [{ shots: [{ location: 'moon', cast: ['Hal'], props: [], camera: 'x', actions: [], speaker: 'Hal', line: 'hi' }] }] });
  const done = await waitJob(C.startCartoonEpisode({ series, premise: 'Cold Storage', deps: { ...baseDeps, write: async () => bad, paint: async i => { painted++; return episodePainter(i); }, i2v: async (...a) => { filmed++; return wanClip(...a); } } }), 60_000);
  assert.equal(done.status, 'error'); assert.match(done.error, /moon/);
  assert.equal(painted, 0); assert.equal(filmed, 0);
});
test('a voice that fails stops the episode and names the voice', async () => {
  const done = await waitJob(C.startCartoonEpisode({ series, premise: 'Cold Storage', deps: { ...baseDeps, write: async () => story(), speak: async (_t, voice) => { throw new Error(`VoiceStudio could not speak a line as ${voice}`); } } }), 120_000);
  assert.equal(done.status, 'error'); assert.match(done.error, /overlord|test-man/);
});
test('an episode: storyboard, a long line held on its last frame, part 2 from a close-up, two parts joined', async () => {
  const done = await waitJob(C.startCartoonEpisode({ series, premise: 'Cold Storage', deps: { ...baseDeps, write: async () => story() } }), 180_000);
  assert.equal(done.status, 'done', done.error);
  const r = done.result;
  assert.equal(r.parts.length, 2); assert.ok(r.film); assert.ok(r.storyboard);
  const t0 = r.timeline[0][0];
  assert.equal(t0.lineSeconds, 7); assert.equal(t0.clipSeconds, 5); assert.ok(Math.abs(t0.holdSeconds - 2.4) < 0.05);
  const part1 = r.timeline[0].reduce((a, s) => a + s.seconds, 0);
  assert.ok(Math.abs(probe(join(dir, 'video', r.parts[0])) - part1) < 0.15, `part 1 ${probe(join(dir, 'video', r.parts[0]))} vs ${part1}`);
  assert.equal(r.shots[1][0].start, 'close-up of part 1');
  const m = await sharp(join(dir, 'media', r.shots[1][0].still)).metadata();
  assert.deepEqual([m.width, m.height], [960, 544]);
  assert.notEqual(r.shots[1][0].still, r.shots[0][2].still);
  assert.equal(r.voices.Unit, 'overlord'); assert.equal(r.voices.Hal, 'test-man');
});
test('cartoon.episode is offered to agents', () => assert.ok(C.createCartoonTools().some(t => t.name === 'cartoon.episode')));

// ── Final review fixes ─────────────────────────────────────────────────────────────────────────────
test('review 1: a show or franchise name in a sheet, outfit or scene is refused before painting', async () => {
  assert.throws(() => C.startCartoonSheet({ series, kind: 'robot', name: 'Pikachu', answers: {} }), e => e.status === 400 && /pikachu/i.test(e.message));
  assert.throws(() => C.startCartoonSheet({ series, kind: 'person', name: 'Dan', answers: { age: '40', presentation: 'man', hair: 'none', outfit: 'dressed like the simpsons' } }), e => e.status === 400);
  const place = await sheetOf('location', 'review garage', { place: 'a garage' }, 0);
  assert.throws(() => C.startCartoonScene({ series, location: place, cast: [], prompt: 'in the style of studio ghibli' }), e => e.status === 400);
});
test('review 2: a scene still whose figures the vision model cannot confirm is not kept', async () => {
  const place = await sheetOf('location', 'review2 garage', { place: 'a garage' }, 0);
  const hal = await sheetOf('person', 'Hal Review', { age: '38', presentation: 'man', hair: 'brown', outfit: 'green cardigan' }, 3);
  const keep = async png => sharp(png).removeAlpha().png().toBuffer();
  const short = await waitJob(C.startCartoonScene({ series, location: place, cast: [hal], deps: { repaint: keep, readCartoonView: reader({ figures: 0, kinds: [], style: 'cartoon' }) } }));
  assert.equal(short.status, 'error'); assert.match(short.error, /figure/);
  const none = await waitJob(C.startCartoonScene({ series, location: place, cast: [hal], deps: { repaint: keep, readCartoonView: async () => ({ seen: null, note: 'no reading: answered 500' }) } }));
  assert.equal(none.status, 'error'); assert.match(none.error, /unchecked|no reading/);
});
test('review 4: an unknown voice is refused before the episode is queued', () => {
  assert.throws(() => C.startCartoonEpisode({ series, premise: 'Cold Storage premise', voices: { robot: 'nope' }, deps: { ...baseDeps, voices: undefined, allowed: new Set(['overlord']) } }), e => e.status === 400 && /nope/.test(e.message));
});
test('review 5: a tool that hangs is stopped after its time limit', async () => {
  await assert.rejects(C.runTool(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 }), /timed out/);
});
test('review 6: a storyboard can be filmed from its folder after the job record is gone', async () => {
  const sb = await waitJob(C.startCartoonEpisode({ series, premise: 'Cold Storage', storyboardOnly: true, deps: { ...baseDeps, write: async () => story() } }), 120_000);
  assert.equal(sb.status, 'done', sb.error);
  const { cpSync } = await import('node:fs');
  cpSync(join(dir, 'creations', sb.id), join(dir, 'creations', 'look-gone1234'), { recursive: true });
  const film = await waitJob(C.startCartoonEpisode({ series, from: 'look-gone1234', deps: baseDeps }), 180_000);
  assert.equal(film.status, 'done', film.error); assert.ok(film.result.film);
});
test('live 2: a sheet painted with more views than asked keeps the first ones', async () => {
  const done = await waitJob(C.startCartoonSheet({ series, kind: 'robot', name: 'Unit Five', answers: { build: 'boxy' }, deps: { paint: sheetPainter(5), readCartoonView: reader({ figures: 1, kinds: ['robot'], style: 'cartoon' }) } }));
  assert.equal(done.status, 'done', done.error); assert.equal(done.result.views.length, 3); assert.equal(done.result.figuresFound, 5);
});
