/**
 * Looks: shared tools and routes for turning pictures and videos into a look, giving a still a camera move, and
 * generating new pictures in a look (style recipes). See filters.js (the looks), glyph-looks.js (ASCII, bricks),
 * convert.js (images, video, camera moves) and recipes.js (generation, the franchise-character guard).
 *
 * Jobs run one at a time from an in-memory queue (a 90 s video takes a few minutes on the CPU); finished files are
 * on the shelf with provenance, so a restart loses only the job record, never the work.
 */
import { readFileSync, copyFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { subjectMask, finishMask, alphaFromMask, morph, maskBox, fillHole, softMask, plateCheck, levelFromPicture, matteClarity, MIN_CLARITY, silhouetteScore, SILHOUETTE_MAX, boxHole, borderSpread, PLAIN_BORDER } from './layers.js';
import { VECTOR_STYLES, VECTOR_STYLE_NAMES } from './vector.js';
import { vectorImage, vectorVideo, MAX_VECTOR_SECONDS } from './vector-render.js';
import { join, basename } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { DATA_DIR, PORT } from '../../config.js';
import { figureTimeline, fullViews, boxAgrees } from '../take-render.js';
import { spawn } from 'node:child_process';
import { refreshCityKit } from '../figures.js';
import { LOOKS, LOOK_NAMES, lookInfo, convertImage, convertVideo, animateStill, CAMERA_MOVE_NAMES, shelfFile, saveUpload, coverPng, measureMotion, shelveClip, MOTION_MIN, containPng, turntableVideo,
  probe, frameRate, lastFramePng, fitExtension, joinContinuation, greyEnds, seamScore, SEAM, RIGS, RIG_NAMES, rigFilm, followScore, greyFrames, FOLLOW, run as runCmd, planPieces, overlapDrift, crossfadeJoin } from './convert.js';
import { parseGlb, normalize, renderMesh, pictureSampler, coverage, buildGlb } from './mesh3d.js';
import { removeFloorSheet, bakeColors, simplify, silhouetteMatch, facingYaw, turned, renderViews, repaintPlan, seenMask, fillUnseen } from './model-prep.js';
import { findSkeleton, skinWeights, smoothWeights, animations, poseJoints, skinPositions, stretch, buildRiggedGlb, readGlbChunks, retargetClips, addAnimations, mapBiped, geodesicWeights, skinBones, replaceSkinWeights, weldIndex, cracks, adaptClips } from './character-rig.js';
import { parseGlb as readSkinnedGlb, posed as posedGlb } from '../../../client/src/fraymus/glb.js';
import { image as rgbImage } from './filters.js';
import { RECIPES, RECIPE_NAMES, recipeFor, cleanSubject, recipePrompt, animeTagsMessages, checkTags, taggedPrompt, taggedNegative, panelMessages, checkPanels } from './recipes.js';
import { chatOllama } from '../../commerce/shared.js';
import { requireSeries, withSeries, matchPath, gradeToSeries, getSeries, getCast, requireCast, castPrompt, castNegative, castReference, setCastViews, setCastLora, setCastFaces, castTrigger, castLoraFields, otherCastFaces } from '../series.js';

/** The subject as checked Danbooru-style tags for the anime checkpoint, or null (then the sentence is used). */
async function animeTags(subject) {
  try {
    const raw = await chatOllama(animeTagsMessages(subject), { format: 'json', temperature: 0.2, maxTokens: 400, priority: 'goal', label: 'looks:anime-tags', timeoutMs: 60_000 });
    return checkTags(raw);
  } catch (e) { console.error('[looks] anime tags:', e.message); return null; }
}
import { pickWorker, runOnWorker } from '../workers.js';
import { renderStillBatch } from '../studio.js';
import { noteMedia, mediaMetaFor } from '../media-meta.js';
import { addSoundPass, BEDS } from '../sound-pass.js';
import { conformLength, probeDuration, CONFORM_TOLERANCE } from '../conform.js';
import { planEdit, runEdit, describeSteps } from './edit-clip.js';
import { shotNeeds } from './shot-presence.js';
import { faceReady, faceFeatures, faceVerdict, consistentSet, summarise, sampleFrames, lastFrame, refsOf, MIN_REFS, FACE_MATCH, FACE_DIFFERENT, MIN_FACE_PX } from './face-id.js';
import { shotMessages, checkShots, withFraming, shotCount, takeKind, FILM_MIN, FILM_MAX } from './shortfilm-plan.js';
import { sheetPrompts, frontPrompt, splitFigures, cropBox, readView, judgeView, facingOf, colourExactness, bleedGuard, readScene, sceneAgrees, turnPrompt, turnSeed, turnRounds } from './turnaround.js';
import { assertCardBudget, withOrigin, currentOrigin, jobCardSeconds, requesterOf } from '../../intelligence/card-ledger.js';

const sharp = createRequire(import.meta.url)('sharp');
const MEDIA_DIR = join(DATA_DIR, 'media');
// a look name the agent made up: say what the looks are, and that leaving it out keeps the picture's own look
const unknownLook = look => Object.assign(new Error(`"${look}" is not a look. Looks: ${LOOK_NAMES.join(', ')}. To keep the picture as it is (a realistic clip of a realistic picture), leave look out; for a realistic picture use looks.generate with the photoreal recipe.`), { status: 400 });
const jobs = new Map();
let chain = Promise.resolve();
const clip = (s, n) => String(s ?? '').slice(0, n);
const isVideo = p => /\.(mp4|webm|mov|mkv)$/i.test(p);

/** Jobs that put work on a graphics card: an agent over its daily card allowance cannot start one (card-ledger.js). */
const CARD_JOBS = new Set(['generate', 'motion', 'extend', 'avatar', 'layers', 'from-take']);
function enqueue(kind, describe, work) {
  if (CARD_JOBS.has(kind)) assertCardBudget();
  const id = `look-${randomUUID().slice(0, 8)}`;
  const job = { id, kind, describe, status: 'queued', stage: 'waiting', progress: 0, result: null, error: null, createdAt: Date.now(), origin: currentOrigin()?.origin || 'system' };
  jobs.set(id, job);
  while (jobs.size > 200) jobs.delete(jobs.keys().next().value);
  // the job runs later in the queue, still charged to whoever queued it, and tagged with its own id
  chain = chain.then(() => withOrigin({ via: id }, async () => {
    job.status = 'running'; job.stage = 'working';
    try { job.result = await work(job); job.status = 'done'; job.progress = 1; job.stage = 'done'; }
    catch (e) { job.status = 'error'; job.error = clip(e.message, 400); job.partial = e.partial || null; console.error(`[looks] ${kind}:`, e.message); }
  }));
  return job;
}
export const lookJob = id => jobs.get(id) || null;

function inputPath({ file, dataBase64, ext }) {
  if (file) return shelfFile(file);
  if (dataBase64) return saveUpload(dataBase64, String(ext || 'png'));
  throw Object.assign(new Error('give a shelf file name (file) or an upload (dataBase64 + ext)'), { status: 400 });
}

/** Start a conversion of a shelf file (picture or video) into a look. */
export function startConvert({ file, dataBase64, ext, look, consent = false, realFace = false, maxSeconds, source = 'api' }) {
  if (!LOOKS[look]) throw Object.assign(new Error(`unknown look: ${look}. Looks: ${LOOK_NAMES.join(', ')}`), { status: 400 });
  const path = inputPath({ file, dataBase64, ext });
  return enqueue('convert', `${basename(path)} → ${LOOKS[look].label}`, job => isVideo(path)
    ? convertVideo(path, { look, consent, realFace, maxSeconds, source, onProgress: p => { job.progress = p; job.stage = `drawing frames (${Math.round(p * 100)}%)`; } })
    : convertImage(readFileSync(path), { look, consent, realFace, source }));
}

/** Start a camera move on a still (optionally in a look). */
export function startAnimate({ file, dataBase64, ext, move = 'push-in', seconds = 5, look = null, format = '16:9', consent = false, realFace = false, source = 'api' }) {
  if (!CAMERA_MOVE_NAMES.includes(move)) throw Object.assign(new Error(`unknown camera move: ${move}. Moves: ${CAMERA_MOVE_NAMES.join(', ')}`), { status: 400 });
  if (look && !LOOKS[look]) throw unknownLook(look);
  const path = inputPath({ file, dataBase64, ext });
  if (isVideo(path)) throw Object.assign(new Error('a camera move is made from a still picture; to restyle a video use convert'), { status: 400 });
  return enqueue('animate', `${move} on ${basename(path)}${look ? ` in ${LOOKS[look].label}` : ''}`, () => animateStill(readFileSync(path), { move, seconds, look, format, consent, realFace, source }));
}

// Wan's working sizes (multiples of 32; the 5B model is trained at 1280×704): the same ones fraymus-video-studio uses
const MOTION_SIZES = { '16:9': [960, 544], '9:16': [544, 960], '1:1': [704, 704] };
// Wan pans and relights unless told not to: the worker's own negative plus camera and light changes. A prompt that asks
// for a camera move (pan, zoom, dolly, orbit, tracking…) keeps the camera free.
const WAN_NEGATIVE = 'static, still image, frozen, blurry, low quality, distorted, deformed, morphing, melting, extra limbs, duplicate, changing face, melting eyes, new features, text, letters, watermark, subtitles, colour shift, flicker, jpeg artifacts';
const HOLD_NEGATIVE = 'camera movement, camera pan, panning, tracking shot, dolly, zoom in, zoom out, camera rotation, handheld, changing light, lighting change, shadows moving across';
const asksCameraMove = text => /\b(pan(s|ning)?|zoom(s|ing)?|dolly|orbit(s|ing)?|tracking|crane|tilt(s|ing)?|camera (moves?|follows|flies|pushes|pulls))\b/i.test(text);
export function motionPrompts(prompt) {
  const free = asksCameraMove(prompt);
  return { prompt: free ? prompt : `${prompt} Static locked-off camera, steady lighting.`, negative: free ? WAN_NEGATIVE : `${WAN_NEGATIVE}, ${HOLD_NEGATIVE}`, camera: free ? 'free' : 'held' };
}
// No daily cap on agents' motion clips by default (Vaughn, 2026-12-04); LOOKS_MOTION_AGENT_PER_DAY > 0 brings one back.
const AGENT_MOTION_PER_DAY = Math.max(0, parseInt(process.env.LOOKS_MOTION_AGENT_PER_DAY, 10) || 0);
const agentMotionAt = [];
// a clip a person asked for through an agent is not the agent's own initiative: no agent cap (card-ledger requesterOf)
const capped = source => AGENT_MOTION_PER_DAY > 0 && source === 'agent' && requesterOf() === 'agent';

/**
 * Bring a still to life: Wan 2.2 TI2V 5B on a worker's card (fraymus-home) animates what is in the picture, as the
 * prompt says. Only a worker that reports i2v ready can do it — this PC's 8 GB card cannot hold the 5B model — so
 * with none free the job fails and says why. A clip that barely moves is not put on the shelf (it cost minutes of
 * GPU time and shows a still). A look, if asked, is applied to the moving clip afterwards.
 */
// rounds of turning (left + right each) before the views step gives up for want of a side or back view
const TURN_ATTEMPTS = Math.max(1, parseInt(process.env.CAST_TURN_ATTEMPTS, 10) || 3);

export function startMotion({ file, dataBase64, ext, prompt, seconds = 2, format = '16:9', look = null, steps, seed, series = null, cast = null, grade = true, sound = true, bed = null, consent = false, realFace = false, source = 'api' }) {
  const S = requireSeries(series), C = requireCast(cast);
  // a cast entry's first view is the start picture when none is given; a real person's view carries their recorded consent
  if (!file && !dataBase64 && C[0] && castReference(C[0])) { file = castReference(C[0]); if (C[0].realPerson) { realFace = true; consent = !!C[0].consent?.given; } }
  const what = String(prompt || '').trim();
  if (what.length < 3) throw Object.assign(new Error('say what should move in the picture (prompt)'), { status: 400 });
  if (look && !LOOKS[look]) throw unknownLook(look);
  if (realFace && consent !== true) throw Object.assign(new Error("a real person's face is only animated with that person's consent: pass consent: true once they agreed"), { status: 422, code: 'consent_required' });
  if (capped(source)) {
    const dayAgo = Date.now() - 86_400_000;
    while (agentMotionAt.length && agentMotionAt[0] < dayAgo) agentMotionAt.shift();
    if (agentMotionAt.length >= AGENT_MOTION_PER_DAY) throw Object.assign(new Error(`agents have started ${AGENT_MOTION_PER_DAY} motion clips in the last 24 hours (each holds fraymus-home's card for minutes); try again later or ask a person to start one`), { status: 429 });
    agentMotionAt.push(Date.now());
  }
  const path = inputPath({ file, dataBase64, ext });
  if (isVideo(path)) throw Object.assign(new Error('motion starts from a still picture; to restyle a video use convert'), { status: 400 });
  const secs = Math.max(1, Math.min(5, Number(seconds) || 2)), [w, h] = MOTION_SIZES[format] || MOTION_SIZES['16:9'];
  return enqueue('motion', `${basename(path)} comes alive: ${clip(what, 80)}`, async job => {
    const picked = await pickWorker('i2v');
    if (!picked.worker) throw new Error(`no machine can animate a still right now (${picked.why}); this PC's 8 GB card cannot hold Wan 2.2 5B`);
    job.stage = `${picked.worker.name}: sending the picture`;
    const start = await coverPng(readFileSync(path), w, h, { realFace, consent });
    const outDir = join(DATA_DIR, 'creations', job.id);
    const mp = motionPrompts(what + castPrompt(C)), asked = { ...mp, ...withSeries(mp.prompt, mp.negative, S) };
    const r = await runOnWorker(picked.worker, { id: `${job.id}-i2v`, kind: 'i2v', spec: { prompt: asked.prompt, negative: asked.negative, seconds: secs, width: w, height: h, ...(steps ? { steps: Number(steps) } : {}), ...(Number.isInteger(seed) ? { seed } : {}) }, files: { 'start.png': start }, purpose: `motion: ${clip(what, 120)}` },
      { outDir, onProgress: (s, p) => { job.stage = `${picked.worker.name}: ${s}`; job.progress = Math.min(0.9, Number(p) || 0); }, timeoutMs: 2_400_000 });
    const out = r.outputs.find(o => o.name === 'clip.mp4');
    if (!out) throw new Error('the worker finished without a clip');
    job.stage = 'checking that it moves';
    const motion = await measureMotion(out.path);
    const detail = r.receipt.detail || {};
    if (motion.overall < MOTION_MIN) throw new Error(`the clip barely moves (difference ${motion.overall} of at least ${MOTION_MIN}); not put on the shelf. It is in ${outDir}`);
    const params = { engine: detail.engine || 'wan2.2-ti2v-5b', seconds: secs, frames: detail.frames, size: `${w}x${h}`, steps: detail.steps, seed: detail.seed, from: basename(path), paintedOn: picked.worker.name, motion: motion.overall, scene: motion.scene, drift: motion.drift, camera: asked.camera, folder: outDir };
    let clipPath = out.path, graded = null;
    if (S && grade !== false) { job.stage = `grading to ${S.name}`; graded = await gradeToSeries(out.path, S, join(outDir, 'clip-graded.mp4')); clipPath = graded.out; Object.assign(params, { graded: true, matchBefore: graded.before.score, matchAfter: graded.after.score }); }
    // Wan clips are silent: an ambience bed chosen from the words (sound: false keeps it silent)
    let soundPass = null;
    if (sound !== false) { job.stage = 'laying the sound'; soundPass = await addSoundPass(clipPath, join(outDir, 'clip-sound.mp4'), { prompt: what, bed, hitAt: null }); clipPath = join(outDir, 'clip-sound.mp4'); Object.assign(params, { sound: soundPass.bed }); }
    const made = shelveClip(readFileSync(clipPath), { op: 'motion', note: what, params, source: source === 'agent' ? 'agent' : 'looks' });
    let styled = null;
    if (look) { job.stage = `finishing in ${LOOKS[look].label}`; styled = await convertVideo(join(DATA_DIR, 'video', made), { look, source: 'looks', note: `${LOOKS[look].label}: ${what}` }); }
    const styleMatch = S ? await matchPath(S, join(DATA_DIR, 'video', styled?.file || made)).catch(e => ({ error: e.message })) : null;
    return { file: styled?.file || made, motion: made, styled: styled?.file || null, look, series: S?.id || null, styleMatch, sound: soundPass && { bed: soundPass.bed, why: soundPass.why }, grade: graded ? { before: graded.before, after: graded.after, cube: basename(graded.cube) } : null, seconds: +(detail.frames / 24).toFixed(2), frames: detail.frames, size: [w, h], seed: detail.seed, steps: detail.steps,
      generateSeconds: detail.generateSeconds, workerSeconds: r.seconds, paintedOn: picked.worker.name, movement: motion, camera: asked.camera, unloaded: detail.unloaded || [] };
  });
}

/** Wan's frame size nearest a clip's shape. */
const motionSizeFor = (w, h) => { const a = w / h; return a > 1.2 ? MOTION_SIZES['16:9'] : a < 0.83 ? MOTION_SIZES['9:16'] : MOTION_SIZES['1:1']; };

/**
 * Continue a clip: its last frame is Wan 2.2's start picture, so the new seconds begin exactly where the clip ended
 * (gap 7's second half, Nexus "previousInteractionId"). The extension is fitted to the clip (first frame dropped, same
 * size and frame rate) and joined; the joined clip is kept only when the seam measures as a continuation
 * (seamScore), not a cut. Same worker, card lock and agent cap as `motion`.
 */
export function startExtend({ file, prompt, seconds = 3, steps, seed, consent = false, realFace = false, source = 'api' }) {
  const what = String(prompt || '').trim();
  if (what.length < 3) throw Object.assign(new Error('say what happens next (prompt)'), { status: 400 });
  if (realFace && consent !== true) throw Object.assign(new Error("a real person's face is only animated with that person's consent: pass consent: true once they agreed"), { status: 422, code: 'consent_required' });
  const path = shelfFile(file);
  if (!isVideo(path)) throw Object.assign(new Error('extend continues a video clip; to bring a still to life use motion'), { status: 400 });
  if (capped(source)) {
    const dayAgo = Date.now() - 86_400_000;
    while (agentMotionAt.length && agentMotionAt[0] < dayAgo) agentMotionAt.shift();
    if (agentMotionAt.length >= AGENT_MOTION_PER_DAY) throw Object.assign(new Error(`agents have started ${AGENT_MOTION_PER_DAY} motion clips in the last 24 hours; try again later or ask a person to start one`), { status: 429 });
    agentMotionAt.push(Date.now());
  }
  const secs = Math.max(1, Math.min(5, Number(seconds) || 3));
  return enqueue('extend', `${basename(path)} goes on: ${clip(what, 80)}`, async job => {
    const info = await probe(path), fps = await frameRate(path), [w, h] = motionSizeFor(info.w, info.h);
    const picked = await pickWorker('i2v');
    if (!picked.worker) throw new Error(`no machine can animate right now (${picked.why}); this PC's 8 GB card cannot hold Wan 2.2 5B`);
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    job.stage = 'taking the last frame';
    const last = await lastFramePng(path, join(outDir, 'last-frame.png'));
    const start = await coverPng(last, w, h, { realFace, consent });
    const asked = motionPrompts(what);
    job.stage = `${picked.worker.name}: sending the last frame`;
    const r = await runOnWorker(picked.worker, { id: `${job.id}-i2v`, kind: 'i2v', spec: { prompt: asked.prompt, negative: asked.negative, seconds: secs, width: w, height: h, ...(steps ? { steps: Number(steps) } : {}), ...(Number.isInteger(seed) ? { seed } : {}) }, files: { 'start.png': start }, purpose: `continuation: ${clip(what, 120)}` },
      { outDir, onProgress: (s, p) => { job.stage = `${picked.worker.name}: ${s}`; job.progress = Math.min(0.85, Number(p) || 0); }, timeoutMs: 2_400_000 });
    const out = r.outputs.find(o => o.name === 'clip.mp4');
    if (!out) throw new Error('the worker finished without a clip');
    const motion = await measureMotion(out.path);
    if (motion.overall < MOTION_MIN) throw new Error(`the continuation barely moves (difference ${motion.overall} of at least ${MOTION_MIN}); not joined. It is in ${outDir}`);
    job.stage = 'fitting and joining';
    const fitted = join(outDir, 'extension-fitted.mp4'), joined = join(outDir, 'joined.mp4');
    await fitExtension(out.path, fitted, { w: info.w, h: info.h, fps });
    const extSeconds = (await probe(fitted)).seconds;
    // the seam, measured on the very frames that meet: the source's last frames and the fitted extension's first
    const [a, b] = [await greyEnds(path), await greyEnds(fitted)];
    const seam = seamScore(a.tail, b.head);
    if (!seam.ok) throw new Error(`the join reads as a cut, not a continuation (the picture jumps ${seam.seam} at the seam; frames normally change by ${seam.ref}, limit ${seam.limit}); not put on the shelf. It is in ${outDir}`);
    await joinContinuation(path, fitted, joined, { audio: info.audio, extSeconds });
    const total = (await probe(joined)).seconds;
    const detail = r.receipt.detail || {};
    const made = shelveClip(readFileSync(joined), { op: 'extend', note: what, params: { from: basename(path), engine: detail.engine || 'wan2.2-ti2v-5b', added: +extSeconds.toFixed(2), total: +total.toFixed(2), seed: detail.seed, steps: detail.steps, seam, paintedOn: picked.worker.name, camera: asked.camera, folder: outDir }, source: source === 'agent' ? 'agent' : 'looks' });
    return { file: made, from: basename(path), seconds: +total.toFixed(2), added: +extSeconds.toFixed(2), originalSeconds: +info.seconds.toFixed(2), seam, movement: motion, seed: detail.seed, steps: detail.steps,
      generateSeconds: detail.generateSeconds, workerSeconds: r.seconds, paintedOn: picked.worker.name, camera: asked.camera, keptSound: info.audio, folder: outDir };
  });
}

async function paint(items, purpose, job) {
  const picked = await pickWorker('stills');
  // an item may name a checkpoint (and the prompt that goes with it): used only when this worker has that file
  const has = new Set(picked.worker?.capabilities?.stills?.checkpoints || []);
  items = items.map(({ checkpoint, checkpointPrompt, checkpointNegative, ...it }) => (checkpoint && has.has(checkpoint)
    ? { ...it, checkpoint, prompt: checkpointPrompt || it.prompt, negative: checkpointNegative || it.negative } : it));
  if (picked.worker) {
    try {
      const r = await runOnWorker(picked.worker, { id: `${job.id}-stills`, kind: 'stills', spec: { items }, purpose }, { outDir: join(DATA_DIR, 'creations', job.id), onProgress: s => { job.stage = `${picked.worker.name}: ${s}`; }, timeoutMs: 1_800_000 });
      const detail = r.receipt.detail?.items || [];
      return items.map((it, i) => {
        const d = detail[i], o = d?.ok ? r.outputs.find(x => x.name === d.file) : null;
        if (!o) return { ok: false, error: d?.error || 'not painted' };
        const name = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
        copyFileSync(o.path, join(MEDIA_DIR, name));
        noteMedia(name, 'generate', [items[i].prompt, { seed: d.seed, width: d.width, height: d.height, steps: d.steps, model: d.checkpoint || 'sd_xl_base_1.0.safetensors', paintedOn: picked.worker.name }], { source: 'looks' });
        return { ok: true, path: join(MEDIA_DIR, name), paintedOn: picked.worker.name, checkpoint: d.checkpoint || null, lora: d.lora || null, loraMissing: !!d.loraMissing };
      });
    } catch (e) { console.error('[looks] worker paint:', e.message); job.stage = 'the worker could not paint; painting on this PC'; }
  }
  const batch = await renderStillBatch(items, { source: 'looks', purpose, onProgress: (i, n) => { job.stage = `painting ${i + 1} of ${n} on this PC`; } });
  return batch.results.map(r => (r.ok ? { ok: true, path: r.path, paintedOn: 'this PC' } : { ok: false, error: r.error }));
}

/**
 * A 3-D avatar: a picture (a shelf file, an upload, or one painted first from `prompt` as a full-body character on
 * white) → Hunyuan3D 2.0 on a worker's card → a .glb model on the shelf → a turntable film and a still, drawn by
 * mesh3d.js and restyled in any look (ascii, 8bit, 2bit, brick, woodblock…). The model has shape only; it is coloured
 * from the picture seen from the front (`colour: 'picture'`) or left as clay (`colour: 'clay'`).
 */
/**
 * The figure in `png` on a white background, cut out by U^2-Net on a worker (soft edges kept). Never throws: with no
 * worker, a failed matte or a matte that keeps almost nothing or almost everything, the picture comes back unchanged
 * and `by` says why. → {png, by}
 */
export async function cutOutOnWhite(png, job, { pick = pickWorker, run = runOnWorker } = {}) {
  try {
    const pic = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const { width: w, height: h } = pic.info;
    const pw = await pick('matte');
    if (!pw.worker) return { png, by: `none (no matte worker: ${pw.why})` };
    const outDir = join(DATA_DIR, 'creations', job.id, 'cutout');
    const r = await run(pw.worker, { id: `${job.id}-cutout`, kind: 'matte', spec: {}, files: { 'image.png': await sharp(Buffer.from(pic.data), { raw: { width: w, height: h, channels: 3 } }).png().toBuffer() }, purpose: 'avatar figure cut-out' }, { outDir, timeoutMs: 300_000 });
    const m = r.outputs.find(o => o.name === 'mask.png');
    if (!m) return { png, by: 'none (the matte made no mask)' };
    const mask = await sharp(readFileSync(m.path)).greyscale().resize(w, h, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
    let kept = 0;
    for (let i = 0; i < mask.length; i++) if (mask[i] > 127) kept++;
    const share = kept / mask.length;
    if (share < 0.02 || share > 0.9) return { png, by: `none (the matte kept ${(share * 100).toFixed(0)} % of the picture)` };
    const out = Buffer.alloc(w * h * 3);
    for (let i = 0, p = 0; i < mask.length; i++, p += 3) {
      const a = mask[i] / 255;
      for (let c = 0; c < 3; c++) out[p + c] = Math.round(pic.data[p + c] * a + 255 * (1 - a));
    }
    return { png: await sharp(out, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer(), by: `U^2-Net on ${pw.worker.name} (${(share * 100).toFixed(0)} % kept)` };
  } catch (e) {
    console.error('[looks] avatar cut-out:', e.message);
    return { png, by: `none (${e.message})` };
  }
}

export function startAvatar({ file, dataBase64, ext, prompt, model = null, look = null, colour = 'picture', seconds = 6, format = '1:1', steps, seed, consent = false, realFace = false, source = 'api' }) {
  if (look && !LOOKS[look]) throw unknownLook(look);
  if (realFace && consent !== true) throw Object.assign(new Error("a real person's face is only made into a 3-D model with that person's consent: pass consent: true once they agreed"), { status: 422, code: 'consent_required' });
  const words = String(prompt || '').trim();
  const path = file || dataBase64 ? inputPath({ file, dataBase64, ext }) : null;
  const modelPath = model ? shelfFile(model) : null;                         // an existing model: film it again, no GPU
  if (modelPath && !/\.glb$/i.test(modelPath)) throw Object.assign(new Error('model must be a .glb on the shelf'), { status: 400 });
  if (!path && !modelPath && words.length < 3) throw Object.assign(new Error('give a picture (file or upload), describe the character (prompt), or name a model (.glb) to film again'), { status: 400 });
  if (path && isVideo(path)) throw Object.assign(new Error('a 3-D model is made from a still picture'), { status: 400 });
  const { subject, replaced } = cleanSubject(words || 'a character');
  const job = enqueue('avatar', modelPath ? `turntable of ${basename(modelPath)}` : path ? `3-D model of ${basename(path)}` : `3-D model: ${clip(subject, 80)}`, async j => {
    if (modelPath) {
      j.stage = 'drawing the turntable';
      const mesh = normalize(parseGlb(readFileSync(modelPath)));
      let sampler = null;
      if (path && colour !== 'clay') { const pic = await sharp(await containPng(readFileSync(path), 768, { realFace, consent })).removeAlpha().raw().toBuffer({ resolveWithObject: true }); sampler = pictureSampler(rgbImage(pic.info.width, pic.info.height, new Uint8ClampedArray(pic.data)), mesh); }
      const draw = (yaw, w, h) => renderMesh(mesh, { w, h, yaw, colorFrom: sampler });
      const t = await turntableVideo(draw, { seconds, look, format, source: source === 'agent' ? 'agent' : 'looks', note: words || basename(modelPath), params: { model: basename(modelPath) } });
      return { model: basename(modelPath), film: t.file, still: t.still, look, triangles: mesh.triangles, colour: sampler ? 'picture' : 'clay', drawSeconds: +(t.ms / 1000).toFixed(1) };
    }
    let src = path, painted = null;
    if (!src) {
      j.stage = 'painting the character';
      const recipe = recipeFor(words), style = recipe ? recipePrompt(recipe, subject) : null;
      const pose = 'full body, standing, facing the viewer, arms slightly away from the body, centered, single character, plain white background, no shadow, no scenery';
      const r = (await paint([{ prompt: `${style ? style.prompt : subject}, ${pose}`, negative: `${style ? style.negative + ', ' : ''}background scenery, cropped, cut off, multiple characters, text`,
        width: 1024, height: 1024, steps: 28, seed: Math.floor(Math.random() * 2 ** 31),
        ...(style?.checkpoint ? { checkpoint: style.checkpoint, checkpointPrompt: `${style.checkpointPrompt}, ${pose}`, checkpointNegative: style.checkpointNegative, cfg: 5 } : {}) }], '3-D avatar source', j))[0];
      if (!r.ok) throw new Error(`could not paint the character: ${r.error}`);
      src = r.path; painted = basename(r.path);
    }
    let start = await containPng(readFileSync(src), 768, { realFace, consent });
    // A given picture keeps its background (a grey studio, a street), and Hunyuan3D models everything it is shown: the
    // first cast body (Saoirse Doherty, 2026-12-06) came back as a thin figure in front of a slab made of the studio
    // backdrop. The figure is cut out with U^2-Net on a worker and put on white first; without a worker it goes as it is.
    let cutout = painted ? 'painted on white' : 'none (no matte worker)';
    if (!painted) {
      j.stage = 'cutting the figure out of its background';
      const cut = await cutOutOnWhite(start, j);
      start = cut.png; cutout = cut.by;
    }
    const picked = await pickWorker('mesh');
    if (!picked.worker) throw new Error(`no machine can make a 3-D model right now (${picked.why})`);
    const r = await runOnWorker(picked.worker, { id: `${j.id}-mesh`, kind: 'mesh', spec: { ...(steps ? { steps: Number(steps) } : {}), ...(Number.isInteger(seed) ? { seed } : {}) }, files: { 'start.png': start }, purpose: `avatar: ${clip(words || basename(src), 120)}` },
      { outDir: join(DATA_DIR, 'creations', j.id), onProgress: (s, p) => { j.stage = `${picked.worker.name}: ${s}`; j.progress = Math.min(0.7, (Number(p) || 0) * 0.7); }, timeoutMs: 2_400_000 });
    const glb = r.outputs.find(o => o.name === 'model.glb');
    if (!glb) throw new Error('the worker finished without a model');
    const buf = readFileSync(glb.path), mesh = normalize(parseGlb(buf));
    const modelFile = `${Date.now()}-${j.id.slice(5)}.glb`;
    writeFileSync(join(MEDIA_DIR, modelFile), buf);
    noteMedia(modelFile, 'mesh', [words || `3-D model of ${basename(src)}`, { engine: 'hunyuan3d-2.0', triangles: mesh.triangles, from: painted || basename(src), paintedOn: picked.worker.name, seed: r.receipt.detail?.seed }], { source: source === 'agent' ? 'agent' : 'looks' });
    j.stage = 'drawing the turntable';
    const pic = await sharp(start).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const sampler = colour === 'clay' ? null : pictureSampler(rgbImage(pic.info.width, pic.info.height, new Uint8ClampedArray(pic.data)), mesh);
    const draw = (yaw, w, h) => renderMesh(mesh, { w, h, yaw, colorFrom: sampler });
    const check = coverage(draw(Math.PI / 5, 320, 320));
    if (check < 0.02) throw new Error(`the model draws as almost nothing (${(check * 100).toFixed(1)} % of the frame); it is kept as ${modelFile}`);
    const t = await turntableVideo(draw, { seconds, look, format, source: source === 'agent' ? 'agent' : 'looks', note: words || basename(src), params: { model: modelFile } });
    return { model: modelFile, film: t.file, still: t.still, painted, cutout, look, triangles: mesh.triangles, coverage: +check.toFixed(3), colour,
      generateSeconds: r.receipt.detail?.generateSeconds, workerSeconds: r.seconds, drawSeconds: +(t.ms / 1000).toFixed(1), paintedOn: picked.worker.name, replacedCharacters: replaced };
  });
  job.notice = replaced.length ? `Franchise characters are not drawn: ${replaced.join(', ')} became an original character.` : null;
  return job;
}

/**
 * Scene → layers: a picture becomes (1) its subject on a transparent background, (2) the background with the subject
 * removed, and (3) a coarse tile level read from that background. From Nexus Engine's "scene abstractor" (see
 * docs/NEXUS-ENGINE-CREATION-METHODS.md), with Chandra's own tools and a check on each layer:
 *   matte  — U^2-Net on a worker's CPU (finds the subject in a full scene); without one, the colour fill in layers.js,
 *            which refuses a busy background instead of guessing
 *   plate  — the hole (subject, grown) is first filled from the colours around it, then repainted by SDXL on the
 *            worker's card (plate: 'paint'); the result is blended back so nothing outside the hole moves, and
 *            plateCheck() must see the hole changed and the rest unchanged
 *   level  — layers.levelFromPicture(plate)
 */
/**
 * Vector rotoscope: a picture or clip from the shelf traced into vector art (vector.js / vector-render.js) in one of
 * VECTOR_STYLES — ink, cutout, comic, neon. A picture gives an SVG and a PNG of it; a clip gives a film drawn at
 * 8 pictures a second with its own sound, and the SVG of every drawing in the job folder.
 */
export function startVector({ file, dataBase64, ext, style = 'cutout', detail = 1, maxSeconds, consent = false, realFace = false, source = 'api' }) {
  if (!VECTOR_STYLES[style]) throw Object.assign(new Error(`unknown vector style: ${style}. Styles: ${VECTOR_STYLE_NAMES.join(', ')}`), { status: 400 });
  if (realFace && consent !== true) throw Object.assign(new Error("a real person is only traced with that person's consent: pass consent: true once they agreed"), { status: 422, code: 'consent_required' });
  const path = inputPath({ file, dataBase64, ext });
  const det = Math.max(0.5, Math.min(2, Number(detail) || 1));
  const label = VECTOR_STYLES[style].label;
  return enqueue('vector', `${basename(path)} → ${label}`, job => (isVideo(path)
    ? vectorVideo(path, { style, detail: det, maxSeconds, framesDir: join(DATA_DIR, 'creations', job.id, 'frames'), source: source === 'agent' ? 'agent' : 'looks',
      onProgress: (p, n, t) => { job.progress = p; job.stage = `drawing ${n} of ${t}`; } })
    : vectorImage(readFileSync(path), { style, detail: det, source: source === 'agent' ? 'agent' : 'looks' })));
}

/**
 * The picture the inpaint worker gets: the prefilled colours with the hole as transparency (ComfyUI repaints where
 * alpha is 0), at the painting size. Colour and mask are resized apart and joined: resizing RGBA premultiplies, so
 * every transparent pixel's colour became black — the prefill never reached the model, which then repainted dark
 * slabs and silhouettes (found 2026-11-14).
 */
export async function inpaintInput(prefill, hole, pw, ph) {
  const { w: W, h: H } = prefill;
  const rgb = await sharp(Buffer.from(prefill.d.buffer, prefill.d.byteOffset, prefill.d.byteLength), { raw: { width: W, height: H, channels: 3 } }).resize(pw, ph, { fit: 'fill' }).raw().toBuffer();
  const a = await sharp(Buffer.from(Uint8Array.from(hole, v => (v ? 0 : 255))), { raw: { width: W, height: H, channels: 1 } }).resize(pw, ph, { fit: 'fill', kernel: 'nearest' }).extractChannel(0).raw().toBuffer();
  return sharp(rgb, { raw: { width: pw, height: ph, channels: 3 } }).joinChannel(a, { raw: { width: pw, height: ph, channels: 1 } }).png().toBuffer();
}

// denoise 0.9 by default: on the girl-and-tree scene 1.0 painted a darker, flatter trunk than 0.9 (2026-11-14, one seed each)
export function startLayers({ file, dataBase64, ext, point = null, context = '', plate = 'paint', denoise = 0.9, consent = false, realFace = false, source = 'api' }) {
  if (realFace && consent !== true) throw Object.assign(new Error("a real person is only cut out of a picture with that person's consent: pass consent: true once they agreed"), { status: 422, code: 'consent_required' });
  const path = inputPath({ file, dataBase64, ext });
  if (isVideo(path)) throw Object.assign(new Error('layers are made from a still picture'), { status: 400 });
  const pt = Array.isArray(point) && point.length === 2 && point.every(v => Number.isFinite(+v)) ? point.map(v => Math.max(0, Math.min(1, +v))) : null;
  return enqueue('layers', `layers of ${basename(path)}`, job => layersWork(job, path, { pt, context, plate, denoise, source }));
}

/**
 * The layers work itself. Called by startLayers' job, and directly inside another job that needs a picture's layers
 * (a camera rig): the looks queue runs one job at a time, so a job that queued a layers job and waited for it would
 * wait for itself.
 */
async function layersWork(job, path, { pt = null, context = '', plate = 'paint', denoise = 0.9, source = 'api' } = {}) {
  {
    const { data, info } = await sharp(readFileSync(path)).rotate().removeAlpha().resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
    const W = info.width, H = info.height, img = rgbImage(W, H, new Uint8ClampedArray(data));
    const outDir = join(DATA_DIR, 'creations', job.id);
    mkdirSync(outDir, { recursive: true });
    const rawPng = (buf, ch) => sharp(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength), { raw: { width: W, height: H, channels: ch } }).png().toBuffer();
    const src = basename(path);

    // 1. the subject's matte
    let alpha = null, matteBy = null, matteNote = null, share = null;
    const mw = Math.max(8, Math.round(W * Math.min(1, 384 / Math.max(W, H)))), mh = Math.max(8, Math.round(H * Math.min(1, 384 / Math.max(W, H))));
    const picked = await pickWorker('matte');
    if (picked.worker) {
      job.stage = `${picked.worker.name}: finding the subject`;
      let soft = null;
      try {
        const r = await runOnWorker(picked.worker, { id: `${job.id}-matte`, kind: 'matte', spec: {}, files: { 'image.png': await rawPng(img.d, 3) }, purpose: `subject matte of ${src}` },
          { outDir, onProgress: s => { job.stage = `${picked.worker.name}: ${s}`; }, timeoutMs: 300_000 });
        const m = r.outputs.find(o => o.name === 'mask.png');
        if (!m) throw new Error('the worker sent no mask');
        // extractChannel(0): sharp returns 3 channels from a resized grey image unless told otherwise
        soft = await sharp(readFileSync(m.path)).greyscale().resize(W, H, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
        matteBy = `U^2-Net on ${picked.worker.name}`;
      } catch (e) { matteNote = `the worker could not make the matte (${clip(e.message, 160)}); the colour fill was used`; console.error('[looks] matte:', e.message); }
      if (soft) {
        const clarity = matteClarity(soft);
        if (clarity < MIN_CLARITY) throw new Error(`no clear subject in this picture: the matte is undecided over ${Math.round((1 - clarity) * 100)} % of it (a landscape or a pattern has nothing to cut out)`);
        const small = await sharp(soft, { raw: { width: W, height: H, channels: 1 } }).resize(mw, mh, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
        const fm = finishMask(Uint8Array.from(small, v => (v > 127 ? 1 : 0)), mw, mh, { point: pt });
        if (!fm.ok) throw new Error(`no clear subject in this picture: ${fm.reason}`);
        const keep = alphaFromMask(morph(fm.mask, mw, mh, 2), mw, mh, W, H, 1);
        alpha = new Uint8ClampedArray(W * H);
        for (let i = 0; i < alpha.length; i++) alpha[i] = Math.min(soft[i], keep[i]);
        share = fm.share;
      }
    } else matteNote = `no worker can make a matte (${picked.why}); the colour fill was used`;
    if (!alpha) {
      job.stage = 'finding the subject by colour';
      const sm = subjectMask(img, { point: pt });
      if (!sm.ok) throw new Error(`could not separate the subject: ${sm.reason}`);
      alpha = alphaFromMask(sm.mask, sm.w, sm.h, W, H);
      matteBy = 'colour fill (no model)'; share = sm.share;
    }

    // 2. the subject layer, cropped to its box with a small margin
    job.stage = 'cutting out the subject'; job.progress = 0.3;
    const solid = Uint8Array.from(alpha, v => (v > 127 ? 1 : 0)), box = maskBox(solid, W, H);
    if (!box) throw new Error('the matte is empty');
    const pad = Math.round(Math.max(W, H) * 0.02), cx = Math.max(0, box.x - pad), cy = Math.max(0, box.y - pad);
    const cw = Math.min(W - cx, box.w + 2 * pad), ch = Math.min(H - cy, box.h + 2 * pad);
    const rgba = Buffer.alloc(W * H * 4);
    for (let i = 0; i < W * H; i++) { rgba[i * 4] = img.d[i * 3]; rgba[i * 4 + 1] = img.d[i * 3 + 1]; rgba[i * 4 + 2] = img.d[i * 3 + 2]; rgba[i * 4 + 3] = alpha[i]; }
    const subjectFile = `${Date.now()}-${job.id.slice(5)}-subject.png`;
    writeFileSync(join(MEDIA_DIR, subjectFile), await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).extract({ left: cx, top: cy, width: cw, height: ch }).png().toBuffer());
    noteMedia(subjectFile, 'layers', [`subject of ${src}`, { role: 'subject', from: src, matte: matteBy, share, box: { x: cx, y: cy, w: cw, h: ch } }], { source: source === 'agent' ? 'agent' : 'looks' });

    // 3. the background plate: grow the hole past the subject's halo, fill it from around, repaint it on the card
    job.stage = 'filling the background'; job.progress = 0.45;
    const R = Math.max(3, Math.round(Math.max(W, H) * 0.012));
    const shaped = morph(Uint8Array.from(alpha, v => (v > 8 ? 1 : 0)), W, H, R);
    // a plain background (a studio, a flat colour) is already right when filled from around: painting one invented a
    // room with a door and a ceiling light behind the robot (2026-11-14), so the card is only used for a real scene
    const spread = borderSpread(img), plainBackground = spread <= PLAIN_BORDER;
    const painter = plate !== 'paint' ? { worker: null, why: 'plate: fill was asked for' }
      : plainBackground ? { worker: null, why: `the background is plain (border spread ${spread})` } : await pickWorker('inpaint');
    const prompt = `${clip(context, 300) ? `${clip(context, 300)}, ` : ''}empty background scenery, nobody in it, same style, same lighting, seamless`;
    // one plate for one hole: prefill from around, repaint on the worker if there is one, blend back, check
    const makePlate = async (hole, attempt) => {
      const prefill = fillHole(img, hole);
      let out = prefill, by = 'filled from the colours around the subject (no painting)';
      if (painter.worker) {
        const s = 1024 / Math.max(W, H), pw = Math.max(512, Math.round((W * s) / 64) * 64), ph = Math.max(512, Math.round((H * s) / 64) * 64);
        const sent = await inpaintInput(prefill, hole, pw, ph);
        job.stage = `${painter.worker.name}: repainting the background${attempt > 1 ? ' (second try, box-shaped hole)' : ''}`;
        const r = await runOnWorker(painter.worker, { id: `${job.id}-inpaint${attempt}`, kind: 'inpaint', spec: { prompt, denoise: Math.max(0.3, Math.min(1, Number(denoise) || 0.9)) }, files: { 'image.png': sent }, purpose: `background plate of ${src}` },
          { outDir, onProgress: st => { job.stage = `${painter.worker.name}: ${st}`; }, timeoutMs: 1_200_000 });
        const p = r.outputs.find(o => o.name === 'plate.png');
        if (!p) throw new Error('the worker sent no plate');
        const painted = await sharp(readFileSync(p.path)).removeAlpha().resize(W, H, { fit: 'fill' }).raw().toBuffer();
        const blend = softMask(hole, W, H, R / 2);
        out = rgbImage(W, H);
        for (let i = 0; i < W * H; i++) { const t = hole[i] ? 1 : Math.min(1, blend[i] * 2); for (let c = 0; c < 3; c++) out.d[i * 3 + c] = t * painted[i * 3 + c] + (1 - t) * img.d[i * 3 + c]; }
        by = `repainted by SDXL on ${painter.worker.name}${attempt > 1 ? ' (box-shaped hole)' : ''}`;
      }
      const check = plateCheck(img, out, morph(hole, W, H, R), { w: W, h: H });   // the blend reaches about R past the hole
      const sil = silhouetteScore(out, solid, hole);
      check.silhouette = sil.score;
      if (check.ok && !sil.ok) { check.ok = false; check.reason = `a figure was painted back where the subject was (silhouette ${sil.score}, at most ${SILHOUETTE_MAX})`; }
      return { out, by, check };
    };
    let plateNote = painter.worker || plate !== 'paint' ? null : plainBackground ? `the background is plain (border spread ${spread}), so it is filled from the surrounding colours without painting` : `no worker can repaint (${painter.why}); the background is filled from the surrounding colours`;
    let made = await makePlate(shaped, 1);
    // a figure-shaped hole invites a figure: try once more with a box around the subject, which suggests none
    if (!made.check.ok && painter.worker && /figure was painted|flatter than its surroundings/.test(made.check.reason)) {
      writeFileSync(join(outDir, 'plate-refused-1.png'), await rawPng(made.out.d, 3));
      const first = made.check.reason;
      made = await makePlate(morph(boxHole(solid, W, H, 2 * R), W, H, 0), 2);
      plateNote = `first try refused: ${first}; a box-shaped hole was used`;
    }
    const { out: plateImg, by: plateBy, check } = made;
    const paintedOn = painter.worker?.name || null;
    if (!check.ok) {
      writeFileSync(join(outDir, 'plate-refused.png'), await rawPng(plateImg.d, 3));
      // `partial`: what was made before the refusal, so a caller (a game) can still use the cut-out subject
      throw Object.assign(new Error(`the background plate failed its check: ${check.reason} (the subject layer ${subjectFile} was kept; the refused plate is in ${outDir})`),
        { partial: { subject: subjectFile, folder: outDir, box: { x: cx, y: cy, w: cw, h: ch }, size: [W, H] } });
    }
    const plateFile = `${Date.now()}-${job.id.slice(5)}-plate.png`;
    writeFileSync(join(MEDIA_DIR, plateFile), await rawPng(plateImg.d, 3));
    noteMedia(plateFile, 'layers', [`background of ${src} with the subject removed`, { role: 'plate', from: src, by: plateBy, check }], { source: source === 'agent' ? 'agent' : 'looks' });

    // 4. a coarse game level read from the plate
    job.stage = 'reading a level'; job.progress = 0.95;
    const level = levelFromPicture(plateImg);
    writeFileSync(join(outDir, 'level.json'), JSON.stringify({ from: src, plate: plateFile, ...level }, null, 1));
    return { from: src, subject: subjectFile, plate: plateFile, size: [W, H], matte: matteBy, matteNote, share, box: { x: cx, y: cy, w: cw, h: ch },
      plateBy, plateNote, paintedOn, plateCheck: check, level, folder: outDir };
  }
}

/** Generate new pictures in a look: subject cleaned of franchise characters, recipe prompt, paint, finish with the look's filter. */
export function startGenerate({ prompt, look = null, count = 1, format = '16:9', seed = null, series = null, cast = null, source = 'api' }) {
  const S = requireSeries(series), C = requireCast(cast);
  const recipe = look && RECIPES[look] ? look : recipeFor(prompt) || (S?.look && RECIPES[S.look] ? S.look : null) || look;
  // a series without a recipe paints in its own style alone; otherwise a look is needed
  if (!S && (!recipe || !RECIPES[recipe])) throw Object.assign(new Error(`name a look for the picture. Looks: ${RECIPE_NAMES.join(', ')}`), { status: 400 });
  const { subject, replaced } = cleanSubject(prompt);
  const rp = recipe && RECIPES[recipe] ? recipePrompt(recipe, subject) : { prompt: subject, negative: 'blurry, low quality, text, watermark', post: null };
  const sp = withSeries(rp.prompt + castPrompt(C, { weights: true }), [rp.negative, castNegative(C)].filter(Boolean).join(', '), S), p = sp.prompt, negative = sp.negative, post = rp.post;
  const [width, height] = { '16:9': [1216, 704], '9:16': [704, 1216], '1:1': [1024, 1024] }[format] || [1216, 704];
  const n = Math.max(1, Math.min(4, Number(count) || 1));
  const alt = rp.checkpoint ? { checkpoint: rp.checkpoint, checkpointPrompt: rp.checkpointPrompt, checkpointNegative: rp.checkpointNegative, cfg: 5 } : {};
  // a given seed makes the first picture repeatable (the rest follow it), for comparing a change on the same noise
  const items = Array.from({ length: n }, (_, i) => ({ prompt: p, negative, width, height, steps: 26, seed: Number.isInteger(seed) ? seed + i : Math.floor(Math.random() * 2 ** 31), ...alt, ...castLoraFields(C) }));
  if (recipe && RECIPES[recipe]?.panels) return startPanels({ recipe, subject, replaced, seed, source });
  const label = recipe && RECIPES[recipe] ? RECIPES[recipe].label : `${S.name} style`;
  const job = enqueue('generate', `${n} × ${label}: ${clip(subject, 80)}`, async j => {
    let tagged = null;
    if (rp.checkpoint) {
      j.stage = 'writing the anime tags';
      tagged = await animeTags(subject);
      if (tagged) for (const it of items) { it.checkpointPrompt = taggedPrompt(recipe, tagged); it.checkpointNegative = taggedNegative(recipe, tagged); }
    }
    const painted = await paint(items, `${label} pictures`, j);
    const out = [];
    for (const r of painted) {
      if (!r.ok) { out.push({ ok: false, error: r.error }); continue; }
      const finish = r.checkpoint && r.checkpoint === rp.checkpoint ? rp.postWithCheckpoint : post;
      if (!finish) { out.push({ ok: true, file: basename(r.path), paintedOn: r.paintedOn, checkpoint: r.checkpoint }); continue; }
      j.stage = `finishing in ${LOOKS[finish].label}`;
      const f = await convertImage(readFileSync(r.path), { look: finish, source: 'looks', note: `${label}: ${subject}` });
      out.push({ ok: true, file: f.file, painted: basename(r.path), paintedOn: r.paintedOn, checkpoint: r.checkpoint });
    }
    // with a series, every picture is measured against its look (palette, key, saturation, warmth)
    if (S) for (const o of out) if (o.ok) { try { o.styleMatch = await matchPath(S, join(MEDIA_DIR, o.file)); } catch (e) { o.styleMatch = { error: e.message }; } }
    return { recipe, label, series: S?.id || null, subject, prompt: p, tags: tagged, replacedCharacters: replaced, pictures: out };
  });
  job.notice = replaced.length ? `Franchise characters are not drawn: ${replaced.join(', ')} became an original character in this look.` : null;
  return job;
}

/**
 * A panel story (recipe with `panels`): the beats are written by the pool model and checked (checkPanels), each is
 * painted as its own panel on one seed (so the noise — and with it much of the drawing — is shared), and the panels
 * are laid out 2 × 2 with a caption under each, on the shelf as one picture. The panels stay on the shelf too.
 */
function startPanels({ recipe, subject, replaced, seed = null, source = 'api' }) {
  const R = RECIPES[recipe], n = R.panels;
  const job = enqueue('generate', `${n}-panel story: ${clip(subject, 80)}`, async j => {
    let feedback = null, beats = null, cast = null;
    for (let a = 1; a <= 3 && !beats; a++) {
      j.stage = `writing the ${n} panels${a > 1 ? `, attempt ${a}` : ''}`;
      const r = checkPanels(await chatOllama(panelMessages(subject, n, feedback), { format: 'json', temperature: 0.6, maxTokens: 900, priority: 'goal', label: 'looks:panels', timeoutMs: 120_000 }), n);
      if (r.ok) { beats = r.panels; cast = r.cast; } else feedback = r.reason;
    }
    if (!beats) throw new Error(`no usable panels after 3 attempts (${feedback})`);
    const s0 = Number.isInteger(seed) ? seed : Math.floor(Math.random() * 2 ** 31);
    const items = beats.map(b => ({ prompt: `${cast}. ${b.scene}, ${R.style}`, negative: R.negative, width: 1024, height: 704, steps: 26, seed: s0 }));
    const painted = await paint(items, `${n}-panel story`, j);
    if (painted.some(p => !p.ok)) throw new Error(`a panel could not be painted: ${painted.find(p => !p.ok).error}`);
    j.stage = 'laying out the strip';
    const file = await composeStrip(painted.map(p => p.path), beats.map(b => b.caption));
    noteMedia(file, 'generate', [subject, { recipe, panels: beats, seed: s0, from: painted.map(p => basename(p.path)) }], { source: source === 'agent' ? 'agent' : 'looks' });
    return { recipe, label: R.label, subject, cast, panels: beats.map((b, i) => ({ ...b, file: basename(painted[i].path) })), pictures: [{ ok: true, file, paintedOn: painted[0].paintedOn }], replacedCharacters: replaced };
  });
  job.notice = replaced.length ? `Franchise characters are not drawn: ${replaced.join(', ')} became an original character.` : null;
  return job;
}

/** Lay out panels 2 × 2 (or in a row of up to 4) with a caption strip under each, white gutters, black frames. */
export async function composeStrip(paths, captions, { panelW = 800, panelH = 550, gutter = 28, captionH = 92 } = {}) {
  const { createCanvas, loadImage } = createRequire(import.meta.url)('@napi-rs/canvas');
  const cols = paths.length <= 2 ? paths.length : 2, rows = Math.ceil(paths.length / cols);
  const W = cols * panelW + (cols + 1) * gutter, H = rows * (panelH + captionH) + (rows + 1) * gutter;
  const cv = createCanvas(W, H), ctx = cv.getContext('2d');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, H);
  for (const [i, p] of paths.entries()) {
    const c = i % cols, r = Math.floor(i / cols), x = gutter + c * (panelW + gutter), y = gutter + r * (panelH + captionH + gutter);
    const img = await loadImage(readFileSync(p)), s = Math.max(panelW / img.width, panelH / img.height);
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, panelW, panelH); ctx.clip();
    ctx.drawImage(img, x + (panelW - img.width * s) / 2, y + (panelH - img.height * s) / 2, img.width * s, img.height * s); ctx.restore();
    ctx.lineWidth = 5; ctx.strokeStyle = '#111'; ctx.strokeRect(x, y, panelW, panelH + captionH);
    ctx.fillStyle = '#111'; ctx.fillRect(x, y + panelH, panelW, 3);
    ctx.fillStyle = '#111'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    let size = 34; ctx.font = `bold ${size}px Arial, sans-serif`;
    while (ctx.measureText(captions[i] || '').width > panelW - 40 && size > 20) { size -= 2; ctx.font = `bold ${size}px Arial, sans-serif`; }
    ctx.fillText(captions[i] || '', x + panelW / 2, y + panelH + captionH / 2 + 2, panelW - 30);
  }
  const file = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
  writeFileSync(join(MEDIA_DIR, file), cv.toBuffer('image/png'));
  return file;
}

/**
 * A camera rig on a still (gap 8: 360° bullet-time orbit, FPV dive, crane-up reveal). The picture is split into its
 * subject and a background plate (layersWork, plate filled from around — no card time spent on a repaint the camera
 * mostly hides), and the two layers are moved by different amounts (convert.js RIGS / rigFilm), which reads as depth.
 * A picture with no clear subject is filmed with the rig's single-layer move instead, and the result says so.
 */
export function startRig({ file, dataBase64, ext, rig = 'bullet-time', seconds = 5, look = null, format = '16:9', consent = false, realFace = false, source = 'api' }) {
  if (!RIGS[rig]) throw Object.assign(new Error(`unknown camera rig: ${rig}. Rigs: ${RIG_NAMES.join(', ')}`), { status: 400 });
  if (look && !LOOKS[look]) throw unknownLook(look);
  if (realFace && consent !== true) throw Object.assign(new Error("a real person is only cut out of a picture with that person's consent: pass consent: true once they agreed"), { status: 422, code: 'consent_required' });
  const path = inputPath({ file, dataBase64, ext });
  if (isVideo(path)) throw Object.assign(new Error('a camera rig is filmed from a still picture'), { status: 400 });
  return enqueue('rig', `${RIGS[rig].label} on ${basename(path)}`, async job => {
    let layers = null, plate = null, subject = null, depthNote = null;
    try { layers = await layersWork(job, path, { plate: 'fill', source }); }
    catch (e) {
      // a plate refused for its look (flat fill) is still a good far layer: the camera hides most of the hole
      const refused = e.partial ? join(e.partial.folder, 'plate-refused.png') : null;
      if (refused && existsSync(refused)) {
        layers = { subject: e.partial.subject, plateRefused: refused, box: e.partial.box, size: e.partial.size };
        depthNote = `the filled background was refused as a picture of its own (${clip(e.message.replace(/ \(the subject layer.*$/, ''), 140)}); it is used as the far layer, where the moving subject hides most of the filled hole`;
      } else depthNote = `${clip(e.message, 180)}: filmed as one layer`;
    }
    if (layers) {
      subject = readFileSync(join(MEDIA_DIR, layers.subject));
      plate = readFileSync(layers.plateRefused || join(MEDIA_DIR, layers.plate));
    }
    job.stage = `filming the ${RIGS[rig].label}`;
    // the subject file is the crop at `box` of the working-size picture (`size`), the same size the plate is
    const r = await rigFilm({ plate: plate || readFileSync(path), subject, box: layers?.box || null, size: layers?.size || null, rig, seconds, look, format, source: source === 'agent' ? 'agent' : 'looks', note: `${RIGS[rig].label} on ${basename(path)}` });
    if (r.depth === 'two layers' && !r.parallax.ok) throw new Error(`the two layers moved together (relative ${r.parallax.relative}); no depth to show. The film is ${r.file}`);
    return { file: r.file, rig, label: RIGS[rig].label, seconds: r.seconds, frames: r.frames, look, depth: r.depth, parallax: r.parallax || null, depthNote, subject: layers?.subject || null, matte: layers?.matte || null, ms: r.ms };
  });
}
// cardSeconds: what this job used on the machines so far (card-ledger.js), read when the job is looked at
const view = j => ({ id: j.id, kind: j.kind, what: j.describe, status: j.status, stage: j.stage, progress: +j.progress.toFixed(2), result: j.result, error: j.error, partial: j.partial || null, notice: j.notice || null, origin: j.origin || null, card: j.status === 'queued' ? null : jobCardSeconds(j.id) });
const started = (j, what) => ({ ...view(j), replyToUser: `${what} — not finished yet. It is job ${j.id}; it appears on the shelf when done${j.notice ? `. ${j.notice}` : ''}.` });

// ── a camera take becomes a film (docs/WORLD-TO-FILM-OUTLINE.md step 4) ─────────────────────────────────────────

const TAKE_ID_RE = /^take-[0-9a-f]{8}$/;
const CONTROL_MAX_FRAMES = 121, CONTROL_FPS = 24, PIECE_OVERLAP = 12, FROM_TAKE_MAX_SECONDS = 30;
/** The folder a rendered camera take left (take-render.js): color.mp4, clay.mp4, depth.mp4, take.json. */
export function takeFolder(take) {
  const id = String(take || '').trim();
  if (!TAKE_ID_RE.test(id)) throw Object.assign(new Error('take must be a rendered take id like "take-69bb621c" (POST /api/worlds/takes)'), { status: 400 });
  const dir = join(DATA_DIR, 'creations', id);
  for (const f of ['color.mp4', 'depth.mp4']) if (!existsSync(join(dir, f))) throw Object.assign(new Error(`take ${id} has no ${f} (render it with the colour and depth passes)`), { status: 404 });
  return { id, dir };
}

/**
 * Repaint a camera take as a film: Wan 2.2 Fun Control 5B on a worker's card follows the take's depth video (where
 * things are and how the camera moves) and takes its look from a reference picture — the take's own first colour frame,
 * or an anchor picture from the shelf (a restyled screenshot, as in Dan Kieft's method). One run makes at most 5 s
 * (121 frames at 24 fps); `start` picks where in the take. The result is measured twice before it goes on the shelf:
 * it must move (MOTION_MIN) and it must follow the take (followScore against the depth video it was given).
 */
/**
 * A reference picture that is both the shot and the cast member: a one-second, reference-free pass of the shot gives
 * a realistic first frame; the take's own page, drawn with and without its characters, says where the character
 * stands; the figure Wan drew there is erased (each row blended from the street either side) and the cast member's
 * cut-out (U²-Net) is placed there, dimmed toward the night street's light. Falls back to the bare cast picture,
 * saying why, when any step cannot be done.
 */
/**
 * Where the city's character stands in a take, for the composed reference. With no start given, the film begins at
 * the first moment the character is fully in view (firstFullView). The page's picture at that moment must agree with
 * the take's own depth frame there (boxAgrees): a take rendered before walkers were timed by the take has them
 * elsewhere. Returns {box, from, moved, why} — box null with why when it cannot be used.
 */
async function locateCast({ job, t, site, from, startGiven, seconds }) {
  let takeJson; try { takeJson = JSON.parse(readFileSync(join(t.dir, 'take.json'), 'utf8')); } catch { return { box: null, from, why: 'the take has no take.json' }; }
  const slug = String(site || takeJson.site || '').replace(/^\/?sites\//, '').replace(/\/.*$/, '');
  if (!slug) return { box: null, from, why: 'the take does not say which page it was filmed in (pass site)' };
  job.stage = 'finding where the character stands';
  try { refreshCityKit(slug); } catch (e) { console.error('[looks] city kit refresh:', e.message); }
  const times = startGiven ? [from] : Array.from({ length: Math.max(1, Math.min(40, Math.floor((seconds - 0.5) / 0.25) + 1)) }, (_, i) => +(i * 0.25).toFixed(2));
  let line; try { line = await figureTimeline({ url: `http://127.0.0.1:${PORT}/sites/${slug}/`, take: takeJson, times, aspect: takeJson.aspect || '16:9', thumb: true }); }
  catch (e) { return { box: null, from, why: `could not open the page (${clip(e.message, 120)})` }; }
  const candidates = startGiven ? (line[0].box ? [line[0]] : []) : fullViews(line);
  if (!candidates.length) return { box: null, from, why: startGiven ? `no character in view at ${from} s` : 'the character is never fully in view in this take' };
  // The take's own depth frame must show the character there: a take rendered before walkers were timed by the take
  // has them elsewhere, and the take's traffic (not repeatable, so not drawn while measuring) may pass in front of them.
  // Candidates are tried in time order; the first the take agrees with starts the film.
  const takeThumb = at => new Promise((res, rej) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', join(t.dir, 'depth.mp4'), '-frames:v', '1', '-vf', 'scale=160:90,format=gray', '-f', 'rawvideo', 'pipe:1']);
    const parts = []; p.stdout.on('data', c => parts.push(c)); p.on('error', rej); p.on('close', code => code === 0 ? res(Buffer.concat(parts)) : rej(new Error(`ffmpeg ${code}`)));
  }).catch(() => null);
  let last = null;
  for (const c of candidates) {
    const tt = await takeThumb(c.t);
    if (!tt || tt.length !== 160 * 90) return { box: c.box, from: c.t, moved: !startGiven && c.t !== from };   // nothing to compare with: trust the page
    last = boxAgrees(c.thumb, tt, c.box);
    if (last.ok) return { box: c.box, from: c.t, moved: !startGiven && c.t !== from };
  }
  return { box: null, from, why: `the take never shows the character where the page draws them (difference ${last?.diff} in their box at the last moment tried, limit ${last?.limit}): something stands in front of them, or the take was rendered before characters were timed by the take — render it again` };
}

/**
 * The walker a first Wan pass drew near `box` (fractions of the frame): U^2-Net on a crop around the box, the piece under
 * the box's middle kept, grown 3 px. Returns { mask (W*H, 1 = walker), box (pixels) } or { note } when it is not found.
 */
async function walkerInFrame({ job, worker, outDir, px, W, H, box }) {
  const cx0 = Math.max(0, Math.floor((box.x - box.w * 1.5) * W)), cx1 = Math.min(W, Math.ceil((box.x + box.w * 2.5) * W));
  const cy0 = Math.max(0, Math.floor((box.y - box.h * 0.2) * H)), cy1 = Math.min(H, Math.ceil((box.y + box.h * 1.6) * H));
  const cw = cx1 - cx0, ch = cy1 - cy0;
  if (cw < 16 || ch < 16) return { note: 'the box is too small to look for the walker' };
  const crop = await sharp(px, { raw: { width: W, height: H, channels: 3 } }).extract({ left: cx0, top: cy0, width: cw, height: ch }).png().toBuffer();
  const r = await runOnWorker(worker, { id: `${job.id}-walker`, kind: 'matte', spec: {}, files: { 'image.png': crop }, purpose: 'the walker in the reference pass' }, { outDir: join(outDir, 'walker-matte'), timeoutMs: 300_000 });
  const m = r.outputs.find(o => o.name === 'mask.png');
  if (!m) return { note: 'the worker sent no matte' };
  const soft = await sharp(readFileSync(m.path)).greyscale().resize(cw, ch, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
  const point = [((box.x + box.w / 2) * W - cx0) / cw, ((box.y + box.h / 2) * H - cy0) / ch];
  const fm = finishMask(Uint8Array.from(soft, v => (v > 127 ? 1 : 0)), cw, ch, { point, minShare: 0.005, maxShare: 0.6 });
  if (!fm.ok) return { note: `no walker found near the box (${fm.reason})` };
  const grown = morph(fm.mask, cw, ch, 3);
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (grown[y * cw + x]) mask[(y + cy0) * W + x + cx0] = 1;
  const mb = maskBox(fm.mask, cw, ch);
  if (!mb || mb.h < box.h * H * 0.5) return { note: 'the matte found something much smaller than the walker' };
  return { mask, box: { x: mb.x + cx0, y: mb.y + cy0, w: mb.w, h: mb.h } };
}

async function castSceneReference({ job, outDir, w, h, worker, control, castPath, located, spec }) {
  const bare = async why => ({ bytes: await coverPng(readFileSync(castPath), w, h), how: 'the cast picture as it is', why });
  if (!located?.box) return bare(located?.why || 'no character found in the take');
  const fb = { box: located.box };
  // the first second of the shot, with no reference
  job.stage = `${worker.name}: a first second of the shot, to build the reference`;
  const ctl1 = join(outDir, 'control-ref.mp4');
  await runCmd('ffmpeg', ['-v', 'error', '-y', '-i', control, '-frames:v', '25', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', ctl1]);
  let first;
  try {
    const r = await runOnWorker(worker, { id: `${job.id}-ref`, kind: 'control', spec: { ...spec, frames: 25 }, files: { 'control.mp4': readFileSync(ctl1) }, purpose: `reference pass for ${job.id}` },
      { outDir: join(outDir, 'ref-pass'), onProgress: s => { job.stage = `${worker.name}: reference pass: ${s}`; }, timeoutMs: 1_200_000 });
    const c = r.outputs.find(o => o.name === 'clip.mp4'); if (!c) return bare('the reference pass made no clip');
    first = join(outDir, 'ref-first.png');
    await runCmd('ffmpeg', ['-v', 'error', '-y', '-i', c.path, '-frames:v', '1', first]);
  } catch (e) { return bare(`the reference pass failed (${clip(e.message, 160)})`); }
  // the cast member, cut out
  job.stage = 'cutting the cast member out of their picture';
  let cutPath;
  try { const lw = await layersWork({ id: `${job.id}-cut` }, castPath, { plate: 'fill', source: 'from-take' }); cutPath = join(MEDIA_DIR, lw.subject); } catch (e) { return bare(`could not cut the cast member out (${clip(e.message, 160)})`); }
  // compose at the film's size
  const base = await sharp(first).resize(w, h, { fit: 'cover' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = base.info.width, H = base.info.height, b = fb.box;
  let px = base.data;
  // Where Wan really drew the walker: it does not follow the depth box exactly (film 5 drew it larger and lower, and a
  // box erase left its legs under the cast member). The matte of a crop around the box, pointed at the box's middle,
  // gives the walker's own pixels: those are filled from the street around them, and she stands on its feet.
  const fig0 = await walkerInFrame({ job, worker, outDir, px, W, H, box: b }).catch(e => ({ note: `walker matte failed (${clip(e.message, 120)})` }));
  let place;
  if (fig0.mask) {
    px = Buffer.from(fillHole(rgbImage(W, H, new Uint8ClampedArray(px)), fig0.mask).d);
    place = { feetY: (fig0.box.y + fig0.box.h) / H, h: fig0.box.h / H, cx: (fig0.box.x + fig0.box.w / 2) / W };
  } else {
    // fallback: blend each row across the depth box from the street either side
    const bx0 = Math.max(0, Math.floor((b.x - b.w * 0.15) * W)), bx1 = Math.min(W - 1, Math.ceil((b.x + b.w * 1.15) * W)), by0 = Math.max(0, Math.floor((b.y - b.h * 0.08) * H)), by1 = Math.min(H, Math.ceil((b.y + b.h * 1.04) * H));
    for (let y = by0; y < by1; y++) for (let x = bx0 + 1; x < bx1; x++) { const u = (x - bx0) / (bx1 - bx0); for (let c = 0; c < 3; c++) px[(y * W + x) * 3 + c] = Math.round(px[(y * W + bx0) * 3 + c] * (1 - u) + px[(y * W + bx1) * 3 + c] * u); }
    place = { feetY: b.feetY, h: b.h * 1.08, cx: b.cx };
  }
  const trimmed = await sharp(cutPath).trim().toBuffer();
  const figH = Math.max(8, Math.round(place.h * H));
  const fig = await sharp(trimmed).resize({ height: figH }).modulate({ brightness: 0.75 }).png().toBuffer();
  const fm = await sharp(fig).metadata();
  const bytes = await sharp(px, { raw: { width: W, height: H, channels: 3 } }).composite([{ input: fig, left: Math.round(place.cx * W - fm.width / 2), top: Math.round(place.feetY * H - figH) }]).png().toBuffer();
  writeFileSync(join(outDir, 'cast-reference.png'), bytes);
  return { bytes, how: `the cast member placed where their character stands, in a first pass of this shot (${fig0.mask ? 'on the walker Wan drew, found by its matte' : `on the depth box; ${fig0.note}`})`, box: b };
}

export function startFromTake({ take, prompt, anchor = null, start = null, seconds = 5, format = '16:9', steps, seed, look = null, series = null, cast = null, grade = true, sound = true, bed = null, hit = false, site = null, source = 'api' }) {
  const S = requireSeries(series), C = requireCast(cast);
  // with a cast member and no picture given, the reference is composed: the cast member placed where their character
  // stands in a first, reference-free pass of this very shot ('cast'). The bare studio picture as reference turned the
  // whole film into a drawing (series match 0.90 → 0.74); the composed one kept it real (0.93) — 2026-12-05.
  const castRef = C[0] && castReference(C[0]) ? castReference(C[0]) : null;
  if (!anchor && castRef) anchor = 'cast';
  const what = String(prompt || '').trim();
  if (what.length < 3) throw Object.assign(new Error('say what the film should look like (prompt): the place, light, style'), { status: 400 });
  if (look && !LOOKS[look]) throw unknownLook(look);
  const t = takeFolder(take);
  // anchor: a shelf picture whose look to follow, 'take' = the take's own colour frame, 'none' = the prompt alone
  const anchorMode = !anchor || anchor === 'none' ? 'none' : anchor === 'take' ? 'take' : anchor === 'cast' ? (castRef ? 'cast' : 'none') : 'file';
  const anchorPath = anchorMode === 'file' ? shelfFile(anchor) : null;
  if (anchorPath && isVideo(anchorPath)) throw Object.assign(new Error('anchor must be a picture'), { status: 400 });
  const [w, h] = MOTION_SIZES[format] || MOTION_SIZES['16:9'];
  const secs = Math.max(1, Math.min(FROM_TAKE_MAX_SECONDS, Number(seconds) || 5));
  const startGiven = start != null && start !== '';
  let from = Math.max(0, Number(start) || 0);
  const pieceSeed = Number.isInteger(seed) ? seed : Math.floor(Math.random() * 2 ** 31);   // one seed for every piece
  return enqueue('from-take', `${t.id} as a film: ${clip(what, 80)}`, async job => {
    const info = await probe(join(t.dir, 'depth.mp4'));
    // with a cast member, find where (and, with no start given, when) the character stands first: the film may begin later
    const located = anchorMode === 'cast' ? await locateCast({ job, t, site, from, startGiven, seconds: info.seconds }) : null;
    if (located?.box) from = located.from;
    if (from >= info.seconds - 0.2) throw new Error(`start ${from} s is past the end of the take (${info.seconds.toFixed(2)} s)`);
    const total = Math.max(5, Math.round(Math.min(secs, info.seconds - from) * CONTROL_FPS));
    const plan = planPieces(total, { max: CONTROL_MAX_FRAMES, overlap: PIECE_OVERLAP });
    const picked = await pickWorker('control');
    if (!picked.worker) throw new Error(`no machine can film a take right now (${picked.why}); it needs Wan 2.2 Fun Control 5B on a worker's card`);
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    job.stage = 'cutting the control video';
    // the whole stretch of depth once, at the film's size and rate; pieces are cut from it by frame number
    const control = join(outDir, 'control.mp4');
    const vf = `fps=${CONTROL_FPS},scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`;
    await runCmd('ffmpeg', ['-v', 'error', '-y', '-ss', String(from), '-i', join(t.dir, 'depth.mp4'), '-vf', vf, '-frames:v', String(total), '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', control]);
    let refBytes = null, castScene = null;
    if (anchorMode === 'file') refBytes = await coverPng(readFileSync(anchorPath), w, h);
    else if (anchorMode === 'cast') {
      const sp0 = withSeries(what + castPrompt(C), null, S);
      castScene = await castSceneReference({ job, outDir, w, h, worker: picked.worker, control, castPath: shelfFile(castRef), located,
        spec: { prompt: sp0.prompt, ...(sp0.negative ? { negative: `static, still image, blurry, low quality, distorted, morphing, melting, text, watermark, ${sp0.negative}` } : {}), width: w, height: h, seed: pieceSeed, ...(steps ? { steps: Number(steps) } : {}) } });
      refBytes = castScene.bytes;
    }
    else if (anchorMode === 'take') {
      const first = join(outDir, 'first-colour.png');
      await runCmd('ffmpeg', ['-v', 'error', '-y', '-ss', String(from), '-i', join(t.dir, 'color.mp4'), '-frames:v', '1', first]);
      refBytes = await coverPng(readFileSync(first), w, h);
    }
    const pieces = [], drifts = [];
    let genSeconds = 0, workerSeconds = 0, detail = {};
    for (let k = 0; k < plan.length; k++) {
      const pc = plan[k], tag = plan.length > 1 ? ` piece ${k + 1} of ${plan.length}` : '';
      const ctl = join(outDir, `control-${k + 1}.mp4`);
      // a piece may run past the take's end (4n+1 frames): the last depth frame is held for the rest
      await runCmd('ffmpeg', ['-v', 'error', '-y', '-i', control, '-vf', `trim=start_frame=${pc.start},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${pc.frames}`, '-frames:v', String(pc.frames), '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', ctl]);
      // later pieces take their look from the piece before, at the first instant they share with it
      let ref = refBytes;
      if (k > 0) {
        const prev = pieces[k - 1], at = pc.start - prev.start;
        const f = join(outDir, `ref-${k + 1}.png`);
        await runCmd('ffmpeg', ['-v', 'error', '-y', '-i', prev.path, '-vf', `select=eq(n\\,${at})`, '-frames:v', '1', f]);
        ref = readFileSync(f);
      }
      if (ref) writeFileSync(join(outDir, `ref-used-${k + 1}.png`), ref);
      job.stage = `${picked.worker.name}: sending the take${tag}`;
      const sp = withSeries(what + castPrompt(C), null, S);
      const r = await runOnWorker(picked.worker, { id: `${job.id}-control-${k + 1}`, kind: 'control', spec: { prompt: sp.prompt, ...(sp.negative ? { negative: `${'static, still image, blurry, low quality, distorted, morphing, melting, text, watermark'}, ${sp.negative}` } : {}), frames: pc.frames, width: w, height: h, seed: pieceSeed, ...(steps ? { steps: Number(steps) } : {}) },
        files: { ...(ref ? { 'ref.png': ref } : {}), 'control.mp4': readFileSync(ctl) }, purpose: `film from take ${t.id}${tag}: ${clip(what, 100)}` },
        { outDir: join(outDir, `piece-${k + 1}`), onProgress: (s, p) => { job.stage = `${picked.worker.name}${tag}: ${s}`; job.progress = Math.min(0.85, (k + Math.min(1, Number(p) || 0)) / plan.length * 0.85); }, timeoutMs: 2_400_000 });
      const out = r.outputs.find(o => o.name === 'clip.mp4');
      if (!out) throw new Error(`the worker finished${tag} without a clip`);
      pieces.push({ path: out.path, start: pc.start, frames: pc.frames });
      detail = r.receipt.detail || {}; genSeconds += detail.generateSeconds || 0; workerSeconds += r.seconds || 0;
      if (k > 0) {
        // the look across the join: both pieces painted the same instants of the take
        const prev = pieces[k - 1], shared = prev.start + prev.frames - pc.start;
        const a = (await greyFrames(prev.path)).slice(-shared), b = (await greyFrames(out.path)).slice(0, shared);
        drifts.push({ join: k, sharedFrames: shared, ...overlapDrift(a, b) });
      }
    }
    job.stage = plan.length > 1 ? 'joining the pieces' : 'finishing';
    const film = join(outDir, 'film.mp4');
    await crossfadeJoin(pieces, film, { overlap: PIECE_OVERLAP, fps: CONTROL_FPS, total });
    job.stage = 'checking that it moves, follows the take and keeps its look';
    const motion = await measureMotion(film);
    const follow = followScore(await greyFrames(control), await greyFrames(film));
    if (motion.overall < MOTION_MIN) throw new Error(`the film barely moves (difference ${motion.overall} of at least ${MOTION_MIN}); not put on the shelf. It is in ${outDir}`);
    if (!follow.ok) throw new Error(`the film does not follow the take (change maps agree ${follow.follow}, against ${follow.baseline} for the take played backwards; needs ≥ ${FOLLOW.min} and a margin of ${FOLLOW.margin}); not put on the shelf. It is in ${outDir}`);
    // the look across joins is reported, not yet a gate: LOOK's limit is not calibrated on real films
    const broken = drifts.filter(d => !d.ok);
    const lookNote = broken.length ? `the look may change at ${broken.map(d => `join ${d.join} (difference ${d.diff}, limit ${d.limit})`).join(', ')}` : null;
    const anchorLabel = anchorMode === 'file' ? basename(anchorPath) : anchorMode === 'take' ? "the take's colour frame" : anchorMode === 'cast' ? `${castScene?.how}${castScene?.why ? ` (${castScene.why})` : ''}` : 'none (prompt only)';
    // a series grades the whole film with one LUT (grade.cube beside it), so every piece and join shares one colour
    let finalFilm = film, graded = null;
    if (S && grade !== false) { job.stage = `grading to ${S.name}`; graded = await gradeToSeries(film, S, join(outDir, 'film-graded.mp4')); finalFilm = graded.out; }
    let soundPass = null;
    if (sound !== false) { job.stage = 'laying the sound'; soundPass = await addSoundPass(finalFilm, join(outDir, 'film-sound.mp4'), { prompt: what, bed, hitAt: hit ? 0.1 : null }); finalFilm = join(outDir, 'film-sound.mp4'); }
    const params = { engine: detail.engine || 'wan2.2-fun-control-5b', take: t.id, start: from, frames: total, pieces: plan.length, size: `${w}x${h}`, steps: detail.steps, seed: pieceSeed, anchor: anchorLabel, castReference: castScene?.box ? 'cast-reference.png' : null, paintedOn: picked.worker.name, motion: motion.overall, follow: follow.follow, folder: outDir, joins: drifts };
    if (graded) Object.assign(params, { graded: true, matchBefore: graded.before.score, matchAfter: graded.after.score });
    if (soundPass) params.sound = soundPass.bed;
    const made = shelveClip(readFileSync(finalFilm), { op: 'from-take', note: what, params, source: source === 'agent' ? 'agent' : 'looks' });
    let styled = null;
    if (look) { job.stage = `finishing in ${LOOKS[look].label}`; styled = await convertVideo(join(DATA_DIR, 'video', made), { look, source: 'looks', note: `${LOOKS[look].label}: ${what}` }); }
    const styleMatch = S ? await matchPath(S, join(DATA_DIR, 'video', styled?.file || made)).catch(e => ({ error: e.message })) : null;
    return { file: styled?.file || made, film: made, styled: styled?.file || null, take: t.id, series: S?.id || null, styleMatch, sound: soundPass && { bed: soundPass.bed, why: soundPass.why }, grade: graded ? { before: graded.before, after: graded.after, cube: basename(graded.cube) } : null, start: from, seconds: +(total / CONTROL_FPS).toFixed(2), frames: total, pieces: plan, joins: drifts, size: [w, h], seed: pieceSeed, steps: detail.steps,
      anchor: anchorLabel, startMoved: located?.moved ? `the film starts at ${from} s, the first moment the character is fully in view` : null, follow, movement: motion, lookNote, generateSeconds: +genSeconds.toFixed(1), workerSeconds: +workerSeconds.toFixed(1), paintedOn: picked.worker.name, folder: outDir };
  });
}

// ── cast references: one picture → a set of views (docs/WORLD-TO-FILM-OUTLINE.md §12) ──────────────────────────
const VIEW_SECONDS = 5, VIEW_COUNT = 6;
const SHEET_PASSES = Math.max(1, Math.min(5, Number(process.env.CAST_SHEET_PASSES) || 3)), VIEW_TARGET = 10, PANEL_HEIGHT = 1024, FRONT_TRIES = 4;
/** Picked frames that differ from their neighbours: mean grey difference on a 96 px copy, as measureMotion uses. */
async function distinctness(paths) {
  const greys = [];
  for (const p of paths) greys.push(await sharp(p).resize(96, 96, { fit: 'fill' }).greyscale().raw().toBuffer());
  const d = [];
  for (let i = 1; i < greys.length; i++) { let s = 0; for (let k = 0; k < greys[i].length; k++) s += Math.abs(greys[i][k] - greys[i - 1][k]); d.push(+(s / greys[i].length).toFixed(1)); }
  return d;
}
/** One sheet page: the views side by side on grey, each labelled. */
async function composeSheet(paths, labels, outPath) {
  const tw = 360, th = 480, cols = Math.min(paths.length, 3), rows = Math.ceil(paths.length / cols), pad = 16, lh = 30;
  const W = cols * (tw + pad) + pad, H = rows * (th + lh + pad) + pad, layers = [];
  for (let i = 0; i < paths.length; i++) {
    const x = pad + (i % cols) * (tw + pad), y = pad + Math.floor(i / cols) * (th + lh + pad);
    layers.push({ input: await sharp(paths[i]).resize(tw, th, { fit: 'contain', background: '#d9d9d9' }).png().toBuffer(), left: x, top: y });
    // labels drawn by Skia: this machine's sharp renders SVG with no fonts, so the SVG labels every sheet had were blank
    const { createCanvas } = createRequire(import.meta.url)('@napi-rs/canvas');
    const lc = createCanvas(tw, lh), lx = lc.getContext('2d');
    lx.fillStyle = '#f2f2f2'; lx.fillRect(0, 0, tw, lh); lx.fillStyle = '#222'; lx.font = '18px "Segoe UI", Arial, sans-serif';
    lx.fillText(String(labels[i] || '').slice(0, 44), 4, 21);
    layers.push({ input: lc.toBuffer('image/png'), left: x, top: y + th + 2 });
  }
  await sharp({ create: { width: W, height: H, channels: 3, background: '#f2f2f2' } }).composite(layers).png().toFile(outPath);
  return outPath;
}
/**
 * Reference views for a cast entry. A character or product: its picture (painted first from its description, in the
 * series look, when it has none) is set turning by Wan 2.2 on fraymus-home with the camera orbiting a still subject;
 * VIEW_COUNT frames at even steps are its views. A location: three empty plates painted on one seed from three angles.
 * The views and a sheet page go on the shelf; the entry records them; every maker given `cast` uses its first view.
 */
export function startCastViews({ cast, source = 'api' }) {
  const c = getCast(cast);
  if (!c) throw Object.assign(new Error(`no cast entry "${cast}"`), { status: 404 });
  const S = getSeries(c.series);
  return enqueue('generate', `views of ${c.name}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    const subject = c.kind === 'product' ? `the ${c.answers.what || c.name}` : c.kind === 'character' ? 'the person' : 'the place';
    if (c.kind === 'location') {
      const angles = ['wide establishing view', 'view from the left side', 'view from the right side'], seed = Math.floor(Math.random() * 2 ** 31);
      const items = angles.map(a => { const w = withSeries(`empty location plate, ${c.description}, ${a}, nobody in it`, 'people, person, crowd, character, text, watermark', S); return { prompt: w.prompt, negative: w.negative, width: 1216, height: 704, steps: 26, seed }; });
      job.stage = 'painting the plates';
      const got = (await paint(items, `plates of ${c.name}`, job)).filter(r => r.ok);
      if (!got.length) throw new Error('no plate could be painted');
      const sheet = join(MEDIA_DIR, `${Date.now()}-${randomUUID().slice(0, 8)}.png`);
      await composeSheet(got.map(g => g.path), angles, sheet);
      noteMedia(basename(sheet), 'sheet', [`${c.name}: location plates`, { cast: c.id, series: c.series }], { source: 'looks' });
      const entry = setCastViews(c.id, { picture: basename(got[0].path), views: got.map(g => basename(g.path)), sheet: basename(sheet) });
      return { cast: c.id, kind: c.kind, views: entry.views, sheet: entry.sheet, distinct: await distinctness(got.map(g => g.path)) };
    }
    // a character or product with no picture of its own: turnaround sheets painted as one picture each, cut into
    // panels, every panel read by the vision model and kept only when it matches the description
    let picture = c.picture ? join(c.picture.endsWith('.mp4') ? join(DATA_DIR, 'video') : MEDIA_DIR, c.picture) : null;
    if (!picture || !existsSync(picture)) return castSheets(c, job, outDir);
    const picked = await pickWorker('i2v');
    if (!picked.worker) throw new Error(`no machine can turn the picture (${picked.why}); the views need Wan 2.2 on a worker's card`);
    const [w, h] = c.kind === 'character' ? MOTION_SIZES['9:16'] : MOTION_SIZES['1:1'];
    const start = await coverPng(readFileSync(picture), w, h, { realFace: c.realPerson, consent: c.realPerson ? !!c.consent?.given : false });
    const prompt = `The camera slowly orbits a full circle around ${subject}, who stays completely still in the same pose. ${c.description}. Plain background, steady even light, the same outfit and look from every side.`;
    job.stage = `${picked.worker.name}: turning ${c.name}`;
    const r = await runOnWorker(picked.worker, { id: `${job.id}-i2v`, kind: 'i2v', spec: { prompt, negative: 'the person moves, walking, gesturing, changing clothes, morphing, melting, extra limbs, blurry, text', seconds: VIEW_SECONDS, width: w, height: h }, files: { 'start.png': start }, purpose: `views of ${c.name}` },
      { outDir, onProgress: (st, p) => { job.stage = `${picked.worker.name}: ${st}`; job.progress = Math.min(0.85, Number(p) || 0); }, timeoutMs: 2_400_000 });
    const out = r.outputs.find(o => o.name === 'clip.mp4');
    if (!out) throw new Error('the worker finished without a clip');
    job.stage = 'picking the views';
    const info = await probe(out.path), views = [];
    for (let i = 0; i < VIEW_COUNT; i++) {
      const t = (info.seconds - 0.05) * i / (VIEW_COUNT - 1), name = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
      await runCmd('ffmpeg', ['-v', 'error', '-y', '-ss', t.toFixed(3), '-i', out.path, '-frames:v', '1', join(MEDIA_DIR, name)]);
      noteMedia(name, 'cast-view', [`${c.name}: view ${i + 1} of ${VIEW_COUNT}`, { cast: c.id, series: c.series, at: +t.toFixed(2) }], { source: 'looks' });
      views.push(name);
    }
    const distinct = await distinctness(views.map(v => join(MEDIA_DIR, v)));
    if (distinct.filter(d => d > 6).length < 2) throw new Error(`the camera did not turn around ${c.name} (${distinct.join(', ')}: the views are nearly the same picture); give the cast entry no picture to have views painted as a turnaround sheet, or more photographs`);
    const sheet = join(MEDIA_DIR, `${Date.now()}-${randomUUID().slice(0, 8)}.png`);
    await composeSheet(views.map(v => join(MEDIA_DIR, v)), views.map((_, i) => `${c.name} · view ${i + 1}`), sheet);
    noteMedia(basename(sheet), 'sheet', [`${c.name}: reference sheet`, { cast: c.id, series: c.series }], { source: 'looks' });
    const entry = setCastViews(c.id, { picture: basename(picture), views, sheet: basename(sheet) });
    // views that barely differ mean the model did not turn the subject: say so, keep them anyway
    const turned = distinct.filter(d => d > 6).length;
    return { cast: c.id, kind: c.kind, picture: entry.picture, views: entry.views, sheet: entry.sheet, distinct, turned: `${turned} of ${distinct.length} steps changed the view`, paintedOn: picked.worker.name, generateSeconds: r.receipt.detail?.generateSeconds };
  });
}

/** Turnaround sheets → checked panels → the cast entry's views (see turnaround.js for why). */
async function castSheets(c, job, outDir) {
  const kept = [], rejected = [], sheets = [];
  const facings = () => new Set(kept.filter(k => k.role === 'body').map(k => k.facing));
  // a character's body views: single front portraits (one person per picture, which SDXL paints reliably) and then the
  // turn below for the other angles; the sheets only add head-and-shoulders views. Five live runs on 2026-12-05 showed
  // four-up body sheets rarely give the same person facing away.
  if (c.kind === 'character') {
    const fp = frontPrompt(c), base = Math.floor(Math.random() * 2 ** 31);
    job.stage = 'painting front portraits';
    const got = await paint(Array.from({ length: FRONT_TRIES }, (_, i) => ({ prompt: fp.prompt, negative: fp.negative, width: fp.width, height: fp.height, steps: fp.steps, seed: base + i })), `front portraits of ${c.name}`, job);
    for (let i = 0; i < got.length; i++) {
      const r = got[i];
      if (!r?.ok) { rejected.push({ pass: 'front', role: 'body', problems: [`not painted: ${r?.error || 'no result'}`] }); continue; }
      job.stage = `checking front portrait ${i + 1} of ${got.length}`;
      const bytes = readFileSync(r.path), { seen, note } = await readView(bytes);
      const verdict = seen ? judgeView(seen, c.description, { kind: c.kind, role: 'body' }) : { ok: false, problems: [note] };
      const facing = facingOf(seen);
      if (verdict.ok) {
        noteMedia(basename(r.path), 'cast-view', [`${c.name}: body view, ${facing} (portrait)`, { cast: c.id, series: c.series, role: 'body', facing, pass: 'front', seed: base + i }], { source: 'looks' });
        kept.push({ name: basename(r.path), role: 'body', facing, seen, from: 'portrait' });
      } else rejected.push({ pass: 'front', role: 'body', panel: basename(r.path), facing, problems: verdict.problems });
    }
  }
  const sheetRoles = c.kind === 'character' ? ['head'] : ['body', 'head'];
  for (let pass = 1; pass <= (c.kind === 'character' ? 0 : SHEET_PASSES); pass++) {
    if (kept.length >= VIEW_TARGET && facings().size >= 3) break;
    if (c.kind === 'character' && pass > 1 && kept.filter(k => k.role === 'body' && k.facing === 'front').length >= 1 && kept.length >= 4) break;
    const seed = Math.floor(Math.random() * 2 ** 31), plan = sheetPrompts(c).filter(s => sheetRoles.includes(s.role));
    job.stage = `painting turnaround sheet ${pass} of up to ${SHEET_PASSES}`;
    const got = await paint(plan.map(({ role, ...it }) => ({ ...it, seed })), `turnaround of ${c.name}`, job);
    for (let s = 0; s < plan.length; s++) {
      const r = got[s];
      if (!r?.ok) { rejected.push({ pass, role: plan[s].role, problems: [`not painted: ${r?.error || 'no result'}`] }); continue; }
      sheets.push(basename(r.path));
      const { data, info } = await sharp(r.path).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const figs = splitFigures(data, info.width, info.height);
      if (figs.length < 2) { rejected.push({ pass, role: plan[s].role, sheet: basename(r.path), problems: [`only ${figs.length} figure(s) could be told apart in the sheet`] }); continue; }
      for (let f = 0; f < figs.length; f++) {
        // a run wider than ~two-fifths of the sheet is several people run together (one panel held three heads)
        if (figs[f].x1 - figs[f].x0 > info.width * 0.42) { rejected.push({ pass, role: plan[s].role, sheet: basename(r.path), problems: ['several figures run together in one panel'] }); continue; }
        const lo = f > 0 ? Math.round((figs[f - 1].x1 + figs[f].x0) / 2) : 0, hi = f < figs.length - 1 ? Math.round((figs[f].x1 + figs[f + 1].x0) / 2) : info.width - 1;
        const box = cropBox(figs[f], info.width, info.height, { aspect: plan[s].role === 'body' ? 0.5 : 0.8, lo, hi });
        const scale = PANEL_HEIGHT / info.height;
        const panel = await sharp(r.path).extract(box).resize(Math.round(box.width * scale), PANEL_HEIGHT, { kernel: 'lanczos3' }).png().toBuffer();
        job.stage = `checking panel ${f + 1} of ${figs.length} (${plan[s].role}, sheet ${pass})`;
        const { seen, note } = await readView(panel);
        const verdict = seen ? judgeView(seen, c.description, { kind: c.kind, role: plan[s].role }) : { ok: false, problems: [note] };
        const facing = facingOf(seen);
        if (verdict.ok) {
          const name = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
          writeFileSync(join(MEDIA_DIR, name), panel);
          noteMedia(name, 'cast-view', [`${c.name}: ${plan[s].role} view, ${facing}`, { cast: c.id, series: c.series, role: plan[s].role, facing, pass, seed }], { source: 'looks' });
          kept.push({ name, role: plan[s].role, facing, seen });
        } else {
          const name = `rejected-${pass}-${plan[s].role}-${f + 1}.png`;
          writeFileSync(join(outDir, name), panel);
          rejected.push({ pass, role: plan[s].role, panel: name, facing, problems: verdict.problems });
        }
      }
    }
  }
  // the turn: SDXL rarely paints the same person facing away, but Wan turns a person in place well (measured
  // 2026-12-05: front → three-quarter → back → side in one 5 s clip, same coat, 7 of 9 frames passed). The best
  // full-body front view is padded (never cropped: cropping cut her head off) and turned; frames that pass are kept.
  // ONE person: the portrait whose colours match the description most exactly; the other portraits are different
  // people (2026-12-05: four portraits, four faces) and stay out of the set, kept aside as alternatives
  let alternates = [];
  if (c.kind === 'character') {
    const portraits = kept.filter(k => k.from === 'portrait').map(k => ({ k, score: colourExactness(k.seen, c.description) + (k.facing === 'front' ? 1 : 0) }));
    portraits.sort((a, b) => b.score - a.score);
    alternates = portraits.slice(1).map(x => x.k.name);
    for (const a of alternates) kept.splice(kept.findIndex(k => k.name === a), 1);
  }
  const turnFrom = kept.find(k => k.from === 'portrait') || kept.find(k => k.role === 'body' && k.facing === 'front') || kept.find(k => k.role === 'body');
  let turn = null;
  if (c.kind === 'character' && turnFrom) {
    const picked = await pickWorker('i2v');
    if (!picked.worker) turn = { skipped: `no machine can turn the view (${picked.why})` };
    else {
      const [w, h] = MOTION_SIZES['9:16'], src = sharp(join(MEDIA_DIR, turnFrom.name));
      const { data: px } = await src.clone().extract({ left: 0, top: 0, width: 4, height: 4 }).raw().toBuffer({ resolveWithObject: true });
      const startPng = await src.resize(w, h, { fit: 'contain', background: { r: px[0], g: px[1], b: px[2] } }).png().toBuffer();
      const greyOf = async buf => sharp(buf).resize(96, 96, { fit: 'fill' }).greyscale().raw().toBuffer();
      const seenGreys = [await greyOf(startPng)];
      const tooClose = g => seenGreys.some(s => { let d = 0; for (let i = 0; i < g.length; i++) d += Math.abs(g[i] - s[i]); return d / g.length < 6; });
      const got = [], dupes = { n: 0 };
      // two turns, one each way, with a motion-only prompt (turnPrompt: the description in the prompt made Wan barely
      // turn and change clothes mid-turn) and a new seed each round; another round while no side or back view came out
      // (2026-12-06: fixed seeds made Jinwei, Lan and Quinn fail the same way on every retry)
      // turnRounds: another round only while no side or back view came out; a failed round keeps what came before
      const rounds = await turnRounds({ maxRounds: TURN_ATTEMPTS, runRound: async attempt => {
      const before = got.length;
      try {
      for (const way of ['left', 'right']) {
        const tag = attempt ? `${way}-${attempt + 1}` : way;
        job.stage = `${picked.worker.name}: turning ${c.name} to the ${way}${attempt ? ` (round ${attempt + 1})` : ''}`;
        const r = await runOnWorker(picked.worker, { id: `${job.id}-turn-${tag}`, kind: 'i2v', spec: { prompt: turnPrompt(way, c.description), negative: 'camera movement, zoom, walking away, changing clothes, different person, morphing, melting, extra limbs, blurry, text', seconds: 5, width: w, height: h, seed: turnSeed(job.id, way, attempt) }, files: { 'start.png': startPng }, purpose: `turn of ${c.name}` },
          { outDir: join(outDir, `turn-${tag}`), onProgress: st => { job.stage = `${picked.worker.name}: turning ${c.name} to the ${way}${attempt ? ` (round ${attempt + 1})` : ''}: ${st}`; }, timeoutMs: 2_400_000 });
        const clipOut = r.outputs.find(o => o.name === 'clip.mp4');
        if (!clipOut) continue;
        const secs = (await probe(clipOut.path)).seconds;
        for (let k = 1; k < 9; k++) {
          const at = (secs - 0.05) * k / 8, png = join(outDir, `turn-${tag}-${k}.png`);
          await runCmd('ffmpeg', ['-v', 'error', '-y', '-ss', at.toFixed(3), '-i', clipOut.path, '-frames:v', '1', png]);
          const bytes = readFileSync(png), grey = await greyOf(bytes);
          if (tooClose(grey)) { dupes.n++; continue; }
          job.stage = `checking turn frame ${k} of 8 (${way})`;
          const { seen, note } = await readView(bytes);
          const verdict = seen ? judgeView(seen, c.description, { kind: c.kind, role: 'body' }) : { ok: false, problems: [note] };
          const facing = facingOf(seen);
          if (!verdict.ok) { rejected.push({ pass: `turn-${tag}`, role: 'body', panel: basename(png), facing, problems: verdict.problems }); continue; }
          seenGreys.push(grey);
          const name = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
          writeFileSync(join(MEDIA_DIR, name), bytes);
          noteMedia(name, 'cast-view', [`${c.name}: body view, ${facing} (turn ${way})`, { cast: c.id, series: c.series, role: 'body', facing, pass: `turn-${tag}`, at: +at.toFixed(2) }], { source: 'looks' });
          kept.push({ name, role: 'body', facing, seen, from: 'turn' }); got.push(facing);
        }
      }
      } catch (e) { e.partial = got.slice(before); throw e; }
      return got.slice(before);
      } });
      turn = { from: turnFrom.name, kept: got.length, nearDuplicates: dupes.n, facings: [...new Set(got)], rounds: rounds.rounds, ...(rounds.error ? { roundError: rounds.error } : {}) };
    }
  }
  writeFileSync(join(outDir, 'views.json'), JSON.stringify({ cast: c.id, description: c.description, kept, rejected, sheets, turn, alternates }, null, 1));
  const body = kept.filter(k => k.role === 'body');
  const minFacings = c.kind === 'product' ? 2 : 3;
  if (kept.length < 3 || facings().size < minFacings) {
    const why = [...new Set(rejected.flatMap(r => r.problems))].slice(0, 4).join('; ');
    throw new Error(`only ${kept.length} view(s) of ${c.name} matched the description, facing ${[...facings()].join(', ') || 'nothing'} (need ${minFacings} directions); rejected because: ${why || 'no reason recorded'}. The rejected panels are in data/creations/${job.id}`);
  }
  const ordered = [...body.sort((a, b) => ['front', 'three-quarter', 'side', 'back', 'other'].indexOf(a.facing) - ['front', 'three-quarter', 'side', 'back', 'other'].indexOf(b.facing)), ...kept.filter(k => k.role !== 'body')];
  const sheet = join(MEDIA_DIR, `${Date.now()}-${randomUUID().slice(0, 8)}.png`);
  await composeSheet(ordered.slice(0, 12).map(k => join(MEDIA_DIR, k.name)), ordered.slice(0, 12).map(k => `${k.role} · ${k.facing}`), sheet);
  noteMedia(basename(sheet), 'sheet', [`${c.name}: reference sheet`, { cast: c.id, series: c.series }], { source: 'looks' });
  const front = ordered.find(k => k.facing === 'front') || ordered[0];
  // `picture` stays what a person supplied (none here): the front view is views[0], which every maker reads first
  const entry = setCastViews(c.id, { views: [front.name, ...ordered.filter(k => k !== front).map(k => k.name)], sheet: basename(sheet) });
  return { cast: c.id, kind: c.kind, front: front.name, views: entry.views, sheet: entry.sheet, kept: kept.length, rejected: rejected.length,
    facings: [...facings()], turn, alternates, reasons: [...new Set(rejected.flatMap(r => r.problems))].slice(0, 8), folder: `data/creations/${job.id}` };
}

// ── realistic short films: plan shots → storyboard stills → each still brought to life → joined, graded, sound ──
/**
 * Join shot clips with short cross-fades (they share size and frame rate: all Wan 2.2 at one format). With `target`
 * the joined film is conformed to exactly that length (last frame held, or the end cut with a fade): each cross-fade
 * eats `fade` seconds, which is how Last Tram's record said 10.13 s while the file held 9.46 s. A conform that does not
 * land within CONFORM_TOLERANCE is an error. Returns { seconds (measured on disk), conform }.
 */
async function joinShots(paths, durations, out, { fade = 0.35, target = null } = {}) {
  const joined = target ? out.replace(/\.mp4$/i, '-joined.mp4') : out;
  if (paths.length === 1) copyFileSync(paths[0], joined);
  else {
    let chain = '', last = '[0:v]', off = 0;
    for (let i = 1; i < paths.length; i++) {
      off += durations[i - 1] - fade;
      const lab = i === paths.length - 1 ? '[v]' : `[x${i}]`;
      chain += `${last}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${off.toFixed(3)}${lab};`;
      last = lab;
    }
    await runCmd('ffmpeg', ['-y', '-v', 'error', ...paths.flatMap(pth => ['-i', pth]), '-filter_complex', chain.replace(/;$/, ''), '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', joined]);
  }
  if (!target) return { seconds: await probeDuration(out), conform: null };
  const c = await conformLength(joined, out, target);
  if (!c.ok) throw new Error(`the joined film is ${c.after} s and ${target} s were asked (conform missed by more than ${CONFORM_TOLERANCE} s)`);
  return { seconds: c.after, conform: c };
}
const STILL_SIZES = { '16:9': [1216, 704], '9:16': [704, 1216], '1:1': [1024, 1024] };

/**
 * A realistic short film. New: a writer plans shots (checked; up to 3 tries with the reasons), every shot's still is
 * painted first as a storyboard. With storyboardOnly the job stops there for a person to look; `from` (that job's id)
 * continues it, `redo` (shot numbers) repaints those stills first. Then each still is set moving by Wan 2.2 on the
 * worker, the clips are joined with cross-fades, graded to the series and given a sound bed from the request.
 */
export function startShortFilm({ request, seconds = 20, format = '16:9', series = null, cast = null, storyboardOnly = false, from = null, redo = [], seed = null, sound = true, autoFix = true, source = 'api' }) {
  let saved = null;
  if (from) {
    const pf = join(DATA_DIR, 'creations', String(from).replace(/[^a-z0-9-]/gi, ''), 'plan.json');
    if (!existsSync(pf)) throw Object.assign(new Error(`no storyboard "${from}" to continue`), { status: 404 });
    saved = JSON.parse(readFileSync(pf, 'utf8'));
    ({ request, format, series, cast } = saved);
  }
  const what = String(request || '').trim();
  if (what.length < 5) throw Object.assign(new Error('say what the film is about (request)'), { status: 400 });
  const S = requireSeries(series), C = requireCast(cast);
  const secs = Math.max(FILM_MIN, Math.min(FILM_MAX, Number(saved?.seconds || seconds) || 20));
  if (!STILL_SIZES[format]) throw Object.assign(new Error('format must be 16:9, 9:16 or 1:1'), { status: 400 });
  const redoSet = new Set((Array.isArray(redo) ? redo : [redo]).map(Number).filter(n => n >= 1));
  return enqueue('motion', `short film: ${clip(what, 80)}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    let plan = saved?.plan || null, tries = [];
    if (!plan) {
      let feedback = '';
      for (let attempt = 1; attempt <= 3 && !plan; attempt++) {
        job.stage = `planning the shots (try ${attempt})`;
        const raw = await chatOllama(shotMessages(what, secs, { cast: C, feedback }), { format: 'json', temperature: 0.6, maxTokens: 2400, priority: 'goal', label: 'looks:short-film', timeoutMs: 180_000 });
        const c = checkShots(raw, secs);
        tries.push({ attempt, problems: c.problems });
        if (!c.problems.length) plan = c.plan; else feedback = c.problems.slice(0, 4).join('; ');
      }
      if (!plan) throw new Error(`the shot plan was refused three times: ${tries.at(-1).problems.join('; ')}`);
    }
    // storyboard: every shot's still, on one base seed, in the photoreal recipe + series + cast (+ its LoRA)
    const base = Number.isInteger(seed) ? seed : (saved?.seed ?? Math.floor(Math.random() * 2 ** 31));
    const [sw, sh] = STILL_SIZES[format];
    const stills = saved?.stills ? [...saved.stills] : [], castChecks = saved?.castChecks ? [...saved.castChecks] : [];
    const todo = plan.shots.map((_, i) => i).filter(i => !stills[i] || redoSet.has(i + 1) || !existsSync(join(MEDIA_DIR, stills[i])));
    // a redone shot whose last film showed another face (filmed[i].face.verdict different or mixed): the still must show the person's own face,
    // or the motion model invents one when they turn (Last Tram shot 3 asked for "her face in the reflection of the window")
    const faceFirst = C.find(x => x.kind === 'character');
    const needFaceMissing = [];
    // …and, from the first render (2026-12-07, longer character films), a shot that turns the person toward the camera:
    // its still must show the face, or the motion model invents one mid-turn (shot-presence.js)
    const faceKnown = faceFirst && refsOf(faceFirst).length >= MIN_REFS;
    const needFace = new Set(todo.filter(i => faceKnown && ((redoSet.has(i + 1) && ['different', 'lookalike'].includes(saved?.filmed?.[i]?.face?.verdict)) || shotNeeds(plan.shots[i], faceFirst).face)));
    // the setting each face-repair still must keep: read from the still it replaces (the shot's own scene)
    const keepScene = new Map();
    for (const i of todo) if (needFace.has(i) && stills[i] && existsSync(join(MEDIA_DIR, stills[i]))) { const r = await readScene(readFileSync(join(MEDIA_DIR, stills[i]))); if (r.scene) keepScene.set(i, r.scene); }
    if (todo.length) {
      const items = todo.map(i => { const pic = needFace.has(i) ? `${plan.shots[i].picture}. ${faceFirst.name} faces the camera, her face clearly visible` : plan.shots[i].picture;
        const rp = recipePrompt('photoreal', withFraming(pic)); const sp = withSeries(rp.prompt + castPrompt(C, { weights: true }), [rp.negative, castNegative(C), needFace.has(i) ? 'back turned, seen from behind, face hidden, face only in a reflection, close-up of feet, boots only, legs only, cropped head' : ''].filter(Boolean).join(', '), S);
        return { prompt: sp.prompt, negative: sp.negative, width: sw, height: sh, steps: 28, seed: base + i + (redoSet.has(i + 1) ? 7919 * (1 + (saved?.redos || 0)) : 0), ...castLoraFields(C) }; });
      job.stage = `painting the storyboard (${todo.length} still${todo.length === 1 ? '' : 's'})`;
      const got = await paint(items, `storyboard: ${clip(what, 60)}`, job);
      got.forEach((r, k) => { if (!r.ok) throw new Error(`shot ${todo[k] + 1}'s still could not be painted: ${r.error}`); stills[todo[k]] = basename(r.path); });
      // with a cast: every new still is checked against the person's description and repainted (up to twice) when it
      // drifts — shot 2 of the first Mara film had her in a red raincoat (2026-12-05)
      const person = C.find(x => x.kind === 'character');
      if (person) {
        // with face references (looks.cast_faces) the face is checked too: a still with a clearly different face is
        // repainted like a wrong coat; a face too small to judge is noted, never acted on
        const refs = faceReady().ready ? refsOf(person) : [], faceOf = new Map(), others = refs.length ? otherCastFaces(person.id) : [];
        const castProblems = async (file, mustShowFace = false, shot = -1) => {
          const { seen, note } = await readView(readFileSync(join(MEDIA_DIR, file)));
          const problems = seen ? judgeView(seen, person.description, { kind: 'character', role: 'head' }).problems.filter(pr => !/people in the panel/.test(pr)) : [note];
          // a shot that names the person starts with them in view (the people count is not judged otherwise: stills
          // may hold several people, or none in an establishing shot)
          if (seen && shot >= 0 && shotNeeds(plan.shots[shot], person).inView && Number(seen.people) === 0) problems.push(`${person.name} is not in the still: a shot that names them must start with them in view`);
          if (refs.length >= MIN_REFS) {
            const v = faceVerdict((await faceFeatures([join(MEDIA_DIR, file)]).catch(e => [{ error: e.message }]))[0], refs, { others });
            faceOf.set(file, v);
            if (mustShowFace && v.verdict !== 'match' && v.verdict !== 'different') problems.push(`${person.name}'s face must be visible and recognisable in this still (${v.verdict.replace('_', ' ')}${v.score != null ? `, ${v.score}` : ''})`);
            if (v.verdict === 'different') problems.push(`a different face from ${person.name}'s (${v.score} against the reference close-ups)`);
            if (v.verdict === 'lookalike' && !mustShowFace) problems.push(`the face looks as much like ${v.like} as like ${person.name} (${v.why})`);
          }
          if (keepScene.has(shot)) {
            const { scene } = await readScene(readFileSync(join(MEDIA_DIR, file)));
            const agree = sceneAgrees(scene, keepScene.get(shot));
            if (!agree.ok) problems.push(...agree.problems);
          }
          return problems;
        };
        for (let k = 0; k < todo.length; k++) {
          const i = todo[k];
          job.stage = `checking shot ${i + 1}'s still against ${person.name}`;
          if (k === 0) needFaceMissing.length = 0;
          // the face first (match > uncertain > too small > none), then the picture's own problems; a reading the vision
          // model failed to give is the checker's fault, not the picture's (it once tied a boots-only still with a good one)
          const FACE_RANK = { match: 0, uncertain: 1, too_small: 2, different: 4, no_face: 3, no_references: 3 };
          const rank = (file, problems) => (needFace.has(i) ? (FACE_RANK[faceOf.get(file)?.verdict] ?? 3) * 100 : 0) + problems.filter(pr => !/^no reading/.test(pr)).length;
          let best = { file: stills[i], problems: await castProblems(stills[i], needFace.has(i), i) }; best.rank = rank(best.file, best.problems);
          for (let retry = 1; retry <= (needFace.has(i) ? 3 : 2) && best.rank > 0; retry++) {
            job.stage = `repainting shot ${i + 1} (${clip(best.problems[0], 60)})`;
            const [r] = await paint([{ ...items[k], seed: items[k].seed + 104729 * retry }], `storyboard shot ${i + 1}, try ${retry + 1}`, job);
            if (!r?.ok) break;
            const problems = await castProblems(basename(r.path), needFace.has(i), i), score = rank(basename(r.path), problems);
            if (score < best.rank) best = { file: basename(r.path), problems, rank: score };
          }
          stills[i] = best.file; castChecks[i] = { shot: i + 1, ok: !best.problems.length, problems: best.problems, ...(faceOf.has(best.file) ? { face: faceOf.get(best.file) } : {}) };
          if (needFace.has(i) && faceOf.get(best.file)?.verdict !== 'match') needFaceMissing.push({ shot: i + 1, still: best.file, face: faceOf.get(best.file)?.verdict || 'not read' });
        }
      }
    }
    const sheet = join(MEDIA_DIR, `${Date.now()}-${randomUUID().slice(0, 8)}.png`);
    await composeSheet(stills.map(s => join(MEDIA_DIR, s)), plan.shots.map((s, i) => `${i + 1} · ${s.seconds} s · ${clip(s.motion, 26)}`), sheet);
    noteMedia(basename(sheet), 'storyboard', [`${plan.title}: storyboard`, { shots: plan.shots.length, seconds: plan.seconds }], { source: 'looks' });
    writeFileSync(join(outDir, 'plan.json'), JSON.stringify({ request: what, format, series: S?.id || null, cast: C.map(c => c.id), seconds: secs, seed: base, plan, stills, castChecks, redos: (saved?.redos || 0) + (redoSet.size ? 1 : 0), tries }, null, 1));
    if (needFaceMissing.length && !storyboardOnly) throw Object.assign(new Error(`not filmed: ${needFaceMissing.map(m => `shot ${m.shot}'s new still does not show ${faceFirst.name}'s face clearly enough to check (${m.face.replace('_', ' ')})`).join('; ')}, and filming it would give another face again. The storyboard is ${basename(sheet)}; change the shot's picture or continue with from: "${job.id}" and redo: [${needFaceMissing.map(m => m.shot).join(', ')}]`), { partial: { storyboard: basename(sheet), stills, castChecks } });
    if (storyboardOnly) return { id: job.id, title: plan.title, storyboard: basename(sheet), stills, castChecks, shots: plan.shots, replaced: plan.replaced, next: `look at the storyboard; continue with from: "${job.id}" (add redo: [shot numbers] to repaint some first)` };
    // motion: each still set moving on the worker's card
    const picked = await pickWorker('i2v');
    if (!picked.worker) throw new Error(`no machine can bring the stills to life (${picked.why}); the storyboard is ${basename(sheet)}`);
    const [w, h] = MOTION_SIZES[format], clips = [], durations = [], moves = [];
    // shots already filmed for this storyboard (same still, not redone) are reused: a continuation re-made two
    // finished shots, about six minutes of card time (2026-12-05)
    const filmed = saved?.filmed || [];
    const person = C.find(x => x.kind === 'character'), faceRefs = person && faceReady().ready ? refsOf(person) : [], faceChecks = [], faceOthers = faceRefs.length ? otherCastFaces(person.id) : [];
    const planFile = join(outDir, 'plan.json'), savePlan = () => { try { const pj = JSON.parse(readFileSync(planFile, 'utf8')); pj.filmed = filmed; writeFileSync(planFile, JSON.stringify(pj, null, 1)); } catch (e) { console.error('[looks] short film plan:', e.message); } };
    // multi-take (2026-12-07): when the next shot continues this one, this take's last frame is face-checked; if it passed,
    // the next take is a Wan 2.2 Fun InP bridge from that frame to the next shot's checked still (takeKind)
    const checkLastFrame = async (clip, i) => {
      const f = await lastFrame(clip, join(outDir, `last-${i + 1}.png`));
      if (!f) return { lastFrame: null };
      if (faceRefs.length < MIN_REFS) return { lastFrame: f, lastFrameOk: true };
      const [r] = await faceFeatures([f]).catch(e => [{ error: e.message }]);
      const v = faceVerdict(r, faceRefs, { others: faceOthers });
      const bad = v.verdict === 'different' || v.verdict === 'lookalike';
      return { lastFrame: f, lastFrameOk: !bad, lastFrameWhy: bad ? `${v.verdict === 'lookalike' ? `a look-alike of ${v.like}` : 'a different face'} (${v.score})` : null, face: v.verdict };
    };
    let prevTake = null;
    for (let i = 0; i < plan.shots.length; i++) {
      const s = plan.shots[i];
      const prior = filmed[i];
      if (prior && prior.still === stills[i] && existsSync(prior.clip) && !redoSet.has(i + 1)) {
        const info = await probe(prior.clip);
        clips.push(prior.clip); durations.push(info.seconds); moves.push({ ...prior.move, reused: true });
        if (prior.face) faceChecks.push({ ...prior.face, reused: true });
        prevTake = plan.shots[i + 1]?.continues ? await checkLastFrame(prior.clip, i) : null;
        continue;
      }
      job.stage = `shot ${i + 1} of ${plan.shots.length}: ${picked.worker.name} bringing it to life`;
      job.progress = 0.2 + 0.65 * i / plan.shots.length;
      const start = await coverPng(readFileSync(join(MEDIA_DIR, stills[i])), w, h, {});
      const mp = motionPrompts(`${s.motion}. ${s.picture}` + castPrompt(C)), asked = { ...mp, ...withSeries(mp.prompt, mp.negative, S) };
      // the face in motion: Wan cannot load the LoRA, so only the start picture holds the likeness. Shot 3 of Last Tram
      // turned Mara toward the camera with another woman's face (0.15 against her references) while every clothes check
      // passed. A shot whose judged frames are a different face is filmed once more on a new seed; the better is kept.
      let tk = takeKind(s, i, prevTake, { bridge: false }), bridgeWorker = null;
      if (s.continues && prevTake?.lastFrame) { const bw = await pickWorker('bridge'); bridgeWorker = bw.worker; tk = takeKind(s, i, prevTake, { bridge: !!bw.worker }); }
      const from = tk.kind === 'bridge' ? await coverPng(readFileSync(prevTake.lastFrame), w, h, {}) : null;
      const filmOnce = async (seed, tag) => {
        const r = await runOnWorker(tk.kind === 'bridge' ? bridgeWorker : picked.worker, { id: `${job.id}-shot${i + 1}${tag}`, kind: tk.kind, spec: { prompt: asked.prompt, negative: asked.negative, seconds: s.seconds, width: w, height: h, seed }, files: tk.kind === 'bridge' ? { 'start.png': from, 'end.png': start } : { 'start.png': start }, purpose: `short film shot ${i + 1}${tk.kind === 'bridge' ? ' (continues the last take)' : ''}` },
          { outDir: join(outDir, `shot-${i + 1}${tag}`), onProgress: st => { job.stage = `shot ${i + 1} of ${plan.shots.length}: ${st}`; }, timeoutMs: 2_400_000 });
        const out = r.outputs.find(o => o.name === 'clip.mp4');
        if (!out) throw new Error(`shot ${i + 1}: the worker finished without a clip`);
        const info = await probe(out.path);
        let face = null;
        if (faceRefs.length >= MIN_REFS) {
          job.stage = `checking ${person.name}'s face in shot ${i + 1}`;
          const frames = await sampleFrames(out.path, info.seconds, join(outDir, `faces-${i + 1}${tag}`));
          const res = frames.length ? await faceFeatures(frames.map(f => f.path)).catch(e => frames.map(() => ({ error: e.message }))) : [];
          face = { shot: i + 1, seed, ...summarise(res.map(r => faceVerdict(r, faceRefs, { others: faceOthers }))) };
        }
        return { path: out.path, seconds: info.seconds, face };
      };
      let take = await filmOnce(base + i, '');
      if (take.face && (take.face.verdict === 'different' || take.face.verdict === 'lookalike')) {
        job.stage = `shot ${i + 1}: ${take.face.verdict === 'lookalike' ? 'a face too close to another cast member' : 'a different face'} (${take.face.min}), filming it again`;
        const again = await filmOnce(base + i + 7907, '-b');
        const worse = f => f.different + (f.lookalike || 0) - f.match;   // a look-alike frame counts against a take like a different face
        take = worse(again.face) < worse(take.face) ? { ...again, face: { ...again.face, refilmed: true } } : { ...take, face: { ...take.face, refilmed: true, keptFirst: true } };
        // measured on Last Tram shot 3: two seeds, both another woman — the still showed her turned away, so the motion
        // model had no face to keep and invented one. A new seed cannot fix that; a still with her face in it can.
        const stillFace = castChecks[i]?.face?.verdict;
        if (take.face.verdict === 'different' && stillFace !== 'match') take.face.fix = `the face is not in shot ${i + 1}'s still${stillFace ? ` (${stillFace.replace('_', ' ')})` : ''}, so the motion model invents one when ${person.name} turns: repaint that still with the face visible (redo: [${i + 1}]) and continue`;
      }
      if (take.face) faceChecks.push(take.face);
      const m = await measureMotion(take.path);
      clips.push(take.path); durations.push(take.seconds); moves.push({ shot: i + 1, motion: m.overall, drift: m.drift, still: m.overall < MOTION_MIN, take: tk.kind, takeWhy: tk.why });
      filmed[i] = { still: stills[i], clip: take.path, move: moves.at(-1), face: take.face }; savePlan();
      prevTake = plan.shots[i + 1]?.continues ? await checkLastFrame(take.path, i) : null;
    }
    job.stage = 'joining the shots';
    let film = join(outDir, 'film.mp4');
    const joined = await joinShots(clips, durations, film, { target: secs });
    let graded = null, soundPass = null;
    if (S) { job.stage = `grading to ${S.name}`; graded = await gradeToSeries(film, S, join(outDir, 'film-graded.mp4')); film = graded.out; }
    // the finished short is a deliverable: its bed goes to the delivery level (−14 LUFS), not the −23 ambience level
    if (sound !== false) { job.stage = 'laying the sound'; soundPass = await addSoundPass(film, join(outDir, 'film-sound.mp4'), { prompt: `${what} ${plan.shots.map(s => s.picture).join(' ')}`, hitAt: null, loudness: 'web' }); film = join(outDir, 'film-sound.mp4'); }
    // the length recorded is the one on disk after every pass, and it must still be the one asked
    const onDisk = await probeDuration(film);
    if (Math.abs(onDisk - secs) > CONFORM_TOLERANCE) throw new Error(`the finished film is ${onDisk.toFixed(3)} s and ${secs} s were asked`);
    const made = shelveClip(readFileSync(film), { op: 'short-film', note: `${plan.title}: ${what}`, params: { shots: plan.shots.length, seconds: +onDisk.toFixed(3), askedSeconds: secs, clipSeconds: +durations.reduce((a, b) => a + b, 0).toFixed(2), conform: joined.conform && { before: joined.conform.before, padded: joined.conform.padded, trimmed: joined.conform.trimmed }, loudness: soundPass?.loudness ? { integrated: soundPass.loudness.measured?.integrated ?? null, target: soundPass.loudness.target.I, ok: soundPass.loudness.ok } : null, storyboard: basename(sheet), series: S?.id || null, sound: soundPass?.bed || null, paintedOn: picked.worker.name, folder: outDir }, source: source === 'agent' ? 'agent' : 'looks' });
    const styleMatch = S ? await matchPath(S, join(DATA_DIR, 'video', made)).catch(e => ({ error: e.message })) : null;
    // A shot whose film shows another face because its still never showed hers (`fix` above) is repaired without a
    // person: the same film is continued with redo on those shots — their stills repainted with her face visible, only
    // those shots filmed again, every other shot reused. Once: the follow-up runs with autoFix off.
    const fixShots = faceChecks.filter(f => f.fix && !f.reused).map(f => f.shot);
    let faceFix = null;
    if (fixShots.length && autoFix !== false && !storyboardOnly) {
      try { const next = startShortFilm({ from: job.id, redo: fixShots, seed, sound, autoFix: false, source }); faceFix = { job: next.id, shots: fixShots, note: `repainting shot${fixShots.length > 1 ? 's' : ''} ${fixShots.join(', ')} with ${person.name}'s face visible and filming ${fixShots.length > 1 ? 'them' : 'it'} again as ${next.id}; this film is kept as it is` }; }
      catch (e) { faceFix = { error: e.message, shots: fixShots }; console.error('[looks] short film face fix:', e.message); }
    }
    return { file: made, title: plan.title, storyboard: basename(sheet), stills, castChecks, shots: plan.shots, moves, faceFix, stillShots: moves.filter(m => m.still).map(m => m.shot), faceChecks, faceDrift: faceChecks.filter(f => f.verdict === 'different').map(f => f.shot), faceMixed: faceChecks.filter(f => f.verdict === 'mixed').map(f => f.shot), sound: soundPass && { bed: soundPass.bed, why: soundPass.why }, styleMatch, folder: `data/creations/${job.id}` };
  });
}

/** Lay a sound pass (ambience bed, optional opening hit, ducking under any voice) under a clip on the shelf. */
export function startSound({ file, prompt = '', bed = null, hit = false, source = 'api' }) {
  const path = shelfFile(file);
  if (!isVideo(path)) throw Object.assign(new Error('give a video clip from the shelf'), { status: 400 });
  if (bed && !BEDS[bed]) throw Object.assign(new Error(`bed must be one of ${Object.keys(BEDS).join(', ')}`), { status: 400 });
  return enqueue('convert', `sound for ${file}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    job.stage = 'laying the sound';
    const s = await addSoundPass(path, join(outDir, 'with-sound.mp4'), { prompt, bed, hitAt: hit ? 0.1 : undefined });
    const made = shelveClip(readFileSync(join(outDir, 'with-sound.mp4')), { op: 'sound', note: `${s.about}: ${basename(path)}`, params: { from: basename(path), bed: s.bed, why: s.why, hitAt: s.hitAt, ducked: s.ducked }, source: source === 'agent' ? 'agent' : 'looks' });
    return { file: made, from: basename(path), bed: s.bed, about: s.about, why: s.why, hitAt: s.hitAt, ducked: s.ducked, seconds: s.seconds };
  });
}

/**
 * Face references for a character: close-up portraits (with the LoRA when one is trained, so they are one person) on
 * varied scenes, read by the face model; only the largest group whose faces agree is kept (consistentSet). Full-body
 * views cannot serve: their faces are 35–63 px and did not match each other (face-id.js).
 */
const FACE_SCENES = ['plain grey studio backdrop, soft light', 'by a rainy window, evening', 'on a city street at night', 'in a warm kitchen', 'outdoors on an overcast day', 'in a cafe, daylight'];
export function startCastFaces({ cast, source = 'api' }) {
  const c = getCast(cast);
  if (!c) throw Object.assign(new Error(`no cast entry "${cast}"`), { status: 404 });
  if (c.kind !== 'character') throw Object.assign(new Error('face references are for characters'), { status: 400 });
  const ok = faceReady(); if (!ok.ready) throw Object.assign(new Error(ok.why), { status: 503 });
  return enqueue('generate', `face references for ${c.name}`, async job => {
    const guard = bleedGuard(c.description), who = String(c.answers?.presentation || 'person').toLowerCase(), seed = Math.floor(Math.random() * 2 ** 31);
    const items = FACE_SCENES.map((s, i) => { const rp = recipePrompt('photoreal', `head and shoulders portrait photograph, face clearly visible, looking toward the camera, ${c.lora?.token ? `${c.lora.token} ${who}, ` : ''}${c.description}, ${s}`);
      return { prompt: rp.prompt, negative: [rp.negative, 'different person, extra people, text, watermark', ...guard.negative].join(', '), width: 832, height: 1216, steps: 28, seed: seed + i, ...(c.lora?.name ? { lora: c.lora.name, lora_strength: c.lora.strength ?? 0.75 } : {}) }; });
    job.stage = `painting ${items.length} close-ups of ${c.name}`;
    const painted = (await paint(items, `face references for ${c.name}`, job)).filter(r => r.ok);
    if (painted.some(r => r.loraMissing)) throw new Error('the painter did not find the LoRA file, so the close-ups would not be one person');
    job.stage = 'reading the faces';
    const res = await faceFeatures(painted.map(r => r.path));
    const keep = consistentSet(res);
    if (keep.length < MIN_REFS) throw new Error(`only ${keep.length} of ${painted.length} close-ups agree on one face (at least ${MIN_REFS} are needed)${c.lora?.name ? '' : '; without a trained LoRA the image model may paint different people — train one first (looks.cast_train)'}`);
    const faces = { files: keep.map(r => basename(r.path)), features: keep.map(r => r.feature), widths: keep.map(r => Math.round(r.box[2])), withLora: !!c.lora?.name, painted: painted.length,
      thresholds: { match: FACE_MATCH, different: FACE_DIFFERENT, minPx: MIN_FACE_PX }, model: 'SFace 2021dec + YuNet 2023mar (OpenCV Zoo)', madeAt: new Date().toISOString() };
    setCastFaces(c.id, faces);
    return { cast: c.id, kept: faces.files, of: painted.length, dropped: painted.filter(r => !keep.some(k => k.path === r.path)).map(r => basename(r.path)), withLora: faces.withLora };
  });
}

/** Is the person in this picture or clip the cast member? A clip is judged on 6 sampled frames. */
export function startFaceCheck({ cast, file, source = 'api' }) {
  const c = getCast(cast);
  if (!c) throw Object.assign(new Error(`no cast entry "${cast}"`), { status: 404 });
  const refs = refsOf(c);
  if (refs.length < MIN_REFS) throw Object.assign(new Error(`${c.name} has no face references yet: make them first (looks.cast_faces)`), { status: 409, code: 'no_face_references' });
  const ok = faceReady(); if (!ok.ready) throw Object.assign(new Error(ok.why), { status: 503 });
  const path = shelfFile(file);
  return enqueue('convert', `face check: ${file} against ${c.name}`, async job => {
    const others = otherCastFaces(c.id);
    if (!isVideo(path)) { const [r] = await faceFeatures([path]); return { cast: c.id, file: basename(path), ...faceVerdict(r, refs, { others }) }; }
    job.stage = 'sampling frames';
    const info = await probe(path), frames = await sampleFrames(path, info.seconds, join(DATA_DIR, 'creations', job.id));
    const res = await faceFeatures(frames.map(f => f.path));
    const verdicts = res.map((r, i) => ({ t: frames[i].t, ...faceVerdict(r, refs, { others }) }));
    return { cast: c.id, file: basename(path), ...summarise(verdicts), frames: verdicts.map(({ t, verdict, score, width }) => ({ t, verdict, score, width })) };
  });
}

/**
 * A 3-D model made usable elsewhere (model-prep.js): the floor sheet cut away, colour from its source picture baked into
 * every vertex (projected from the angle the picture saw it, found by silhouette against a U²-Net matte), and light
 * versions for games and worlds, each measured by silhouette against the full model. The original is kept.
 */
export function startModelPrep({ file, picture = null, targets = [50000, 20000], source = 'api' }) {
  const modelPath = shelfFile(file);
  if (!/\.glb$/i.test(modelPath)) throw Object.assign(new Error('give a 3-D model (.glb) from the shelf'), { status: 400 });
  const from = picture || mediaMetaFor([basename(modelPath)]).get(basename(modelPath))?.params?.from || null;
  const picPath = from ? shelfFile(from) : null;
  const sizes = [...new Set((Array.isArray(targets) ? targets : [targets]).map(Number).filter(n => n >= 2000 && n <= 300000))].sort((a, b) => b - a).slice(0, 3);
  return enqueue('convert', `game-ready model: ${basename(modelPath)}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    const raw = parseGlb(readFileSync(modelPath));
    job.stage = 'cutting away the floor sheet';
    const cut = removeFloorSheet({ positions: raw.positions, indices: raw.indices });
    let mesh = cut.mesh, colour = { by: 'none', note: 'no source picture is recorded for this model, so it stays clay' };
    if (picPath) {
      job.stage = 'finding the angle the picture saw it from';
      const pic = await sharp(await containPng(readFileSync(picPath), 768, {})).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const img = rgbImage(pic.info.width, pic.info.height, new Uint8ClampedArray(pic.data));
      let figure = null, matteBy = 'backdrop colour';
      const pw = await pickWorker('matte');
      if (pw.worker) {
        try {
          const r = await runOnWorker(pw.worker, { id: `${job.id}-matte`, kind: 'matte', spec: {}, files: { 'image.png': await sharp(Buffer.from(pic.data), { raw: { width: pic.info.width, height: pic.info.height, channels: 3 } }).png().toBuffer() }, purpose: 'model colour matte' }, { outDir, timeoutMs: 300_000 });
          const m = r.outputs.find(o => o.name === 'mask.png');
          if (m) { figure = { mask: await sharp(readFileSync(m.path)).greyscale().resize(pic.info.width, pic.info.height, { fit: 'fill' }).extractChannel(0).raw().toBuffer(), w: pic.info.width, h: pic.info.height }; matteBy = `U^2-Net on ${pw.worker.name}`; }
        } catch (e) { console.error('[looks] model matte:', e.message); }
      }
      const face = facingYaw(img, mesh, { figure });
      const seen = { ...mesh, positions: turned(mesh.positions, face.yaw) };
      mesh = { ...bakeColors(seen, pictureSampler(img, seen, figure ? { figureBox: face.box } : {}).sample), positions: mesh.positions };
      // what the picture never saw: from the mirrored side, else along the surface from the nearest seen colour
      job.stage = 'colouring the sides the picture did not show';
      const hidden = fillUnseen(mesh, seenMask(seen.positions, { indices: mesh.indices }));
      mesh = { ...mesh, colors: hidden.colors };
      colour = { by: 'picture', picture: basename(picPath), seenFrom: face.degrees, silhouette: face.iou, straightOn: face.straightIou, matte: matteBy, hidden: { mirrored: hidden.mirrored, alongSurface: hidden.nearest } };
    }
    const shelve = (m, label, extra) => {
      const name = `${Date.now()}-${randomUUID().slice(0, 8)}.glb`;
      writeFileSync(join(MEDIA_DIR, name), buildGlb(m.positions, m.indices, m.colors || null));
      noteMedia(name, 'model-prep', [`${label}: ${basename(modelPath)}`, { from: basename(modelPath), triangles: m.indices.length / 3, colour: colour.by, ...extra }], { source: source === 'agent' ? 'agent' : 'looks' });
      return name;
    };
    job.stage = 'saving the clean model';
    const clean = shelve(mesh, 'clean model', { floorCut: cut.removedTriangles });
    const light = [];
    for (const target of sizes) {
      job.stage = `making the ${Math.round(target / 1000)}k version`;
      const s = simplify(mesh, target), match = silhouetteMatch(mesh, s.mesh);
      light.push({ file: shelve(s.mesh, `${Math.round(target / 1000)}k model`, { target, silhouette: match }), triangles: s.mesh.indices.length / 3, silhouette: match, bytes: null });
    }
    writeFileSync(join(outDir, 'model-prep.json'), JSON.stringify({ model: basename(modelPath), floor: { cutTriangles: cut.removedTriangles, sheetShare: cut.sheetShare, pieces: cut.droppedPieces }, colour, clean, light }, null, 1));
    return { model: basename(modelPath), triangles: raw.triangles, floor: { cutTriangles: cut.removedTriangles, sheetShare: cut.sheetShare }, colour, clean, cleanTriangles: mesh.indices.length / 3, light };
  });
}

/**
 * Chandra's own character rig (character-rig.js): a two-legged model from the shelf gets a skeleton found from its shape, skin weights
 * smoothed along the mesh, and walk / wave / idle clips, saved as a standard rigged .glb (plays in Blender, game
 * engines and the library viewer). Every clip is posed here and measured: how far the worst triangles stretch.
 * A model that is not two-legged is refused with the reason (UniRig, a trained rigger, takes any shape).
 * startCharacterRig uses UniRig's skeleton whenever a worker can take it (its hips and arms are right where our rules
 * fail: calibrate.mjs, 2026-12-05), falls back to our own rig when none is free or UniRig fails, and says which.
 */
export const RIG_STRETCH_OK = { p995: 1.6, idleMax: 2.0 };
/** Which rigger a character-rig job uses: UniRig's skeleton when a worker can take it now, our own rules otherwise. Pure. */
export function chooseRigEngine({ engine = 'auto', worker = null, why = '' } = {}) {
  if (engine === 'own') return { engine: 'own', why: 'our own rig was asked for' };
  if (worker) return { engine: 'unirig', why: `UniRig on ${worker.name} (${worker.name} is free)` };
  if (engine === 'unirig') return { engine: null, why: `UniRig was asked for and no worker can take it now: ${why}` };
  return { engine: 'own', why: `no worker can run UniRig now (${why || 'none configured'}), so our own rig` };
}
export function startCharacterRig({ file, engine = 'auto', source = 'api' }) {
  const modelPath = shelfFile(file);
  if (!/.glb$/i.test(modelPath)) throw Object.assign(new Error('give a 3-D model (.glb) from the shelf'), { status: 400 });
  if (!['auto', 'own', 'unirig'].includes(engine)) throw Object.assign(new Error('engine is auto, own or unirig'), { status: 400 });
  return enqueue('convert', `rig: ${basename(modelPath)}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    job.stage = 'finding a machine for UniRig';
    const pw = engine === 'own' ? { worker: null, why: '' } : await pickWorker('unirig');
    const pick = chooseRigEngine({ engine, ...pw });
    if (!pick.engine) throw Object.assign(new Error(pick.why), { status: 503 });
    if (pick.engine === 'unirig') {
      try { return { engine: 'unirig', engineWhy: pick.why, ...await unirigWork(job, modelPath, outDir, pw.worker, { clips: true, source }) }; }
      catch (e) {
        if (engine === 'unirig') throw e;
        console.warn('[character-rig] UniRig failed, using our own rig:', e.message);
        return { engine: 'own', engineWhy: `UniRig failed (${String(e.message).slice(0, 200)}), so our own rig`, ...await ownRigWork(job, modelPath, outDir, source) };
      }
    }
    try { return { engine: 'own', engineWhy: pick.why, ...await ownRigWork(job, modelPath, outDir, source) }; }
    catch (e) { e.message = `${e.message} (${pick.why}; UniRig takes any shape when a worker is free)`; throw e; }
  });
}

async function ownRigWork(job, modelPath, outDir, source) {
  const mesh = parseGlb(readFileSync(modelPath));
  job.stage = 'finding the skeleton';
  const sk = findSkeleton(mesh.positions);
  job.stage = 'weighting the mesh to the bones';
  const skin = smoothWeights(skinWeights(mesh.positions, sk), mesh.indices);
  job.stage = 'posing every clip and measuring the stretch';
  // every clip is posed and measured; where the mesh is joined (hands on the hips, feet touching) the clips are fitted
  // to the figure the same way as on UniRig's skeletons (adaptClips): a tearing wave tries the other arm then goes,
  // a tearing walk holds the arms and shortens the stride
  const tried = new Map(), measure = o => {
    const key = JSON.stringify(o); if (tried.has(key)) return tried.get(key).measured;
    const clips = animations(sk, o), measured = {}, poses = [];
    for (const [name, C] of Object.entries(clips)) {
      let worst = { p995: 1, max: 1 };
      for (const i of [0, 3, 6, 9, 12, 15, 18, 21].filter(i => i < C.times.length)) {
        const pose = poseJoints(sk, Object.fromEntries(Object.entries(C.rotations).map(([b, q]) => [b, q[i]])), C.hipsY[i]);
        const posed = skinPositions(mesh.positions, sk, skin, pose), st = stretch(mesh.positions, posed, mesh.indices);
        worst = { p995: Math.max(worst.p995, st.p995), max: Math.max(worst.max, st.max) };
        if (i === 6) poses.push({ name, posed });
      }
      measured[name] = worst;
    }
    tried.set(key, { clips, measured, poses }); return measured;
  };
  const fit = adaptClips(measure), { clips, measured, poses } = tried.get(JSON.stringify(fit.options));
  const ok = measured.walk.p995 <= RIG_STRETCH_OK.p995 && measured.idle.max <= RIG_STRETCH_OK.idleMax;
  job.stage = 'writing the rigged model';
  const name = `${Date.now()}-${randomUUID().slice(0, 8)}.glb`;
  writeFileSync(join(MEDIA_DIR, name), buildRiggedGlb(mesh, sk, skin, clips));
  noteMedia(name, 'rig', [`rigged model (${Object.keys(clips).join(", ")}): ${basename(modelPath)}`, { from: basename(modelPath), bones: Object.keys(sk.joints).length, clips: Object.keys(clips), stretch: measured }], { source: source === 'agent' ? 'agent' : 'looks' });
  // a picture of the rest pose and one frame of each clip, front and side
  const S = 360, nm = normalize(mesh), tiles = [], rows = [{ name: 'rest', posed: mesh.positions }, ...poses];
  const scale = p => { const q = normalize({ ...mesh, positions: p }); return q.positions; };
  for (const [c, r] of rows.entries()) for (const [k, yaw] of [[0, 0], [1, Math.PI / 2]]) {
    const img = renderMesh({ ...nm, positions: r.posed === mesh.positions ? nm.positions : scale(r.posed) }, { w: S, h: S, yaw, pitch: -0.1 });
    tiles.push({ input: await sharp(Buffer.from(img.d), { raw: { width: S, height: S, channels: 3 } }).png().toBuffer(), left: c * S, top: k * S });
  }
  const preview = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
  await sharp({ create: { width: S * rows.length, height: S * 2, channels: 3, background: '#181a20' } }).composite(tiles).png().toFile(join(MEDIA_DIR, preview));
  noteMedia(preview, 'rig-preview', [`rig poses (rest, ${poses.map(p => p.name).join(', ')}): ${basename(modelPath)}`, { from: name }], { source: source === 'agent' ? 'agent' : 'looks' });
  writeFileSync(join(outDir, 'rig.json'), JSON.stringify({ model: basename(modelPath), rigged: name, joints: sk.joints, notes: sk.notes, stretch: measured, ok, fitted: fit.report }, null, 1));
  return { model: basename(modelPath), rigged: name, preview, bones: Object.keys(sk.joints).length, clips: Object.keys(clips), notes: [...sk.notes, ...fit.notes], fitted: fit.report, stretch: measured, ok,
    note: ok ? null : 'the model deforms more than a clean rig should (see stretch): fine for a preview, check it before using it in a game' };
}

/**
 * UniRig (a trained rigger, on a worker's card): any shape gets a predicted skeleton and skin weights. UniRig gives no
 * motion, so for a two-legged figure our walk / wave / idle are retargeted onto its skeleton (bones matched by
 * structure, not position) and every clip is measured with the same stretch measure as our own rig. The original is kept.
 */
export function startUnirig({ file, clips = true, source = 'api' }) {
  const modelPath = shelfFile(file);
  if (!/.glb$/i.test(modelPath)) throw Object.assign(new Error('give a 3-D model (.glb) from the shelf'), { status: 400 });
  return enqueue('convert', `UniRig: ${basename(modelPath)}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    job.stage = 'finding a machine for UniRig';
    const pw = await pickWorker('unirig');
    if (!pw.worker) throw Object.assign(new Error(`UniRig runs on a worker's card and none can take it now: ${pw.why}`), { status: 503 });
    return unirigWork(job, modelPath, outDir, pw.worker, { clips, source });
  });
}
async function unirigWork(job, modelPath, outDir, worker, { clips = true, source = 'api' } = {}) {
  const pw = { worker };
  const r = await runOnWorker(pw.worker, { id: `${job.id}-unirig`, kind: 'unirig', spec: {}, files: { 'model.glb': readFileSync(modelPath) }, purpose: `UniRig ${basename(modelPath)}` },
    { outDir, timeoutMs: 2_400_000, onProgress: (st, p) => { job.stage = `${pw.worker.name}: ${st}`; job.progress = Math.min(0.85, Number(p) || 0); } });
  const made = r.outputs.find(o => o.name === 'rigged.glb');
  if (!made) throw new Error('UniRig returned no rigged model');
  let glb = readFileSync(made.path), retarget = null, measured = null;
  const { json, read } = readGlbChunks(glb);
  const bones = json.skins?.[0]?.joints?.length || 0;
  // two sets of weights on UniRig's skeleton — its own, and ours measured along the surface — each given our clips
  // and measured; the one whose worst clip stretches less is kept, and both measures are reported
  let weights = 'unirig';
  if (clips) {
    job.stage = 'putting walk, wave and idle on its skeleton';
    try {
      const ibm = read(json.skins[0].inverseBindMatrices), shape = mapBiped(json, ibm), our = animations({ height: shape.height });
      const rt = retargetClips(json, ibm, our);
      retarget = { mapped: Object.keys(rt.map), notes: rt.notes };
      const withClips = b => addAnimations(b, rt.animations);
      const judge = b => {
        const v = readSkinnedGlb(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), live = new Float32Array(v.positions.length), out = {};
        const { node } = weldIndex(v.positions), first = new Int32Array(node.length).fill(-1); for (let i = 0; i < node.length; i++) if (first[node[i]] < 0) first[node[i]] = i;
        const tri = Uint32Array.from(v.indices, i => first[node[i]]);
        for (const C of v.skin.clips) { let w = { p995: 1, max: 1, crack: 0 }; for (let k = 0; k < 8; k++) { posedGlb(v, C, (k / 8) * C.duration, live); const st = stretch(v.positions, live, tri); w = { p995: Math.max(w.p995, st.p995), max: Math.max(w.max, st.max), crack: Math.max(w.crack, cracks(v.positions, live)) }; } out[C.name] = w; }
        return out;
      };
      const worst = m => Math.max(...Object.values(m).map(x => x.p995));
      job.stage = "measuring UniRig's weights";
      const theirs = withClips(glb), mTheirs = judge(theirs);
      job.stage = 'weighting along the surface and measuring';
      const mesh = parseGlb(glb), g = geodesicWeights(mesh.positions, mesh.indices, skinBones(json, ibm));
      const geo = withClips(replaceSkinWeights(glb, Uint16Array.from(g.joints), g.weights)), mGeo = judge(geo);
      weights = worst(mGeo) < worst(mTheirs) ? 'surface' : 'unirig';
      glb = weights === 'surface' ? geo : theirs;
      measured = weights === 'surface' ? mGeo : mTheirs;
      retarget.compared = { unirig: mTheirs, surface: mGeo, kept: weights };
      // where the mesh is joined (hands resting on the hips, feet touching) some motions must tear it: the clips are
      // fitted to the figure (character-rig.js adaptClips) — a tearing wave tries the other arm then goes, a tearing
      // walk holds the arms and shortens the stride — and the result says what changed
      {
        job.stage = 'fitting the clips to the figure';
        const base = weights === 'surface' ? replaceSkinWeights(readFileSync(made.path), Uint16Array.from(g.joints), g.weights) : readFileSync(made.path);
        const built = new Map(), build = o => { const k = JSON.stringify(o); if (!built.has(k)) { const b = Object.keys(o).length ? addAnimations(base, retargetClips(json, ibm, animations({ height: shape.height }, o)).animations) : glb; built.set(k, { b, m: Object.keys(o).length ? judge(b) : measured }); } return built.get(k); };
        const fit = adaptClips(o => build(o).m);
        glb = build(fit.options).b; measured = fit.measured;
        Object.assign(retarget, fit.report); retarget.notes.push(...fit.notes);
      }
    } catch (e) { retarget = { mapped: [], notes: [`no clips: ${e.message}`] }; }
  }
  const name = `${Date.now()}-${randomUUID().slice(0, 8)}.glb`;
  writeFileSync(join(MEDIA_DIR, name), glb);
  noteMedia(name, 'unirig', [`UniRig rig${measured ? ' (walk, wave, idle)' : ''}: ${basename(modelPath)}`, { from: basename(modelPath), bones, weights, stretch: measured, machine: pw.worker.name }], { source: source === 'agent' ? 'agent' : 'looks' });
  writeFileSync(join(outDir, 'unirig.json'), JSON.stringify({ model: basename(modelPath), rigged: name, bones, retarget, stretch: measured, worker: r.receipt?.detail || null, seconds: r.seconds }, null, 1));
  return { model: basename(modelPath), rigged: name, bones, machine: pw.worker.name, seconds: r.seconds, weights, clips: measured ? Object.keys(measured) : [], retarget, stretch: measured,
    note: measured && measured.walk && measured.walk.p995 > RIG_STRETCH_OK.p995 ? 'the walk deforms more than a clean rig should (see stretch; retarget.compared has both sets of weights): fine for a preview, check it before using it in a game' : null };
}

/**
 * A character sheet from a 3-D model (phase 2): the model rendered from 10 angles on a studio backdrop, each view on
 * the shelf, and one sheet. With `cast`, the views become that cast member's reference views (its front view the
 * picture) — the same slot a painted turnaround fills, but every angle is the same geometry.
 */
export function startModelSheet({ file, cast = null, repaint = false, description = null, source = 'api' }) {
  const modelPath = shelfFile(file);
  if (!/\.glb$/i.test(modelPath)) throw Object.assign(new Error('give a 3-D model (.glb) from the shelf'), { status: 400 });
  const C = cast ? getCast(cast) : null;
  if (cast && !C) throw Object.assign(new Error(`no cast entry "${cast}"`), { status: 404 });
  // what the figure is, for a repaint: given, else the cast entry's description, else the prompt the model (or the model it was prepared from) was made from
  const meta = mediaMetaFor([basename(modelPath)]).get(basename(modelPath));
  const origin = meta?.params?.from && /\.glb$/i.test(meta.params.from) ? mediaMetaFor([meta.params.from]).get(meta.params.from) : null;
  const about = String(description || C?.description || origin?.prompt || meta?.prompt || '').trim();
  if (repaint && about.length < 8) throw Object.assign(new Error('say what the figure is (description) so the repaint knows what to paint'), { status: 400 });
  return enqueue(repaint ? 'generate' : 'convert', `character sheet of ${basename(modelPath)}`, async job => {
    const mesh = normalize(parseGlb(readFileSync(modelPath)));
    job.stage = 'rendering the turnaround';
    const views = renderViews(mesh), files = [];
    const blank = views.filter(v => v.cover < 0.02);
    if (blank.length) throw new Error(`the model draws as almost nothing from ${blank.map(v => v.name).join(', ')}`);
    // repaint (optional): each view through SDXL over the whole picture, the side it shows said in the prompt; the
    // outline is checked against the render (a repaint that wanders off the geometry is not kept)
    const painter = repaint ? await pickWorker('stills') : null;
    if (repaint && !painter.worker) throw new Error(`no machine can repaint the views right now (${painter.why})`);
    const outline = async buf => { const { data } = await sharp(buf).removeAlpha().resize(160, 200, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true }); const m = new Uint8Array(160 * 200); for (let q = 0; q < m.length; q++) m[q] = Math.abs(data[q * 3] - 214) + Math.abs(data[q * 3 + 1] - 214) + Math.abs(data[q * 3 + 2] - 220) > 60 ? 1 : 0; return m; };
    const overlap = (a, b) => { let x = 0, y = 0; for (let q = 0; q < a.length; q++) { if (a[q] && b[q]) x++; if (a[q] || b[q]) y++; } return y ? x / y : 0; };
    for (const v of views) {
      const name = `${Date.now()}-${randomUUID().slice(0, 8)}.png`;
      let png = await sharp(Buffer.from(v.img.d), { raw: { width: v.img.w, height: v.img.h, channels: 3 } }).png().toBuffer();
      if (repaint) {
        job.stage = `repainting the ${v.name} view`;
        const plan = repaintPlan(v, about);
        try {
          const sent = await inpaintInput(v.img, new Uint8Array(v.img.w * v.img.h).fill(1), 832, 1040);
          const r = await runOnWorker(painter.worker, { id: `${job.id}-v${files.length}`, kind: 'inpaint', spec: { prompt: plan.prompt, negative: plan.negative, denoise: plan.denoise, seed: 4242 + files.length }, files: { 'image.png': sent }, purpose: `character sheet view: ${v.name}` }, { outDir: join(DATA_DIR, 'creations', job.id), timeoutMs: 900_000 });
          const p = r.outputs.find(o => o.name === 'plate.png');
          const painted = p ? await sharp(readFileSync(p.path)).resize(v.img.w, v.img.h, { fit: 'fill' }).png().toBuffer() : null;
          const kept = painted ? overlap(await outline(png), await outline(painted)) : 0;
          v.repaint = { denoise: plan.denoise, outline: +kept.toFixed(3) };
          if (painted && kept >= 0.9) png = painted; else v.repaint.rejected = painted ? 'wandered off the model' : 'not painted';
        } catch (e) { v.repaint = { error: clip(e.message, 160) }; }
      }
      writeFileSync(join(MEDIA_DIR, name), png);
      noteMedia(name, 'model-view', [`${v.name}: ${basename(modelPath)}`, { model: basename(modelPath), angle: v.name, yaw: v.yaw, pitch: v.pitch, coloured: !!mesh.colors, ...(v.repaint ? { repaint: v.repaint } : {}) }], { source: source === 'agent' ? 'agent' : 'looks' });
      files.push({ file: name, angle: v.name, ...(v.repaint ? { repaint: v.repaint } : {}) });
    }
    job.stage = 'laying out the sheet';
    const sheet = join(MEDIA_DIR, `${Date.now()}-${randomUUID().slice(0, 8)}.png`);
    await composeSheet(files.map(f => join(MEDIA_DIR, f.file)), files.map(f => f.angle), sheet);
    noteMedia(basename(sheet), 'model-sheet', [`character sheet: ${basename(modelPath)}`, { model: basename(modelPath), views: files.length, coloured: !!mesh.colors }], { source: source === 'agent' ? 'agent' : 'looks' });
    if (C) setCastViews(C.id, { picture: files[0].file, views: files.map(f => f.file), sheet: basename(sheet) });
    return { model: basename(modelPath), coloured: !!mesh.colors, views: files, sheet: basename(sheet), cast: C?.id || null, note: mesh.colors ? null : 'the model has no colours yet: run looks.model_prep first for a coloured sheet' };
  });
}

