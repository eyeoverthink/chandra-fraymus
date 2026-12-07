/**
 * Lyric video, first version — a song and its words become a 1920×1080 and a 1080×1920 film with the lyrics sung
 * along on screen (audit 2026-12-07, client 6: Make refused "lyric video" and nothing made a film from a song).
 *
 *   timing   — with the Whisper segments music.js keeps (`check.heard.transcript`: [{start, end, text}]), each lyric
 *              line is matched in order to the segment that shares the most of its words, and lines between matches
 *              are spread over the gap; without them, the lines are spread evenly over the part of the song that has
 *              sound, after an intro share, weighted by words. Words within a line get times by their length
 *              (flat/audio.js captionTimeline). Segment timing on sung audio is coarse (±1 s, the audit measured a
 *              first segment spanning 0–28.6 s): this is an estimate, and every result says which timing it used.
 *              Word-accurate timing needs forced alignment on a separated vocal (not here yet).
 *   subtitles— ASS with karaoke sweeps (\kf), a fade per line, sized and placed inside the title-safe area: bottom
 *              centre for 16:9, the middle band for 9:16 so phone app buttons (bottom fifth, right edge) do not cover it.
 *   picture  — an animated gradient (ffmpeg `gradients`) with the song's waveform drawn faintly across it; no model.
 *   render   — ffmpeg with argv only (no shell, no caller text in a filter: the ASS file is written by us and named
 *              relative to the work folder, the gradient colours are our own constants).
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { captionTimeline } from './flat/audio.js';
import { probeMedia } from './conform.js';

export const SIZES = Object.freeze({ '16:9': { w: 1920, h: 1080 }, '9:16': { w: 1080, h: 1920 } });
const TAG_LINE = /^\s*\[[^\]]{1,40}\]\s*$/;
const wordsOf = s => String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9']*/g)?.map(w => w.replace(/'/g, '')) || [];

/** Lyrics → sung lines (section tags dropped, a tag before a line is kept as its section). Pure. */
export function lyricSections(lyrics) {
  const out = []; let section = null;
  for (const raw of String(lyrics || '').replace(/\r/g, '').split('\n')) {
    const l = raw.trim(); if (!l) continue;
    if (TAG_LINE.test(l)) { section = l.replace(/[[\]]/g, '').trim(); continue; }
    out.push({ text: l, section });
  }
  return out;
}

/** Where the song has sound: [first, last] second above `floorDb` under its peak (50 ms windows). Pure. */
export function soundSpan(mono, rate, floorDb = 30) {
  const w = Math.round(rate * 0.05), n = Math.floor(mono.length / w), db = new Float64Array(n);
  for (let k = 0; k < n; k++) { let s = 0; for (let i = k * w; i < (k + 1) * w; i++) s += mono[i] * mono[i]; db[k] = 10 * Math.log10(s / w + 1e-12); }
  const top = Math.max(...db), on = k => db[k] > top - floorDb;
  let a = 0; while (a < n && !on(a)) a++;
  let z = n - 1; while (z > a && !on(z)) z--;
  return { start: a * 0.05, end: (z + 1) * 0.05 };
}

/**
 * Line times. `segments` (Whisper's, optional) anchor the lines they match; the rest are spread by words.
 * @returns {{ lines: [{ text, section, at, until, words: [{ word, at, until }] }], timing: 'segments' | 'even' , anchored }}
 */
export function lineTimings(lyrics, { start, end, segments = null, introShare = 0.08, maxIntro = 8 } = {}) {
  const lines = lyricSections(lyrics);
  if (!lines.length) return { lines: [], timing: 'none', anchored: 0 };
  const weight = l => Math.max(2, wordsOf(l.text).length) + 1;
  const t0 = start + Math.min(maxIntro, (end - start) * introShare), t1 = Math.max(t0 + lines.length, end - 0.5);
  const spread = (ls, a, z) => { const tot = ls.reduce((s, l) => s + weight(l), 0); let acc = 0; for (const l of ls) { l.at = a + (z - a) * acc / tot; acc += weight(l); l.until = a + (z - a) * acc / tot; } };
  let anchored = 0;
  const segs = Array.isArray(segments) ? segments.filter(s => Number.isFinite(+s.start) && Number.isFinite(+s.end) && wordsOf(s.text).length) : [];
  if (segs.length) {
    // in order: each line to the segment (at or after the last one used) that shares most of its words
    let j = 0;
    for (const l of lines) {
      const lw = new Set(wordsOf(l.text)); let best = -1, bestScore = 0;
      for (let k = j; k < Math.min(segs.length, j + 4); k++) { const sw = wordsOf(segs[k].text), hit = sw.filter(w => lw.has(w)).length / Math.max(1, lw.size); if (hit > bestScore) { bestScore = hit; best = k; } }
      if (best >= 0 && bestScore >= 0.34) { l.seg = best; j = best; anchored++; }
    }
    // lines sharing a segment split it by words; runs of unmatched lines fill the gap between their neighbours
    for (let k = 0; k < segs.length; k++) { const ls = lines.filter(l => l.seg === k); if (ls.length) spread(ls, +segs[k].start, +segs[k].end); }
    for (let i = 0; i < lines.length;) {
      if (lines[i].seg != null) { i++; continue; }
      let z = i; while (z < lines.length && lines[z].seg == null) z++;
      const a = i > 0 ? lines[i - 1].until : t0, b = z < lines.length ? lines[z].at : t1;
      spread(lines.slice(i, z), a, Math.max(a + 0.5 * (z - i), b)); i = z;
    }
  }
  if (!anchored) spread(lines, t0, t1);
  for (const l of lines) {
    l.until = Math.max(l.at + 0.6, l.until);
    const g = captionTimeline(l.text, l.at, l.until, { perGroup: 999, maxChars: 9999 })[0];
    l.words = g ? g.words.map((w, i) => ({ word: w, at: g.times[i], until: g.times[i + 1] ?? l.until })) : [];
    delete l.seg;
  }
  return { lines, timing: anchored ? 'segments' : 'even', anchored };
}

const assTime = t => { const cs = Math.max(0, Math.round(t * 100)), h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60; return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`; };
/** Text safe inside an ASS event: no override braces, no backslash escapes, one line. */
export const assText = s => String(s || '').replace(/[{}\\]/g, '').replace(/\s+/g, ' ').trim();

/** The ASS script for one frame size: karaoke lines in the title-safe area, an optional title before the first line. Pure. */
export function buildAss(timed, { w, h, title = '' } = {}) {
  const vertical = h > w;
  const size = Math.round((vertical ? 0.052 : 0.07) * Math.min(w, h) * (vertical ? 1.55 : 1));
  // title-safe: 10 % of each side on 16:9; on 9:16 the middle band, clear of the bottom fifth and the right-hand buttons
  const mL = Math.round(w * 0.1), mR = Math.round(w * (vertical ? 0.15 : 0.1)), mV = Math.round(h * (vertical ? 0.1 : 0.1));
  const align = vertical ? 5 : 2;
  const head = `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Lyric,Arial,${size},&H0000E5FF,&H00FFFFFF,&H00201010,&H64000000,-1,0,0,0,100,100,1,0,1,${Math.max(3, Math.round(size / 14))},${Math.max(2, Math.round(size / 24))},${align},${mL},${mR},${mV},1
Style: Title,Arial,${Math.round(size * 1.2)},&H00FFFFFF,&H00FFFFFF,&H00201010,&H64000000,-1,0,0,0,100,100,2,0,1,${Math.max(3, Math.round(size / 12))},2,5,${mL},${mR},${mV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const ev = [];
  const first = timed.lines[0]?.at ?? 0;
  if (title && first >= 2) ev.push(`Dialogue: 0,${assTime(0.3)},${assTime(first - 0.4)},Title,,0,0,0,,{\\fad(300,300)}${assText(title)}`);
  for (const l of timed.lines) {
    const karaoke = l.words.map(x => `{\\kf${Math.max(1, Math.round((x.until - x.at) * 100))}}${assText(x.word)}`).join(' ');
    ev.push(`Dialogue: 0,${assTime(l.at - 0.15)},${assTime(l.until + 0.25)},Lyric,,0,0,0,,{\\fad(150,200)}${karaoke}`);
  }
  return head + ev.join('\n') + '\n';
}

const run = (args, cwd) => new Promise((res, rej) => {
  const p = spawn('ffmpeg', args, { cwd, windowsHide: true, shell: false, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-6000); }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-400)}`))));
});
const decodeMono = (path, rate) => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-v', 'error', '-i', path, '-ac', '1', '-ar', String(rate), '-f', 'f32le', 'pipe:1'], { windowsHide: true, shell: false });
  const out = []; p.stdout.on('data', d => out.push(d)); p.on('error', rej);
  p.on('close', c => { if (c !== 0) return rej(new Error('could not read the song')); const b = Buffer.concat(out); res(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + Math.floor(b.length / 4) * 4))); });
});

const GRADIENT = ['0x141432', '0x3a1c5c', '0x0f4c5c', '0x5c1c3a'];

/**
 * Render the lyric video. `audio`: the song; `lyrics`: its words; `segments`: Whisper's, when there are any;
 * `seconds`: render only the first so many (a preview / a test). Writes `<base>-16x9.mp4` and `<base>-9x16.mp4`
 * (or the `sizes` asked) and their .ass files into `outDir`.
 */
export async function renderLyricVideo({ audio, lyrics, outDir, base = 'lyric', segments = null, seconds = null, title = '', sizes = ['16:9', '9:16'], fps = 30 }) {
  const lines = lyricSections(lyrics);
  if (!lines.length) throw new Error('a lyric video needs lyrics (an instrumental has none)');
  const media = await probeMedia(audio);
  if (!media.audio || !(media.seconds > 0)) throw new Error('the song has no sound to put the lyrics to');
  const rate = 16000, span = soundSpan(await decodeMono(audio, rate), rate);
  const timed = lineTimings(lyrics, { start: span.start, end: span.end, segments });
  const D = +(seconds > 0 ? Math.min(seconds, media.seconds) : media.seconds).toFixed(3);
  const out = resolve(outDir); mkdirSync(out, { recursive: true });
  const work = join(out, `.lyric-${randomUUID().slice(0, 8)}`); mkdirSync(work, { recursive: true });
  const files = {};
  try {
    for (const key of sizes) {
      const S = SIZES[key]; if (!S) throw new Error(`size ${key} is not one of ${Object.keys(SIZES).join(', ')}`);
      const tag = key.replace(':', 'x'), ass = buildAss(timed, { ...S, title });
      writeFileSync(join(work, 'lyrics.ass'), ass, 'utf8');
      writeFileSync(join(out, `${base}-${tag}.ass`), ass, 'utf8');
      const waveH = Math.round(S.h / 6), waveY = S.h > S.w ? Math.round(S.h * 0.68) : Math.round(S.h * 0.38);
      const graph = `[0:v]format=yuv420p[bg];[1:a]aformat=channel_layouts=mono,showwaves=s=${S.w}x${waveH}:mode=cline:rate=${fps}:colors=0xffffff@0.22[wv];` +
        `[bg][wv]overlay=0:${waveY}:format=auto,ass=lyrics.ass,format=yuv420p[v]`;
      const file = join(out, `${base}-${tag}.mp4`);
      await run(['-y', '-v', 'error', '-f', 'lavfi', '-i', `gradients=s=${S.w}x${S.h}:r=${fps}:d=${D}:nb_colors=4:${GRADIENT.map((c, i) => `c${i}=${c}`).join(':')}:speed=0.006:type=linear:seed=7`,
        '-i', resolve(audio), '-filter_complex', graph, '-map', '[v]', '-map', '1:a:0', '-t', String(D),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', file], work);
      const p = await probeMedia(file);
      files[key] = { file: `${base}-${tag}.mp4`, ass: `${base}-${tag}.ass`, width: S.w, height: S.h, seconds: +p.seconds.toFixed(3) };
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
  return { files, seconds: D, songSeconds: +media.seconds.toFixed(3), timing: timed.timing, anchored: timed.anchored, sound: span,
    lines: timed.lines.map(l => ({ text: l.text, section: l.section, at: +l.at.toFixed(2), until: +l.until.toFixed(2) })),
    note: timed.timing === 'segments' ? `${timed.anchored} of ${timed.lines.length} lines placed on Whisper segments (coarse on sung audio), the rest spread between them` : 'lines spread evenly over the part of the song with sound: no word timing was available' };
}
