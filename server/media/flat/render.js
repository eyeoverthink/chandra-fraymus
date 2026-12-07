/**
 * Flat render — recorded lines + a checked shot list become a film, and the film is measured.
 *
 * Order of work: the voice first, then the picture. Each line's exact start in the soundtrack is known
 * (audio.js lays the lines out itself), so each shot is cut in a tenth of a second before its line begins.
 * Frames are SVG drawn by Skia (@napi-rs/canvas, about 30 ms a frame on a CPU core — no graphics card, so a
 * film never waits for the GPU lease) and piped raw into ffmpeg, which also brings the sound to −14 LUFS,
 * the level short-video platforms normalise to.
 *
 * `checkFilm` then verifies by measurement what a person would otherwise have to watch for.
 */
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { FORMATS, LAYOUT, SETTINGS } from './kit.js';
import { alignLoops, lerpHex } from './morph.js';
import { silhouetteOf } from './silhouette.js';
import { shotSvg, layoutOf } from './scene.js';
import { RATE, readWav, writeWav, trimSilence, conformSoundtrack, synthSfx, longestSilence, captionTimeline } from './audio.js';
import { FLAT_PACE } from './plan.js';
import { loudnessTarget, measureLoudnorm, loudnormSecondPass, measureFileLoudness, judgeLoudness } from '../loudness.js';
import { CONFORM_TOLERANCE } from '../conform.js';

const execFileAsync = promisify(execFile);
export const FPS = 30;
const CUT_LEAD = 0.1;   // a picture arrives this long before the words it shows

/** Where each shot starts and ends, and what the caption shows when. Pure. */
export function buildTimeline(shots, track) {
  const cuts = track.starts.map((s, k) => (k === 0 ? 0 : Math.max(track.ends[k - 1], s - CUT_LEAD)));
  const spans = shots.map((sh, k) => ({ from: cuts[k], to: k + 1 < cuts.length ? cuts[k + 1] : track.seconds, lineStart: track.starts[k], lineEnd: track.ends[k] }));
  const captions = shots.flatMap((sh, k) => captionTimeline(sh.say, track.starts[k], track.ends[k], { perGroup: 3, maxChars: 16 }).map(g => ({ ...g, shot: k })));
  return { cuts, spans, captions, seconds: track.seconds };
}

/**
 * The morph for shot k (null when it has none): the previous shot's prop outline, placed where that prop stood,
 * flowing into this shot's prop outline (aligned to it), the colour kept readable on this shot's sky. Pure given
 * the silhouettes (silhouette.js).
 */
export function morphFor(shots, k, format, silhouettes) {
  const s = shots[k];
  if (!k || !s.morphFrom || !s.morphTo) return null;
  const a = silhouettes[s.morphFrom], b = silhouettes[s.morphTo];
  if (!a || !b) return null;
  const at = layoutOf(shots[k - 1], format).props.find(p => p.name === s.morphFrom);
  if (!at || !layoutOf(s, format).props.some(p => p.name === s.morphTo)) return null;
  const sky = (SETTINGS[s.setting] || SETTINGS.field).sky;
  const aligned = alignLoops(a.loop, b.loop).b;
  return { from: { loop: a.loop, x: at.x, y: at.y, scale: at.scale, colour: a.colour }, to: { loop: aligned, colour: b.colour }, bg: lerpHex(sky[0], sky[1], 0.5) };
}

/** A 16×9 luminance thumbprint of a frame, cheap enough to take from every frame that is rendered. */
function signature(data, w, h) {
  const gx = 16, gy = 9, out = new Float32Array(gx * gy);
  for (let y = 0; y < gy; y++) for (let x = 0; x < gx; x++) { const px = Math.floor((x + 0.5) * w / gx), py = Math.floor((y + 0.5) * h / gy), i = (py * w + px) * 4; out[y * gx + x] = 0.3 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2]; }
  return out;
}
const sigDiff = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]); return d / a.length; };
const sigSpread = a => { let mn = 255, mx = 0; for (const v of a) { mn = Math.min(mn, v); mx = Math.max(mx, v); } return mx - mn; };

