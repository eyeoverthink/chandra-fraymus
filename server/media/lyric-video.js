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
export const wordsOf = s => String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9']*/g)?.map(w => w.replace(/'/g, '')) || [];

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

// ── timing to what was sung ────────────────────────────────────────────────────────────────────────────────────
//
// R3 audit (2026-12-07): the song opened with its chorus and never sang the written first verse, yet "I wobbled, I
// fell" sat on screen from 2 s to 37 s, and only 12 of 24 lines were anchored (each line was matched to "the segment
// sharing most words", in written order, and every unmatched line was spread into the gaps). Now the heard words are
// the timeline: every lyric line is aligned to a window of the words Whisper heard (a monotonic dynamic programme
// with fuzzy word matching, so "two wheels in the sky" still matches "two wheels and the sky"), a line that matches
// no window was not sung and is not shown (or shown grey with `unsung: 'grey'`), heard lines the written order skips
// (a chorus sung first) are placed where they were heard, and the result is checked: the words on screen must be the
// words heard at that time (SYNC_MIN of them), or the job says the timing could not be trusted.

/** Share of on-screen words that must be heard at the time they are shown. */
export const SYNC_MIN = 0.8;
/** A window of heard words must match a lyric line at least this well (F1 of a fuzzy word LCS) to place it. */
export const LINE_MATCH_MIN = 0.5;

/** Edit distance, capped (only ≤ 1 matters here). Pure. */
function lev1(a, b) {
  if (a === b) return 0; if (Math.abs(a.length - b.length) > 1) return 2;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const ra = a.slice(i + 1), rb = b.slice(i + 1);
  return ra === rb || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1) ? 1 : 2;
}
/** Two words are the same sung word: equal, one edit apart (4+ letters), or a contraction of it ("ive" / "i"). Pure. */
export function sameWord(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && lev1(a, b) <= 1) return true;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return s.length >= 1 && l.length - s.length <= 2 && l.startsWith(s) && /^(ve|ll|re|d|m|s|nt)$/.test(l.slice(s.length));
}
/** Longest common subsequence of two word lists under sameWord, with the matched index pairs. Pure. */
function lcs(a, b) {
  const n = a.length, m = b.length, d = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) d[i][j] = sameWord(a[i], b[j]) ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]);
  const pairs = []; let i = 0, j = 0;
  while (i < n && j < m) { if (sameWord(a[i], b[j]) && d[i][j] === d[i + 1][j + 1] + 1) { pairs.push([i, j]); i++; j++; } else if (d[i + 1][j] >= d[i][j + 1]) i++; else j++; }
  return { n: d[0][0], pairs };
}
/** How well a lyric line matches a window of heard words: F1 of the fuzzy LCS. Pure. */
export function lineMatch(lineWords, heardWords) {
  if (!lineWords.length || !heardWords.length) return { f1: 0, pairs: [] };
  const r = lcs(lineWords, heardWords);
  return { f1: (2 * r.n) / (lineWords.length + heardWords.length), pairs: r.pairs };
}

/**
 * Whisper's segments → one timed entry per heard word. Word timestamps are used when a segment has them
 * (`words: [{ word, start, end }]`); otherwise the words are spread over the segment by length, and a segment far
 * longer than its words could take (Whisper often stretches the first segment over the intro: 0–28.6 s for ten
 * words) is taken to end on its end time at the song's own sung pace. Pure.
 */
