/**
 * Commercial — one brief becomes a delivery package in one job: a flat film with a music bed ducked under the voice,
 * a sound pass (the shots' own effects plus an impact on the end card), all three shapes (16:9, 9:16, 1:1), SRT and
 * VTT captions, and a 15 s cut-down of each shape: picture and voice cut on the same points (shot cuts, which sit in
 * the pauses between lines), the music cut to 15 s by cutdown.js (on downbeats, into its own ending) and ducked under
 * the cut voice again. Every file is stereo, exactly as long as asked, and measured:
 * −14 LUFS ±1, true peak ≤ −1 dBTP (ebur128), or the package says which file missed and why.
 *
 * Why (R3 audit 2026-12-07, client 4): there was no commercial maker. Music was not wired into the flat path, each
 * aspect ratio was a separate job, there were no caption files, the master was mono at −16.3 LUFS, and the art
 * director put an egg nobody asked for on the end card. Props here come only from the brief and the brand kit
 * (plan.strictProps); the brand's logo or product picture is drawn from its own file on the shots that ask for it
 * and always on the end card.
 *
 * Music: an on-disk song (a music.js master) is cut to the spot's length with cutdown.js (a musical edit on downbeats
 * into the song's own ending); without one, a bed is synthesised here on the CPU (drums, bass, chords, a pluck — seeded
 * arithmetic, no model, no download).
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeFlat, FLAT_PACE, propsFromLine } from './flat/plan.js';
import { PRODUCT_PROPS, lineNamesProp } from './flat/props.js';
import { renderFlatFilm, checkFilm, deliverSoundtrack, FPS } from './flat/render.js';
import { endCardAssets, checkEndCardFrame } from './flat/endcard.js';
import { RATE as VOICE_RATE, readWav, writeWav, trimSilence, conformSoundtrack, synthSfx } from './flat/audio.js';
import { synthHit, writeWavStereo, SR } from './sound-pass.js';
import { makeCutdown } from './cutdown.js';
import { measureEbur128, measureFileLoudness, judgeLoudness, loudnessTarget } from './loudness.js';
import { probeMedia, CONFORM_TOLERANCE } from './conform.js';
import { shortformChecks, brandLook } from './flat/shortform.js';
import { prepareGeneratedShots, relevanceReport, generatedCheck, productWord } from './generated-shot.js';
import { resolveLook } from './photo-look.js';

export const SHAPES = Object.freeze(['16:9', '9:16', '1:1']);
/** Styles a package can be drawn in besides the plain commercial (the default, `style` unset). */
export const STYLES = Object.freeze(['shortform']);
/** The bed sits this far (integrated, LU) under the voice before ducking. */
export const BED_UNDER_VOICE_LU = 10;

/**
 * The bed's levelling for a loudness-range cap (R9 audit, Vanta gap 3: a 30 s pack measured LRA 18.7 LU — the sung bed
 * sat 14 LU under the voice and came up alone over the release card). Step `n` (0, 1, 2…): a gentle compressor on the
 * bed (2:1, then 3:1, from −24 dBFS) and, from `from` s (where the last line ends), a lift of `liftDb` (ramped over
 * 0.6 s) so the bed alone is not far under the voice. An ffmpeg filter string of our own numbers. Pure.
 */
export function levelBed({ from, liftDb, n = 0 }) {
  const ratio = n >= 1 ? 3 : 2, lift = Math.max(0, liftDb + 2 * n);
  return `acompressor=threshold=0.063:ratio=${ratio}:attack=20:release=300:makeup=1,volume='pow(10,${lift.toFixed(2)}*clip((t-${Number(from).toFixed(3)})/0.6,0,1)/20)':eval=frame`;
}
/** Tries at levelling a bed under an LRA cap before the package says it missed. */
export const LRA_TRIES = 3;

