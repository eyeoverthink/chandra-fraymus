/**
 * Identity checks by face: is the person in a picture (or in frames of a clip) the cast member the references show?
 *
 * Models: OpenCV Zoo's YuNet (find the face, MIT) and SFace (128-number face fingerprint, Apache-2.0), run by
 * scripts/face_id.py through OpenCV — nothing leaves the machine. Folder: FACE_MODELS_DIR (README there).
 *
 * Calibrated 2026-12-05 on Mara (F:/Claude-Work/face-id): six close-ups painted with her LoRA scored 0.42–0.47 mean
 * similarity to the others; six clearly different women of her age 0.25–0.38. So MATCH 0.42, DIFFERENT 0.36, and the
 * band between is "uncertain" (no action). Provisional: 12 + 6 pictures. What it cannot do: tell her from a near-twin
 * the image model paints from the same description (those scored 0.25–0.50), or judge a face narrower than
 * MIN_FACE_PX — her full-body reference views (35–63 px faces) did not even match each other. References must be
 * close-ups: `buildFaceRefs`.
 *
 * Recalibrated 2026-12-07 on the Cast's own pictures (F:/Claude-Work/chandra-longer-films/face-calibration.json, 18
 * same-person and 36 different-person scores, faces ≥ 100 px): different people topped out at 0.438 and 0.42 let 2 of 36
 * through, so MATCH is 0.44 (2 of 18 real matches fall to "uncertain"). A picture must also beat every other Cast member
 * with references by MARGIN 0.04 (no real match was lost to it), else it is a look-alike. Near-twins painted from the same
 * description without the LoRA still pass 4 of 6 at 0.44: SFace cannot separate them without losing ~half the real
 * matches (0.52, or a 0.12 margin) — that needs a stronger face model.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FACE_MATCH = 0.44, FACE_DIFFERENT = 0.36, FACE_MARGIN = 0.04, MIN_FACE_PX = 100, MIN_REFS = 3;
const MODELS = process.env.FACE_MODELS_DIR || 'F:/Chandra-Studio/models/face/2026-12-05-opencv-zoo';
const PYTHON = process.env.FACE_PYTHON || 'C:/Python314/python.exe';
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '../../../scripts/face_id.py');
const DETECTOR = join(MODELS, 'face_detection_yunet_2023mar.onnx'), RECOGNIZER = join(MODELS, 'face_recognition_sface_2021dec.onnx');

export const faceReady = () => (existsSync(DETECTOR) && existsSync(RECOGNIZER) ? { ready: true } : { ready: false, why: `the face models are not in ${MODELS}` });

// ── pure ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export function cosine(a, b) { let s = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? s / Math.sqrt(x * y) : 0; }
/** Mean similarity of a face to every reference (the scoring that separated best in calibration). */
export const meanSimilarity = (feature, refs) => (refs.length ? refs.reduce((n, r) => n + cosine(feature, r), 0) / refs.length : 0);

/** One face result (from faceFeatures) against reference features → {verdict, score?, width?, why}. */
export function faceVerdict(result, refs, { match = FACE_MATCH, different = FACE_DIFFERENT, minPx = MIN_FACE_PX, others = [], margin = FACE_MARGIN } = {}) {
  if (!result || result.error) return { verdict: 'no_face', why: result?.error || 'not read' };
  if (!result.feature) return { verdict: 'no_face', why: 'no face found' };
  const width = Math.round(result.box[2]);
  if (width < minPx) return { verdict: 'too_small', width, why: `the face is ${width} px wide; under ${minPx} px a face cannot be judged` };
  if (refs.length < MIN_REFS) return { verdict: 'no_references', width, why: `only ${refs.length} reference faces (at least ${MIN_REFS} close-ups are needed)` };
  const score = +meanSimilarity(result.feature, refs).toFixed(3);
  const verdict = score >= match ? 'match' : score <= different ? 'different' : 'uncertain';
  if (verdict === 'match' && others.length) {
    // the best other Cast member (with enough references): a match must beat them clearly, or it is a look-alike
    let best = null;
    for (const o of others) if (o?.refs?.length >= MIN_REFS) { const s = meanSimilarity(result.feature, o.refs); if (!best || s > best.score) best = { name: o.name, score: s }; }
    if (best && score - best.score < margin) {
      const m = +(score - best.score).toFixed(3);
      return { verdict: 'lookalike', score, width, margin: m, like: best.name, why: `too close to ${best.name} (${+best.score.toFixed(3)} against ${score}; a match must beat every other cast member by ${margin})` };
    }
    if (best) return { verdict, score, width, margin: +(score - best.score).toFixed(3), why: 'the face matches the references' };
  }
  return { verdict, score, width, why: verdict === 'match' ? 'the face matches the references' : verdict === 'different' ? 'a different face from the references' : 'too close to call' };
}