export function heardWords(segments) {
  const segs = (Array.isArray(segments) ? segments : []).filter(s => Number.isFinite(+s.start) && Number.isFinite(+s.end) && +s.end > +s.start && wordsOf(s.text).length);
  const paces = segs.map(s => wordsOf(s.text).length / (+s.end - +s.start)).sort((a, b) => a - b);
  const pace = paces.length ? paces[Math.floor(paces.length / 2)] : 2;
  const out = [];
  segs.forEach((s, si) => {
    const a = +s.start, z = +s.end;
    if (Array.isArray(s.words) && s.words.length && s.words.every(w => Number.isFinite(+w.start) && Number.isFinite(+w.end))) {
      for (const w of s.words) for (const x of wordsOf(w.word)) out.push({ w: x, at: +w.start, until: +w.end, seg: si, timed: 'word' });
      return;
    }
    const ws = wordsOf(s.text), need = ws.length / pace * 1.25, from = z - a > need * 1.6 ? z - need : a;
    const weight = x => Math.max(2, x.length) + 1, tot = ws.reduce((n, x) => n + weight(x), 0); let acc = 0;
    for (const x of ws) { const at = from + (z - from) * acc / tot; acc += weight(x); out.push({ w: x, at, until: from + (z - from) * acc / tot, seg: si, timed: 'segment' }); }
  });
  return out;
}

/**
 * Align lyric lines (in written order) to heard words: each line takes a window of heard words or is unsung; heard
 * words may be left over (ad-libs). Maximises the words matched. Pure.
 * @returns [{ line: index, from, to, f1, pairs }] in written order
 */
export function alignLines(lineWords, heard) {
  const L = lineWords.length, N = heard.length, H = heard.map(h => h.w);
  const NEG = -1e9, dp = Array.from({ length: L + 1 }, () => new Float64Array(N + 1).fill(NEG)), back = Array.from({ length: L + 1 }, () => new Array(N + 1).fill(null));
  dp[0][0] = 0;
  for (let i = 0; i <= L; i++) for (let j = 0; j <= N; j++) {
    const v = dp[i][j]; if (v === NEG) continue;
    if (i < L && v > dp[i + 1][j]) { dp[i + 1][j] = v; back[i + 1][j] = { i, j, kind: 'skip-line' }; }
    if (j < N && v > dp[i][j + 1]) { dp[i][j + 1] = v; back[i][j + 1] = { i, j, kind: 'skip-word' }; }
    if (i < L) {
      const n = lineWords[i].length;
      for (let k = Math.max(1, n - 3); k <= n + 3 && j + k <= N; k++) {
        const m = lineMatch(lineWords[i], H.slice(j, j + k));
        if (m.f1 < LINE_MATCH_MIN) continue;
        const s = v + m.f1 * n;
        if (s > dp[i + 1][j + k]) { dp[i + 1][j + k] = s; back[i + 1][j + k] = { i, j, kind: 'match', f1: m.f1, pairs: m.pairs }; }
      }
    }
  }
  let bi = L, bj = 0; for (let j = 0; j <= N; j++) if (dp[L][j] > dp[L][bj]) bj = j;
  const out = [];
  while (bi > 0 || bj > 0) { const b = back[bi][bj]; if (!b) break; if (b.kind === 'match') out.push({ line: b.i, from: b.j, to: bj, f1: b.f1, pairs: b.pairs }); bi = b.i; bj = b.j; }
  return out.reverse();
}

/**
 * The share of on-screen words that were heard while they are on screen (±0.5 s), over the sung lines shown. Pure.
 * @returns {{ score, ok, words, heardWords, threshold }} — score null when nothing was heard to check against
 */
export function syncCheck(lines, heard, threshold = SYNC_MIN) {
  if (!heard?.length) return { score: null, ok: null, words: 0, threshold, detail: 'no transcript: the words on screen could not be checked against what was sung' };
  let words = 0, found = 0;
  for (const l of lines.filter(x => x.sung !== false)) {
    const lw = wordsOf(l.text), near = heard.filter(h => h.until >= l.at - 0.5 && h.at <= l.until + 0.5).map(h => h.w);
    words += lw.length; found += lcs(lw, near).n;
  }
  const score = words ? +(found / words).toFixed(3) : 0;
  return { score, ok: score >= threshold, words, heardWords: found, threshold, detail: `${found} of ${words} words on screen were heard at that time (${Math.round(score * 100)} %, at least ${Math.round(threshold * 100)} % needed)` };
}

