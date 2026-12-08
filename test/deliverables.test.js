import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import {
  PRESETS, PRESET_NAMES, parseEbur128, checkDelivery, measureLoudness, normalizeToPreset, exportProRes,
  SAFE_AREAS, safeBox, endCardLayout, renderEndCardFrame, appendEndCard, formatFor, deltaE, hexToRgb,
  startDeliver, deliverJob, createDeliverTools,
} from '../server/media/deliverables.js';

const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0;
const scratch = name => { assert.notEqual(DATA_DIR, REAL_DATA_DIR, 'tests never use the real data folder'); const d = join(DATA_DIR, `deliver-${name}-${Date.now()}`); mkdirSync(d, { recursive: true }); return d; };
const ff = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { windowsHide: true });
const probeJson = p => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', p], { windowsHide: true }).toString());

test('presets carry the published loudness targets', () => {
  assert.deepEqual([PRESETS['broadcast-eu'].I, PRESETS['broadcast-eu'].TP], [-23, -1]);   // EBU R128
  assert.deepEqual([PRESETS['broadcast-us'].I, PRESETS['broadcast-us'].TP], [-24, -2]);   // ATSC A/85
  assert.deepEqual([PRESETS.streaming.I, PRESETS.streaming.TP], [-14, -1]);
  assert.ok(PRESETS.social && PRESET_NAMES.includes('social'));
  for (const p of PRESET_NAMES) assert.ok(PRESETS[p].tolerance === 0.5, `${p}: ±0.5 LU`);
});

test('the ebur128 summary is read, and the check holds ±0.5 LU and the true-peak ceiling', () => {
  const sample = `[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -23.2 LUFS
    Threshold: -33.4 LUFS

  Loudness range:
    LRA:         4.1 LU
    Threshold: -43.3 LUFS
    LRA low:   -25.6 LUFS
    LRA high:  -21.5 LUFS

  True peak:
    Peak:       -1.4 dBFS`;
  assert.deepEqual(parseEbur128(sample), { I: -23.2, LRA: 4.1, TP: -1.4 });
  assert.equal(parseEbur128('no summary here'), null);
  assert.equal(checkDelivery({ I: -23.2, TP: -1.4 }, 'broadcast-eu').ok, true);
  const loud = checkDelivery({ I: -22.3, TP: -1.4 }, 'broadcast-eu');
  assert.equal(loud.ok, false); assert.equal(loud.loudnessOk, false); assert.match(loud.why, /0\.7 LU/);
  const peaky = checkDelivery({ I: -23, TP: -0.8 }, 'broadcast-eu');
  assert.equal(peaky.ok, false); assert.equal(peaky.peakOk, false);
  assert.equal(checkDelivery({ I: -24.4, TP: -2.0 }, 'broadcast-us').ok, true, 'exactly at the ceiling passes');
});

test('end card text and logo sit inside the safe area in all three formats, and long text is fitted', () => {
  for (const format of ['16:9', '9:16', '1:1']) {
    const [w, h] = format === '16:9' ? [1920, 1080] : format === '9:16' ? [1080, 1920] : [1080, 1080];
    const safe = safeBox(format, w, h);
    assert.ok(safe.x >= 0 && safe.y >= 0 && safe.x + safe.w <= w && safe.y + safe.h <= h);
    const ctx = createCanvas(w, h).getContext('2d');
    const lay = endCardLayout(ctx, { w, h, format, logoAspect: 2, tagline: 'Made by hand in the mountains, shipped to your door the same week we roast it', legal: 'Offer valid in participating stores only. Terms and conditions apply. See website for details. Not available in all regions.' });
    for (const key of ['logo', 'tagline', 'legal']) {
      const b = lay[key];
      assert.ok(b, `${format}: ${key} placed`);
      assert.ok(b.x >= safe.x - 0.5 && b.y >= safe.y - 0.5 && b.x + b.w <= safe.x + safe.w + 0.5 && b.y + b.h <= safe.y + safe.h + 0.5, `${format}: ${key} ${JSON.stringify(b)} inside ${JSON.stringify(safe)}`);
    }
    assert.ok(lay.tagline.y >= lay.logo.y + lay.logo.h, `${format}: tagline under the logo`);
    assert.ok(lay.legal.y >= lay.tagline.y + lay.tagline.h, `${format}: legal under the tagline`);
    assert.ok(lay.taglineLines.length <= 2 && lay.legalLines.length <= 3);
  }
  assert.ok(SAFE_AREAS['9:16'].bottom > SAFE_AREAS['9:16'].top, 'vertical keeps clear of the app UI at the bottom');
  assert.equal(formatFor(1920, 1080), '16:9'); assert.equal(formatFor(544, 960), '9:16'); assert.equal(formatFor(704, 704), '1:1');
});

