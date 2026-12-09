// The Cast, phase 2: each named person is built one at a time — look, voice (a pause for Vaughn's pick), body, an
// introduction clip. Every step records its result in the person's components and the log (`step_done`); a step whose
// result is recorded is never run again, so a build resumes after a restart. A card job that was in flight when the
// server died lived in memory only, so that one step simply runs again.
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { getEntity, listEntities, setStatus, getComponent, setComponent, logEntity } from './store.js';
import { designCandidates } from './voice.js';
import { rigidBodies } from './rigid.js';
import { agentFacts } from './agents.js';
import { QUESTIONS, createCast, getCast, ensureCastSeries, setCastViews, setCastLora, setCastFaces } from '../media/series.js';
import { refsOf, faceVerdict, MIN_FACE_PX } from '../media/looks/face-id.js';
import { shelfFile } from '../media/looks/convert.js';
import { parseGlb } from '../media/looks/mesh3d.js';
import { findSkeleton, readGlbChunks, jointsFromSkin } from '../media/looks/character-rig.js';
import { noteMedia } from '../media/media-meta.js';
import { isResourceConstrained, constrainedReasons } from '../intelligence/resource-envelope.js';
import { chatOllama } from '../commerce/shared.js';
import * as looks from '../media/looks/index.js';

export const BUILD_STEPS = ['look_entry', 'views', 'likeness', 'faces', 'voice', 'avatar', 'model_prep', 'rig', 'rigid', 'poses', 'intro'];
export const BODY_SOURCE = 'Hunyuan3D 2.0 (licence: not EU/UK/South Korea; Tencent licence above 1M MAU) + UniRig';
const MIN = 60_000;
// intro: each Wan clip (motion, then extend) can take over 15 min when fraymus-home's card is nearly full (Saoirse
// Doherty's extend ran past 15 min on 11.8 of 12.2 GB, 2026-12-06, and the build gave up on a job still working)
const DEADLINE = { views: 60 * MIN, likeness: 60 * MIN, faces: 30 * MIN, avatar: 20 * MIN, intro: 45 * MIN };
const deadlineOf = step => DEADLINE[step] || 15 * MIN;
const LOOK_KEYS = QUESTIONS.character.map(q => q.key);
const RETRY_AFTER_MS = 6 * 3600_000;     // a build that failed for a passing reason (a busy worker) is tried again by the builder after this
const SAME_FAILURE_CAP = 3;              // the same step failing for the same reason this many times: the next failure is not retried
const CARD_STEPS = new Set(['views', 'likeness', 'faces', 'avatar', 'model_prep', 'rig', 'poses', 'intro']);
const INTRO_MAX_CLIP = 5;                // one Wan clip; longer speech is covered with startExtend
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'person';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── the real makers; tests pass their own ────────────────────────────────────────────────────────────────────────
const VS_URL = () => String(process.env.FRAYMUS_VOICESTUDIO_URL || 'http://127.0.0.1:3900').replace(/\/+$/, '');

async function introLines(identity, name) {
  const who = JSON.stringify({ name, age: identity.age, presentation: identity.presentation, profession: identity.profession, history: identity.history, temperament: identity.temperament, interests: identity.interests });
  const raw = await chatOllama([
    { role: 'system', content: 'You are the person described. Write exactly two short spoken sentences introducing yourself to someone you just met: your name, and what you do or care about. First person, plain words, no quotation marks, no stage directions, no lists.' },
    { role: 'user', content: who },
  ], { priority: 'background', label: 'cast:intro', temperature: 0.6, maxTokens: 200, timeoutMs: 120_000 });
  const text = String(raw || '').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
  const two = (text.match(/[^.!?]+[.!?]+/g) || [text]).slice(0, 2).join(' ').trim();
  if (two.split(/\s+/).length < 4) throw new Error('the introduction came back empty');
  return two;
}

async function speak(text, voiceName) {
  const r = await fetch(`${VS_URL()}/v1/audio/speech`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'tts-1', input: text, voice: voiceName, response_format: 'wav' }), signal: AbortSignal.timeout(240_000) });
  if (!r.ok) throw new Error(`VoiceStudio answered HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

function mux(videoFile, wavPath, outPath) {
  const video = shelfFile(videoFile);
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-y', '-i', video, '-i', wavPath, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-af', 'apad', '-shortest', outPath], { windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg could not lay the speech on the clip: ${err.slice(-300)}`))));
  });
}