/** A lyric line is on screen from DISPLAY_LEAD s before its first word until DISPLAY_TAIL s after its last (buildAss). */
export const DISPLAY_LEAD = 0.15, DISPLAY_TAIL = 0.25;

/**
 * Word onset against caption time (R8 audit 2026-12-08, Vanta gap 3: the release's lyric video was never checked): for
 * every word heard sung that belongs to the lyrics, is a line holding that word on screen at the moment it is sung
 * (the line's display span, DISPLAY_LEAD/TAIL included)? `score` = share of those onsets covered (≥ `threshold`
 * passes); `medianOffsetS` = median |karaoke time − onset| of the covered words. Null score without a transcript. Pure.
 * The other direction of syncCheck (which asks whether the words SHOWN were heard): a line shown at the wrong time
 * fails both, a line left off the screen fails only this one.
 */
export function onsetSync(lines, heard, threshold = SYNC_MIN) {
  if (!heard?.length) return { score: null, ok: null, onsets: 0, covered: 0, threshold, medianOffsetS: null, detail: 'no transcript: word onsets could not be compared with the caption times' };
  const shown = (lines || []).filter(l => l.sung !== false).map(l => ({ at: l.at - DISPLAY_LEAD, until: l.until + DISPLAY_TAIL, words: (l.words?.length ? l.words : wordsOf(l.text).map(w => ({ word: w, at: l.at }))).map(w => ({ k: wordsOf(w.word)[0] || '', at: w.at })).filter(w => w.k) }));
  const vocab = new Set(shown.flatMap(l => l.words.map(w => w.k)));
  const lyricWord = w => vocab.has(w) || [...vocab].some(v => sameWord(v, w));
  let onsets = 0, covered = 0; const offs = [];
  for (const h of heard) {
    if (!lyricWord(h.w)) continue;                                   // ad-libs ("ooh") are not lyrics
    onsets++;
    let best = null;
    for (const l of shown) {
      if (h.at < l.at || h.at > l.until) continue;
      for (const w of l.words) if (sameWord(w.k, h.w)) { const d = Math.abs(w.at - h.at); if (best == null || d < best) best = d; }
    }
    if (best != null) { covered++; offs.push(best); }
  }
  offs.sort((a, b) => a - b);
  const score = onsets ? +(covered / onsets).toFixed(3) : 0, med = offs.length ? +offs[Math.floor(offs.length / 2)].toFixed(2) : null;
  return { score, ok: score >= threshold, onsets, covered, threshold, medianOffsetS: med,
    detail: `${covered} of ${onsets} sung lyric words had their line on screen when sung (${Math.round(score * 100)} %, at least ${Math.round(threshold * 100)} % needed${med != null ? `; median caption offset ${med} s` : ''})` };
}

/**
 * Line times. With Whisper's `segments`, lines are timed to the words heard (see above); `unsung`: 'hide' (default)
 * leaves a line nobody sang off the screen, 'grey' shows it greyed in a gap of its written place when there is room.
 * Without segments the lines are spread by words over the part of the song with sound (an estimate, said so).
 * @returns {{ lines: [{ text, section, at, until, sung, words: [{ word, at, until }] }], timing: 'heard' | 'even', anchored, unsung: [{ text, section }], sync }}
 */
