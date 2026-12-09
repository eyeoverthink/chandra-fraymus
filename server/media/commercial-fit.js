/**
 * Commercial fit — the script is fitted to the voice that will actually say it, before a frame is drawn.
 *
 * Order: voice every line, measure each line as voiced (silence trimmed, exactly as the renderer lays it out), then
 * fit: a spot fits when the lead-in, the lines, a natural gap between lines and an end-card hold of `minHold` (with a
 * `margin`) are all inside the length. A spot a little long is spoken a little faster (ffmpeg atempo, never past
 * `maxTempo` = 1.08, which still sounds natural); a spot longer than that has its longest line shortened — by the
 * model pool when one answers (`rewrite`), else by rules (fillers and -ly adverbs first, then a trailing clause, then
 * a trailing phrase) — and re-voiced, until it fits. Then the 15 s cut-down is planned from the same timeline the
 * renderer will use; when it cannot keep whole lines and the end card, the opening or closing line is shortened too.
 *
 * Why (R4 audit 2026-12-07, client 4 D2/D4): rule 12 accepted 58–85 words for 30 s at FLAT_PACE, but the SAPI voice
 * speaks slower: an 85-word script voiced to 31.0 s (the job threw), a 77-word one rendered with 0.03–0.12 s between
 * lines and a 0.3 s end card, so the 15 s cut failed and all three renders were thrown away. 1 of 3 attempts finished.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RATE, readWav, trimSilence, conformSoundtrack } from './flat/audio.js';
import { FLAT_PACE } from './flat/plan.js';
import { buildTimeline } from './flat/render.js';
import { planSpotCut, END_CARD_HOLD, CUT_MAX_PAD } from './commercial.js';

export const FIT = Object.freeze({ maxTempo: 1.08, minHold: END_CARD_HOLD, margin: 0.25, lead: 0.25, gap: FLAT_PACE.gap, minWords: 3 });

const ff = args => new Promise((res, rej) => {
  const p = spawn('ffmpeg', ['-hide_banner', '-nostats', '-y', ...args], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-2000); }); p.on('error', rej);
  p.on('close', c => (c === 0 ? res() : rej(new Error(`ffmpeg exited ${c}: ${err.trim().slice(-300)}`))));
});

/** A voiced line's length as the renderer lays it out (silence trimmed off both ends), in seconds. */
export function voicedSeconds(wavPath) {
  const { samples, rate } = readWav(readFileSync(wavPath));
  return trimSilence(samples, rate).length / rate;
}

/**
 * Does a spot of these voiced line lengths fit `seconds` with a natural gap and an end-card hold? Pure.
 * @returns {{ fits, tempo, spoken, budget, over }} — `tempo` > 1 when speaking up to `maxTempo` makes it fit;
 *          `over` is how many seconds of voice must go when even `maxTempo` does not.
 */
export function fitPlan(durations, seconds, { maxTempo = FIT.maxTempo, minHold = FIT.minHold, margin = FIT.margin, lead = FIT.lead, gap = FIT.gap } = {}) {
  const voice = durations.reduce((s, d) => s + d, 0), fixed = lead + gap * Math.max(0, durations.length - 1);
  const budget = seconds - minHold - margin, room = budget - fixed;
  const spoken = +(fixed + voice).toFixed(3);
  if (voice <= room) return { fits: true, tempo: 1, spoken, budget: +budget.toFixed(3), over: 0 };
  const tempo = room > 0 ? voice / room : Infinity;
  if (tempo <= maxTempo) return { fits: true, tempo: Math.ceil(tempo * 1000) / 1000, spoken, budget: +budget.toFixed(3), over: 0 };
  return { fits: false, tempo: maxTempo, spoken, budget: +budget.toFixed(3), over: +(voice / maxTempo - room).toFixed(3) };
}

