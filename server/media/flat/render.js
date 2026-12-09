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
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { FORMATS, LAYOUT, SETTINGS } from './kit.js';
import { alignLoops, lerpHex } from './morph.js';
import { silhouetteOf } from './silhouette.js';
import { shotSvg, layoutOf, overlaySvg } from './scene.js';
import { RATE, readWav, writeWav, trimSilence, conformSoundtrack, synthSfx, longestSilence, captionTimeline } from './audio.js';
import { FLAT_PACE } from './plan.js';
import { loudnessTarget, measureFileLoudness, judgeLoudness, deliverAudio } from '../loudness.js';
import { rmSync } from 'node:fs';
import { CONFORM_TOLERANCE } from '../conform.js';
import { loadProduct, productBox, loadImageCapped } from './product.js';
import { endCardAssets, layoutFor, endCardShot, drawEndCard } from './endcard.js';
import { prepareShortform } from './shortform.js';
import { imageSharpness } from '../sharpness.js';
import { drawPhotoCaption, studioBackdrop } from '../photo-look.js';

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

const runFf = args => new Promise((res, rej) => {
  const p = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-3000); }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-300)}`))));
});

/**
 * The ffmpeg graph that lays stems under the voice (input 0, mono): each stem stereo at 48 kHz, its gain applied, and
 * (`duck: true`) sidechain-compressed by the voice so a music bed dips while words are spoken. Pure.
 * @param under [{ gainDb = 0, duck = false }]   in input order 1..n
 */
export function underGraph(under) {
  const ducked = under.map((u, i) => (u.duck ? i : -1)).filter(i => i >= 0);
  const parts = [`[0:a]aresample=48000,pan=stereo|c0=c0|c1=c0,asplit=${1 + ducked.length}[v]${ducked.map(i => `[k${i}]`).join('')}`];
  under.forEach((u, i) => {
    const g = Number.isFinite(u.gainDb) ? u.gainDb : 0;
    // `duck: 'hard'` (a bed that is itself sung): a lower threshold and a steeper ratio, so the sung words sit well under the spoken ones
    const sc = u.duck === 'hard' ? 'threshold=0.008:ratio=20:attack=15:release=600:makeup=1' : 'threshold=0.02:ratio=8:attack=25:release=450:makeup=1';
    // `pre` (our own numbers only, commercial.js levelBed): a gentle compression and a lift where no one speaks, before the duck
    parts.push(`[${i + 1}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${g.toFixed(2)}dB${u.pre ? `,${u.pre}` : ''}${u.duck ? `[b${i}];[b${i}][k${i}]sidechaincompress=${sc}` : ''}[s${i}]`);
  });
  parts.push(`[v]${under.map((_, i) => `[s${i}]`).join('')}amix=inputs=${1 + under.length}:normalize=0:duration=first[mix]`);
  return parts.join(';');
}

/**
 * The film's soundtrack as delivered (stereo AAC, −14 LUFS, true peak under the ceiling, measured): the voice track,
 * any stems laid under it (a music bed ducked under the voice, an impact), mastered with loudness.js deliverAudio.
 */
export async function deliverSoundtrack({ voiceWav, under = [], workDir, target = null, out = null }) {
  const lt = loudnessTarget(target), output = out || join(workDir, 'soundtrack.m4a');
  let input = voiceWav, premix = null;
  if (under.length) {
    premix = join(workDir, 'soundtrack-premix.wav');
    await runFf(['-hide_banner', '-nostats', '-y', '-i', voiceWav, ...under.flatMap(u => ['-i', u.file]), '-filter_complex', underGraph(under), '-map', '[mix]', '-c:a', 'pcm_f32le', '-ar', '48000', premix]);
    input = premix;
  }
  const d = await deliverAudio({ input, output, workDir, target: lt, preFilter: under.length ? null : 'aresample=48000,pan=stereo|c0=c0|c1=c0' });
  for (const f of [d.masterWav, d.scratch, premix]) if (f) rmSync(f, { force: true });
  return { file: output, target: lt, firstPass: d.master.firstPass, limiter: d.master.limiter, secondPass: d.master.secondPass, measured: d.measured, judged: d.judged, encode: d.encode, channels: 2, under: under.map(u => ({ file: basename(u.file), gainDb: u.gainDb ?? 0, duck: !!u.duck })), method: d.method };
}

/** The brand logo for shots that show it (`shot.logo`): drawn over the frame above the cast, popping in. */
function logoBox(format, w, h, t) {
  const L = LAYOUT[format] || LAYOUT['16:9'], size = Math.min(w, h) * (format === '16:9' ? 0.42 : 0.45);
  const x = t < 0.1 ? 0 : Math.min(1, (t - 0.1) / 0.45), c = x - 1, k = 1 + c * c * (2.7 * c + 1.7);
  return { cx: w / 2, cy: h * (L.label + 0.16), size: size * Math.max(0, k) };
}

/**
 * Render the film.
 * @param shots     checked shots from plan.js
 * @param lineWavs  one WAV file per shot (any 16-bit PCM rate; resampled by the caller to 24 kHz mono)
 * @param under     stems laid under the voice: [{ file, gainDb, duck }] (a music bed ducked under the words, a hit)
 * @param audio     a soundtrack another shape of the same film already delivered (deliverSoundtrack's result): reused
 * @param brand     { logo: path to a PNG/JPEG, name } — drawn in every shot with `logo: true`
 * @param shortform null (the default: the film is drawn exactly as before), or the short-form kit's options
 *                  (shortform.js: { hook, bands, loopSeconds, beatMax, punch }) — hook card on frame 1, karaoke captions
 *                  in the safe zone, punch-ins so a new beat comes every 3–5 s, a loop ending; no shot labels
 * @param generated null (the default), or { [shot index]: { file, info? } } — generated footage (generated-shot.js) drawn
 *                  as that shot's picture: scaled to cover this shape and centre-cropped, played in real time (or
 *                  slowed evenly when the shot runs longer than the clip), with the caption, the dip at the cut and the
 *                  logo drawn over it exactly as on a flat shot. The product picture is not drawn again (the footage
 *                  starts from it). Never the end card.
 * @param look      'flat' (the default) or 'photo' (photo-look.js, R9): over generated footage the photo look draws only a
 *                  clean photographic caption (no flat caption face, nothing cartoon) and the end card sits on a studio
 *                  backdrop; a shot that has no footage in a photo film is drawn flat and named in `look.flatShots`.
 * @returns {{ file, seconds, frames, renderSeconds, timeline, audio: {seconds, longestGap, longestSilence}, signatures, loudness, shortform? }}
 */
export async function renderFlatFilm({ shots, lineWavs, format = '16:9', outPath, workDir, fps = FPS, onProgress = null, isCancelled = () => false, figures = 'flat', targetSeconds = null, loudness = null, under = [], audio = null, brand = null, endHold = null, endCardCache = null, shortform = null, generated = null, look = 'flat' }) {
  const [w, h] = FORMATS[format] || FORMATS['16:9'];
  const photo = look === 'photo';
  const lines = lineWavs.map((p, k) => { const { samples, rate } = readWav(readFileSync(p)); if (rate !== RATE) throw new Error(`line ${k + 1} is ${rate} Hz; the soundtrack is built at ${RATE}`); return { samples: trimSilence(samples, rate) }; });
  if (lines.length !== shots.length) throw new Error(`${lines.length} recorded lines for ${shots.length} shots`);
  const sfx = shots.map((s, k) => (s.sfx && s.sfx !== 'none' ? { samples: synthSfx(s.sfx, k + 1) } : null));
  // an asked length is met here, in the soundtrack the cuts are placed from: gaps widened (or tightened), then the end held or cut
  const target = Number(targetSeconds) > 0 ? Number(targetSeconds) : null;
  // `endHold`: how long the last shot holds after its line (a commercial's end card) before spare time widens the gaps
  const track = conformSoundtrack(lines, sfx, target, { gap: FLAT_PACE.gap, ...(Number(endHold) > 0 ? { tail: Number(endHold) } : {}) });
  const audioPath = join(workDir, 'soundtrack.wav');
  writeFileSync(audioPath, writeWav(track.mix));
  const tl = buildTimeline(shots, track);
  const total = target ? Math.round(target * fps) : Math.ceil(tl.seconds * fps);
  const t0 = Date.now();

  // the soundtrack as delivered, before a frame is drawn: stereo, mastered to the target (−14 LUFS unless broadcast is
  // asked) with a limiter when the gain needs one, then a linear second pass, the AAC held under the true-peak ceiling.
  // A bare loudnorm second pass over the peak-normalised voice fell back to dynamic mode and left every film at −16.3.
  // Silence (a silent film) is not mastered: there is nothing to bring up.
  const lt = loudnessTarget(loudness);
  let delivered = audio;
  if (!delivered) {
    const silent = !track.mix.some(x => Math.abs(x) > 1e-4) && !under.length;
    if (silent) {
      const file = join(workDir, 'soundtrack.m4a');
      await runFf(['-hide_banner', '-nostats', '-y', '-i', audioPath, '-af', 'aresample=48000,pan=stereo|c0=c0|c1=c0', '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000', file]);
      delivered = { file, target: lt, firstPass: { integrated: null }, measured: null, silent: true, method: 'silent: not mastered' };
    } else delivered = await deliverSoundtrack({ voiceWav: audioPath, under, workDir, target: lt });
  }
  const logo = brand?.logo && existsSync(brand.logo) ? await loadImageCapped(brand.logo) : null;   // r5 R5-5: size and pixel caps before decoding
  // the brand kit's product picture (background removed when plain), drawn standing on shots with `product: true`
  const product = brand?.product && existsSync(brand.product) && shots.some(s => s.product) ? await loadProduct(brand.product) : null;
  // the end card (a commercial's last shot, `endCard: true`): laid out as boxes per shape (endcard.js) — the logo, the
  // product beside or below it, never under it — with no scene props and only the cast that clears those boxes
  const endIdx = shots.findIndex(s => s.endCard);
  let ec = null;
  if (endIdx >= 0) {
    const cache = endCardCache || {};
    if (cache.logo === undefined && logo && shots[endIdx].logo) cache.logo = logo;
    if (cache.product === undefined && product && shots[endIdx].product) cache.product = product;
    // short-form: the end card keeps inside the platform safe zone and above the karaoke caption band
    const assets = await endCardAssets(shots[endIdx], brand, cache), layout = layoutFor(format, assets, { tagline: brand?.tagline || '', bands: shortform ? (shortform.bands || {}) : null }), es = endCardShot(shots[endIdx], format, layout);
    ec = { idx: endIdx, assets, layout, shot: es.shot, droppedProps: es.droppedProps, droppedCast: es.droppedCast };
  }
  const ff = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-r', String(fps), '-i', 'pipe:0', '-i', delivered.file,
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'copy', '-shortest', ...(target ? ['-t', String(target)] : []), outPath], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let ffErr = ''; ff.stderr.on('data', d => { ffErr = (ffErr + d).slice(-2000); });
  const done = new Promise((res, rej) => { ff.on('error', rej); ff.on('close', code => (code === 0 ? res() : rej(new Error(`ffmpeg ended with code ${code}: ${ffErr.trim().slice(-300)}`)))); });
  ff.stdin.on('error', () => { /* reported through the close code */ });

  // the silhouettes the morphs need, measured once; a prop that cannot be outlined just keeps its plain cut
  const silhouettes = {};
  for (const name of new Set(shots.flatMap(s => (s.morphFrom ? [s.morphFrom, s.morphTo] : [])))) {
    try { silhouettes[name] = await silhouetteOf(name); } catch (e) { console.error('[flat] silhouette:', e.message); }
  }
  const morphs = shots.map((_, k) => (ec && k === ec.idx ? null : morphFor(shots, k, format, silhouettes)));
  // the short-form kit: its text drawn by shortform.js over the scene (not in the scene SVG), its boxes measured from its own pixels
  // an end card with a logo or product does not zoom (its boxes are checked in place): it gets 'card' beats, a pump of
  // those pictures; an end card with nothing of its own to pump gets ordinary punch-ins like any long shot
  const pumpable = !!ec && !!((ec.assets.logo && ec.layout.logo) || (ec.assets.product && ec.layout.product));
  const sf = shortform ? prepareShortform({ w, h, shots, timeline: tl, seconds: total / fps, opts: brand ? { brand, ...shortform } : shortform, endShot: pumpable ? ec.idx : -1, logo }) : null;
  if (sf && ec?.layout.tagline && String(brand?.tagline || '').trim()) sf.addBox('end card tagline', ec.layout.tagline);
  // generated footage: each clip's frames scaled to cover this shape and centre-cropped, as JPEGs read back per frame
  const gen = {};
  for (const [key, g] of Object.entries(generated || {})) {
    const gk = Number(key);
    if (!g?.file || !existsSync(g.file) || !tl.spans[gk] || (ec && gk === ec.idx)) continue;
    const dir = join(workDir, `generated-${gk + 1}`); mkdirSync(dir, { recursive: true });
    await runFf(['-hide_banner', '-nostats', '-y', '-i', g.file, '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},setsar=1`, '-q:v', '3', join(dir, 'f%05d.jpg')]);
    const frames = readdirSync(dir).filter(f => f.endsWith('.jpg')).sort();
    if (!frames.length) { rmSync(dir, { recursive: true, force: true }); continue; }
    const cfps = Number(g.info?.fps) > 0 ? Number(g.info.fps) : 24, sw = Number(g.info?.width) || w, sh = Number(g.info?.height) || h;
    const keptShare = Math.min(1, (w / h) / (sw / sh), (sw / sh) / (w / h));   // the share of the clip's width (or height) the crop keeps
    // the delivered sharpness (R7, Halo gap 1): Laplacian variance of the middle frame as this shape draws it
    let sharpness = null; try { sharpness = await imageSharpness(join(dir, frames[Math.floor(frames.length / 2)])); } catch { /* not measured */ }
    gen[gk] = { dir, frames, fps: cfps, seconds: frames.length / cfps, keptShare: +keptShare.toFixed(3), upscale: +Math.max(w / sw, h / sh).toFixed(2), sharpness, source: g.orientation || null, idx: -1, img: null };
  }
  const photoBack = photo && ec ? studioBackdrop(w, h, { setting: shots[ec.idx]?.setting || 'room' }) : null;
  const lookShots = { footage: [], flat: [] };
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
      const atEnd = !!ec && k === ec.idx;
      const g = !atEnd ? gen[k] : null;
      if (g) {
        // generated footage: the clip's frame for this moment (slowed evenly when the shot outlasts the clip), then
        // what a flat shot draws over its scene — the caption (or the short-form kit's, below) and the dip at the cut
        const local = t - span.from, len = span.to - span.from;
        const idx = Math.max(0, Math.min(g.frames.length - 1, Math.floor(len > g.seconds ? (local / len) * g.frames.length : local * g.fps)));
        if (idx !== g.idx) { g.img = await loadImage(readFileSync(join(g.dir, g.frames[idx]))); g.idx = idx; }
        ctx.drawImage(g.img, 0, 0, w, h);
        if (logo && shots[k].logo) {
          const b = logoBox(format, w, h, t - span.from), r = Math.min(b.size / logo.width, b.size / logo.height);
          if (r > 0) ctx.drawImage(logo, b.cx - logo.width * r / 2, b.cy - logo.height * r / 2, logo.width * r, logo.height * r);
        }
        if (photo) {
          // the photo look: a clean lower-third caption and the dip at the cut, nothing drawn
          if (!sf && showing) drawPhotoCaption(ctx, cap.words, hot, { format, w, h });
          const local0 = t - span.from; if ((sf ? k > 0 : true) && local0 < 0.12) { ctx.fillStyle = `rgba(0,0,0,${(1 - local0 / 0.12).toFixed(3)})`; ctx.fillRect(0, 0, w, h); }
        } else {
          const over = await loadImage(Buffer.from(overlaySvg(t - span.from, { format, caption: !sf && showing ? { words: cap.words, hot } : null, fadeIn: sf ? k > 0 : true })));
          ctx.drawImage(over, 0, 0, w, h);
        }
        if (!lookShots.footage.includes(k + 1)) lookShots.footage.push(k + 1);
      } else if (atEnd && photo) {
        // the photo look's end card: the studio backdrop, then the logo, product and tagline in their boxes, the caption clean
        ctx.drawImage(photoBack, 0, 0, w, h);
        drawEndCard(ctx, ec.layout, ec.assets, t - span.from, { tagline: brand?.tagline || '', pump: sf ? sf.cardBeatAge(t) : null, style: 'photo' });
        if (!sf && showing) drawPhotoCaption(ctx, cap.words, hot, { format, w, h });
        const local0 = t - span.from; if (k > 0 && local0 < 0.12) { ctx.fillStyle = `rgba(0,0,0,${(1 - local0 / 0.12).toFixed(3)})`; ctx.fillRect(0, 0, w, h); }
      } else {
        if (!atEnd && !lookShots.flat.includes(k + 1)) lookShots.flat.push(k + 1);
        const svg = sf
          ? shotSvg({ ...(atEnd ? ec.shot : shots[k]), label: '' }, t - span.from, { format, dur: span.to - span.from, caption: null, figures, morph: morphs[k], fadeIn: k > 0 })
          : shotSvg(atEnd ? ec.shot : shots[k], t - span.from, { format, dur: span.to - span.from, caption: showing ? { words: cap.words, hot } : null, figures, morph: morphs[k] });
        const img = await loadImage(Buffer.from(svg));
        ctx.drawImage(img, 0, 0, w, h);
        if (atEnd) drawEndCard(ctx, ec.layout, ec.assets, t - span.from, { tagline: brand?.tagline || '', pump: sf ? sf.cardBeatAge(t) : null });
        else if (logo && shots[k].logo) {
          const b = logoBox(format, w, h, t - span.from), r = Math.min(b.size / logo.width, b.size / logo.height);
          if (r > 0) ctx.drawImage(logo, b.cx - logo.width * r / 2, b.cy - logo.height * r / 2, logo.width * r, logo.height * r);
        }
        if (!atEnd && product && shots[k].product) {
          const L = LAYOUT[format] || LAYOUT['16:9'], b = productBox(format, w, h, t - span.from, { ground: L.ground, endCard: !!shots[k].logo });
          const r = Math.min(b.size / product.width, b.size / product.height);
          if (r > 0) ctx.drawImage(product.canvas, b.cx - product.width * r / 2, b.bottom - product.height * r, product.width * r, product.height * r);
        }
      }
      if (sf) sf.frame(ctx, canvas, { n, t, total, fps, caption: showing ? { index: ci, hot } : null, endCard: atEnd });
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
  finally { for (const g of Object.values(gen)) rmSync(g.dir, { recursive: true, force: true }); }
  if (!existsSync(outPath) || statSync(outPath).size < 10_000) throw new Error('ffmpeg wrote no film');
  // what was made, as measured on disk: its length (ffprobe) and its loudness (EBU R128), not what was planned
  const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', outPath], { timeout: 30_000, windowsHide: true });
  const onDisk = Number(JSON.parse(stdout).format?.duration) || 0;
  let measured = null; try { measured = await measureFileLoudness(outPath); } catch (e) { console.error('[flat] loudness:', e.message); }
  // the held end is not a hole in the narration: silence is measured over the spoken part only
  // (the end of the last line: an end-card hold — `endHold` — is not a hole either)
  const spokenSeconds = track.ends?.length ? Math.min(track.seconds, track.ends[track.ends.length - 1] + 0.05) : track.conform ? track.conform.target - track.conform.hold : track.seconds;
  return { file: outPath, seconds: +onDisk.toFixed(3), plannedSeconds: +tl.seconds.toFixed(3), targetSeconds: target, conform: track.conform, frames: total, fps, width: w, height: h, renderSeconds: +((Date.now() - t0) / 1000).toFixed(1), timeline: tl,
    loudness: { target: lt, firstPass: delivered.firstPass, limiter: delivered.limiter || null, measured, soundtrack: delivered.measured, channels: 2, method: delivered.method },
    delivered, product: product ? { method: product.method, shots: shots.map((s, i) => (s.product ? i + 1 : 0)).filter(Boolean) } : null,
    audio: { seconds: track.seconds, longestGap: +track.longestGap.toFixed(2), longestSilence: +longestSilence(track.mix.subarray(0, Math.round(spokenSeconds * RATE))).toFixed(2), path: audioPath }, signatures: sigs,
    endCard: ec ? { shot: ec.idx + 1, arrangement: ec.layout.arrangement, boxes: { logo: ec.layout.logo, product: ec.layout.product, tagline: ec.layout.tagline, caption: ec.layout.caption }, product: ec.assets.product?.method || null, droppedProps: ec.droppedProps, droppedCast: ec.droppedCast } : null,
    morphs: morphs.map((m, k) => (m ? { shot: k + 1, from: shots[k].morphFrom, to: shots[k].morphTo } : null)).filter(Boolean),
    ...(generated ? { generated: Object.entries(gen).map(([gk, g]) => ({ shot: Number(gk) + 1, span: { from: +tl.spans[gk].from.toFixed(3), to: +tl.spans[gk].to.toFixed(3) }, frames: g.frames.length, clipSeconds: +g.seconds.toFixed(3), keptShare: g.keptShare, upscale: g.upscale, sharpness: g.sharpness, clip: g.source, timing: tl.spans[gk].to - tl.spans[gk].from > g.seconds ? 'slowed to fill the shot' : 'real time' })) } : {}),
    look: { name: photo ? 'photo' : 'flat', footageShots: lookShots.footage, flatShots: lookShots.flat },
    ...(sf ? { shortform: sf.report() } : {}) };
}

/**
 * Measure the finished film against what was planned. Every check is a number, not a judgement.
 * `hard` failures mean the film is not kept.
 */
export async function checkFilm({ shots, format, render }) {
  const out = [], add = (name, ok, detail, hard = true) => out.push({ name, ok: !!ok, detail, hard });
  let probed = null;
  try { const { stdout } = await execFileAsync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,channels', '-of', 'json', render.file], { timeout: 30_000, windowsHide: true }); probed = JSON.parse(stdout); } catch (e) { add('the file opens', false, e.message.slice(0, 120)); }
  if (probed) {
    const dur = Number(probed.format?.duration), v = (probed.streams || []).find(s => s.codec_type === 'video'), a = (probed.streams || []).find(s => s.codec_type === 'audio');
    add('the file opens', !!v && !!a, `${v ? `${v.width}x${v.height} video` : 'no video'}, ${a ? 'sound' : 'no sound'}`);
    if (a) add('the sound is stereo', Number(a.channels) === 2, `${a.channels} channel${Number(a.channels) === 1 ? '' : 's'}`);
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