export function lineTimings(lyrics, { start, end, segments = null, introShare = 0.08, maxIntro = 8, unsung = 'hide' } = {}) {
  const written = lyricSections(lyrics);
  if (!written.length) return { lines: [], timing: 'none', anchored: 0, unsung: [], sync: syncCheck([], []) };
  const weight = l => Math.max(2, wordsOf(l.text).length) + 1;
  const spread = (ls, a, z) => { const tot = ls.reduce((s, l) => s + weight(l), 0); let acc = 0; for (const l of ls) { l.at = a + (z - a) * acc / tot; acc += weight(l); l.until = a + (z - a) * acc / tot; } };
  const finish = l => {
    l.until = Math.max(l.at + 0.6, l.until);
    if (!l.words) { const g = captionTimeline(l.text, l.at, l.until, { perGroup: 999, maxChars: 9999 })[0]; l.words = g ? g.words.map((w, i) => ({ word: w, at: g.times[i], until: g.times[i + 1] ?? l.until })) : []; }
    return l;
  };
  const heard = heardWords(segments);
  if (!heard.length) {
    const lines = written.map(l => ({ ...l, sung: null }));
    const t0 = start + Math.min(maxIntro, (end - start) * introShare), t1 = Math.max(t0 + lines.length, end - 0.5);
    spread(lines, t0, t1); lines.forEach(finish);
    return { lines, timing: 'even', anchored: 0, unsung: [], sync: syncCheck(lines, []), onset: onsetSync(lines, []) };
  }
  const lw = written.map(l => wordsOf(l.text));
  const matched = alignLines(lw, heard);
  const placed = matched.map(m => {
    const win = heard.slice(m.from, m.to), l = { ...written[m.line], line: m.line, sung: true, f1: +m.f1.toFixed(2), at: win[0].at, until: win[win.length - 1].until };
    // karaoke: the text's own words, each timed by the heard word it matched (the others between their neighbours)
    const shown = String(l.text).split(/\s+/).filter(Boolean), keys = shown.map(w => wordsOf(w)[0] || '');
    const pos = new Map(lcs(keys.filter(Boolean), win.map(h => h.w)).pairs.map(([a, b]) => [a, b]));
    let ki = -1; const idx = keys.map(k => (k ? ++ki : null));
    const g = captionTimeline(l.text, l.at, l.until, { perGroup: 999, maxChars: 9999 })[0];
    l.words = shown.map((w, i) => { const h = idx[i] != null && pos.has(idx[i]) ? win[pos.get(idx[i])] : null; return { word: w, at: h ? h.at : g.times[i], until: h ? h.until : (g.times[i + 1] ?? l.until) }; });
    for (let i = 1; i < l.words.length; i++) if (l.words[i].at < l.words[i - 1].at) l.words[i].at = l.words[i - 1].at;
    return l;
  });
  // heard lines the written order could not take (sung in another order): runs of left-over heard words matched to any lyric line
  const used = new Uint8Array(heard.length); for (const m of matched) for (let j = m.from; j < m.to; j++) used[j] = 1;
  for (let j = 0; j < heard.length;) {
    if (used[j]) { j++; continue; }
    let z = j; while (z < heard.length && !used[z]) z++;
    let a = j;
    while (z - a >= 3) {
      let best = null;
      for (let li = 0; li < lw.length; li++) { const n = lw[li].length; for (let s = a; s < z; s++) for (let k = Math.max(1, n - 3); k <= n + 3 && s + k <= z; k++) { const m = lineMatch(lw[li], heard.slice(s, s + k).map(h => h.w)); if (m.f1 >= 0.6 && (!best || m.f1 * n > best.score)) best = { li, s, k, f1: m.f1, score: m.f1 * n }; } }
      if (!best) break;
      const win = heard.slice(best.s, best.s + best.k);
      placed.push({ ...written[best.li], line: best.li, sung: true, reordered: true, f1: +best.f1.toFixed(2), at: win[0].at, until: win[win.length - 1].until });
      a = best.s + best.k;
    }
    j = z;
  }
  placed.sort((x, y) => x.at - y.at);
  // two lines heard in one stretch never overlap on screen
  for (let i = 1; i < placed.length; i++) if (placed[i].at < placed[i - 1].until) placed[i - 1].until = Math.max(placed[i - 1].at + 0.3, placed[i].at);
  const sungIdx = new Set(placed.map(l => l.line));
  const missing = written.map((l, i) => ({ ...l, line: i })).filter(l => !sungIdx.has(l.line));
  const lines = placed.map(finish);
  if (unsung === 'grey') {
    // an unsung line is shown grey in the gap where its written neighbours were heard, when the gap has room for it
    for (const u of missing) {
      const before = lines.filter(l => l.sung && l.line < u.line).pop(), after = lines.find(l => l.sung && l.line > u.line && (!before || l.at >= before.until));
      const a = before ? before.until + 0.2 : start, z = after ? after.at - 0.2 : end;
      if (z - a >= 1.2 && !lines.some(l => l.at < z && l.until > a)) lines.push(finish({ ...u, sung: false, at: a, until: Math.min(z, a + Math.max(1.5, wordsOf(u.text).length * 0.45)) }));
    }
    lines.sort((x, y) => x.at - y.at);
  }
  for (const l of lines) delete l.line;
  return { lines, timing: 'heard', anchored: placed.length, unsung: missing.map(u => ({ text: u.text, section: u.section })), sync: syncCheck(lines, heard), onset: onsetSync(lines, heard), heardWords: heard.length };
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
Style: Unsung,Arial,${Math.round(size * 0.8)},&H00909090,&H00909090,&H00201010,&H64000000,0,-1,0,0,100,100,1,0,1,${Math.max(2, Math.round(size / 18))},1,${align},${mL},${mR},${mV},1
Style: Title,Arial,${Math.round(size * 1.2)},&H00FFFFFF,&H00FFFFFF,&H00201010,&H64000000,-1,0,0,0,100,100,2,0,1,${Math.max(3, Math.round(size / 12))},2,5,${mL},${mR},${mV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const ev = [];
  const first = timed.lines[0]?.at ?? 0;
  if (title && first >= 2) ev.push(`Dialogue: 0,${assTime(0.3)},${assTime(first - 0.4)},Title,,0,0,0,,{\\fad(300,300)}${assText(title)}`);
  for (const l of timed.lines) {
    if (l.sung === false) { ev.push(`Dialogue: 0,${assTime(l.at)},${assTime(l.until)},Unsung,,0,0,0,,{\\fad(150,200)}${assText(l.text)}`); continue; }
    const karaoke = l.words.map(x => `{\\kf${Math.max(1, Math.round((x.until - x.at) * 100))}}${assText(x.word)}`).join(' ');
    ev.push(`Dialogue: 0,${assTime(l.at - DISPLAY_LEAD)},${assTime(l.until + DISPLAY_TAIL)},Lyric,,0,0,0,,{\\fad(150,200)}${karaoke}`);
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
export async function renderLyricVideo({ audio, lyrics, outDir, base = 'lyric', segments = null, seconds = null, title = '', sizes = ['16:9', '9:16'], fps = 30, unsung = 'hide' }) {
  const lines = lyricSections(lyrics);
  if (!lines.length) throw new Error('a lyric video needs lyrics (an instrumental has none)');
  const media = await probeMedia(audio);
  if (!media.audio || !(media.seconds > 0)) throw new Error('the song has no sound to put the lyrics to');
  const rate = 16000, span = soundSpan(await decodeMono(audio, rate), rate);
  const timed = lineTimings(lyrics, { start: span.start, end: span.end, segments, unsung });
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
  const sync = timed.sync;
  const note = timed.timing === 'heard'
    ? `${timed.anchored} of ${lines.length} written lines placed on the words Whisper heard; ${timed.unsung.length} never heard sung ${unsung === 'grey' ? 'shown grey where there was room' : 'left off the screen'}. ${sync.ok ? 'Checked' : 'NOT in sync'}: ${sync.detail}. Word onsets: ${timed.onset?.detail}.`
    : 'lines spread evenly over the part of the song with sound: no transcript, so the words on screen were not checked against what was sung';
  return { files, seconds: D, songSeconds: +media.seconds.toFixed(3), timing: timed.timing, anchored: timed.anchored, written: lines.length, sound: span,
    unsung: timed.unsung, sync, onset: timed.onset, ok: sync.ok !== false && timed.onset?.ok !== false,
    lines: timed.lines.map(l => ({ text: l.text, section: l.section, at: +l.at.toFixed(2), until: +l.until.toFixed(2), sung: l.sung, ...(l.reordered ? { reordered: true } : {}) })),
    note };
}
