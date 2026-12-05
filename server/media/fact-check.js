/**
 * Fact check and sources reel for films written from a source (outline §13: grounding a viewer can see).
 *
 * After a film passes its own checks, every narration line is compared with the facts the writer was given:
 * a line is `supported` when one sentence of the source holds at least MATCH_MIN of its content words AND every
 * number the line says is in that sentence; `unsupported` otherwise; lines too short to judge are `skipped`.
 * This measures "did the narration stay within its source", not "is it true" — a supported line can still
 * misread its sentence, and an unsupported one may be common knowledge. The record says both.
 *
 * The best-supported lines (≤ MAX_SHOTS, distinct sentences) then get citation shots — the source page with the
 * sentence highlighted, filmed with a push-in — joined into one sources reel kept beside the film. Never throws.
 */
import { join } from 'node:path';
import { writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { contentWords, sentences, citationAllowed, citationShot, MATCH_MIN } from './citation-shot.js';
import { noteMedia } from './media-meta.js';

const execFileAsync = promisify(execFile);
export const MAX_SHOTS = 3;
const numbersIn = s => (String(s).match(/\d[\d,.]*/g) || []).map(n => n.replace(/[,.]$/, '').replace(/,/g, ''));

// "australian" and "australia", "destroying" and "destroyed" are one word here: compare the first 6 letters
const stem = w => w.replace(/'s$/, '').replace(/(?<=..[^s])s$/, '').slice(0, 6);
const stems = s => [...new Set(contentWords(s).map(stem))];

/**
 * Topic words: stems in at least TOPIC_SHARE of the source's sentences ("emus", "war" in an article on the Emu War).
 * Sharing them with a sentence is no evidence — every sentence has them — so they do not count toward support.
 */
export const TOPIC_SHARE = 0.4;
/** A line must share at least this many words beyond the topic with its sentence: one shared word is coincidence. */
export const MIN_HITS = 2;
export function topicStems(sentenceList) {
  if (sentenceList.length < 3) return new Set();
  const n = new Map();
  for (const s of sentenceList) for (const w of stems(s)) n.set(w, (n.get(w) || 0) + 1);
  return new Set([...n].filter(([, c]) => c >= 2 && c / sentenceList.length >= TOPIC_SHARE).map(([w]) => w));
}

function bestSupport(sentenceList, topic, line) {
  const q = stems(line).filter(w => !topic.has(w));
  if (q.length < 2) return { tooThin: true };
  let best = null;
  for (const s of sentenceList) {
    const have = new Set(stems(s));
    const hits = q.filter(w => have.has(w)).length, score = hits / q.length;
    if (!best || score > best.score) best = { sentence: s, score: +score.toFixed(3), hits };
  }
  return best;
}

/** Pure: judge each line against the source text. */
export function checkLines(lines, factsText, { min = MATCH_MIN } = {}) {
  const list = sentences(String(factsText || '').replace(/\n+/g, ' '));
  const topic = topicStems(list);
  const out = lines.map((line, i) => {
    if (contentWords(line).length < 3) return { n: i + 1, line, verdict: 'skipped', why: 'too few content words to judge' };
    const best = bestSupport(list, topic, line);
    if (best?.tooThin) return { n: i + 1, line, verdict: 'skipped', why: 'says little beyond the topic itself' };
    if (!best) return { n: i + 1, line, verdict: 'unsupported', score: 0, why: 'no sentence of the source shares its words' };
    const have = new Set(numbersIn(best.sentence));
    const missing = numbersIn(line).filter(x => !have.has(x));
    if (best.score >= min && best.hits >= MIN_HITS && !missing.length) return { n: i + 1, line, verdict: 'supported', score: best.score, sentence: best.sentence };
    return { n: i + 1, line, verdict: 'unsupported', score: best.score, sentence: best.sentence,
      why: missing.length ? `says ${missing.join(', ')}, which the closest sentence does not` : `the closest sentence shares ${best.hits} of its ${Math.round(best.hits / (best.score || 1)) || 'few'} words beyond the topic` };
  });
  const judged = out.filter(l => l.verdict !== 'skipped');
  const supported = judged.filter(l => l.verdict === 'supported').length;
  return { lines: out, topic: [...topic], judged: judged.length, supported, unsupported: judged.length - supported,
    share: judged.length ? +(supported / judged.length).toFixed(2) : null,
    meaning: 'supported = one sentence of the source holds most of the line\'s words and all its numbers; it is not proof the line is true' };
}

/** Pure: which supported lines get citation shots — highest score first, one per source sentence. */
export function pickCitations(check, max = MAX_SHOTS) {
  const seen = new Set();
  return check.lines.filter(l => l.verdict === 'supported').sort((a, b) => b.score - a.score)
    .filter(l => (seen.has(l.sentence) ? false : (seen.add(l.sentence), true))).slice(0, max).sort((a, b) => a.n - b.n);
}

/**
 * Citation shots for the picked lines, joined into one reel. `shoot` is citationShot (replaceable in tests).
 * Returns {file?, shots:[…], note}.
 */
export async function sourcesReel({ check, url, format = '16:9', dir, title = 'film', shoot = citationShot, seconds = 4 }) {
  const allowed = citationAllowed(url || '');
  if (!allowed.ok) return { shots: [], note: `no sources reel: ${allowed.why}` };
  const picks = pickCitations(check);
  if (!picks.length) return { shots: [], note: 'no sources reel: no line was supported by its source' };
  const shots = [];
  for (const p of picks) {
    try {
      // the shot looks for the SOURCE sentence the check found, not the narration: the page holds many sentences that
      // share the narration's words (the first tides reel highlighted Newton's Principia for a line about the opening)
      const r = await shoot({ url, quote: p.sentence, seconds, format });
      shots.push({ n: p.n, line: p.line, sentence: r.sentence, score: r.score, png: r.png, clip: r.clip });
    } catch (e) { shots.push({ n: p.n, line: p.line, error: e.message }); }
  }
  const clips = shots.filter(s => s.clip);
  if (!clips.length) return { shots, note: 'no sources reel: no citation shot could be made' };
  try {
    const videoDir = join(DATA_DIR, 'video');
    const list = join(dir, 'sources-list.txt');
    writeFileSync(list, clips.map(s => `file '${join(videoDir, s.clip).replace(/\\/g, '/')}'`).join('\n'), 'utf8');
    const out = join(dir, 'sources.mp4');
    await execFileAsync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out], { timeout: 120_000, windowsHide: true });
    mkdirSync(videoDir, { recursive: true });
    const name = `${Date.now()}-${randomUUID().slice(0, 8)}.mp4`;
    copyFileSync(out, join(videoDir, name));
    noteMedia(name, 'sources', [`Sources for "${title}"`, { url, lines: clips.map(s => s.n), shots: clips.length }], { source: 'creation' });
    return { file: name, shots, note: `${clips.length} citation shot${clips.length > 1 ? 's' : ''} from ${allowed.source}` };
  } catch (e) {
    console.error('[fact-check] reel:', e.message);
    return { shots, note: `the citation shots were made but could not be joined: ${e.message}` };
  }
}