const skeletonOf = modelFile => findSkeleton(parseGlb(readFileSync(shelfFile(modelFile))).positions).joints;
const skinJointsOf = modelFile => { const { json, read } = readGlbChunks(readFileSync(shelfFile(modelFile))); return jointsFromSkin(json, read(json.skins[0].inverseBindMatrices)); };

const DEFAULT_MAKERS = {
  pollMs: 10_000,
  lookJob: looks.lookJob,
  createCast, getCast,
  startCastViews: looks.startCastViews, startCastLora: looks.startCastLora, startCastFaces: looks.startCastFaces,
  designCandidates: id => designCandidates(id),
  startAvatar: looks.startAvatar, startModelPrep: looks.startModelPrep, startCharacterRig: looks.startCharacterRig,
  skeletonOf, skinJointsOf, startModelSheet: looks.startModelSheet,
  introLines, speak, startMotion: looks.startMotion, startExtend: looks.startExtend, mux,
  now: () => Date.now(),
  constrained: () => isResourceConstrained(),
  pressureWhy: () => constrainedReasons(),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  likenessElsewhere: () => process.env.CAST_LIKENESS === 'colab',
  pressureWaitMs: 10 * 60_000,
  pressureCheckMs: 30_000,
};

// Pressure is often a moment (two or three model calls queued on this PC), and a build that gave up on it waited 30 min
// for the next tick (Saoirse Doherty, 2026-12-06: refused at "faces" right after a 47-min LoRA). Wait for it to clear,
// rechecking, and give up only if it lasts `pressureWaitMs`.
async function pressureClears(m) {
  const every = Math.max(1, m.pressureCheckMs ?? 30_000);
  const checks = Math.ceil(Math.max(0, m.pressureWaitMs ?? 0) / every); // counted, not timed: a stand-in clock may stand still
  for (let i = 0; ; i++) {
    if (!m.constrained()) return true;
    if (i >= checks) return false;
    await (m.sleep || (ms => new Promise(r => setTimeout(r, ms))))(every);
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** Seconds of a WAV from its header (any PCM width). */
export function wavSeconds(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('the speech is not a WAV file');
  let off = 12, fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), bits: buf.readUInt16LE(off + 22) };
    else if (id === 'data' && fmt) return Math.min(size, buf.length - off - 8) / (fmt.rate * fmt.channels * (fmt.bits / 8));
    off += 8 + size + (size % 2);
  }
  throw new Error('the speech WAV has no data');
}