/** Edit a shelf clip from plain words (trim, cut, speed, reverse, loop, fade, mute, crop). CPU only, no card. */
export function startEditClip({ file, edit, source = 'api' }) {
  const path = shelfFile(file);
  if (!isVideo(path)) throw Object.assign(new Error('give a video clip from the shelf'), { status: 400 });
  if (!String(edit || '').trim()) throw Object.assign(new Error('say what to change, e.g. "cut the first 3 seconds and fade out"'), { status: 400 });
  return enqueue('convert', `edit ${file}: ${clip(edit, 80)}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    job.stage = 'reading the edit';
    const info = await probe(path);
    const plan = await planEdit(edit, info.seconds);
    job.stage = `editing: ${describeSteps(plan.steps)}`;
    const r = await runEdit(path, plan.steps, join(outDir, 'edited.mp4'));
    writeFileSync(join(outDir, 'edit.json'), JSON.stringify({ from: basename(path), edit, plan, timeline: r.timeline, measured: r.measured, seconds: r.seconds }, null, 1), 'utf8');
    const made = shelveClip(readFileSync(r.out), { op: 'edit', note: `${edit}: ${basename(path)}`, params: { from: basename(path), steps: plan.steps, how: plan.how, seconds: r.seconds }, source: source === 'agent' ? 'agent' : 'looks' });
    return { file: made, from: basename(path), did: describeSteps(plan.steps), how: plan.how, notes: [...plan.notes, ...plan.fixes, ...r.timeline.fixes], seconds: r.seconds, before: r.from.seconds, size: `${r.measured.w}x${r.measured.h}`, sound: r.measured.audio };
  });
}

// ── character LoRA: trained on a cast entry's checked views, then measured against its description alone ──
const LORA_SCENES = ['sitting at a cafe table by a window, daytime', 'walking along a city pavement, overcast afternoon', 'standing in a kitchen, warm evening light'];
export const tokenFor = c => `${String(c.name).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'cast'}_${randomUUID().replace(/-/g, '').slice(0, 4)}`;
/** Training captions: the trigger word, the class, and what changes between views (facing, framing) — never the outfit,
 *  so the LoRA ties the outfit and face to the trigger word. */
export function loraCaption(token, c, view) {
  const who = String(c.answers?.presentation || (c.kind === 'product' ? 'product' : 'person')).toLowerCase();
  const framing = view.role === 'head' ? 'head and shoulders portrait' : 'full body';
  return `${token}, ${who}, ${view.facing && view.facing !== 'other' ? `${view.facing} view, ` : ''}${framing}, grey studio backdrop`;
}
/** Is a with-LoRA arm better than the description alone? Matches out of tries, per arm. */
export function loraVerdict(withLora, without) {
  const w = withLora.filter(x => x.ok).length, o = without.filter(x => x.ok).length, n = withLora.length;
  return { withLora: `${w} of ${n}`, without: `${o} of ${n}`, better: w > o, same: w === o,
    note: w > o ? 'the LoRA matched the description more often than the description alone' : w === o ? 'no difference in how often the outfit and colours matched (likeness of the face is not measured)' : 'the description alone matched more often: lower the strength or retrain' };
}

/**
 * The same three new scenes on the same seeds, with the LoRA and with the description alone, both with the colour
 * bleed guard (the first check had none: the skin's "olive" painted the coat olive in both arms, hiding any difference).
 */
async function compareLora(c, lora, job) {
  const seed = Math.floor(Math.random() * 2 ** 31), base = c.kind === 'product' ? 'product photograph of' : 'photograph of';
  const guard = bleedGuard(c.description), wearing = guard.emphasis.length ? ` wearing ${guard.emphasis.join(', ')},` : '';
  const negative = ['different person, extra people, text, watermark', ...guard.negative].join(', ');
  // the photoreal recipe on both arms: a bare "photograph of …" with a weighted outfit list drifted to drawings (re-check 1)
  const real = sub => { const rp = recipePrompt('photoreal', sub); return { prompt: rp.prompt, negative: [rp.negative, negative].join(', ') }; };
  const who = String(c.answers?.presentation || 'person').toLowerCase();
  const arms = { without: LORA_SCENES.map((s, i) => ({ ...real(`${c.description},${wearing} ${s}`), width: 832, height: 1216, steps: 28, seed: seed + i })),
    with: LORA_SCENES.map((s, i) => ({ ...real(`${lora.token} ${who}, ${c.description},${wearing} ${s}`), width: 832, height: 1216, steps: 28, seed: seed + i, lora: lora.name, lora_strength: lora.strength })) };
  const painted = await paint([...arms.without, ...arms.with], `LoRA check for ${c.name}`, job);
  const judged = [];
  for (let i = 0; i < painted.length; i++) {
    const pr = painted[i];
    if (!pr.ok) { judged.push({ ok: false, problems: [pr.error || 'not painted'] }); continue; }
    job.stage = `checking comparison picture ${i + 1} of ${painted.length}`;
    const { seen, note } = await readView(readFileSync(pr.path));
    const v = seen ? judgeView(seen, c.description, { kind: c.kind }) : { ok: false, problems: [note] };
    judged.push({ ...v, file: basename(pr.path), loraMissing: pr.loraMissing });
  }
  const without = judged.slice(0, LORA_SCENES.length), withL = judged.slice(LORA_SCENES.length);
  if (withL.some(x => x.loraMissing)) throw new Error('the painter did not find the LoRA file, so the comparison is not valid');
  const verdict = loraVerdict(withL, without);
  const sheet = join(MEDIA_DIR, `${Date.now()}-${randomUUID().slice(0, 8)}.png`);
  const okPaths = judged.filter(x => x.file).map(x => join(MEDIA_DIR, x.file));
  if (okPaths.length) await composeSheet(okPaths, judged.filter(x => x.file).map((x, i) => `${i < without.length ? 'description only' : 'with LoRA'} · ${x.ok ? 'matches' : 'off'}`), sheet);
  return { verdict, check: { ...verdict, seed, sheet: okPaths.length ? basename(sheet) : null, scenes: LORA_SCENES, without, with: withL } };
}

/** Compare a cast entry's existing LoRA again (no training): the same fair test, the entry updated with the result. */
export function startCastLoraCheck({ cast, strength = null, source = 'api' }) {
  const c = getCast(cast);
  if (!c) throw Object.assign(new Error(`no cast entry "${cast}"`), { status: 404 });
  if (!c.lora?.token) throw Object.assign(new Error(`${c.name} has no trained LoRA`), { status: 400 });
  const lora = { ...c.lora, name: c.lora.name || `chandra-cast-${c.lora.token}.safetensors`, ...(strength != null ? { strength: Math.max(0.3, Math.min(1.2, Number(strength))) } : {}) };
  return enqueue('generate', `re-check ${c.name}'s LoRA`, async job => {
    const cmp = await compareLora(c, lora, job);
    const used = cmp.verdict.better || cmp.verdict.same;
    setCastLora(c.id, used ? { ...lora, check: cmp.check, unusedBecause: undefined } : { ...lora, name: null, check: cmp.check, unusedBecause: cmp.verdict.note });
    return { cast: c.id, token: lora.token, lora: lora.name, used, ...cmp.verdict, sheet: cmp.check.sheet };
  });
}