function fixtureLogo(dir) {
  // a logo with two flat colour blocks — the ΔE check reads the middle of each
  const c = createCanvas(400, 200), g = c.getContext('2d');
  g.fillStyle = '#d7261e'; g.fillRect(0, 0, 200, 200);
  g.fillStyle = '#1e64d7'; g.fillRect(200, 0, 200, 200);
  const p = join(dir, 'logo.png'); writeFileSync(p, c.toBuffer('image/png'));
  return p;
}
const pixel = (rgba, w, x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 4; return [rgba[i], rgba[i + 1], rgba[i + 2]]; };

test('the logo is drawn without changing its colours (ΔE < 3) and ΔE is computed in Lab', async () => {
  assert.equal(deltaE([255, 0, 0], [255, 0, 0]), 0);
  assert.ok(deltaE([255, 0, 0], [0, 0, 255]) > 100);
  const dir = scratch('card');
  const logo = fixtureLogo(dir);
  const f = await renderEndCardFrame({ w: 1920, h: 1080, format: '16:9', logo, tagline: 'Taste the mountain', legal: 'Terms apply.', t: 0 });
  const L = f.layout.logo;
  assert.ok(Math.abs(L.w / L.h - 2) < 0.02, 'logo keeps its shape');
  assert.ok(deltaE(pixel(f.rgba, 1920, L.x + L.w * 0.25, L.y + L.h / 2), hexToRgb('#d7261e')) < 3);
  assert.ok(deltaE(pixel(f.rgba, 1920, L.x + L.w * 0.75, L.y + L.h / 2), hexToRgb('#1e64d7')) < 3);
  // a text logo when no picture is given
  const t = await renderEndCardFrame({ w: 1080, h: 1920, format: '9:16', logoText: 'ACME', tagline: 'Built to last' });
  assert.ok(t.layout.logo.w > 0);
});

const clip = (dir, { size = '640x360', dur = 3, audio = 'sine=frequency=440', loud = 0 } = {}) => {
  const p = join(dir, `clip-${size}-${dur}-${loud}.mp4`);
  const a = audio ? ['-f', 'lavfi', '-i', `${audio}:duration=${dur}`] : [];
  const af = audio ? ['-af', `volume=${loud}dB`] : [];
  ff(['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=30:duration=${dur}`, ...a, ...af, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(audio ? ['-c:a', 'aac', '-b:a', '192k', '-shortest'] : []), p]);
  return p;
};

test('two-pass loudness lands every preset within ±0.5 LU and under its true-peak ceiling (real ffmpeg)', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
  const dir = scratch('loud');
  // pink noise with a sharp sine burst: a peaky source that would clip if only gained up
  const src = join(dir, 'peaky.mp4');
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=8', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.08:duration=8:seed=3',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:duration=8', '-filter_complex', "[2:a]volume='if(between(t,3,3.15),0.95,0)':eval=frame[b];[1:a][b]amix=inputs=2:normalize=0[a]",
    '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-shortest', src]);
  const before = await measureLoudness(src);
  assert.ok(before && Number.isFinite(before.I), 'measured before');
  for (const preset of ['broadcast-eu', 'broadcast-us', 'streaming', 'social']) {
    const out = join(dir, `out-${preset}.mp4`);
    const r = await normalizeToPreset(src, out, preset);
    const m = await measureLoudness(out);                                            // measured again, independently
    assert.ok(Math.abs(m.I - PRESETS[preset].I) <= 0.5, `${preset}: I ${m.I} vs ${PRESETS[preset].I}`);
    assert.ok(m.TP <= PRESETS[preset].TP, `${preset}: true peak ${m.TP} vs ceiling ${PRESETS[preset].TP}`);
    assert.equal(r.check.ok, true, `${preset}: own check agrees`);
    assert.ok(r.passes >= 2, 'two passes at least');
    console.log(`# ${preset}: before I ${before.I} TP ${before.TP} → ${r.normalization}, ${r.passes} passes → I ${m.I} TP ${m.TP}`);
  }
  await assert.rejects(normalizeToPreset(clip(dir, { audio: null }), join(dir, 'x.mp4'), 'streaming'), /no sound/);
  await assert.rejects(normalizeToPreset(src, join(dir, 'y.mp4'), 'cinema'), /preset/);
});

test('ProRes 422 HQ export: ffprobe reads profile HQ, 10-bit 4:2:2, PCM sound (real ffmpeg)', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
  const dir = scratch('prores');
  const src = clip(dir, { dur: 2 });
  const out = join(dir, 'master.mov');
  const r = await exportProRes(src, out);
  const j = probeJson(out), v = j.streams.find(s => s.codec_type === 'video'), a = j.streams.find(s => s.codec_type === 'audio');
  assert.equal(v.codec_name, 'prores'); assert.equal(v.profile, 'HQ'); assert.equal(v.pix_fmt, 'yuv422p10le');
  assert.equal(a.codec_name, 'pcm_s24le');
  assert.equal(r.profile, 'HQ');
});