/** Height in metres and build class from the look answers ("tall, slim, 185 cm"). */
export function bodyMeasure(look = {}) {
  const t = `${look.build || ''}`.toLowerCase();
  let heightM = 1.7;
  const cm = t.match(/(\d{3})\s*cm/), m = t.match(/(\d(?:\.\d+)?)\s*m\b/), ft = t.match(/(\d)\s*(?:ft|foot|feet|')\s*(\d{1,2})?/);
  if (cm) heightM = +cm[1] / 100; else if (m) heightM = +m[1]; else if (ft) heightM = (+ft[1] * 12 + (+ft[2] || 0)) * 0.0254;
  else if (/\btall\b/.test(t)) heightM = 1.85; else if (/\bshort\b/.test(t)) heightM = 1.58;
  if (!(heightM > 1 && heightM < 2.4)) heightM = 1.7;
  const build = /\b(slim|thin|slender|lean|wiry)\b/.test(t) ? 'slim' : /\b(heavy|stocky|broad|large|big|burly|stout)\b/.test(t) ? 'heavy' : 'average';
  return { heightM: +heightM.toFixed(2), build };
}

// Looks jobs run one at a time: a step's deadline counts from when its job leaves the queue (Quinn Delgado's views,
// 2026-12-07, waited behind Jinwei Li's and was failed at 60 min while it was still turning); the queue has its own limit
export const QUEUE_LIMIT_MS = 3 * 60 * MIN;
export async function awaitJob(m, started, step) {
  const id = started?.id;
  if (!id) throw new Error(`the ${step} maker returned no job`);
  const queuedUntil = m.now() + QUEUE_LIMIT_MS;
  let until = null;
  for (;;) {
    const j = m.lookJob(id);
    if (!j) throw new Error(`the ${step} job ${id} was lost (the server restarted while it ran)`);
    if (j.status === 'done') return { result: j.result || {}, job: id };
    if (j.status === 'error') throw new Error(j.error || `the ${step} job failed`);
    if (j.status === 'queued') {
      if (m.now() > queuedUntil) throw new Error(`the ${step} job waited ${Math.round(QUEUE_LIMIT_MS / MIN)} minutes in the queue without starting`);
    } else {
      until ??= m.now() + deadlineOf(step);
      if (m.now() > until) throw new Error(`the ${step} job did not finish within ${Math.round(deadlineOf(step) / MIN)} minutes`);
    }
    await sleep(m.pollMs);
  }
}

/** People whose face clash with this person Vaughn has accepted ('face_accepted' in the log). */
function acceptedClashes(entityId) {
  const out = new Set();
  for (const r of db.prepare(`SELECT detail FROM entity_log WHERE entity_id = ? AND action = 'face_accepted'`).all(entityId)) {
    try { const d = JSON.parse(r.detail || '{}'); if (d.with) out.add(d.with); } catch (e) { console.error(`[cast-build] bad face_accepted detail for ${entityId}: ${e.message}`); }
  }
  return out;
}

/** Another ready person whose face references this person's references match (faceVerdict 'match'), or null. */
function faceClash(entityId, castId, m) {
  const mine = m.getCast(castId), refs = refsOf(mine), widths = mine?.faces?.widths || [];
  const accepted = acceptedClashes(entityId);
  for (const o of listEntities({ status: 'ready' })) {
    if (o.id === entityId || accepted.has(o.id) || !o.components?.look?.cast) continue;
    const theirs = refsOf(m.getCast(o.components.look.cast));
    if (!theirs.length) continue;
    for (let i = 0; i < refs.length; i++) {
      const v = faceVerdict({ feature: refs[i], box: [0, 0, widths[i] || MIN_FACE_PX, 0] }, theirs);
      if (v.verdict === 'match') return { id: o.id, name: o.name, score: v.score };
    }
  }
  return null;
}

/** How many times this step has already failed for exactly this reason (since Vaughn last asked for a retry). */
function sameFailures(id, step, why) {
  let n = 0;
  const since = db.prepare(`SELECT MAX(id) AS i FROM entity_log WHERE entity_id = ? AND action = 'build_retry'`).get(id)?.i || 0;
  for (const r of db.prepare(`SELECT detail FROM entity_log WHERE entity_id = ? AND action = 'build_failed' AND id > ?`).all(id, since)) {
    let d = {}; try { d = JSON.parse(r.detail || '{}'); } catch (e) { console.error(`[cast-build] bad log detail for ${id}: ${e.message}`); }
    if (d.step === step && d.why === why) n++;
  }
  return n;
}

class StepError extends Error { constructor(step, why, extra = {}) { super(why); this.step = step; this.extra = extra; } }

// ── the steps ────────────────────────────────────────────────────────────────────────────────────────────────────
// Each: where its result lives (done), and how it is made (run → the record to keep).
const STEPS = {
  look_entry: {
    component: 'look', done: c => !!c.look?.cast,
    run: async (e, c, m) => {
      ensureCastSeries();
      const answers = Object.fromEntries(LOOK_KEYS.filter(k => c.look?.[k] != null).map(k => [k, c.look[k]]));
      const entry = m.createCast({ series: 'cast', kind: 'character', name: e.name, answers });
      return { patch: { cast: entry.id } };
    },
  },
  views: {
    component: 'look', done: c => !!c.look?.views,
    run: async (e, c, m) => {
      const { result, job } = await awaitJob(m, m.startCastViews({ cast: c.look.cast, source: 'cast' }), 'views');
      if (!Array.isArray(result.views) || !result.views.length) throw new Error('no reference views were kept');
      return { patch: { views: { views: result.views, sheet: result.sheet || null, job } } };
    },
  },
  likeness: {
    component: 'look', done: c => !!c.look?.likeness,
    run: async (e, c, m) => {
      const { result, job } = await awaitJob(m, m.startCastLora({ cast: c.look.cast, source: 'cast' }), 'likeness');
      return { patch: { likeness: { lora: result.lora || null, used: !!result.used, token: result.token || null, note: result.note || null, job } } };
    },
  },
  faces: {
    component: 'look', done: c => !!c.look?.faces,
    run: async (e, c, m) => {
      const { result, job } = await awaitJob(m, m.startCastFaces({ cast: c.look.cast, source: 'cast' }), 'faces');
      return { patch: { faces: { kept: result.kept || [], withLora: !!result.withLora, job } } };
    },
    // runs every time the step is passed, recorded or not: a face like another person's stops the build until Vaughn decides
    check: (e, c, m) => {
      const clash = faceClash(e.id, c.look.cast, m);
      if (clash) throw new StepError('faces', `looks like ${clash.name} (face similarity ${clash.score} against their references)`, { clash: clash.id });
    },
  },
  avatar: {
    component: 'body', done: c => !!c.body?.avatar,
    run: async (e, c, m) => {
      logEntity(e.id, { component: 'body', action: 'body_source', detail: BODY_SOURCE });
      const front = c.look.views.views[0];
      const { result, job } = await awaitJob(m, m.startAvatar({ file: front, colour: 'picture', source: 'cast' }), 'avatar');
      if (!result.model) throw new Error('the 3-D model was not made');
      return { patch: { source: BODY_SOURCE, avatar: { model: result.model, film: result.film || null, still: result.still || null, from: front, job } } };
    },
  },
  model_prep: {
    component: 'body', done: c => !!c.body?.model_prep,
    run: async (e, c, m) => {
      const { result, job } = await awaitJob(m, m.startModelPrep({ file: c.body.avatar.model, picture: c.look.views.views[0], source: 'cast' }), 'model_prep');
      if (!result.clean) throw new Error('model prep made no clean model');
      return { patch: { model_prep: { clean: result.clean, light: result.light || [], job } } };
    },
  },
  rig: {
    component: 'body', done: c => !!c.body?.rig,
    run: async (e, c, m) => {
      const { result, job } = await awaitJob(m, m.startCharacterRig({ file: c.body.model_prep.clean, engine: 'auto', source: 'cast' }), 'rig');
      if (!result.rigged) throw new Error('the rig made no rigged model');
      return { patch: { rig: { rigged: result.rigged, engine: result.engine || null, engineWhy: result.engineWhy || null, bones: result.bones ?? null, clips: result.clips || [], ok: result.ok ?? null, job } } };
    },
  },
  rigid: {
    component: 'body', done: c => !!c.body && Object.prototype.hasOwnProperty.call(c.body, 'rigid'),
    // not fatal: some figures give no full skeleton; the person is still built and the reason kept
    run: async (e, c, m) => {
      const measure = bodyMeasure(c.look);
      let own;
      try {
        const joints = m.skeletonOf(c.body.model_prep.clean);
        return { patch: { rigid: rigidBodies(joints, measure), rigidWhy: null, rigidFrom: 'our skeleton', measure } };
      } catch (err) { own = err.message; }
      // our skeleton rules refuse figures whose legs touch; the rig's own skeleton (UniRig) usually has them
      if (c.body.rig?.rigged) {
        try {
          const joints = m.skinJointsOf(c.body.rig.rigged);
          return { patch: { rigid: rigidBodies(joints, measure), rigidWhy: null, rigidFrom: `the rig's skeleton (${c.body.rig.engine || 'rig'}); ours: ${own}`, measure } };
        } catch (err) { own = `${own}; the rig's skeleton: ${err.message}`; }
      }
      logEntity(e.id, { component: 'body', action: 'rigid_skipped', detail: own });
      return { patch: { rigid: null, rigidWhy: own, measure } };
    },
  },
  poses: {
    component: 'body', done: c => !!c.body?.poses,
    // no `cast` here on purpose: that would replace the person's photographed reference views with renders of the model
    run: async (e, c, m) => {
      const { result, job } = await awaitJob(m, m.startModelSheet({ file: c.body.model_prep.clean, source: 'cast' }), 'poses');
      return { patch: { poses: { sheet: result.sheet || null, views: (result.views || []).map(v => (typeof v === 'string' ? v : v.file)), job } } };
    },
  },
  intro: {
    component: 'mind', done: c => !!c.mind?.intro,
    run: async (e, c, m) => {
      const text = await m.introLines(c.identity || {}, e.name);
      const wav = await m.speak(text, c.voice.name);
      const dir = join(DATA_DIR, 'cast', e.id); mkdirSync(dir, { recursive: true });
      const wavPath = join(dir, 'intro.wav'); writeFileSync(wavPath, wav);
      const seconds = wavSeconds(wav);
      const prompt = `${e.name} looks at the camera and speaks, introducing themself, small natural head and mouth movements, static camera, steady light`;
      const first = Math.min(INTRO_MAX_CLIP, Math.max(1, Math.ceil(seconds)));
      // start from a face close-up (a full-body portrait cover-cropped to 9:16 would lose the head)
      const face = c.look.faces?.kept?.[0] || c.look.views.views[0];
      let { result } = await awaitJob(m, m.startMotion({ file: face, prompt, seconds: first, format: '9:16', sound: false, source: 'cast' }), 'intro');
      let clipFile = result.file, covered = first;
      for (let k = 0; covered < seconds && k < 4; k++) {
        const more = Math.min(INTRO_MAX_CLIP, Math.max(1, Math.ceil(seconds - covered)));
        ({ result } = await awaitJob(m, m.startExtend({ file: clipFile, prompt, seconds: more, format: '9:16', source: 'cast' }), 'intro'));
        clipFile = result.file; covered += more;
      }
      mkdirSync(join(DATA_DIR, 'video'), { recursive: true });
      const name = `${m.now()}-cast-intro-${slug(e.name)}.mp4`;
      await m.mux(clipFile, wavPath, join(DATA_DIR, 'video', name));
      noteMedia(name, 'cast-intro', [text, { entity: e.id, voice: c.voice.name, seconds: +seconds.toFixed(2), clip: clipFile }], { source: 'cast' });
      return { patch: { intro: { file: name, text, seconds: +seconds.toFixed(2), clip: clipFile, voice: c.voice.name } } };
    },
  },
};

// where each step keeps its result: clearing it makes the step run again
const STEP_KEYS = { look_entry: ['look', 'cast'], views: ['look', 'views'], likeness: ['look', 'likeness'], faces: ['look', 'faces'],
  avatar: ['body', 'avatar'], model_prep: ['body', 'model_prep'], rig: ['body', 'rig'], rigid: ['body', 'rigid'], poses: ['body', 'poses'], intro: ['mind', 'intro'] };

const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * Start a stopped build again (Vaughn's call from the panel). `redo` clears that step's recorded result and the result
 * of every step after it (they were made from the old one: a LoRA trained on old views, face references, the avatar…),
 * so all of them run again; the chosen voice is kept unless the redo is the voice itself (a voice does not depend on
 * the look). The series cast entry's views / LoRA / face references are cleared the same way, so the faces check
 * compares against fresh references. `acceptFace` accepts the face clash the last build
 * stopped on. The build runs in the background; buildPerson logs build_started before its first await, so the last
 * outcome resets at once. → {started: true, id}
 */
export function restartBuild(entityId, { redo = null, acceptFace = false, makers = {}, by = 'retry' } = {}) {
  const e = getEntity(entityId);
  if (!e) throw httpError(404, 'no such person');
  // a ready person may be sent back for a redo of one step and what follows (Saoirse Doherty's body, 2026-12-06)
  if (!(['named', 'building'].includes(e.status) || (e.status === 'ready' && redo != null)))
    throw httpError(409, `${e.name} is ${e.status}; only people who are named or being built can be built again${e.status === 'ready' ? ' (a ready person can redo a step: give redo)' : ''}`);
  if (redo != null && !BUILD_STEPS.includes(redo)) throw httpError(400, `unknown step ${redo}; one of ${BUILD_STEPS.join(', ')}`);
  if (inFlight.has(entityId)) throw httpError(409, `${e.name} is already being built`);
  let accepted = null;
  if (acceptFace) {
    const last = latestBuildOutcome(entityId);
    if (!last || last.step !== 'faces' || !last.clash) throw httpError(409, `the last build of ${e.name} did not stop on a face clash`);
    accepted = last.clash;
  }
  db.transaction(() => {
    if (redo) {
      const from = BUILD_STEPS.indexOf(redo);
      const steps = BUILD_STEPS.slice(from).filter(st => st !== 'voice' || redo === 'voice');
      const castId = getComponent(entityId, 'look')?.cast;   // read before look_entry's key is cleared
      const byComp = {};
      for (const st of steps) {
        if (st === 'voice') { setComponent(entityId, 'voice', {}); continue; }
        const [comp, key] = STEP_KEYS[st];
        (byComp[comp] ||= []).push(key);
      }
      for (const [comp, keys] of Object.entries(byComp)) {
        const data = { ...(getComponent(entityId, comp) || {}) };
        for (const k of keys) delete data[k];
        setComponent(entityId, comp, data);
      }
      if (castId && getCast(castId)) {
        if (steps.includes('views')) setCastViews(castId, { views: [], sheet: null });
        if (steps.includes('likeness')) setCastLora(castId, null);
        if (steps.includes('faces')) setCastFaces(castId, null);
      }
      logEntity(entityId, { action: 'build_redo', detail: { from: redo, cleared: steps } });
      if (e.status === 'ready') setStatus(entityId, 'building');
    }
    if (accepted) logEntity(entityId, { component: 'look', action: 'face_accepted', detail: { with: accepted } });
    logEntity(entityId, { action: 'build_retry', detail: { redo, acceptFace: !!accepted, by } });
  })();
  buildPerson(entityId, { makers, by }).catch(err => console.error(`[cast-build] retry of ${entityId}: ${err.message}`));
  return { started: true, id: entityId, redo, acceptedFace: accepted };
}

function record(id, component, patch) {
  setComponent(id, component, { ...(getComponent(id, component) || {}), ...patch });
}

const inFlight = new Set();

/**
 * Build one named person as far as it can go now.
 * → {status:'ready'} | {status:'waiting_voice', step:'voice'} | {status:'failed', step, why}
 */
export async function buildPerson(entityId, { makers = {}, by = 'api' } = {}) {
  const m = { ...DEFAULT_MAKERS, ...makers };
  const e0 = getEntity(entityId);
  if (!e0) return { status: 'failed', step: null, why: `no such person ${entityId}` };
  if (e0.status === 'ready') return { status: 'ready', step: null };
  if (!['named', 'building'].includes(e0.status)) return { status: 'failed', step: null, why: `${e0.name} is ${e0.status}; only named people are built` };
  if (inFlight.has(entityId)) return { status: 'failed', step: null, why: `${e0.name} is already being built` };
  inFlight.add(entityId);
  try {
    if (e0.status === 'named') setStatus(entityId, 'building');
    // a build that picks up after Vaughn chose a voice is the same night's build going on, not a new one
    const lastMark = db.prepare(`SELECT action FROM entity_log WHERE entity_id = ? AND action IN ('build_started', 'waiting_voice', 'voice_chosen') ORDER BY id DESC LIMIT 1`).get(entityId)?.action;
    logEntity(entityId, { action: 'build_started', detail: lastMark === 'voice_chosen' ? { by, resume: 'voice' } : { by } });
    for (const step of BUILD_STEPS) {
      const e = getEntity(entityId), c = e.components;
      try {
        if (step === 'voice') {
          if (c.voice?.profileId) continue;
          if (Array.isArray(c.voice?.candidates) && c.voice.candidates.length) {
            logEntity(entityId, { component: 'voice', action: 'waiting_voice', detail: { candidates: c.voice.candidates.length } });
            return { status: 'waiting_voice', step: 'voice' };
          }
          const cands = await m.designCandidates(entityId);
          if (!Array.isArray(cands) || !cands.length) throw new Error(`no voice candidates: ${cands?.error || 'none were made'}`);
          record(entityId, 'voice', { candidates: cands.map(x => ({ k: x.k, seed: x.seed, file: x.file })) });
          logEntity(entityId, { component: 'voice', action: 'step_done', detail: { step, candidates: cands.length } });
          logEntity(entityId, { component: 'voice', action: 'waiting_voice', detail: { candidates: cands.length } });
          return { status: 'waiting_voice', step: 'voice' };
        }
        const S = STEPS[step];
        // likeness trained elsewhere (Vaughn, 2026-12-06: Colab batches, `CAST_LIKENESS=colab`): the person waits for an
        // imported LoRA (POST /api/cast/colab/import) and the builder takes the next person's pictures meanwhile
        if (step === 'likeness' && !S.done(c) && m.likenessElsewhere()) {
          logEntity(entityId, { component: 'look', action: 'waiting_likeness', detail: { where: 'colab' } });
          return { status: 'waiting_likeness', step };
        }
        if (!S.done(c)) {
          if (CARD_STEPS.has(step) && !(await pressureClears(m))) {
            const reasons = (m.pressureWhy ? m.pressureWhy() : []) || [];
            throw new Error(reasons.length ? `resource pressure: ${reasons.join(', ')}` : 'resource pressure');
          }
          const { patch } = await S.run(e, c, m);
          record(entityId, S.component, patch);
          logEntity(entityId, { component: S.component, action: 'step_done', detail: { step, job: Object.values(patch).find(v => v && v.job)?.job || null } });
        }
        if (S.check) S.check(e, getEntity(entityId).components, m);
      } catch (err) {
        const why = String(err.message || err).slice(0, 400);
        let retry = !(err instanceof StepError);
        if (retry && !why.startsWith('resource pressure') && sameFailures(entityId, step, why) >= SAME_FAILURE_CAP) {
          retry = false;
          logEntity(entityId, { action: 'build_giving_up', detail: { step, why, times: SAME_FAILURE_CAP + 1 } });
        }
        logEntity(entityId, { action: 'build_failed', detail: { step, why, retry, ...(err instanceof StepError ? err.extra : {}) } });
        return { status: 'failed', step, why };
      }
    }
    setStatus(entityId, 'ready');
    logEntity(entityId, { action: 'build_ready', detail: { by } });
    return { status: 'ready', step: null };
  } finally { inFlight.delete(entityId); }
}

// ── the queue ────────────────────────────────────────────────────────────────────────────────────────────────────
const cosine = (a, b) => { let s = 0, x = 0, y = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? s / Math.sqrt(x * y) : 0; };
const words = s => new Set(String(s || '').toLowerCase().match(/[a-z]{3,}/g) || []);
const overlap = (q, t) => { const a = words(q), b = words(t); let n = 0; for (const w of a) if ([...b].some(x => x.startsWith(w.slice(0, 5)))) n++; return a.size ? n / a.size : 0; };

async function defaultEmbed(texts) {
  const { embedTexts } = await import('../intelligence/memory-search-service.js');
  if (!embedTexts) return null;
  return embedTexts(texts, { kind: 'query' });
}

/** The two people whose professions best fit "scientist" and "trend analyst" (embedding, else word overlap). */
async function rolePicks(people, embed) {
  const profs = people.map(p => String(p.components?.identity?.profession || ''));
  if (!profs.some(Boolean)) return [];
  const queries = ['scientist', 'trend analyst'];
  let scores;
  try {
    const v = await embed([...queries, ...profs]);
    if (!Array.isArray(v) || v.length !== queries.length + profs.length) throw new Error('no vectors');
    scores = queries.map((_, qi) => profs.map((p, i) => (p ? cosine(v[qi], v[queries.length + i]) : 0)));
  } catch (err) {
    if (err?.message !== 'no vectors') console.error(`[cast-build] role embedding: ${err.message}; using word overlap`);
    scores = queries.map(q => profs.map(p => overlap(q, p)));
  }
  const picks = [];
  for (const row of scores) {
    let best = -1;
    row.forEach((s, i) => { if (s > 0 && !picks.includes(people[i].id) && (best < 0 || s > row[best])) best = i; });
    if (best >= 0) picks.push(people[best].id);
  }
  return picks;
}

/** True when the person's last build stopped to wait for a likeness trained elsewhere (and nothing started since). */
export function waitingLikeness(id) {
  return db.prepare(`SELECT action FROM entity_log WHERE entity_id = ? AND action IN ('build_started', 'waiting_likeness') ORDER BY id DESC LIMIT 1`).get(id)?.action === 'waiting_likeness';
}

export function latestBuildOutcome(id) {
  const r = db.prepare(`SELECT action, detail, at FROM entity_log WHERE entity_id = ? AND action IN ('build_started', 'build_failed') ORDER BY id DESC LIMIT 1`).get(id);
  if (!r || r.action !== 'build_failed') return null;
  let d = {}; try { d = JSON.parse(r.detail || '{}'); } catch (e) { console.error(`[cast-build] bad log detail for ${id}: ${e.message}`); }
  return { ...d, at: r.at };
}

/**
 * The next person to build, or null. Builds that died part-way resume first; then named people: the best "scientist"
 * and "trend analyst" first of all, then hand-written agents, then the busiest. Someone waiting on Vaughn's voice
 * pick is skipped, so is someone whose face looks like another person's, and a failed build for a few hours.
 */
export async function nextToBuild({ list = listEntities, facts = agentFacts, embed = defaultEmbed, now = Date.now() } = {}) {
  const all = list();
  const people = all.filter(p => ['named', 'building', 'ready'].includes(p.status));
  const free = p => {
    const v = p.components?.voice;
    if (p.status === 'building' && Array.isArray(v?.candidates) && !v.profileId) return false;
    // waiting for a likeness from a Colab batch: nothing to do until it is imported
    if (p.status === 'building' && p.components?.look?.views && !p.components?.look?.likeness && waitingLikeness(p.id)) return false;
    const f = latestBuildOutcome(p.id);
    if (f && (f.retry === false || now - f.at < RETRY_AFTER_MS)) return false;
    return true;
  };
  const resume = all.filter(p => p.status === 'building' && free(p));
  const named = all.filter(p => p.status === 'named' && free(p));
  const pool = [...resume, ...named];
  if (!pool.length) return null;
  const picks = await rolePicks(people, embed);
  const info = new Map(pool.map(p => { let f = {}; try { f = (p.agentId && facts(p.agentId)) || {}; } catch (e) { console.error(`[cast-build] facts for ${p.agentId}: ${e.message}`); } return [p.id, f]; }));
  const rank = p => {
    const pi = picks.indexOf(p.id);
    return [p.status === 'building' ? 0 : 1, pi >= 0 ? pi : 9, info.get(p.id).handWritten ? 0 : 1, -(info.get(p.id).runs?.total || 0)];
  };
  pool.sort((a, b) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
  return pool[0].id;
}

// ── the builder timer ────────────────────────────────────────────────────────────────────────────────────────────
let timer = null, busy = false, cfg = null;
/** Start of the current local "night": noon to noon, so one evening's builds count together. */
export function nightStart(now = Date.now()) {
  const d = new Date(now);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0).getTime();
  return now >= start ? start : start - 24 * 3600_000;
}
// resumes after a voice pick ('"resume":"voice"') are the same build going on and do not count
export const buildsTonight = (now = Date.now()) => db.prepare(`SELECT COUNT(*) AS n FROM entity_log WHERE action = 'build_started' AND detail LIKE '%"by":"builder"%' AND detail NOT LIKE '%"resume":"voice"%' AND at >= ?`).get(nightStart(now)).n;

export async function castBuilderTick() {
  if (busy || !cfg) return { ran: false, why: busy ? 'a build is running' : 'not started' };
  if (isResourceConstrained()) { const r = constrainedReasons(); return { ran: false, why: r.length ? `resource pressure: ${r.join(', ')}` : 'resource pressure' }; }
  if (buildsTonight(Date.now()) >= cfg.perNight) return { ran: false, why: `${cfg.perNight} builds already tonight` };
  busy = true;
  try {
    const id = await nextToBuild();
    if (!id) return { ran: false, why: 'nobody to build' };
    const r = await buildPerson(id, { by: 'builder' });
    return { ran: true, id, ...r };
  } catch (err) {
    console.error(`[cast-build] tick: ${err.message}`);
    return { ran: false, why: err.message };
  } finally { busy = false; }
}

export function startCastBuilder({ intervalMs = 30 * MIN, perNight = 3 } = {}) {
  if (process.env.NODE_TEST_CONTEXT || process.env.CHANDRA_NO_LOOPS === '1' || process.env.CAST_BUILDER === '0') return { started: false };
  if (timer) return { started: false, already: true };
  cfg = { intervalMs: Math.max(MIN, Number(intervalMs) || 30 * MIN), perNight: Math.max(0, Number(perNight) || 0) };
  const tick = () => { castBuilderTick().catch(e => console.error(`[cast-build] tick: ${e.message}`)); };
  timer = setInterval(tick, cfg.intervalMs);
  timer.unref?.();
  return { started: true, intervalMs: cfg.intervalMs, perNight: cfg.perNight };
}
export function stopCastBuilder() { if (timer) clearInterval(timer); timer = null; cfg = null; }
export const castBuilderStatus = () => ({ running: !!timer, busy, ...(cfg || {}) });

/** What the panel shows about the builder: running, who is next, and how many builds tonight. */
// "Who is next" ranks every person (embeddings + each agent's run history): 2.7–4.2 s a call, measured 2026-12-06, and
// the panel asks on every load. The status shows a cached answer up to 2 min old; the builder's own pick is never cached.
const NEXT_CACHE_MS = 2 * MIN;
let nextCache = null;
export async function castBuilderInfo({ next = nextToBuild, cacheMs = NEXT_CACHE_MS, statusTimeoutMs = 5000 } = {}) {
  let nextUp = null;
  if (nextCache && next === nextToBuild && Date.now() - nextCache.at < cacheMs) nextUp = nextCache.value;
  else {
    // 2026-12-09: picking the next person embeds the cast (rolePicks), and an embedder that stalls made this status route
    // hang for good. The status answers within statusTimeoutMs; "next" is then reported as pending and not cached.
    let timedOut = false;
    try {
      const id = await Promise.race([next(), new Promise(r => setTimeout(() => { timedOut = true; r(null); }, statusTimeoutMs).unref?.())]);
      if (id) nextUp = { id, name: getEntity(id)?.name || id };
    }
    catch (err) { console.error(`[cast-build] next to build: ${err.message}`); }
    if (timedOut) return { ...castBuilderStatus(), buildsTonight: buildsTonight(Date.now()), next: null, nextPending: true };
    if (next === nextToBuild) nextCache = { at: Date.now(), value: nextUp };
  }
  return { ...castBuilderStatus(), buildsTonight: buildsTonight(Date.now()), next: nextUp };
}