/**
 * Render the film.
 * @param shots     checked shots from plan.js
 * @param lineWavs  one WAV file per shot (any 16-bit PCM rate; resampled by the caller to 24 kHz mono)
 * @returns {{ file, seconds, frames, renderSeconds, timeline, audio: {seconds, longestGap, longestSilence}, signatures }}
 */
export async function renderFlatFilm({ shots, lineWavs, format = '16:9', outPath, workDir, fps = FPS, onProgress = null, isCancelled = () => false, figures = 'flat', targetSeconds = null, loudness = null }) {
  const [w, h] = FORMATS[format] || FORMATS['16:9'];
  const lines = lineWavs.map((p, k) => { const { samples, rate } = readWav(readFileSync(p)); if (rate !== RATE) throw new Error(`line ${k + 1} is ${rate} Hz; the soundtrack is built at ${RATE}`); return { samples: trimSilence(samples, rate) }; });
  if (lines.length !== shots.length) throw new Error(`${lines.length} recorded lines for ${shots.length} shots`);
  const sfx = shots.map((s, k) => (s.sfx && s.sfx !== 'none' ? { samples: synthSfx(s.sfx, k + 1) } : null));
  // an asked length is met here, in the soundtrack the cuts are placed from: gaps widened (or tightened), then the end held or cut
  const target = Number(targetSeconds) > 0 ? Number(targetSeconds) : null;
  const track = conformSoundtrack(lines, sfx, target, { gap: FLAT_PACE.gap });
  const audioPath = join(workDir, 'soundtrack.wav');
  writeFileSync(audioPath, writeWav(track.mix));
  const tl = buildTimeline(shots, track);
  const total = target ? Math.round(target * fps) : Math.ceil(tl.seconds * fps);
  const t0 = Date.now();

  // two-pass loudness: the soundtrack is measured first, then one linear gain brings it to the target (−14 LUFS, −1 dBTP
  // unless broadcast is asked). Single-pass loudnorm left a 20 s spot at −17.2 LUFS while claiming −14.
  const lt = loudnessTarget(loudness);
  const pass1 = await measureLoudnorm({ inputs: ['-i', audioPath], target: lt });
  const af = `${loudnormSecondPass(lt, pass1)},aresample=48000`;
  const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0', '-i', audioPath,
    '-af', af, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-shortest', ...(target ? ['-t', String(target)] : []), outPath], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = ''; ff.stderr.on('data', d => { ffErr = (ffErr + d).slice(-2000); });
  const done = new Promise((res, rej) => { ff.on('error', rej); ff.on('close', code => (code === 0 ? res() : rej(new Error(`ffmpeg ended with code ${code}: ${ffErr.trim().slice(-300)}`)))); });
  ff.stdin.on('error', () => { /* reported through the close code */ });

  // the silhouettes the morphs need, measured once; a prop that cannot be outlined just keeps its plain cut
  const silhouettes = {};
  for (const name of new Set(shots.flatMap(s => (s.morphFrom ? [s.morphFrom, s.morphTo] : [])))) {
    try { silhouettes[name] = await silhouetteOf(name); } catch (e) { console.error('[flat] silhouette:', e.message); }
  }
  const morphs = shots.map((_, k) => morphFor(shots, k, format, silhouettes));
  const canvas = createCanvas(w, h), ctx = canvas.getContext('2d');
  const sigs = shots.map(() => ({ first: null, mid: null, last: null }));
  let k = 0, ci = 0;
  try {
    for (let n = 0; n < total; n++) {
      if (isCancelled()) throw new Error('cancelled');
      const t = n / fps;
      while (k + 1 < tl.spans.length && t >= tl.spans[k + 1].from) k++;
      while (ci + 1 < tl.captions.length && t >= tl.captions[ci + 1].at) ci++;
      const cap = tl.captions[ci], span = tl.spans[k];
      const showing = cap && t >= cap.at - 0.02 && t <= cap.until + 0.18;
      let hot = -1; if (showing) for (let i = 0; i < cap.times.length; i++) if (t >= cap.times[i]) hot = i;
      const svg = shotSvg(shots[k], t - span.from, { format, dur: span.to - span.from, caption: showing ? { words: cap.words, hot } : null, figures, morph: morphs[k] });
      const img = await loadImage(Buffer.from(svg));
      ctx.drawImage(img, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      const local = t - span.from, len = span.to - span.from, s = sigs[k];
      if (!s.first && local >= Math.min(0.2, len * 0.3)) s.first = signature(data, w, h);
      if (!s.mid && local >= len * 0.55) s.mid = signature(data, w, h);
      if (local >= len - 2.5 / fps) s.last = signature(data, w, h);
      if (!ff.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))) await new Promise(r => ff.stdin.once('drain', r));
      if (onProgress && n % 15 === 0) onProgress(n / total, k);
    }
    ff.stdin.end();
    await done;
  } catch (e) { try { ff.kill(); } catch (_) { /* already gone */ } throw e; }
  if (!existsSync(outPath) || statSync(outPath).size < 10_000) throw new Error('ffmpeg wrote no film');
  // what was made, as measured on disk: its length (ffprobe) and its loudness (EBU R128), not what was planned
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', outPath], { timeout: 30_000, windowsHide: true });
  const onDisk = Number(JSON.parse(stdout).format?.duration) || 0;
  let measured = null; try { measured = await measureFileLoudness(outPath); } catch (e) { console.error('[flat] loudness:', e.message); }
  // the held end is not a hole in the narration: silence is measured over the spoken part only
  const spokenSeconds = track.conform ? track.conform.target - track.conform.hold : track.seconds;
  return { file: outPath, seconds: +onDisk.toFixed(3), plannedSeconds: +tl.seconds.toFixed(3), targetSeconds: target, conform: track.conform, frames: total, fps, width: w, height: h, renderSeconds: +((Date.now() - t0) / 1000).toFixed(1), timeline: tl,
    loudness: { target: lt, firstPass: { integrated: pass1.input_i, truePeak: pass1.input_tp, lra: pass1.input_lra }, measured, method: 'two-pass loudnorm, linear' },
    audio: { seconds: track.seconds, longestGap: +track.longestGap.toFixed(2), longestSilence: +longestSilence(track.mix.subarray(0, Math.round(spokenSeconds * RATE))).toFixed(2), path: audioPath }, signatures: sigs,
    morphs: morphs.map((m, k) => (m ? { shot: k + 1, from: shots[k].morphFrom, to: shots[k].morphTo } : null)).filter(Boolean) };
}