const ff = args => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-3000); }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-300)}`))));
});

// ── the brief ────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A brief's shot list, checked like any flat film but as a commercial: the length is a promise, props only from the
 * brief (its own `show` lists, the words of `brief.text`) and the brand kit (`brand.props`), the logo on the end card.
 * @param raw    { title, shots: [{ say, where, show, who, camera, label, sfx }] } (the writer's or the client's)
 * @returns normalizeFlat's result
 */
export function commercialScript(raw, { seconds = 30, brand = null, briefText = '' } = {}) {
  const asked = (raw?.shots || []).flatMap(s => (Array.isArray(s?.show) ? s.show : Array.isArray(s?.props) ? s.props : [])).map(String);
  const allowedProps = [...new Set([...propsFromLine(briefText, 12), ...(brand?.props || []), ...asked.map(p => p.toLowerCase())])];
  const plan = { seconds, lengthAsked: true, strictProps: true, allowedProps, brand: brandOf(brand) };
  return { ...finishCommercial(normalizeFlat(raw, plan, { final: true }), brand, { briefText, allowedProps }), allowedProps };
}
const brandOf = brand => (brand ? { name: brand.name || null, logo: brand.logo || null, product: brand.product || null } : null);

/** The plan a commercial's writer and checker work from (Make: the brief is the request). Pure. */
export function commercialPlan(base, { seconds = 30, brand = null, briefText = '' } = {}) {
  return { ...base, seconds, lengthAsked: true, strictProps: true, allowedProps: [...new Set([...propsFromLine(briefText, 12), ...(brand?.props || [])])], brand: brandOf(brand) };
}

/**
 * The thing being sold, from the brief's own nouns: the first of PRODUCT_PROPS the brief names ("Northlight e-bikes"
 * → bike), else one in the allowed list. null when the brief names none. Pure.
 */
export function productNoun(briefText = '', allowedProps = []) {
  const said = propsFromLine(briefText, 12);
  return PRODUCT_PROPS.find(p => said.includes(p)) || PRODUCT_PROPS.find(p => allowedProps.includes(p)) || null;
}

/**
 * A checked script made a commercial: the logo on the end card (no label over it); the product shown on the hero
 * shot (the first line that names the brand or the product, else the second shot) and on the end card — the brand
 * kit's product picture when there is one, else the kit prop the brief's noun names; the cast of logo and product
 * shots to their sides. Mutates and returns `s`.
 */
export function finishCommercial(s, brand, { briefText = '', allowedProps = [] } = {}) {
  if (s.ok && brand?.logo && s.shots.length) {
    const end = s.shots[s.shots.length - 1];
    if (!end.logo) { end.logo = true; s.fixes.push('end card: the brand logo is shown'); }
    if (end.label) { end.label = ''; s.fixes.push('end card: the label gives way to the logo'); }
  }
  if (s.ok && s.shots?.length) {
    // the product is what the brief or the brand kit names — not a prop a shot happened to ask for (R5: a car one line
    // mentioned was taken for Vanta Records' product and parked under the logo on the end card)
    const n = s.shots.length, noun = productNoun(briefText, brand?.props || []);
    const name = String(brand?.name || '').toLowerCase().trim();
    const names = sh => (name && String(sh.say).toLowerCase().includes(name)) || (noun && lineNamesProp(sh.say, noun));
    let hero = s.shots.findIndex((sh, i) => i < n - 1 && names(sh));
    if (hero < 0) hero = Math.min(1, n - 1);
    const where = [...new Set([hero, n - 1])];
    if (brand?.product) {
      for (const i of where) if (!s.shots[i].product) s.shots[i].product = true;
      s.fixes.push(`the product picture is shown on shot ${hero + 1} (the hero) and the end card`);
    } else if (noun) {
      for (const i of where) { const sh = s.shots[i]; if (!sh.props.includes(noun)) { sh.props = [noun, ...sh.props].slice(0, 3); s.fixes.push(`shot ${i + 1}: the product (${noun}, from the brief) is shown`); } }
    }
    s.product = { picture: !!brand?.product, prop: brand?.product ? null : noun, hero: hero + 1, shots: where.map(i => i + 1) };
    // the end card (flat/endcard.js lays it out per shape): no scene props — the product, when there is one, is drawn
    // in its own box beside or below the logo, the kit prop the brief names standing in for a missing picture
    const end = s.shots[n - 1], gone = (end.props || []).filter(p => p !== noun);
    end.endCard = true;
    if (!brand?.product && noun) end.productProp = noun;
    end.props = [];
    if (gone.length) s.fixes.push(`end card: scene props dropped (${gone.join(', ')}); only the logo${noun || brand?.product ? ' and the product' : ''} stand on it`);
  }
  // the logo and the product picture are drawn in the middle: the cast of those shots stands to their sides
  for (const sh of s.shots || []) if (sh.logo || sh.product) sh.cast = sh.cast.slice(0, 2).map((c, i) => ({ ...c, at: i ? 'right' : 'left' }));
  return s;
}

// ── music ────────────────────────────────────────────────────────────────────────────────────────────────────────

function rng(seed) { let a = (seed >>> 0) || 1; return () => { a ^= a << 13; a >>>= 0; a ^= a >> 17; a ^= a << 5; a >>>= 0; return a / 2147483648 - 1; }; }
const midi = n => 440 * 2 ** ((n - 69) / 12);

/**
 * An upbeat music bed synthesised on the CPU: four-on-the-floor kick, clap on 2 and 4, eighth hats, a bass on the
 * root, a pad and a sixteenth pluck over I–V–vi–IV, the last bar on the tonic with a ring-out. `bpm` 128 makes a bar
 * 1.875 s, so 15 s and 30 s are whole bars (the cut-down cuts on downbeats). Stereo {L, R} at 48 kHz, peak 0.9. Pure.
 */
export function synthMusicBed(seconds, { bpm = 128, seed = 5, root = 60 } = {}) {
  const n = Math.round(seconds * SR), L = new Float32Array(n), R = new Float32Array(n), nz = rng(seed);
  const beat = 60 / bpm, bar = beat * 4, bars = Math.ceil(seconds / bar);
  const prog = [[0, 4, 7], [7, 11, 14], [9, 12, 16], [5, 9, 12]];
  const chordAt = b => (b >= bars - 1 ? [0, 4, 7] : prog[b % 4]);
  const add = (at, len, fn, pan = 0) => { const a = Math.round(at * SR), z = Math.min(n, a + Math.round(len * SR)); for (let i = Math.max(0, a); i < z; i++) { const v = fn((i - a) / SR); L[i] += v * (1 - pan) * 0.5; R[i] += v * (1 + pan) * 0.5; } };
  for (let b = 0; b < bars; b++) {
    const t0 = b * bar, ch = chordAt(b), last = b === bars - 1;
    // pad: three detuned saws per note, softened, the chord held for the bar
    for (const iv of ch) for (const det of [-0.08, 0, 0.08]) {
      const f = midi(root + iv + det); let lp = 0;
      add(t0, last ? Math.min(bar * 1.5, seconds - t0) : bar, t => { const saw = 2 * ((t * f) % 1) - 1; lp += 0.06 * (saw - lp); return lp * 0.045 * Math.min(1, t / 0.05) * (last ? Math.exp(-t * 0.9) : 1); }, det * 6);
    }
    for (let q = 0; q < 4; q++) {
      const tb = t0 + q * beat; if (tb >= seconds) break;
      if (!last || q === 0) add(tb, 0.32, t => Math.sin(2 * Math.PI * (48 + 90 * Math.exp(-t * 28)) * t) * Math.exp(-t * 9) * 0.55);      // kick
      if ((q === 1 || q === 3) && !last) { const nn = rng(seed + b * 4 + q); let hp = 0; add(tb, 0.22, t => { const x = nn(); hp += 0.5 * (x - hp); return (x - hp) * Math.exp(-t * 22) * 0.32; }, 0.1); }   // clap
      if (!last) for (const e of [0, 0.5]) { const nn = rng(seed * 7 + b * 8 + q * 2 + e * 2); let p = 0; add(tb + e * beat, 0.06, t => { const x = nn(); const h = x - p; p = x; return h * Math.exp(-t * 70) * 0.16; }, e ? 0.35 : -0.35); }  // hats
      // bass: the chord's root, eighth-note pulse
      for (const e of [0, 0.5]) { if (last && (q > 0 || e)) continue; const f = midi(root - 24 + ch[0]); add(tb + e * beat, beat * 0.45, t => (Math.sin(2 * Math.PI * f * t) * 0.7 + Math.sin(4 * Math.PI * f * t) * 0.15) * Math.min(1, t / 0.005) * Math.exp(-t * 3) * 0.32); }
      // pluck: sixteenth arpeggio over the chord
      if (!last) for (let s = 0; s < 4; s++) { const iv = ch[(q * 4 + s) % 3] + 12 * (s === 3 ? 1 : 0), f = midi(root + 12 + iv); add(tb + s * beat / 4, 0.25, t => (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(4 * Math.PI * f * t)) * Math.exp(-t * 14) * 0.08, ((s % 2) ? 0.4 : -0.4)); }
    }
  }
  // gentle fade at the very end, then the peak brought to 0.9
  const fo = Math.round(Math.min(1.2, seconds / 4) * SR); for (let i = 0; i < fo; i++) { const g = 1 - (i + 1) / fo; L[n - fo + i] *= g; R[n - fo + i] *= g; }
  let m = 1e-9; for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(L[i]), Math.abs(R[i]));
  for (let i = 0; i < n; i++) { L[i] *= 0.9 / m; R[i] *= 0.9 / m; }
  return { L, R, bpm, bar, firstDownbeat: 0 };
}

/** How much further (LU) a sung bed sits under the voice than an instrumental one. */
export const SUNG_BED_EXTRA_LU = 4;
/** The cut a sung bed gets where the voice lives (1–4 kHz): two octave-wide bells at 1.4 and 2.8 kHz. */
export const SUNG_BED_EQ = 'equalizer=f=1400:t=o:w=1:g=-9,equalizer=f=2800:t=o:w=1:g=-9';

/**
 * The tempo a song's record knows (music.js: the asked bpm when the measured tempo agreed, else the measured one),
 * or null. Re-detecting it from the audio found 85.6 BPM in a 128 BPM song (R4 audit 2026-12-07). Pure.
 */
export function knownTempo(song) {
  const asked = Number(song?.plan?.bpm), heard = Number(song?.check?.analysis?.tempo?.bpm);
  if (song?.check?.tempoMatches !== false && asked >= 40 && asked <= 240) return asked;
  if (heard >= 40 && heard <= 240) return +heard.toFixed(2);
  return asked >= 40 && asked <= 240 ? asked : null;
}

/**
 * The bed: a song cut to `seconds` with cutdown.js (its downbeat grid kept), or the synthesised bed.
 * `song`: what the song's record knows — { bpm, vocals, instrumental: path of its instrumental or null }. The known
 * tempo is used for the beat grid; an instrumental is preferred; a sung song with no instrumental is cut where the
 * voice sits and ducked harder, and the package says so.
 */
export async function musicBed({ music, seconds, bpm = null, seed = 5, workDir, song = null }) {
  if (music) {
    if (!existsSync(music)) throw new Error(`the music file ${basename(music)} is not on disk`);
    let src = music, vocals = !!song?.vocals, treatment = null;
    if (song?.instrumental && existsSync(song.instrumental)) { src = song.instrumental; vocals = false; treatment = `the song's instrumental (${basename(song.instrumental)}) is under the voice`; }
    const given = Number(song?.bpm) > 0 ? Number(song.bpm) : Number(bpm) > 0 ? Number(bpm) : null;
    // an excerpt already cut to the spot's length (song-hook.js: the hook window, faded and mastered) is laid under as it is
    if (song?.excerpt) {
      let file = music;
      if (vocals) {
        file = join(workDir, 'bed-sung-eq.wav');
        await ff(['-i', music, '-af', SUNG_BED_EQ, '-c:a', 'pcm_f32le', '-ar', '48000', file]);
        treatment = 'the song is sung and no instrumental of it is on disk: the bed is cut 9 dB at 1–4 kHz (where the voice sits), ducked harder (20:1) and set 4 LU lower';
      }
      const b = given || 120;
      return { file, kind: 'song', source: basename(src), bpm: b, tempoFrom: given ? (Number(song?.bpm) > 0 ? "the song's record" : 'given') : 'assumed (120)', bar: 240 / b, firstDownbeat: 0, edit: { excerpt: true, ...(song.window ? { window: song.window } : {}) },
        vocals, treatment: treatment || (song.instrumental ? `the instrumental of the song's hook is under the voice` : null), duck: vocals ? 'hard' : true, extraUnderLU: vocals ? SUNG_BED_EXTRA_LU : 0 };
    }
    const cut = await makeCutdown(src, workDir, { seconds, bpm: given, sfx: false, base: 'bed' });
    if (!cut.ok) throw new Error(`the song could not be cut to ${seconds} s: ${cut.problems.join('; ')}`);
    let file = join(workDir, cut.files.wav);
    if (vocals) {
      const eq = join(workDir, 'bed-sung-eq.wav');
      await ff(['-i', file, '-af', SUNG_BED_EQ, '-c:a', 'pcm_f32le', '-ar', '48000', eq]);
      file = eq;
      treatment = 'the song is sung and no instrumental of it is on disk: the bed is cut 9 dB at 1–4 kHz (where the voice sits), ducked harder (20:1) and set 4 LU lower';
    }
    return { file, kind: 'song', source: basename(src), bpm: cut.grid.bpm, tempoFrom: given ? (Number(song?.bpm) > 0 ? "the song's record" : 'given') : 'measured from the audio',
      bar: cut.grid.bar, firstDownbeat: cut.edit.firstDownbeatAt, edit: cut.edit, vocals, treatment, duck: vocals ? 'hard' : true, extraUnderLU: vocals ? SUNG_BED_EXTRA_LU : 0 };
  }
  const b = synthMusicBed(seconds + 0.02, { bpm: bpm || 128, seed });
  const file = join(workDir, 'bed-synth.wav'); writeFileSync(file, writeWavStereo(b));
  return { file, kind: 'synth', source: `synthesised on the CPU (${b.bpm} BPM, I–V–vi–IV, seed ${seed})`, bpm: b.bpm, tempoFrom: 'synthesised', bar: b.bar, firstDownbeat: 0, vocals: false, treatment: null, duck: true, extraUnderLU: 0 };
}