export function startCastLora({ cast, steps = 1600, rank = 16, strength = 0.75, source = 'api' }) {
  const c = getCast(cast);
  if (!c) throw Object.assign(new Error(`no cast entry "${cast}"`), { status: 404 });
  if (c.kind === 'location') throw Object.assign(new Error('a location is not trained; its plates are its references'), { status: 400 });
  const viewsFile = (c.views || []).filter(v => existsSync(join(MEDIA_DIR, v)));
  if (viewsFile.length < 6) throw Object.assign(new Error(`${c.name} has ${viewsFile.length} checked views; make at least 6 first (looks.cast_views)`), { status: 400 });
  if (c.realPerson && !c.consent?.given) throw Object.assign(new Error('a real person is only trained with their consent'), { status: 422, code: 'consent_required' });
  return enqueue('generate', `train ${c.name}`, async job => {
    const outDir = join(DATA_DIR, 'creations', job.id); mkdirSync(outDir, { recursive: true });
    const picked = await pickWorker('lora');
    if (!picked.worker) throw new Error(`no machine can train a LoRA (${picked.why})`);
    // each view's facing and framing come from its provenance (cast-view notes); unknown ones are captioned plainly
    const token = tokenFor(c), files = {}, views = [];
    const meta = new Map([...mediaMetaFor(viewsFile)].map(([f, m]) => [f, m.params || {}]));
    viewsFile.slice(0, 40).forEach((v, i) => {
      const m = meta.get(v) || {}, view = { role: m.role || 'body', facing: m.facing || 'other' };
      const n = String(i + 1).padStart(2, '0');
      files[`img_${n}.png`] = readFileSync(join(MEDIA_DIR, v));
      files[`img_${n}.txt`] = Buffer.from(loraCaption(token, c, view));
      views.push({ file: v, ...view });
    });
    writeFileSync(join(outDir, 'training-set.json'), JSON.stringify({ cast: c.id, token, views, steps, rank }, null, 1));
    job.stage = `${picked.worker.name}: sending ${views.length} pictures`;
    const r = await runOnWorker(picked.worker, { id: `${job.id}-lora`, kind: 'lora', spec: { token, steps, rank, resolution: 1024 }, files, purpose: `character LoRA for ${c.name}` },
      { outDir, onProgress: (st, pr) => { job.stage = `${picked.worker.name}: ${st}`; job.progress = Math.min(0.8, (Number(pr) || 0) * 0.8); }, timeoutMs: 4 * 3600_000 });
    const d = r.receipt.detail || {}, made = r.outputs.find(o => o.name === `${token}.safetensors`);
    if (!made) throw new Error('the worker finished without the LoRA file');
    mkdirSync(join(DATA_DIR, 'loras'), { recursive: true });
    copyFileSync(made.path, join(DATA_DIR, 'loras', `${token}.safetensors`));
    const lora = { name: d.loraName, token, strength: Math.max(0.3, Math.min(1.2, Number(strength) || 0.75)), steps: d.steps, rank: d.rank, pictures: d.pictures, trainSeconds: d.trainSeconds, secondsPerStep: d.secondsPerStep, finalLoss: d.finalLoss, trainedOn: picked.worker.name, trainedAt: new Date().toISOString(), job: job.id };
    job.stage = 'painting the comparison'; job.progress = 0.85;
    const cmp = await compareLora(c, lora, job);
    const verdict = cmp.verdict;
    lora.check = cmp.check;
    writeFileSync(join(outDir, 'lora-check.json'), JSON.stringify(lora, null, 1));
    // kept on the entry either way; a LoRA that did worse is recorded but not used by the makers
    setCastLora(c.id, verdict.better || verdict.same ? lora : { ...lora, name: null, unusedBecause: verdict.note });
    return { cast: c.id, token, lora: lora.name, used: verdict.better || verdict.same, ...verdict, sheet: lora.check.sheet, trainSeconds: d.trainSeconds, secondsPerStep: d.secondsPerStep, finalLoss: d.finalLoss, folder: `data/creations/${job.id}` };
  });
}