/**
 * Pure: the passages of a whole article most worth giving a writer, in article order, within `budget` characters
 * (the opening is given separately). A sentence scores by the request's words it holds (×3) plus how central its words
 * are to the article (mean share of sentences each of its words appears in) — a request rarely uses the words of its
 * answer ("why the ocean has tides" names no Moon), but an article keeps returning to them. Each chosen sentence brings
 * its neighbour after it, so passages read as prose. Sentences already in the opening are skipped.
 */
export function relevantPassages(article, request, { opening = '', budget = 4000 } = {}) {
  const list = sentences(String(article || '').replace(/\n+/g, ' '));
  if (!list.length) return '';
  const seen = new Set(sentences(opening).map(s => s.trim()));
  const df = new Map();
  for (const s of list) for (const w of stems(s)) df.set(w, (df.get(w) || 0) + 1);
  const want = new Set(stems(request));
  const scored = list.map((s, i) => {
    const ws = stems(s);
    if (seen.has(s.trim()) || ws.length < 4 || s.length > 600) return { i, score: -1 };
    const central = ws.reduce((n, w) => n + (df.get(w) || 0) / list.length, 0) / ws.length;
    const asked = ws.filter(w => want.has(w)).length;
    return { i, score: asked * 3 + central * 10 };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  const pick = new Set(); let used = 0;
  for (const { i } of scored) {
    for (const j of [i, i + 1]) {
      if (j >= list.length || pick.has(j) || seen.has(list[j].trim())) continue;
      if (used + list[j].length + 1 > budget) continue;
      pick.add(j); used += list[j].length + 1;
    }
    if (used > budget * 0.95) break;
  }
  // in article order; a gap between chosen sentences is marked so the writer does not read them as one paragraph
  let out = '', last = -2;
  for (const j of [...pick].sort((a, b) => a - b)) { out += (out ? (j === last + 1 ? ' ' : '\n…\n') : '') + list[j]; last = j; }
  return out;
}