// ── captions ─────────────────────────────────────────────────────────────────────────────────────────────────────

const stamp = (t, sep) => { const ms = Math.max(0, Math.round(t * 1000)), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(ms % 1000).padStart(3, '0')}`; };
/** Caption cues ([{ at, until, words }]) → SRT and WebVTT text. Cues never overlap; each lasts at least 0.5 s where room allows. Pure. */
export function captionFiles(cues, { end = Infinity } = {}) {
  const list = cues.map(c => ({ at: c.at, until: Math.min(end, Math.max(c.until + 0.15, c.at + 0.5)), text: c.words.join(' ') }));
  for (let i = 0; i + 1 < list.length; i++) list[i].until = Math.min(list[i].until, list[i + 1].at);
  const srt = list.map((c, i) => `${i + 1}\n${stamp(c.at, ',')} --> ${stamp(c.until, ',')}\n${c.text}\n`).join('\n');
  const vtt = `WEBVTT\n\n${list.map(c => `${stamp(c.at, '.')} --> ${stamp(c.until, '.')}\n${c.text}\n`).join('\n')}`;
  return { srt, vtt, cues: list };
}
/** Parse SRT back into cues (for the check: the file says what the narration says). Pure. */
export function parseSrt(text) {
  const t = s => { const [h, m, rest] = s.split(':'); const [sec, ms] = rest.split(','); return +h * 3600 + +m * 60 + +sec + +ms / 1000; };
  return String(text).trim().split(/\r?\n\r?\n/).map(b => { const l = b.split(/\r?\n/); const [a, z] = l[1].split(' --> '); return { at: t(a), until: t(z), text: l.slice(2).join(' ') }; });
}

// ── the cut-down ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Where to cut a `full`-second spot to `target` seconds: the opening up to a shot cut B, then the spot's own ending
 * from the end card's cut E, so the picture cuts where it already cut, the voice cuts in the pause between two lines
 * (a shot cut sits in that pause: it comes 0.1 s before its line), and the last line and at least `minHold` s of the
 * end card are kept. Without a shot cut that fits, any pause between lines is used. Pure.
 * @param cuts   where each shot starts; `lines`: [[start, end]] of each spoken line
 * @returns {{ join: B, body: { from: 0, to: B }, tail: { from: E, to }, onShotCuts, bodyLines, tailLines }}
 */
export function planSpotCut({ cuts, lines, full, target, guard = 0.05, minHold = 0.8, maxPad = 0 }) {
  if (!(full > target)) throw new Error(`a ${target} s cut-down needs a spot longer than ${target} s`);
  const quiet = t => lines.every(([a, z]) => t <= a - guard || t >= z + guard);
  const lastEnd = Math.max(...lines.map(l => l[1])), E0 = cuts[cuts.length - 1];
  const gaps = []; { let from = 0; for (const [a, z] of [...lines].sort((x, y) => x[0] - y[0])) { for (let t = from + guard; t <= a - guard + 1e-9; t += 0.02) gaps.push(+t.toFixed(3)); from = z; } }
  // the tail starts at the end card's cut (or the latest pause before the last line) and keeps the last line whole
  const Es = [E0, ...gaps.filter(t => t < E0).sort((x, y) => y - x)].filter(E => quiet(E) || E === E0);
  for (const onShotCuts of [true, false]) {
    for (const E of Es) {
      const lo = Math.max(0.8, E - (full - target)), hi = target - (lastEnd - E + minHold);
      const Bs = (onShotCuts ? cuts.slice(1) : gaps).filter(b => b >= lo - 1e-6 && b <= hi + 1e-6 && b <= E && quiet(b));
      if (!Bs.length) continue;
      const B = Math.max(...Bs);
      return { join: +B.toFixed(4), body: { from: 0, to: +B.toFixed(4) }, tail: { from: +E.toFixed(4), to: +(E + target - B).toFixed(4) }, onShotCuts: onShotCuts && E === E0,
        bodyLines: lines.filter(([, z]) => z <= B).length, tailLines: lines.filter(([s]) => s >= E).length, pad: 0 };
    }
  }
  // Exact solutions need a cut point inside a window only (end-card hold − minHold) wide, which lines of similar
  // length often miss (R4: 6 of 9 fitted spots). With `maxPad`, the tail runs to the spot's own end and the end card's
  // last frame is held for the few tenths of a second (≤ maxPad) still missing: the pair (B, E) with the least hold wins.
  if (maxPad > 0) {
    let best = null;
    for (const onShotCuts of [true, false]) {
      for (const E of Es) {
        for (const B of (onShotCuts ? cuts.slice(1) : gaps)) {
          if (B < 0.8 || B > E || !quiet(B)) continue;
          const pad = target - B - (full - E);
          if (pad < -1e-6 || pad > maxPad) continue;
          const score = pad + (E === E0 ? 0 : 0.5);
          if (!best || score < best.score - 1e-9) best = { B, E, pad: Math.max(0, pad), score, onShotCuts: onShotCuts && E === E0 };
        }
      }
      if (best) break;
    }
    if (best) {
      const { B, E, pad } = best;
      return { join: +B.toFixed(4), body: { from: 0, to: +B.toFixed(4) }, tail: { from: +E.toFixed(4), to: +full.toFixed(4) }, onShotCuts: best.onShotCuts, pad: +pad.toFixed(4),
        bodyLines: lines.filter(([, z]) => z <= B).length, tailLines: lines.filter(([s]) => s >= E).length };
    }
  }
  throw new Error(`no ${target} s cut keeps whole lines and the end card`);
}

/** How long the full spot's end card holds after its last line (the renderer's tail): long enough for a cut-down's end card. */
export const END_CARD_HOLD = 1.5;
/** The most the cut-down may hold the end card's last frame to make up its length exactly. */
export const CUT_MAX_PAD = 2.5;

/**
 * The end-card check for one shape: the end card's settled frame (1.4 s in, past every pop-in, or just before its
 * end) with the caption on screen at that moment, checked by layout and by pixels (flat/endcard.js
 * checkEndCardFrame). `frameOut`: also write that frame as a PNG. null when the spot has no end card.
 */
export async function endCardCheck({ shots, format, timeline, brand = null, cache = {}, frameOut = null, shortform = null, photo = false }) {
  const k = shots.findIndex(s => s.endCard);
  if (k < 0 || !timeline?.spans?.[k]) return null;
  const span = timeline.spans[k], dur = span.to - span.from, t = Math.max(0.7, Math.min(1.4, dur - 0.1)), at = span.from + t;
  const cap = (timeline.captions || []).find(c => at >= c.at - 0.02 && at <= c.until + 0.18);
  const caption = cap ? { words: cap.words, hot: cap.times.reduce((h, x, i) => (at >= x ? i : h), -1) } : null;
  const assets = await endCardAssets(shots[k], brand, cache);
  // short-form: the end card is checked inside the platform safe zone, against the karaoke caption as that kit draws it
  const sf = shortform ? { bands: shortform.bands || {}, look: brand ? brandLook(brand) : null } : null;
  const r = await checkEndCardFrame({ shot: shots[k], format, assets, caption, tagline: brand?.tagline || '', t, dur, png: !!frameOut, shortform: sf, photo });
  if (frameOut && r.png) writeFileSync(frameOut, r.png);
  const L = r.layout;
  return { ok: r.ok, problems: r.problems, arrangement: L.arrangement, at: +t.toFixed(2), boxes: { logo: L.logo, product: L.product, tagline: L.tagline, caption: L.caption, safe: L.safe },
    pixels: Object.fromEntries(Object.entries(r.pixels).map(([n, b]) => [n, b])), sharedPixels: r.shared, droppedProps: r.droppedProps, droppedCast: r.droppedCast, frame: frameOut ? basename(frameOut) : null };
}

/** Cut one rendered shape on the cut-down's points (by frames) and lay the cut-down's own soundtrack under it. */
async function cutShape({ film, cutAudio, plan, target, out, fps }) {
  const N = Math.round(target * fps), bodyF = Math.round(plan.join * fps), tailFrom = Math.round(plan.tail.from * fps);
  // a padded plan holds the end card's last frame for the missing tenths (planSpotCut maxPad)
  const hold = plan.pad > 0 ? `,tpad=stop_mode=clone:stop_duration=${(plan.pad + 0.5).toFixed(3)}` : '';
  const graph = `[0:v]trim=start_frame=0:end_frame=${bodyF},setpts=PTS-STARTPTS[a];[0:v]trim=start_frame=${tailFrom}:end_frame=${tailFrom + (N - bodyF)},setpts=PTS-STARTPTS${hold}[b];[a][b]concat=n=2:v=1:a=0[v]`;
  await ff(['-i', film, '-i', cutAudio, '-filter_complex', graph, '-map', '[v]', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'copy', '-t', String(target), '-movflags', '+faststart', out]);
}

// ── the package ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Make the whole package. `shots`: a checked commercial script (commercialScript); `lineWavs`: one 16-bit WAV per
 * shot at 24 kHz mono (the voice). `music`: an on-disk song to cut under it, or null for the synthesised bed.
 * `style`: unset (the default) draws the plain commercial exactly as before. `'shortform'` draws the short-form kit
 * (flat/shortform.js): a hook card on frame 1 (`shortform.hook`, default the first line), karaoke captions word by word,
 * a new beat every 3–5 s, a loop ending, all text inside the safe-zone bands (`shortform.bands`, default top 240,
 * bottom 420, right 170, left 65 px on 1080×1920) — and each shape's `checks` gain those five checks, measured; text
 * in a band fails 'text clears the safe zone' (a hard check: the package is not ok), it never throws.
 * `generatedShot`: null (the default: every shot is drawn flat, exactly as before), or `{ beats, max, waitMs, seed, steps,
 * productNoun, briefText, hd, nativeVertical, deps }` — the chosen beats (1-based shot numbers, or 'all' / 'product';
 * default the hero shot, never the end card) become 5 s clips generated by Wan 2.2 on a worker's card under its lock
 * (generated-shot.js): a landscape clip for 16:9 and 1:1, and (R7) a separate native 9:16 clip when 9:16 is asked,
 * each cropped to its shapes with the captions drawn over them; the brand kit's product picture is composited into
 * the start frame of every product beat; each clip's sharpness (Laplacian variance) is reported. A beat that cannot be generated (card busy or missing, an error, a clip that does
 * not move) is drawn flat and `checks` says why: it never fails the package. The media checks are unchanged.
 * `look` (R9 audit, Halo gap 1; photo-look.js): 'flat' (the default: the cartoon film; a generated shot in it is
 * stylised to the drawn world or not used), 'photo' (every shot but the end card generated photoreal from the product
 * photo on a studio backdrop, clean photographic captions and end card, nothing cartoon over footage; implies
 * `generatedShot` for every beat) or 'auto' (photo when every beat is asked generated and the kit has a product
 * picture). A film never mixes the two: the hard check 'one look' says which look was drawn and fails a photo film
 * with a flat shot in it.
 * `checks` (package level, soft): 'props match the script' — each line's key nouns are in the scene or prompt used —
 * and, with `generatedShot`, 'generated shots'.
 * @returns {{ ok, problems, files, shapes: {[shape]: {...}}, cutdown: {...}, captions, music, seconds, checks, relevance, generated? }}
 */
export async function makeCommercial({ title = 'commercial', shots, lineWavs, seconds = 30, shapes = SHAPES, outDir, base = null, music = null, song = null, bpm = null, seed = 5, brand = null, cutSeconds = 15, fps = FPS, loudness = 'web', onProgress = null, isCancelled = () => false, endCardFrames = null, style = null, shortform = null, generatedShot = null, briefText = '', look = 'flat', lraMax = null }) {
  let lookName = resolveLook(look, { generatedShot, hasProduct: !!(brand?.product && existsSync(brand.product)) });
  if (lookName === 'photo' && !generatedShot) generatedShot = { beats: 'all' };
  if (style != null && !STYLES.includes(style)) throw new Error(`unknown style "${String(style).slice(0, 40)}" (known: ${STYLES.join(', ')})`);
  // a brand kit with the short-form kit (R6 audit, client 4: it was refused): the overlay takes the brand's colours,
  // typeface and logo, the end card is laid out inside the short-form safe zone above the karaoke captions and checked
  // there, and an end card held past 5 s gets 'card' beats (flat/shortform.js, flat/endcard.js)
  if (!shots?.length || shots.length !== lineWavs?.length) throw new Error(`${lineWavs?.length || 0} recorded lines for ${shots?.length || 0} shots`);
  const name = base || (String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'commercial');
  mkdirSync(outDir, { recursive: true });
  const work = join(outDir, `.work-${randomUUID().slice(0, 8)}`); mkdirSync(work, { recursive: true });
  const t0 = Date.now(), target = loudnessTarget(loudness), problems = [], step = (s, p) => onProgress?.(s, p);
  try {
    // the soundtrack the renderer will lay out (same functions, same pace), to know where the end card begins
    const lines = lineWavs.map(p => { const { samples, rate } = readWav(readFileSync(p)); if (rate !== VOICE_RATE) throw new Error(`a voice line is ${rate} Hz, not ${VOICE_RATE}`); return { samples: trimSilence(samples, rate) }; });
    const track = conformSoundtrack(lines, shots.map((s, k) => (s.sfx && s.sfx !== 'none' ? { samples: synthSfx(s.sfx, k + 1) } : null)), seconds, { gap: FLAT_PACE.gap, tail: END_CARD_HOLD });
    if (track.conform?.wordsCut) throw new Error(`the narration runs past ${seconds} s (${track.conform.natural} s at the tightest gaps): the script is too long`);
    const endCard = Math.max(track.ends[track.ends.length - 2] ?? 0, track.starts[track.starts.length - 1] - 0.1);
    step('music bed', 0.02);
    const bed = await musicBed({ music, seconds, bpm, seed, workDir: work, song });
    // the bed under the voice by BED_UNDER_VOICE_LU (before ducking), an impact on the end card
    const voiceOnly = join(work, 'voice.wav'); writeFileSync(voiceOnly, writeWav(track.mix));
    const [vI, bI] = [(await measureEbur128({ inputs: ['-i', voiceOnly] })).integrated, (await measureEbur128({ inputs: ['-i', bed.file] })).integrated];
    const bedGain = +((vI - BED_UNDER_VOICE_LU - bed.extraUnderLU) - bI).toFixed(2);
    const hitL = new Float32Array(Math.round((seconds + 0.1) * SR)), hitR = new Float32Array(hitL.length), h = synthHit({ seed: seed + 11 }), at = Math.round(endCard * SR);
    for (let i = 0; i < h.L.length && at + i < hitL.length; i++) { hitL[at + i] = h.L[i]; hitR[at + i] = h.R[i]; }
    const hitFile = join(work, 'hit.wav'); writeFileSync(hitFile, writeWavStereo({ L: hitL, R: hitR }));
    const under = [{ file: bed.file, gainDb: bedGain, duck: bed.duck }, { file: hitFile, gainDb: -6, duck: false }];
    // a loudness-range cap (`lraMax`, R9: trend packs ask 8 LU): the bed is levelled (levelBed) and the soundtrack
    // delivered here, measured, levelled harder while its LRA is over the cap (LRA_TRIES), then handed to the renders
    let lra = null, preDelivered = null;
    if (Number(lraMax) > 0) {
      const spokenEnd = track.ends[track.ends.length - 1] ?? endCard, liftDb = BED_UNDER_VOICE_LU + bed.extraUnderLU - 4;
      const tries = [];
      for (let n = 0; n < LRA_TRIES; n++) {
        under[0].pre = levelBed({ from: spokenEnd + 0.2, liftDb, n });
        const d = await deliverSoundtrack({ voiceWav: voiceOnly, under, workDir: work, target, out: join(work, `soundtrack-lra${n}.m4a`) });
        tries.push({ step: n, lra: d.measured?.lra ?? null, integrated: d.measured?.integrated ?? null, truePeak: d.measured?.truePeak ?? null });
        preDelivered = d;
        if (Number(d.measured?.lra) <= Number(lraMax)) break;
      }
      const got = preDelivered.measured?.lra;
      lra = { max: Number(lraMax), measured: got ?? null, ok: Number(got) <= Number(lraMax), tries, method: `bed compressed (2:1 → 3:1 from −24 dBFS) and lifted ${liftDb}+ dB after the last line` };
    }

    // generated footage for the chosen beats (opt-in): made once, cropped to every shape by the renderer
    const gs = generatedShot ? (typeof generatedShot === 'object' ? generatedShot : {}) : null;
    const brief = String(gs?.briefText || briefText || '');
    const noun = gs?.productNoun || productWord(brief, brand?.name) || productNoun(brief, brand?.props || []);
    let gen = null;
    if (gs) {
      step('generated shots', 0.03);
      gen = await prepareGeneratedShots({ shots, brand, briefText: brief, opts: { ...gs, productNoun: noun, look: lookName }, shapes, workDir: work, isCancelled, deps: gs.deps || {},
        onProgress: (s, p) => step(s, 0.03 + 0.02 * (Number(p) || 0)) });
    }
    // the photo look drops to flat when a beat has no footage at all (prepareGeneratedShots says why)
    if (gen) lookName = gen.look || lookName;
    else lookName = 'flat';
    const relevance = relevanceReport(shots, { brandName: brand?.name || null, productNoun: noun, kitProps: brand?.props || [], prompts: gen?.prompts || {} });

    // three shapes, one soundtrack: the first render delivers it, the others reuse it
    const out = { shapes: {}, cutdown: {} }, endCardCache = {};
    let delivered = null, timeline = null;
    for (const [i, shape] of shapes.entries()) {
      if (isCancelled()) throw new Error('cancelled');
      const tag = shape.replace(':', 'x'), file = join(outDir, `${name}-${tag}.mp4`), dir = join(work, tag); mkdirSync(dir, { recursive: true });
      const r0 = Date.now();
      const render = await renderFlatFilm({ shots, lineWavs, format: shape, outPath: file, workDir: dir, fps, targetSeconds: seconds, endHold: END_CARD_HOLD, loudness: target, under: delivered || preDelivered ? [] : under, audio: delivered || preDelivered, brand, endCardCache, generated: gen ? (gen.byShape?.[shape] || gen.clips) : null, look: lookName,
        onProgress: p => step(`drawing ${shape}`, 0.05 + 0.6 * (i + p) / shapes.length), isCancelled, ...(style === 'shortform' ? { shortform: { ...(shortform || {}) } } : {}) });
      if (!delivered) { delivered = render.delivered; timeline = render.timeline; out.product = render.product; }
      const verdict = await checkFilm({ shots, format: shape, render });
      // the loudness-range cap, measured on the film itself (R9)
      if (lra) { const m = Number(render.loudness?.measured?.lra); verdict.checks.push({ name: 'loudness range', ok: m <= lra.max, hard: true, detail: `LRA ${Number.isFinite(m) ? m.toFixed(1) : '?'} LU measured, at most ${lra.max} LU (${lra.method}; ${lra.tries.length} tr${lra.tries.length > 1 ? 'ies' : 'y'})` }); }
      // one look per film (R9): a photo film draws no flat shot; a flat film's generated clips are all stylised
      verdict.checks.push(lookCheck(render.look, gen)); verdict.passed = verdict.checks.every(c => c.ok || !c.hard);
      // the short-form kit's own checks (hook card, karaoke, beats, loop, safe zone), measured by the renderer
      if (render.shortform) { verdict.checks.push(...shortformChecks(render.shortform)); verdict.passed = verdict.checks.every(c => c.ok || !c.hard); }
      const bad = verdict.checks.filter(c => c.hard && !c.ok).map(c => `${shape}: ${c.name}: ${c.detail}`);
      problems.push(...bad);
      out.shapes[shape] = { file: basename(file), seconds: render.seconds, frames: render.frames, renderSeconds: +((Date.now() - r0) / 1000).toFixed(1), measured: render.loudness.measured, passed: verdict.passed, checks: verdict.checks };
      if (gen) out.shapes[shape].generated = render.generated || [];
      if (render.shortform) out.shapes[shape].shortform = { hook: render.shortform.hook, beats: render.shortform.beats, gaps: render.shortform.gaps, loop: render.shortform.loop, bands: render.shortform.bands, boxes: render.shortform.boxes };
      // the end card: its layout boxes and its settled frame, drawn element by element, must not overlap (a hard check)
      const ec = await endCardCheck({ shots, format: shape, timeline: render.timeline, brand, cache: endCardCache, frameOut: endCardFrames ? join(endCardFrames, `${name}-${tag}-endcard.png`) : null, shortform: style === 'shortform' ? (shortform || {}) : null, photo: lookName === 'photo' });
      if (ec) {
        out.shapes[shape].endCard = ec;
        out.shapes[shape].checks.push({ name: 'end card: logo, product and text do not overlap', ok: ec.ok, detail: ec.ok ? `${ec.arrangement}: boxes and pixels clear` : ec.problems.join('; '), hard: true });
        if (!ec.ok) { out.shapes[shape].passed = false; problems.push(`${shape}: end card: ${ec.problems.join('; ')}`); }
      }
    }

    // captions: the narration, word groups as they are spoken
    const cap = captionFiles(timeline.captions, { end: seconds });
    writeFileSync(join(outDir, `${name}.srt`), cap.srt, 'utf8'); writeFileSync(join(outDir, `${name}.vtt`), cap.vtt, 'utf8');
    const said = shots.map(s => s.say.split(/\s+/).filter(Boolean).join(' ')).join(' '), shown = parseSrt(cap.srt).map(c => c.text).join(' ');
    if (said !== shown) problems.push('the caption file does not carry the narration word for word');
    out.captions = { srt: `${name}.srt`, vtt: `${name}.vtt`, cues: cap.cues.length, matchesNarration: said === shown };

    // the cut-down: the picture and the voice cut on the same points (shot cuts, in the pauses between lines); the music
    // is not chopped at those points but cut to the new length by cutdown.js (a musical edit on downbeats into its own
    // ending), ducked under the cut voice again, the end-card impact moved with the end card, then delivered and measured
    // A cut-down that cannot be made never costs the full-length spots: its failure is reported on its own
    // (R4 audit: an end card held 0.3 s made planSpotCut throw and three finished renders were discarded).
    const cutProblems = [];
    if (cutSeconds && cutSeconds < seconds) try {
      step('cut-down', 0.9);
      const spans = timeline.spans.map(s => [s.lineStart, s.lineEnd]);
      const raw = planSpotCut({ cuts: timeline.spans.map(s => s.from), lines: spans, full: seconds, target: cutSeconds, maxPad: CUT_MAX_PAD });
      // on whole frames, so picture and sound cut on the same instant
      const B = Math.round(raw.join * fps) / fps, E = Math.round(raw.tail.from * fps) / fps;
      const plan = { ...raw, join: +B.toFixed(4), body: { from: 0, to: +B.toFixed(4) }, tail: { from: +E.toFixed(4), to: +Math.min(seconds, E + cutSeconds - B).toFixed(4) }, pad: +Math.max(0, cutSeconds - B - (seconds - E)).toFixed(4) };
      const vr = VOICE_RATE, vc = new Float32Array(Math.round(cutSeconds * vr)), b = Math.round(B * vr), e = Math.round(E * vr);
      vc.set(track.mix.subarray(0, b)); vc.set(track.mix.subarray(e, e + (vc.length - b)), b);
      const voiceCut = join(work, 'voice-cut.wav'); writeFileSync(voiceCut, writeWav(vc));
      const bedCut = await makeCutdown(bed.file, work, { seconds: cutSeconds, bpm: bed.bpm, sfx: false, base: 'bed-cut' });
      if (!bedCut.ok) throw new Error(`the music could not be cut to ${cutSeconds} s: ${bedCut.problems.join('; ')}`);
      const hitAt = Math.round((endCard - E + B) * SR), hL = new Float32Array(Math.round((cutSeconds + 0.1) * SR)), hR = new Float32Array(hL.length);
      for (let i = 0; i < h.L.length && hitAt + i < hL.length; i++) if (hitAt + i >= 0) { hL[hitAt + i] = h.L[i]; hR[hitAt + i] = h.R[i]; }
      const hitCut = join(work, 'hit-cut.wav'); writeFileSync(hitCut, writeWavStereo({ L: hL, R: hR }));
      const cutAudio = join(work, 'cut.m4a');
      const d = await deliverSoundtrack({ voiceWav: voiceCut, under: [{ file: join(work, bedCut.files.wav), gainDb: bedGain, duck: bed.duck }, { file: hitCut, gainDb: -6, duck: false }], workDir: work, target, out: cutAudio });
      plan.music = { edit: bedCut.edit, bpm: bedCut.grid.bpm };
      const cutCaps = captionFiles(timeline.captions.filter(c => c.until <= plan.join + 0.05 || c.at >= plan.tail.from - 0.05).map(c => (c.at >= plan.tail.from - 0.05 ? { ...c, at: c.at - plan.tail.from + plan.join, until: c.until - plan.tail.from + plan.join } : c)), { end: cutSeconds });
      writeFileSync(join(outDir, `${name}-${cutSeconds}s.srt`), cutCaps.srt, 'utf8'); writeFileSync(join(outDir, `${name}-${cutSeconds}s.vtt`), cutCaps.vtt, 'utf8');
      out.cutdown = { seconds: cutSeconds, plan, captions: { srt: `${name}-${cutSeconds}s.srt`, vtt: `${name}-${cutSeconds}s.vtt`, cues: cutCaps.cues.length }, shapes: {}, limiter: d.limiter, soundtrack: d.measured };
      for (const shape of shapes) {
        const tag = shape.replace(':', 'x'), file = join(outDir, `${name}-${tag}-${cutSeconds}s.mp4`);
        await cutShape({ film: join(outDir, out.shapes[shape].file), cutAudio, plan, target: cutSeconds, out: file, fps });
        const [p, m] = [await probeMedia(file), await measureFileLoudness(file)];
        const j = judgeLoudness(m, target), lenOk = Math.abs(p.seconds - cutSeconds) <= CONFORM_TOLERANCE;
        if (!j.ok) cutProblems.push(`${shape} ${cutSeconds} s: ${j.detail}`);
        if (!lenOk) cutProblems.push(`${shape} ${cutSeconds} s: ${p.seconds.toFixed(3)} s on disk, not ${cutSeconds}`);
        out.cutdown.shapes[shape] = { file: basename(file), seconds: +p.seconds.toFixed(3), measured: m, loudnessOk: j.ok, lengthOk: lenOk };
      }
    } catch (e) {
      if (e.message === 'cancelled') throw e;
      cutProblems.push(`the ${cutSeconds} s cut-down could not be made: ${e.message}`);
      out.cutdown = { ...(out.cutdown || {}), seconds: cutSeconds, error: e.message };
    }
    if (out.cutdown && cutSeconds && cutSeconds < seconds) Object.assign(out.cutdown, { ok: cutProblems.length === 0, problems: cutProblems });
    const ecs = Object.entries(out.shapes).filter(([, s]) => s.endCard);
    const endCardReport = ecs.length ? { ok: ecs.every(([, s]) => s.endCard.ok), shapes: Object.fromEntries(ecs.map(([k, s]) => [k, { ok: s.endCard.ok, arrangement: s.endCard.arrangement, problems: s.endCard.problems }])) } : null;
    return { ok: problems.length === 0, problems, cutdownOk: cutProblems.length === 0, cutdownProblems: cutProblems, title, name, seconds, shapes: out.shapes, cutdown: out.cutdown, captions: out.captions, product: out.product || null, endCard: endCardReport,
      music: { kind: bed.kind, source: bed.source, bpm: bed.bpm, tempoFrom: bed.tempoFrom, bar: +bed.bar.toFixed(4), bedGainDb: bedGain, ducked: bed.duck === 'hard' ? 'hard (20:1)' : true, underVoiceLU: BED_UNDER_VOICE_LU + bed.extraUnderLU, vocals: !!bed.vocals, treatment: bed.treatment },
      soundtrack: { measured: delivered.measured, limiter: delivered.limiter, method: delivered.method, channels: 2, endCardHitAt: +endCard.toFixed(3) },
      brand: brand ? { name: brand.name || null, logo: brand.logo ? basename(brand.logo) : null, product: brand.product ? basename(brand.product) : null } : null, wallSeconds: +((Date.now() - t0) / 1000).toFixed(1),
      checks: [{ name: 'props match the script', ok: relevance.ok, hard: false, detail: relevance.detail }, ...(gen ? [generatedCheck(gen.report)] : [])], relevance,
      ...(gen ? { generated: { beats: gen.report.map(r => r.shot), productNoun: gen.productNoun, orientations: gen.orientations, hd: !!gen.hd, shots: gen.report } } : {}),
      look: { name: lookName, asked: look, ...(gen?.lookNote ? { note: gen.lookNote } : {}) }, ...(lra ? { lra } : {}),
      ...(style ? { style } : {}) };
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/**
 * The 'one look' check (hard, R9 audit Halo gap 1): a photo film has footage (generated, or its photo still) on every
 * shot but the end card and no flat shot; a flat film's generated clips were all stylised to the drawn world. Pure.
 */
export function lookCheck(look, gen = null) {
  const name = look?.name || 'flat';
  if (name === 'photo') {
    const flat = look.flatShots || [];
    return { name: 'one look', ok: flat.length === 0, hard: true, detail: flat.length ? `photo film with flat shot${flat.length > 1 ? 's' : ''} ${flat.join(', ')} drawn in it` : `photo: shots ${(look.footageShots || []).join(', ')} are footage, the end card is on the studio backdrop; nothing cartoon drawn over footage` };
  }
  const used = Object.values(gen?.variants || {}).flatMap(v => Object.values(v));
  const raw = used.filter(c => !c.stylized);
  return { name: 'one look', ok: raw.length === 0, hard: true, detail: raw.length ? `flat film with ${raw.length} generated clip${raw.length > 1 ? 's' : ''} not stylised` : used.length ? `flat: ${used.length} generated clip${used.length > 1 ? 's' : ''} stylised to the drawn world (${used[0].stylized.method}) on shot${(look?.footageShots || []).length > 1 ? 's' : ''} ${(look?.footageShots || []).join(', ')}` : 'flat: every shot drawn' };
}