/** Of several pictures meant to be one person: keep the largest group whose faces agree (each ≥ match with the others' mean). */
export function consistentSet(results, { match = FACE_MATCH, minPx = MIN_FACE_PX } = {}) {
  let keep = results.filter(r => r.feature && r.box[2] >= minPx);
  for (let round = 0; round < results.length && keep.length > MIN_REFS; round++) {
    const scored = keep.map(r => ({ r, s: meanSimilarity(r.feature, keep.filter(x => x !== r).map(x => x.feature)) })).sort((a, b) => a.s - b.s);
    if (scored[0].s >= match) break;
    keep = keep.filter(r => r !== scored[0].r);
  }
  return keep;
}

/** Many frame verdicts → one line: how many frames match, are different, or could not be judged. */
export function summarise(verdicts) {
  const n = k => verdicts.filter(v => v.verdict === k).length;
  const judged = n('match') + n('different') + n('uncertain');
  const scores = verdicts.filter(v => v.score != null).map(v => v.score);
  // a frame that clearly matches shows the start picture kept the person; frames that do not, beside it, were mostly
  // turned or blurred faces the model reads badly (Last Tram shot 3: a fast turn scored 0.21 one frame after a 0.44
  // match, same woman by eye — and neither sharpness nor head turn told them apart). So: no match at all = different
  // (re-filmed), some of each = mixed (reported).
  // a look-alike frame (as close to another cast member as to this one) never counts as a match
  const off = n('different') + n('lookalike');
  const verdict = !(judged + n('lookalike')) ? 'not_judged' : n('match') && off ? 'mixed' : n('different') ? 'different' : n('lookalike') ? 'lookalike' : n('match') ? 'match' : 'uncertain';
  return { verdict, frames: verdicts.length, match: n('match'), different: n('different'), lookalike: n('lookalike'), uncertain: n('uncertain'), tooSmall: n('too_small'), noFace: n('no_face'),
    min: scores.length ? Math.min(...scores) : null, max: scores.length ? Math.max(...scores) : null };
}

// ── runs the model ────────────────────────────────────────────────────────────────────────────────────────────────
/** Face fingerprints for picture files: [{path, faces, box, score, share, feature}]. Throws when the models are missing. */
export function faceFeatures(paths) {
  const ok = faceReady(); if (!ok.ready) return Promise.reject(Object.assign(new Error(ok.why), { status: 503 }));
  return new Promise((resolve, reject) => {
    const p = spawn(PYTHON, ['-P', SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const out = [], err = [];
    const t = setTimeout(() => p.kill(), 300_000);
    p.stdout.on('data', d => out.push(d)); p.stderr.on('data', d => err.push(d));
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => {
      clearTimeout(t);
      if (code !== 0) return reject(new Error(`face check failed: ${Buffer.concat(err).toString().trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`));
      try { resolve(JSON.parse(Buffer.concat(out).toString()).results); } catch (e) { reject(new Error(`face check gave no result: ${e.message}`)); }
    });
    p.stdin.end(JSON.stringify({ detector: DETECTOR, recognizer: RECOGNIZER, images: paths }));
  });
}

/** Evenly spaced frames of a clip as PNGs in `dir` (never the very first or last frame). */
export async function sampleFrames(clipPath, seconds, dir, count = 6) {
  mkdirSync(dir, { recursive: true });
  const out = [];
  for (let i = 0; i < count; i++) {
    const t = +((seconds * (i + 0.5)) / count).toFixed(2), f = join(dir, `frame-${i}.png`);
    await new Promise((resolve) => {
      const p = spawn('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', clipPath, '-frames:v', '1', f], { windowsHide: true });
      p.on('close', code => { if (code === 0 && existsSync(f)) out.push({ t, path: f }); resolve(); });
      p.on('error', () => resolve());
    });
  }
  return out;
}

/** The last frame of a clip as a PNG at `out` (the start of a continuing take), or null when it cannot be read. */
export async function lastFrame(clipPath, out) {
  if (!existsSync(clipPath)) return null;
  mkdirSync(dirname(out), { recursive: true });
  return new Promise((resolve) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-y', '-sseof', '-0.1', '-i', clipPath, '-update', '1', '-frames:v', '1', out], { windowsHide: true });
    p.on('close', code => resolve(code === 0 && existsSync(out) ? out : null));
    p.on('error', () => resolve(null));
  });
}

/** A cast entry's reference features, or [] when it has none. */
export const refsOf = cast => (Array.isArray(cast?.faces?.features) ? cast.faces.features : []);