test('an end card is appended: length adds up, the logo keeps its colours in every format (real ffmpeg)', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
  const dir = scratch('append');
  const logo = fixtureLogo(dir);
  for (const [size, fmt] of [['640x360', '16:9'], ['360x640', '9:16'], ['480x480', '1:1']]) {
    const src = clip(dir, { size, dur: 2 });
    const out = join(dir, `card-${fmt.replace(':', 'x')}.mp4`);
    const r = await appendEndCard(src, out, { logo, tagline: 'Taste the mountain', legal: 'Terms apply.', seconds: 2, pushIn: 0 });
    assert.equal(r.format, fmt);
    const j = probeJson(out), d = Number(j.format.duration);
    assert.ok(Math.abs(d - 4) < 0.15, `${fmt}: ${d} s`);
    assert.ok(j.streams.some(s => s.codec_type === 'audio'), 'sound kept, silence under the card');
    const v = j.streams.find(s => s.codec_type === 'video'); assert.equal(`${v.width}x${v.height}`, size);
    // the last frame, decoded: logo colours within ΔE 3 of the source after encoding
    const [w, h] = size.split('x').map(Number);
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-sseof', '-0.2', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true, maxBuffer: 64 << 20 });
    const L = r.layout.logo, px = (x, y) => { const i = (Math.round(y) * w + Math.round(x)) * 3; return [raw[i], raw[i + 1], raw[i + 2]]; };
    const red = deltaE(px(L.x + L.w * 0.25, L.y + L.h / 2), hexToRgb('#d7261e')), blue = deltaE(px(L.x + L.w * 0.75, L.y + L.h / 2), hexToRgb('#1e64d7'));
    assert.ok(red < 3 && blue < 3, `${fmt}: ΔE red ${red.toFixed(2)} blue ${blue.toFixed(2)}`);
  }
});

const ocrOk = process.platform === 'win32' && existsSync('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
test('the tagline is read back exactly by the OCR engine (Windows Media OCR), in all three formats', { skip: !ocrOk && 'no Windows OCR' }, async t => {
  const { ocrRecognize } = await import('../server/media/ocr-engine.js');
  for (const [w, h, format] of [[1920, 1080, '16:9'], [1080, 1920, '9:16'], [1080, 1080, '1:1']]) {
    const f = await renderEndCardFrame({ w, h, format, logoText: 'ACME', tagline: 'Taste the mountain', legal: 'Terms apply.', png: true });
    let res;
    try { res = await ocrRecognize(f.png); } catch (e) { t.skip(`OCR unavailable: ${e.message}`); return; }
    console.log(`# OCR ${format}: ${JSON.stringify(res.lines)}`);
    assert.ok(res.lines.some(l => l.trim() === 'Taste the mountain'), `${format}: OCR read ${JSON.stringify(res.lines)}`);
  }
});

test('a delivery job: end card, then loudness, then a ProRes master, all on the shelf (real ffmpeg)', { skip: !ffmpegOk && 'no ffmpeg' }, async () => {
  const vdir = join(DATA_DIR, 'video'), mdir = join(DATA_DIR, 'media'); mkdirSync(vdir, { recursive: true }); mkdirSync(mdir, { recursive: true });
  assert.notEqual(DATA_DIR, REAL_DATA_DIR);
  const name = `${Date.now()}-dlvtest.mp4`;
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', join(vdir, name)]);
  const logoName = `${Date.now()}-dlvlogo.png`; writeFileSync(join(mdir, logoName), (() => { const c = createCanvas(200, 100), g = c.getContext('2d'); g.fillStyle = '#20a040'; g.fillRect(0, 0, 200, 100); return c.toBuffer('image/png'); })());
  assert.throws(() => startDeliver({ file: name, preset: 'cinema' }), /preset/);
  assert.throws(() => startDeliver({ file: '../secret.mp4', preset: 'streaming' }), /bare file name/);
  assert.throws(() => startDeliver({ file: name }), /nothing to do/);
  const job = startDeliver({ file: name, preset: 'broadcast-eu', prores: true, logo: logoName, tagline: 'Taste the mountain', cardSeconds: 2 });
  let j; for (let i = 0; i < 600; i++) { j = deliverJob(job.id); if (j.status === 'done' || j.status === 'error') break; await new Promise(r => setTimeout(r, 200)); }
  assert.equal(j.status, 'done', j.error || '');
  assert.ok(existsSync(join(vdir, j.result.file)) && existsSync(join(vdir, j.result.master)));
  assert.equal(j.result.loudness.check.ok, true);
  assert.ok(Math.abs(j.result.loudness.after.I - -23) <= 0.5);
  assert.ok(Math.abs(j.result.seconds - 4) < 0.2, String(j.result.seconds));
  // the tool: declared the house way, and refuses a bad preset without throwing past the agent
  const tool = createDeliverTools().find(t => t.name === 'looks.deliver');
  assert.ok(tool && tool.ownsReply && tool.parameters.required.includes('file'));
  const bad = await tool.execute({ args: { file: name, preset: 'nope' } }).catch(e => ({ error: e.message }));
  assert.match(String(bad.error || bad.replyToUser), /preset/);
});