export function createLooksTools() {
  const str = (maxLength, description, extra = {}) => ({ type: 'string', maxLength, description, ...extra });
  const lookEnum = { type: 'string', enum: [...LOOK_NAMES], description: 'The look' };
  return [
    { name: 'looks.list', group: 'looks', risk: 'safe',
      description: 'What looks Chandra can turn a picture or video into (comic hybrid, woodblock, brunaille, paper cutout, charcoal watercolour, rotoscope, painted 3D, gold ornament, low-poly ink, anime cel, ASCII, toy bricks, 8-bit, 2-bit), the style recipes it can generate new pictures in (pastoral anime, classic manga, retro robot anime, shonen action…), and the camera moves.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => ({ looks: lookInfo(), recipes: RECIPE_NAMES.map(id => ({ id, label: RECIPES[id].label, finishedWith: RECIPES[id].post, panels: RECIPES[id].panels || null })), cameraMoves: CAMERA_MOVE_NAMES, cameraRigs: RIG_NAMES.map(r => ({ id: r, label: RIGS[r].label, oneLayerFallback: RIGS[r].flat })) }) },
    { name: 'looks.convert', group: 'looks', risk: 'safe', ownsReply: true,
      description: "Turn a picture or video from Chandra's shelf into a look (comic hybrid, woodblock, ASCII, toy bricks, 8-bit…). Pass the shelf file name. A real person's face needs consent: true. Returns a job id; videos take minutes.",
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name', { minLength: 3 }), look: lookEnum, consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, required: ['file', 'look'], additionalProperties: false },
      execute: async ({ args }) => started(startConvert({ ...args, source: 'agent' }), `Turning ${args.file} into the ${LOOKS[args.look]?.label} look`) },
    { name: 'looks.animate', group: 'looks', risk: 'safe', ownsReply: true,
      description: `Give a still picture from the shelf a camera move (${CAMERA_MOVE_NAMES.join(', ')}), 2–20 s, optionally in a look. Returns a job id.`,
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a picture', { minLength: 3 }), move: { type: 'string', enum: [...CAMERA_MOVE_NAMES] }, seconds: { type: 'integer', minimum: 2, maximum: 20 }, look: lookEnum, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] } }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startAnimate({ ...args, source: 'agent' }), `Making a ${args.move || 'push-in'} move on ${args.file}`) },
    { name: 'looks.rig', group: 'looks', risk: 'safe', ownsReply: true,
      description: `Film a still picture from the shelf with a camera rig that shows depth: ${RIG_NAMES.map(r => `${r} (${RIGS[r].label})`).join(', ')}. The picture's subject is cut out and moved apart from its background (parallax), so it reads as 3-D; a picture with no clear subject is filmed as one layer and the result says so. 2–20 s, optionally in a look. A real person needs consent: true. Returns a job id.`,
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a picture', { minLength: 3 }), rig: { type: 'string', enum: [...RIG_NAMES] }, seconds: { type: 'integer', minimum: 2, maximum: 20 }, look: lookEnum, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] }, consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startRig({ ...args, source: 'agent' }), `Filming a ${RIGS[args.rig || 'bullet-time']?.label || 'camera rig'} on ${args.file}`) },
    { name: 'looks.motion', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Bring a still picture from the shelf to life: Wan 2.2 animates what is in it (a character turns, water flows, hair moves) for 1–5 s, optionally finished in a look. Runs on fraymus-home\'s card and takes a few minutes. For a camera move over a still use looks.animate instead. A real person\'s face needs consent: true. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a picture', { minLength: 3 }), prompt: str(600, 'What moves and how, in plain words', { minLength: 3 }), seconds: { type: 'integer', minimum: 1, maximum: 5 }, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] }, look: lookEnum, series: str(60, 'A series bible id: its style is pasted into the prompt and the clip is colour-graded to it'), cast: { type: 'array', items: { type: 'string', maxLength: 120 }, description: 'Cast entry ids: the first one\'s reference view is the start picture when no file is given' }, grade: { type: 'boolean', description: 'With a series: grade the clip to it (default true)' }, consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, required: ['file', 'prompt'], additionalProperties: false },
      execute: async ({ args }) => started(startMotion({ ...args, source: 'agent' }), `Bringing ${args.file} to life`) },
    { name: 'looks.extend', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Continue a video clip from the shelf: its last frame is the start of 1–5 new seconds made by Wan 2.2 (say what happens next), and the two are joined into one longer clip. The join is measured and kept only if it reads as a continuation, not a cut. Runs on fraymus-home\'s card and takes a few minutes. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a video clip', { minLength: 3 }), prompt: str(600, 'What happens next, in plain words', { minLength: 3 }), seconds: { type: 'integer', minimum: 1, maximum: 5 }, consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, required: ['file', 'prompt'], additionalProperties: false },
      execute: async ({ args }) => started(startExtend({ ...args, source: 'agent' }), `Continuing ${args.file}`) },
    { name: 'looks.avatar', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Make a 3-D model (avatar) of a character: from a shelf picture, or from a description painted first as a full-body character. Hunyuan3D on fraymus-home makes the .glb; Chandra then films it turning around, optionally in a look (ascii, 8bit, 2bit, brick, woodblock, comic-hybrid…). A real person needs consent: true. Takes a few minutes. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a picture of the character'), prompt: str(600, 'Or: describe the character'), model: str(160, 'Or: a .glb already on the shelf, to film again in another look (no GPU)'), look: lookEnum, colour: { type: 'string', enum: ['picture', 'clay'] }, seconds: { type: 'integer', minimum: 2, maximum: 12 }, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] }, consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, additionalProperties: false },
      execute: async ({ args }) => started(startAvatar({ ...args, source: 'agent' }), 'Making a 3-D model') },
    { name: 'looks.generate', group: 'looks', risk: 'safe', ownsReply: true,
      description: `Paint new pictures in a style recipe (${RECIPE_NAMES.map(r => RECIPES[r].label.toLowerCase()).join(', ')}). The four-panel story recipe writes four beats and lays the panels out 2 × 2 with captions. Pass the user's words; style names like "Miyazaki", "Spider-Verse", "Warhol" or "Pixar" pick the recipe. Franchise characters are never drawn — they become original characters. Returns a job id.`,
      parameters: { type: 'object', properties: { prompt: str(600, "What to paint, in the user's words", { minLength: 3 }), look: { type: 'string', enum: [...RECIPE_NAMES], description: 'Recipe, if the words do not name one' }, series: str(60, 'A series bible id (series.list): its style is pasted into the prompt'), cast: { type: 'array', items: { type: 'string', maxLength: 120 }, description: 'Cast entry ids (series.cast_list): their descriptions are pasted into the prompt' }, count: { type: 'integer', minimum: 1, maximum: 4 }, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] } }, required: ['prompt'], additionalProperties: false },
      execute: async ({ args }) => started(startGenerate({ ...args, source: 'agent' }), 'Painting') },
    { name: 'looks.layers', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Split a picture from the shelf into layers: the subject on a transparent background (a sprite or cutout), the background with the subject removed and repainted (a clean plate or game backdrop), and a coarse tile level read from that background. The subject is found by U^2-Net on fraymus-home, so a full scene works; with no worker only a plain background can be separated. `point` = [x, y] in 0-1 picks the subject when there are several. A real person needs consent: true. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a picture', { minLength: 3 }), context: str(300, 'What the scene is, to guide the repainted background'),
        point: { type: 'array', items: { type: 'number' }, description: '[x, y] of the subject, each 0-1' }, plate: { type: 'string', enum: ['paint', 'fill'], description: 'paint (default) = repaint the hole on the card; fill = colours only' },
        consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startLayers({ ...args, source: 'agent' }), `Splitting ${args.file} into a subject, a background and a level`) },
    { name: 'looks.vector', group: 'looks', risk: 'safe', ownsReply: true,
      description: `Trace a picture or a video clip from the shelf into vector art (rotoscope): ${VECTOR_STYLE_NAMES.map(s => `${s} (${VECTOR_STYLES[s].about})`).join('; ')}. A picture gives an SVG you can scale or edit plus a PNG; a clip (at most ${MAX_VECTOR_SECONDS} s) gives a film drawn at 8 pictures a second with its own sound, and the SVG of every drawing. No model, runs on this PC. \`detail\` 0.5–2 (default 1: more = more lines). A real person needs consent: true. Returns a job id.`,
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a picture or a video', { minLength: 3 }), style: { type: 'string', enum: [...VECTOR_STYLE_NAMES] },
        detail: { type: 'number', minimum: 0.5, maximum: 2 }, maxSeconds: { type: 'integer', minimum: 1, maximum: MAX_VECTOR_SECONDS },
        consent: { type: 'boolean', description: 'The person in it agreed' }, realFace: { type: 'boolean', description: 'It shows a real person' } }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startVector({ ...args, source: 'agent' }), `Tracing ${args.file} as ${VECTOR_STYLES[args.style || 'cutout']?.label || 'vector art'}`) },
    { name: 'looks.from_take', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Turn a camera take recorded in a walkable city into a film: Wan 2.2 Fun Control follows the take\'s depth video (layout and camera move) and paints it as the prompt says (place, light, style), up to 30 s (filmed in 5 s pieces that keep one look). Pass the take id from a rendered take (take-xxxxxxxx); optionally an anchor picture from the shelf for the look. Runs on fraymus-home\'s card and takes a few minutes; the film is kept only if it moves and follows the take. Returns a job id.',
      parameters: { type: 'object', properties: { take: str(20, 'Rendered take id, like take-69bb621c', { minLength: 13 }), prompt: str(600, 'What the film should look like: place, light, style', { minLength: 3 }), anchor: str(160, 'Optional: a shelf picture whose look to follow, "take" for the take colour frame, or "cast" (the default when a cast member is given) = the cast member placed where their character stands in a first pass of the shot; otherwise none = the prompt sets the look'), site: str(120, 'Optional: the /sites/<slug>/ page the take was filmed in, for takes recorded before takes saved it'), start: { type: 'number', minimum: 0, maximum: 60, description: 'Seconds into the take' }, seconds: { type: 'integer', minimum: 1, maximum: 30, description: 'How much of the take to film; over 5 s it is filmed in pieces joined into one' }, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] }, look: lookEnum, series: str(60, 'A series bible id: its style is pasted into every piece and the film is colour-graded to it'), cast: { type: 'array', items: { type: 'string', maxLength: 120 }, description: 'Cast entry ids: their descriptions go into the prompt; the first one\'s view is the reference picture when no anchor is given' }, grade: { type: 'boolean', description: 'With a series: grade the film to it (default true)' } }, required: ['take', 'prompt'], additionalProperties: false },
      execute: async ({ args }) => started(startFromTake({ ...args, source: 'agent' }), `Filming take ${args.take}`) },
    { name: 'looks.cast_views', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Make reference views of a cast entry (a character, product or place in a series): a character or product is turned around by Wan 2.2 and six views are taken (its picture is painted first from its description when it has none); a place gets three empty plates. The views and a sheet page go on the shelf and become what looks.motion and looks.from_take use when given that cast entry. Runs on fraymus-home; a few minutes. Returns a job id.',
      parameters: { type: 'object', properties: { cast: str(120, 'Cast entry id (series.cast_list)', { minLength: 3 }) }, required: ['cast'], additionalProperties: false },
      execute: async ({ args }) => started(startCastViews({ cast: args.cast, source: 'agent' }), `Making reference views of ${args.cast}`) },
    { name: 'looks.short_film', group: 'looks', risk: 'safe', ownsReply: true,
      description: "Make a realistic short film (6–60 s) from a sentence: Chandra plans the shots, paints each shot's still as a storyboard (a realistic photograph), brings every still to life with Wan 2.2 on fraymus-home, joins them with cross-fades, adds an ambience sound bed and grades to a series if one is named. Use storyboardOnly: true to see the stills first; then call again with from: <that job id> (and redo: [shot numbers] to repaint some). For stylised looks (8-bit, cartoon, flat) use studio.create instead. Takes 5–30 minutes. Returns a job id.",
      parameters: { type: 'object', properties: { request: str(600, "What the film is, in the person's words"), seconds: { type: 'integer', minimum: 6, maximum: 60, description: 'Only if the person asked for a length (default 20)' }, format: { type: 'string', enum: ['16:9', '9:16', '1:1'] }, series: str(60, 'A series bible id, if named'), cast: { type: 'array', items: { type: 'string', maxLength: 120 }, description: 'Cast entry ids, if named' }, storyboardOnly: { type: 'boolean', description: 'Stop after the storyboard stills' }, from: str(40, 'Continue this storyboard job id'), redo: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 12 }, description: 'Shot numbers to repaint before continuing' } }, additionalProperties: false },
      execute: async ({ args }) => started(startShortFilm({ ...args, source: 'agent' }), args.from ? `Continuing the short film from ${args.from}` : `Planning a short film: ${clip(args.request || '', 80)}`) },
    { name: 'looks.sound', group: 'looks', risk: 'safe', ownsReply: true,
      description: `Add sound to a video clip from the shelf: an ambience bed (${Object.keys(BEDS).join(', ')}) chosen from your words or named, an optional impact hit at the start, and the bed lowered under any voice already in the clip. All sound is made on this PC from noise and oscillators. Returns a job id.`,
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a video clip', { minLength: 3 }), prompt: str(300, 'What the scene is (the bed is chosen from its words)'), bed: { type: 'string', enum: Object.keys(BEDS) }, hit: { type: 'boolean', description: 'An impact hit at the start' } }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startSound({ ...args, source: 'agent' }), `Adding sound to ${args.file}`) },
    { name: 'looks.edit_clip', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Edit a video clip from the shelf with plain words: cut the first or last seconds, keep or cut a part between two times, slow down or speed up (all or part, e.g. "slow the end down"), play backwards, loop, fade in or out, mute, crop to vertical 9:16 or square. Pass the person’s own words as edit. It cannot see what happens in the clip: an edit like "the part where she turns" needs times. Saves a new clip to the shelf; the original is kept. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a video clip', { minLength: 3 }), edit: str(400, 'What to change, in the person’s words', { minLength: 3 }) }, required: ['file', 'edit'], additionalProperties: false },
      execute: async ({ args }) => started(startEditClip({ ...args, source: 'agent' }), `Editing ${args.file}`) },
    { name: 'looks.model_prep', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Make a 3-D model (.glb) from the shelf ready to use in games, worlds and other tools: cuts away the floor sheet a generated model often stands on, bakes the colours of the picture it was made from into the model, and saves light versions (about 50,000 and 20,000 triangles) beside the full one, each checked against the full model by silhouette. The original is kept. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a .glb model', { minLength: 5 }), picture: str(160, 'Shelf file name of the picture it was made from (only if its record has none)') }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startModelPrep({ ...args, source: 'agent' }), `Making ${args.file} game-ready`) },
    { name: 'looks.character_rig', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Rig a 3-D character (.glb) from the shelf so it can move: gives it a skeleton, weights the mesh to the bones, and adds walk, wave and idle animations. Uses UniRig (a trained rigger on another machine, a few minutes) whenever that machine is free, otherwise finds the skeleton of a two-legged figure from its shape here; the result says which. Saves a standard rigged .glb (opens in Blender and game engines, plays in the library). Use looks.model_prep first for a clean coloured model. Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a .glb model', { minLength: 5 }), engine: { type: 'string', enum: ['auto', 'own', 'unirig'], description: 'auto (UniRig when free, else our own), own, or unirig only' } }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startCharacterRig({ ...args, source: 'agent' }), `Rigging ${args.file}`) },
    { name: 'looks.unirig', group: 'looks', risk: 'safe', ownsReply: true,
      description: 'Rig any 3-D model (.glb) from the shelf with UniRig, a trained rigger that runs on the graphics card of another machine (a few minutes): predicts a skeleton (fingers, collarbones, tails, any shape) and skin weights. For a two-legged figure it also adds walk, wave and idle, and measures how far each clip stretches the mesh. looks.character_rig already uses it when the machine is free; call this to insist on UniRig (it fails rather than fall back). Returns a job id.',
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a .glb model', { minLength: 5 }) }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startUnirig({ ...args, source: 'agent' }), `Rigging ${args.file} with UniRig`) },
    { name: 'looks.model_sheet', group: 'looks', risk: 'safe', ownsReply: true,
      description: "Make a character sheet from a 3-D model (.glb) on the shelf: the model rendered from 10 angles (front, three-quarters, sides, back, from above and below) and one sheet of them. Give a cast entry id to make the views that character's reference views. Use looks.model_prep first so the model is coloured. Returns a job id.",
      parameters: { type: 'object', properties: { file: str(160, 'Shelf file name of a .glb model', { minLength: 5 }), cast: str(120, 'Cast entry id to give the views to (optional)'), repaint: { type: 'boolean', description: 'Repaint each view into a finished picture on the graphics card (the shape is kept, the side shown is told to the painter)' }, description: str(300, 'What the figure is, if its record has no description') }, required: ['file'], additionalProperties: false },
      execute: async ({ args }) => started(startModelSheet({ ...args, source: 'agent' }), `Making a character sheet of ${args.file}`) },
    { name: 'looks.cast_faces', group: 'looks', risk: 'safe', ownsReply: true,
      description: "Make face references for a cast character so Chandra can check it is the same person in pictures and films: paints six close-up portraits (with the character's LoRA if trained), keeps those whose faces agree, and stores their face fingerprints. Short films then repaint a storyboard still whose face is clearly someone else, and report shots where the face drifts in motion. Returns a job id.",
      parameters: { type: 'object', properties: { cast: str(120, 'Cast entry id (series.cast_list)', { minLength: 3 }) }, required: ['cast'], additionalProperties: false },
      execute: async ({ args }) => started(startCastFaces({ cast: args.cast, source: 'agent' }), `Making face references for ${args.cast}`) },
    { name: 'looks.face_check', group: 'looks', risk: 'safe', ownsReply: true,
      description: "Check whether the person in a picture or video clip on the shelf is a cast character, by face: match, uncertain, a different face, or too small to judge (faces under 100 px wide). A clip is judged on six frames. Needs the character's face references (looks.cast_faces). It cannot tell the character from a near-identical lookalike. Returns a job id.",
      parameters: { type: 'object', properties: { cast: str(120, 'Cast entry id', { minLength: 3 }), file: str(160, 'Shelf file name of a picture or clip', { minLength: 3 }) }, required: ['cast', 'file'], additionalProperties: false },
      execute: async ({ args }) => started(startFaceCheck({ ...args, source: 'agent' }), `Checking ${args.file} against ${args.cast}`) },
    { name: 'looks.cast_train', group: 'looks', risk: 'safe', ownsReply: true,
      description: "Train a cast member (a character or product in a series) as a small SDXL LoRA from its checked reference views, so every picture painted with that cast member keeps the same face and outfit. Needs at least 6 views (looks.cast_views). Runs on fraymus-home's card for 20–90 minutes, then paints the same three scenes with and without it and reports which matched the description more often. Returns a job id.",
      parameters: { type: 'object', properties: { cast: str(120, 'Cast entry id (series.cast_list)', { minLength: 3 }), steps: { type: 'integer', minimum: 200, maximum: 3000, description: 'Training steps (default 1600)' } }, required: ['cast'], additionalProperties: false },
      execute: async ({ args }) => started(startCastLora({ cast: args.cast, steps: args.steps, source: 'agent' }), `Training ${args.cast}`) },
    { name: 'looks.status', group: 'looks', risk: 'safe',
      description: 'Progress and result of a looks job (convert, animate, generate): status, stage and the files made.',
      parameters: { type: 'object', properties: { id: str(40, 'Job id', { minLength: 6 }) }, required: ['id'], additionalProperties: false },
      execute: async ({ args }) => { const j = lookJob(args.id); if (!j) throw new Error('no such looks job (jobs are kept until a restart)'); return view(j); } },
  ];
}

export function installLooksRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message, code: e.code }) : next(e)));
  app.get('/api/looks', route((_req, res) => res.json({ looks: lookInfo(), recipes: RECIPE_NAMES.map(id => ({ id, label: RECIPES[id].label, aliases: RECIPES[id].aliases, finishedWith: RECIPES[id].post })), cameraMoves: CAMERA_MOVE_NAMES, cameraRigs: RIG_NAMES.map(id => ({ id, label: RIGS[id].label })), vectorStyles: VECTOR_STYLE_NAMES.map(id => ({ id, label: VECTOR_STYLES[id].label, about: VECTOR_STYLES[id].about })), jobs: [...jobs.values()].slice(-20).reverse().map(view) })));
  app.post('/api/looks/convert', route((req, res) => res.status(202).json(view(startConvert(req.body || {})))));
  app.post('/api/looks/animate', route((req, res) => res.status(202).json(view(startAnimate(req.body || {})))));
  app.post('/api/looks/avatar', route((req, res) => res.status(202).json(view(startAvatar(req.body || {})))));
  app.post('/api/looks/motion', route((req, res) => res.status(202).json(view(startMotion(req.body || {})))));
  app.post('/api/looks/rig', route((req, res) => res.status(202).json(view(startRig(req.body || {})))));
  app.post('/api/looks/extend', route((req, res) => res.status(202).json(view(startExtend(req.body || {})))));
  app.post('/api/looks/from-take', route((req, res) => res.status(202).json(view(startFromTake(req.body || {})))));
  app.post('/api/looks/short-film', route((req, res) => res.status(202).json(view(startShortFilm(req.body || {})))));
  app.post('/api/looks/sound', route((req, res) => res.status(202).json(view(startSound(req.body || {})))));
  app.post('/api/looks/edit-clip', route((req, res) => res.status(202).json(view(startEditClip(req.body || {})))));
  app.post('/api/looks/model-prep', route((req, res) => res.status(202).json(view(startModelPrep(req.body || {})))));
  app.post('/api/looks/unirig', route((req, res) => res.status(202).json(view(startUnirig(req.body || {})))));
  app.post('/api/looks/character-rig', route((req, res) => res.status(202).json(view(startCharacterRig(req.body || {})))));
  app.post('/api/looks/model-sheet', route((req, res) => res.status(202).json(view(startModelSheet(req.body || {})))));
  app.post('/api/looks/cast-faces', route((req, res) => res.status(202).json(view(startCastFaces(req.body || {})))));
  app.post('/api/looks/face-check', route((req, res) => res.status(202).json(view(startFaceCheck(req.body || {})))));
  app.post('/api/looks/cast-check', route((req, res) => res.status(202).json(view(startCastLoraCheck(req.body || {})))));
  app.post('/api/looks/cast-train', route((req, res) => res.status(202).json(view(startCastLora(req.body || {})))));
  app.post('/api/looks/cast-views', route((req, res) => res.status(202).json(view(startCastViews(req.body || {})))));
  app.post('/api/looks/vector', route((req, res) => res.status(202).json(view(startVector(req.body || {})))));
  app.post('/api/looks/layers', route((req, res) => res.status(202).json(view(startLayers(req.body || {})))));
  app.post('/api/looks/generate', route((req, res) => res.status(202).json({ ...view(startGenerate(req.body || {})) })));
  app.get('/api/looks/jobs/:id', route((req, res) => { const j = lookJob(req.params.id); if (!j) return res.status(404).json({ error: 'no such job' }); res.json(view(j)); }));
}

// Shared with the cartoon-show jobs (server/media/cartoon/): the one card-job queue, the still painter, the shot joiner
// and the cut-out/plate helper, under names that say what they are.
export { enqueue as enqueueLook, paint as paintStills, joinShots, layersWork };
