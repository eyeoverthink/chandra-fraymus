// The commercial package (commercial.js; R3 audit 2026-12-07, client 4): one brief → three shapes and a 15 s cut-down
// of each, SRT + VTT, a music bed ducked under the voice, stereo, exact lengths, −14 LUFS ±1 under −1 dBTP (measured
// here with ffmpeg's ebur128), and no prop the brief did not ask for. Speech-like voice, synthesised bed: CPU only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { commercialScript, makeCommercial, synthMusicBed, planSpotCut, captionFiles, parseSrt, SHAPES } from '../server/media/commercial.js';
import { normalizeFlat } from '../server/media/flat/plan.js';
import { writeWav } from '../server/media/flat/audio.js';
import { parseEbur128 } from '../server/media/loudness.js';
import { validateChain, BUILTIN_CHAINS, STEP_KINDS } from '../server/media/make-chains.js';
import { speechLike } from './helpers/speech-like.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const ebur = file => parseEbur128(spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-map', '0:a:0', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', windowsHide: true }).stderr);
const probe = file => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,channels', '-of', 'json', file], { encoding: 'utf8' }).stdout);

const BRIEF = { title: 'Pinecrest Tea', shots: [
  { say: 'Mornings feel heavy when the clock starts racing.', where: 'city', show: ['clock'], who: [{ who: 'nilo', feel: 'tired' }] },
  { say: 'Meet Pinecrest Tea, grown slowly on misty farms.', where: 'mountains', show: ['tree'], who: [{ who: 'nilo', feel: 'surprised' }] },
  { say: 'Every leaf is picked by hand and dried in the sun.', where: 'field', show: ['sun'], who: [{ who: 'bru', feel: 'happy' }] },
  { say: 'Start your morning the bright way with Pinecrest Tea.', where: 'sunset', show: ['logo'], who: [{ who: 'nilo', feel: 'proud' }] },
] };

test('a commercial shows only what the brief asked for: no egg on the end card, the logo there instead', () => {
  // the plain flat look adds props from the words ("Start your morning" → egg); a commercial does not
  const plain = normalizeFlat(BRIEF, { seconds: 15 }, { final: true });
  assert.ok(plain.shots[3].props.includes('egg'), 'the flat art director still stages from the words outside a commercial');
  const c = commercialScript(BRIEF, { seconds: 15, brand: { name: 'Pinecrest Tea', logo: 'logo.png' }, briefText: 'tea from misty farms' });
  assert.equal(c.ok, true, c.reason);
  for (const s of c.shots) for (const p of s.props) assert.ok(c.allowedProps.includes(p), `${p} was not asked for`);
  assert.ok(!c.shots.some(s => s.props.includes('egg')), 'no egg');
  const end = c.shots[c.shots.length - 1];
  assert.equal(end.logo, true); assert.equal(end.label, '');
  assert.ok(end.cast.every(m => m.at !== 'center'), 'the cast stands beside the logo');
  // an unasked prop the writer adds is dropped and the drop is recorded
  const w = commercialScript({ shots: BRIEF.shots.map((s, i) => (i === 1 ? { ...s, show: ['tree', 'cannon'] } : s)) }, { seconds: 15, briefText: 'tea' });
  assert.ok(w.allowedProps.includes('cannon'), 'what the brief\'s own shot list names is the brief');
  const strict = normalizeFlat(BRIEF, { seconds: 15, strictProps: true, allowedProps: ['clock', 'tree', 'sun'] }, { final: true });
  assert.ok(strict.shots.every(s => s.props.every(p => ['clock', 'tree', 'sun'].includes(p))));
});

test('cut-down plan: shot cuts in the pauses, the last line and the end card kept, exactly the target length', () => {
  const lines = [[0.25, 3.2], [3.9, 7.1], [7.8, 11.0], [11.7, 15.2], [15.9, 19.0], [19.7, 22.8]];
  const cuts = [0, 3.8, 7.7, 11.6, 15.8, 19.6];
  const p = planSpotCut({ cuts, lines, full: 30, target: 15 });
  assert.equal(p.onShotCuts, true);
  assert.equal(p.tail.from, 19.6, 'the tail starts on the end card');
  assert.ok(cuts.includes(p.join), 'the body ends on a shot cut');
  assert.ok(Math.abs(p.join + (p.tail.to - p.tail.from) - 15) < 1e-6);
  assert.ok(p.tail.to - 22.8 >= 0.8, 'the end card holds after its line');
  for (const t of [p.join, p.tail.from]) assert.ok(lines.every(([a, z]) => t <= a || t >= z), `${t} is in a pause`);
  assert.throws(() => planSpotCut({ cuts, lines, full: 14, target: 15 }), /longer than 15/);
  const caps = captionFiles([{ at: 0.25, until: 1.1, words: ['Mornings', 'feel'] }, { at: 1.1, until: 1.9, words: ['heavy.'] }], { end: 15 });
  assert.match(caps.srt, /^1\n00:00:00,250 --> 00:00:01,100\nMornings feel\n/);
  assert.match(caps.vtt, /^WEBVTT\n\n00:00:00\.250 --> 00:00:01\.100\nMornings feel\n/);
  assert.deepEqual(parseSrt(caps.srt).map(c => c.text), ['Mornings feel', 'heavy.']);
  const bed = synthMusicBed(4, { bpm: 128 });
  assert.equal(bed.L.length, 4 * 48000); assert.ok(Math.abs(bed.bar - 1.875) < 1e-9);
  let peak = 0, diff = 0; for (let i = 0; i < bed.L.length; i++) { peak = Math.max(peak, Math.abs(bed.L[i])); diff += Math.abs(bed.L[i] - bed.R[i]); }
  assert.ok(Math.abs(peak - 0.9) < 1e-3 && diff > 1, 'a stereo bed at peak 0.9');
});