const FILLER = new Set(['really', 'very', 'just', 'actually', 'simply', 'truly', 'quite', 'totally', 'absolutely', 'literally', 'basically', 'completely', 'incredibly', 'extremely', 'super', 'even', 'so', 'certainly', 'definitely', 'genuinely', 'seriously', 'pretty']);
const NOT_ADVERBS = new Set(['only', 'early', 'family', 'daily', 'weekly', 'monthly', 'yearly', 'hourly', 'reply', 'supply', 'apply', 'fly', 'rely', 'italy', 'july', 'holy', 'ugly', 'friendly', 'lovely', 'likely', 'belly', 'jelly', 'bully', 'rally', 'ally', 'butterfly', 'assembly', 'lily', 'curly', 'silly', 'costly', 'lonely', 'elderly', 'chilly', 'jolly', 'oily', 'hilly', 'sly', 'comply', 'multiply', 'anomaly', 'firefly', 'dragonfly']);
const PREPS = new Set(['at', 'in', 'on', 'for', 'with', 'by', 'from', 'to', 'through', 'across', 'around', 'into', 'past', 'over', 'under', 'before', 'after', 'until', 'during', 'without', 'along', 'near', 'of']);
const bare = w => w.toLowerCase().replace(/[^a-z0-9'-]/g, '');
/** A word the shortening must keep: a name (capitalised, not first), a number, the brand. */
const kept = (w, i, protect) => (i > 0 && /^[A-Z]/.test(w)) || /\d/.test(w) || protect.has(bare(w));

function tidy(words, endMark) {
  let s = words.join(' ').replace(/\s+([,.;:!?])/g, '$1').replace(/([,;:])(?=[,;:.!?])/g, '').replace(/[,;:\s]+$/, '').trim();
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return /[.!]$/.test(s) ? s : `${s}${endMark}`;
}

/**
 * One step shorter, by rules (no model): fillers and -ly adverbs; else the clause after the last comma or dash;
 * else a trailing prepositional phrase. Names, numbers and `protect` words (the brand) are never dropped, and at
 * least `minWords` words are left. Returns the shorter line, or null when no rule shortens it. Pure.
 */
export function shortenLine(text, { protect = [], minWords = FIT.minWords } = {}) {
  const line = String(text || '').trim(), endMark = /!\s*$/.test(line) ? '!' : '.';
  const words = line.replace(/[.!?]+\s*$/, '').split(/\s+/).filter(Boolean);
  const keep = new Set(protect.flatMap(p => String(p).toLowerCase().split(/\s+/)).map(bare));
  const n = words.length;
  // 1. fillers and -ly adverbs
  const lean = words.filter((w, i) => { const b = bare(w); if (kept(w, i, keep)) return true; if (FILLER.has(b)) return false; return !(b.length > 4 && b.endsWith('ly') && !NOT_ADVERBS.has(b)); });
  if (lean.length < n && lean.length >= minWords) {
    // a dropped word that carried a comma gives it to the word before (", really," → ",")
    return tidy(lean, endMark);
  }
  // 2. the clause after the last comma, semicolon or dash
  const joined = words.join(' '), cut = Math.max(joined.lastIndexOf(','), joined.lastIndexOf(';'), joined.lastIndexOf(' - '), joined.lastIndexOf(' – '), joined.lastIndexOf(' — '));
  if (cut > 0) {
    const head = joined.slice(0, cut).split(/\s+/).filter(Boolean), tail = joined.slice(cut + 1).split(/\s+/).filter(Boolean);
    if (head.length >= minWords && !tail.some((w, i) => kept(w, i + 1, keep))) return tidy(head, endMark);
  }
  // 3. a trailing prepositional phrase ("… at twenty miles an hour"), the shortest one first
  for (let i = n - 2; i >= minWords; i--) {
    if (!PREPS.has(bare(words[i]))) continue;
    const tail = words.slice(i);
    if (!tail.some((w, k) => kept(w, i + k, keep))) return tidy(words.slice(0, i), endMark);
  }
  return null;
}

const wordCount = s => String(s || '').trim().split(/\s+/).filter(Boolean).length;

/** Speak a WAV `tempo` times faster without changing its pitch (ffmpeg atempo), 24 kHz mono 16-bit out. */
export async function speedUp(inWav, outWav, tempo) {
  await ff(['-i', inWav, '-af', `atempo=${tempo.toFixed(4)}`, '-ac', '1', '-ar', String(RATE), '-c:a', 'pcm_s16le', outWav]);
  return outWav;
}

/**
 * Where a spot of these voiced lines cuts to `cutSeconds`, from the same timeline the renderer will lay out. Never
 * throws: { ok, plan } or { ok: false, reason }.
 */
export function planCutFromWavs(lineWavs, shots, seconds, cutSeconds) {
  try {
    const lines = lineWavs.map(p => { const { samples, rate } = readWav(readFileSync(p)); return { samples: trimSilence(samples, rate) }; });
    const track = conformSoundtrack(lines, [], seconds, { gap: FLAT_PACE.gap, tail: END_CARD_HOLD });
    const tl = buildTimeline(shots, track);
    const plan = planSpotCut({ cuts: tl.spans.map(s => s.from), lines: tl.spans.map(s => [s.lineStart, s.lineEnd]), full: seconds, target: cutSeconds, maxPad: CUT_MAX_PAD });
    const lastEnd = track.ends[track.ends.length - 1];
    return { ok: true, plan, endHold: +(seconds - lastEnd).toFixed(3), gap: track.conform?.gap ?? FLAT_PACE.gap };
  } catch (e) { return { ok: false, reason: e.message }; }
}

/**
 * Every line the fit or the writer changed against what the client supplied, one entry each: { shot, from, to, by } (a
 * dropped shot has `to: null`). Compared word for word (whitespace aside), so a rewrite cannot pass as the client's line. Pure.
 */
export function lineChanges(supplied, finalShots) {
  const norm = t => String(t ?? '').replace(/\s+/g, ' ').trim();
  const out = [], left = (finalShots || []).map(s => norm(s.say)), gone = [];
  for (const [i, s] of (supplied || []).entries()) {
    const from = norm(s.say), at = left.indexOf(from);
    if (at >= 0) left[at] = null; else gone.push({ shot: i + 1, from });
  }
  // what is left on both sides pairs up in order: a reworded line; a supplied line with no partner was dropped
  const rest = left.filter(t => t != null);
  for (const [k, g] of gone.entries()) out.push({ ...g, to: k < rest.length ? rest[k] : null, by: 'rewrite' });
  return out;
}

/**
 * The review step for client-supplied lines (R10): what changed against the supplied script, and whether the job must stop
 * for a person (any change, unless the request set `allowLineChanges`). `message` lists each change. Pure.
 */
export function lineReview(supplied, finalShots, { allow = false } = {}) {
  const changes = lineChanges(supplied, finalShots), needsReview = changes.length > 0 && !allow;
  const message = changes.map(c => c.to == null ? `shot ${c.shot} dropped: "${c.from}"` : `shot ${c.shot}: "${c.from}" -> "${c.to}"`).join('; ');
  return { changes, needsReview, message };
}

/**
 * Voice the lines, then fit the spot to the voice (see the header).
 * @param voiceLine  async (text, index, attempt) → path of a 24 kHz mono 16-bit WAV of that text
 * @param rewrite    optional async ({ text, index, overBy, shots }) → a shorter line or null (the model pool)
 * @param protect    words the shortening must keep (the brand name)
 * @param lockLines  (R10) the lines were supplied by the client: none is rewritten, shortened or dropped. A script that does
 *                   not fit at the top tempo returns { ok: false, locked: true } and the job stops for a person
 * @returns {{ ok, shots, lineWavs, fit: { tempo, rounds, voicedSeconds, natural, endHold, cut, reason? } }}
 */
export async function fitVoicedLines({ shots, voiceLine, seconds, cutSeconds = null, workDir, rewrite = null, protect = [], maxRounds = 14, onStep = null, lockLines = false, ...limits }) {
  const o = { ...FIT, ...limits };
  shots = shots.map(s => ({ ...s }));
  const wavs = [];
  for (const [i, s] of shots.entries()) wavs.push(await voiceLine(s.say, i, 0));
  let durs = wavs.map(voicedSeconds);
  const first = { words: shots.reduce((n, s) => n + wordCount(s.say), 0), voiced: +durs.reduce((a, b) => a + b, 0).toFixed(3), plan: fitPlan(durs, seconds, o) };
  const rounds = [];
  let poolDown = false;
  // one line shorter: the pool first (while it answers), then the rules; null when nothing shortens it
  const shorter = async (i, overBy) => {
    if (lockLines) return null;
    const text = shots[i].say;
    if (rewrite && !poolDown) {
      try {
        const r = String(await rewrite({ text, index: i, overBy, shots }) || '').replace(/\s+/g, ' ').trim();
        const brandKept = protect.every(p => !text.toLowerCase().includes(String(p).toLowerCase()) || r.toLowerCase().includes(String(p).toLowerCase()));
        if (r && wordCount(r) >= o.minWords && wordCount(r) < wordCount(text) && brandKept && !/\?$/.test(r)) return { text: r, by: 'pool' };
      } catch (e) { poolDown = true; rounds.push({ note: `the pool did not answer (${String(e.message).slice(0, 80)}): rules from here on` }); }
    }
    const r = shortenLine(text, { protect, minWords: o.minWords });
    return r && r !== text ? { text: r, by: 'rules' } : null;
  };
  const revoice = async (i, text, by, why) => {
    const was = shots[i].say, wasSec = durs[i];
    shots[i].say = text; wavs[i] = await voiceLine(text, i, rounds.length + 1); durs[i] = voicedSeconds(wavs[i]);
    rounds.push({ shot: i + 1, by, why, from: was, to: text, seconds: [+wasSec.toFixed(2), +durs[i].toFixed(2)] });
    onStep?.(rounds.at(-1));
  };
  let plan = fitPlan(durs, seconds, o);
  for (let r = 0; r < maxRounds && !plan.fits; r++) {
    // the longest lines first; the end card's line is the last one tried (it carries the brand and the call to action)
    const order = durs.map((d, i) => i).sort((a, b) => (a === shots.length - 1) - (b === shots.length - 1) || durs[b] - durs[a]);
    let done = false;
    for (const i of order) { const s = await shorter(i, plan.over); if (s) { await revoice(i, s.text, s.by, `${plan.over} s over at ${o.maxTempo}×`); done = true; break; } }
    if (!done) {
      // nothing left to shorten: a middle shot goes (never the hook or the end card)
      if (lockLines || shots.length <= 3) break;
      const mid = durs.map((d, i) => i).filter(i => i > 0 && i < shots.length - 1).sort((a, b) => durs[b] - durs[a])[0];
      rounds.push({ shot: mid + 1, by: 'rules', why: `${plan.over} s over and no line could be shortened`, dropped: shots[mid].say });
      shots.splice(mid, 1); wavs.splice(mid, 1); durs.splice(mid, 1);
    }
    plan = fitPlan(durs, seconds, o);
  }
  if (!plan.fits) return { ok: false, ...(lockLines ? { locked: true } : {}), shots, lineWavs: wavs, fit: { first, rounds, reason: lockLines ? `the supplied lines are ${plan.over} s too long at ${o.maxTempo}× and were left as written` : `still ${plan.over} s too long after ${rounds.length} rounds` } };
  // speak it a little faster when that is all it needs (one tempo for every line: the voice stays one voice)
  let tempo = plan.tempo, lineWavs = wavs;
  const applyTempo = async () => {
    if (tempo <= 1) { lineWavs = wavs; return; }
    lineWavs = [];
    for (const [i, w] of wavs.entries()) lineWavs.push(await speedUp(w, join(workDir, `line-${String(i + 1).padStart(2, '0')}-x${tempo.toFixed(3)}.wav`), tempo));
  };
  await applyTempo();
  // the cut-down, planned now from the timeline the renderer will use: when it cannot keep whole lines and the end
  // card, the longer of the opening and closing lines is shortened (≤ 3 times)
  let cut = cutSeconds && cutSeconds < seconds ? planCutFromWavs(lineWavs, shots, seconds, cutSeconds) : null;
  for (let k = 0; cut && !cut.ok && k < 3; k++) {
    const ends = [0, shots.length - 1].sort((a, b) => durs[b] - durs[a]);
    let done = false;
    for (const i of ends) { const s = await shorter(i, 1); if (s) { await revoice(i, s.text, s.by, `the ${cutSeconds} s cut did not fit (${cut.reason})`); done = true; break; } }
    if (!done) break;
    plan = fitPlan(durs, seconds, o); tempo = plan.fits ? plan.tempo : tempo;
    await applyTempo();
    cut = planCutFromWavs(lineWavs, shots, seconds, cutSeconds);
  }
  const voiced = durs.reduce((a, b) => a + b, 0) / tempo;
  const endHold = +(seconds - (o.lead + voiced + o.gap * (shots.length - 1))).toFixed(3);
  return { ok: true, shots, lineWavs, fit: { first, tempo, rounds, voicedSeconds: +voiced.toFixed(3), words: shots.reduce((n, s) => n + wordCount(s.say), 0), endHoldAtNaturalGap: endHold,
    cut: cut ? (cut.ok ? { ok: true, join: cut.plan.join, tailFrom: cut.plan.tail.from, onShotCuts: cut.plan.onShotCuts, pad: cut.plan.pad, endHold: cut.endHold } : { ok: false, reason: cut.reason }) : null } };
}