/**
 * Measure the finished film against what was planned. Every check is a number, not a judgement.
 * `hard` failures mean the film is not kept.
 */
export async function checkFilm({ shots, format, render }) {
  const out = [], add = (name, ok, detail, hard = true) => out.push({ name, ok: !!ok, detail, hard });
  let probed = null;
  try { const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', render.file], { timeout: 30_000, windowsHide: true }); probed = JSON.parse(stdout); } catch (e) { add('the file opens', false, e.message.slice(0, 120)); }
  if (probed) {
    const dur = Number(probed.format?.duration), v = (probed.streams || []).find(s => s.codec_type === 'video'), a = (probed.streams || []).find(s => s.codec_type === 'audio');
    add('the file opens', !!v && !!a, `${v ? `${v.width}x${v.height} video` : 'no video'}, ${a ? 'sound' : 'no sound'}`);
    const planned = render.plannedSeconds ?? render.seconds;
    add('length matches the soundtrack', Math.abs(dur - planned) <= 0.35, `${dur.toFixed(2)} s on disk, ${planned.toFixed(2)} s planned`);
    if (render.targetSeconds) {
      add('length is what was asked', Math.abs(dur - render.targetSeconds) <= CONFORM_TOLERANCE, `${dur.toFixed(3)} s on disk, ${render.targetSeconds} s asked (±${CONFORM_TOLERANCE} s)${render.conform ? `; ${render.conform.hold ? `end held ${render.conform.hold} s` : render.conform.trimmed ? `end cut ${render.conform.trimmed} s` : 'no hold or cut'}, gaps ${render.conform.gap} s` : ''}`);
      add('no words cut to fit the length', !render.conform?.wordsCut, render.conform?.wordsCut ? `the narration runs past ${render.targetSeconds} s and its end was cut` : 'the narration ends inside the asked length');
    }
    const [w, h] = FORMATS[format]; add('shape is what was asked', v && v.width === w && v.height === h, `${format}`);
  }
  const tl = render.timeline, sig = render.signatures;
  const flat = sig.findIndex(s => !s.mid || sigSpread(s.mid) < 12);
  add('no shot is blank', flat < 0, flat < 0 ? `${sig.length} shots drawn` : `shot ${flat + 1} is a flat colour`);
  const still = sig.findIndex(s => !s.first || !s.last || sigDiff(s.first, s.last) < 0.15);
  add('every shot moves', still < 0, still < 0 ? 'first and last frame differ in every shot' : `shot ${still + 1} does not move`);
  let same = -1; for (let i = 1; i < sig.length; i++) if (sig[i].mid && sig[i - 1].mid && sigDiff(sig[i].mid, sig[i - 1].mid) < 0.4) { same = i; break; }
  add('each cut changes the picture', same < 0, same < 0 ? 'neighbouring shots differ' : `shots ${same} and ${same + 1} look the same`, false);
  const offs = tl.spans.slice(1).map(s => s.lineStart - s.from), worst = offs.length ? Math.max(...offs.map(Math.abs)) : 0;
  add('each picture lands on its words', worst <= 0.25, `${offs.filter(o => Math.abs(o) <= 0.25).length} of ${offs.length} cuts within a quarter second of the line (worst ${worst.toFixed(2)} s)`);
  // loudness as delivered, measured again from the file (render.loudness.measured); a stored value is re-measured if missing
  const fp = render.loudness?.firstPass?.integrated;
  if (render.loudness && !(Number.isFinite(fp) && fp > -69)) add('loudness is on target', true, 'the soundtrack is silent: nothing to bring up');
  else {
    let m = render.loudness?.measured || null;
    if (!m && render.file) { try { m = await measureFileLoudness(render.file); } catch (e) { m = null; } }
    const j = judgeLoudness(m, render.loudness?.target);
    if (render.loudness) render.loudness.measured = m;
    add('loudness is on target', j.ok, j.detail);
  }
  add('no long silence', render.audio.longestSilence <= 1.0, `longest quiet stretch ${render.audio.longestSilence} s`);
  const said = shots.map(s => s.say.split(/\s+/).filter(Boolean).join(' ')).join(' '), shown = tl.captions.map(c => c.words.join(' ')).join(' ');
  add('captions carry every word', said === shown, said === shown ? `${shown.split(' ').length} words in ${tl.captions.length} captions` : 'caption text differs from the narration');
  const L = LAYOUT[format], hpx = FORMATS[format][1], capTop = hpx * L.caption - hpx * 0.075;
  const low = shots.findIndex(s => layoutOf(s, format).cast.some(c => c.faceBottom > capTop));
  add('faces sit above the captions', low < 0, low < 0 ? 'every face clears the caption line' : `a face in shot ${low + 1} reaches the captions`, false);
  const short = tl.spans.findIndex(s => s.to - s.from < 0.8);
  add('no shot is a flash', short < 0, short < 0 ? `shots run ${Math.min(...tl.spans.map(s => s.to - s.from)).toFixed(1)}–${Math.max(...tl.spans.map(s => s.to - s.from)).toFixed(1)} s` : `shot ${short + 1} lasts under 0.8 s`, false);
  return { passed: out.every(c => c.ok || !c.hard), checks: out };
}