test('make chains: a built-in brief → commercial chain with a commercial step', () => {
  assert.equal(STEP_KINDS.commercial.gives, 'video');
  const c = BUILTIN_CHAINS.find(x => x.id === 'brief-to-commercial');
  assert.ok(c); assert.equal(validateChain(c).ok, true);
  assert.equal(validateChain({ steps: [{ kind: 'music', prompt: 'an upbeat bed' }, { kind: 'commercial', prompt: 'a tea advert' }] }).ok, true);
});

test('the commercial package: three shapes + 15 s cut-downs, SRT and VTT, exact lengths, stereo, −14 ±1 LUFS, true peak ≤ −1 dBTP', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'commercial-'));
  try {
    const cv = createCanvas(300, 300), g = cv.getContext('2d'); g.fillStyle = '#1f6f4a'; g.beginPath(); g.arc(150, 150, 140, 0, 7); g.fill();
    const logo = join(dir, 'logo.png'); writeFileSync(logo, cv.toBuffer('image/png'));
    const brand = { name: 'Pinecrest Tea', logo };
    const long = { ...BRIEF, shots: [...BRIEF.shots.slice(0, 3),
      { say: 'Steep it for three minutes and breathe in the calm.', where: 'room', show: ['clock'], who: [{ who: 'nilo', feel: 'happy' }] },
      { say: 'Fresh tins arrive at your door every single month.', where: 'city', show: ['crate'], who: [{ who: 'dot', feel: 'happy' }] },
      BRIEF.shots[3]] };
    const script = commercialScript(long, { seconds: 24, brand, briefText: 'tea' });
    assert.equal(script.ok, true, script.reason);
    const wavs = script.shots.map((s, i) => { const p = join(dir, `l${i}.wav`); writeFileSync(p, writeWav(speechLike(2.6 + 0.2 * i, { seed: i + 3 }))); return p; });
    const r = await makeCommercial({ title: 'Pinecrest Tea', shots: script.shots, lineWavs: wavs, seconds: 24, outDir: join(dir, 'out'), base: 'spot', brand, cutSeconds: 15, fps: 6 });
    assert.equal(r.ok, true, r.problems.join('; '));
    assert.deepEqual(Object.keys(r.shapes), SHAPES);
    const size = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] };
    for (const shape of SHAPES) {
      for (const [file, secs] of [[r.shapes[shape].file, 24], [r.cutdown.shapes[shape].file, 15]]) {
        const path = join(dir, 'out', file), p = probe(path), v = p.streams.find(s => s.codec_type === 'video'), a = p.streams.find(s => s.codec_type === 'audio');
        assert.ok(Math.abs(Number(p.format.duration) - secs) <= 0.05, `${file}: ${p.format.duration} s, not ${secs}`);
        assert.deepEqual([v.width, v.height], size[shape], file);
        assert.equal(a.channels, 2, `${file} is stereo`);
        const m = ebur(path);
        assert.ok(Math.abs(m.integrated + 14) <= 1, `${file}: ${m.integrated} LUFS`);
        assert.ok(m.truePeak <= -1, `${file}: true peak ${m.truePeak} dBTP`);
      }
    }
    for (const f of ['spot.srt', 'spot.vtt', 'spot-15s.srt', 'spot-15s.vtt']) assert.ok(existsSync(join(dir, 'out', f)), f);
    assert.equal(r.captions.matchesNarration, true);
    const said = script.shots.map(s => s.say).join(' ').split(/\s+/);
    assert.deepEqual(parseSrt(readFileSync(join(dir, 'out', 'spot.srt'), 'utf8')).flatMap(c => c.text.split(' ')), said, 'the SRT carries the narration word for word');
    assert.ok(readFileSync(join(dir, 'out', 'spot.vtt'), 'utf8').startsWith('WEBVTT'));
    assert.ok(parseSrt(readFileSync(join(dir, 'out', 'spot-15s.srt'), 'utf8')).every(c => c.until <= 15.001));
    assert.equal(r.music.ducked, true); assert.equal(r.music.kind, 'synth');
    assert.ok(r.cutdown.plan.tailLines >= 1, 'the cut-down keeps the end card line');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
