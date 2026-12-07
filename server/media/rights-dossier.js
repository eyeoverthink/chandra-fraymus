// Rights dossier for a media deliverable (2026-12-07, R1-07).
//
// For a job and/or the files delivered: every file with its recorded provenance (media_meta: operation, prompt, seed,
// what it was made from, followed back up to 8 steps), its SHA-256 and size; every model that touched it — from the
// job's card_ledger rows (each row maps to the model its kind runs; an unknown kind is listed as unknown, never dropped)
// and from checkpoints named in media_meta — with the licence, restrictions and the hash recorded at install where one
// was written down; every voice used, stock or cloned, with the consent on record; consent rows for real faces and cast
// members. `issues` lists what a person must look at before the work is delivered (unknown licences, regional limits,
// a cloned voice or a real person with no consent on record, files with no provenance).
// Licences below are as recorded in CLAUDE.md and the install READMEs; the hashes are the prefixes noted at install,
// full values in the README beside each model. This is a record for a person to check, not legal advice.
import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { signDocument, verifyDocument, sha256Hex, shaOf, canonical } from '../security/signed-doc.js';

export const DOSSIER_SPEC = 'chandra-rights-dossier/1';
const MEDIA_DIRS = ['media', 'video', 'music', 'tts', 'uploads'];
const SAFE = /^[\w.-]{1,160}$/;
const FILE_LIKE = /^[\w.-]{1,160}\.(png|jpe?g|webp|gif|svg|mp4|webm|mov|wav|mp3|flac|ogg|glb|pdf)$/i;

/** Models Chandra runs, by id. hashRecorded = prefix…suffix noted at install (full hash in `where`). */
export const MODEL_LICENCES = {
  'sdxl-base-1.0': { name: 'Stable Diffusion XL base 1.0', licence: 'CreativeML Open RAIL++-M', source: 'stabilityai/stable-diffusion-xl-base-1.0', where: 'F:/Chandra-Studio/INSTALLED.md; D:\\Models\\comfyui\\README.md' },
  'sdxl-vae-fp16-fix': { name: 'SDXL VAE fp16 fix', licence: 'MIT', source: 'madebyollin/sdxl-vae-fp16-fix', where: 'F:/Chandra-Studio/INSTALLED.md' },
  'animagine-xl-4.0': { name: 'Animagine XL 4.0 (opt)', licence: 'CreativeML Open RAIL++-M', source: 'cagliostrolab/animagine-xl-4.0', hashRecorded: '6327eca9…47ac', where: 'D:\\Models\\comfyui\\README.md' },
  'wan2.2-ti2v-5b': { name: 'Wan 2.2 TI2V 5B', licence: 'Apache-2.0', source: 'Wan-AI (Comfy-Org repackage)', where: 'D:\\Models\\comfyui on fraymus-home' },
  'wan2.2-fun-control-5b': { name: 'Wan 2.2 Fun Control 5B', licence: 'Apache-2.0', source: 'alibaba-pai Wan2.2-Fun', hashRecorded: 'ace4718a…1d16', where: 'D:\\Models\\comfyui\\README.md' },
  'umt5-xxl-fp8': { name: 'UMT5-XXL text encoder (fp8)', licence: 'Apache-2.0', source: 'google/umt5-xxl (Comfy-Org repackage)', where: 'D:\\Models\\comfyui on fraymus-home' },
  'wan2.2-vae': { name: 'Wan 2.2 VAE', licence: 'Apache-2.0', source: 'Wan-AI', where: 'D:\\Models\\comfyui on fraymus-home' },
  'hunyuan3d-2.0': { name: 'Hunyuan3D 2.0 (DiT v2, fp16)', licence: 'Tencent Hunyuan Community License', source: 'tencent/Hunyuan3D-2', hashRecorded: '360bc281…479b', where: 'D:\\Models\\comfyui\\README.md',
    restrictions: 'Not licensed in the EU, the UK or South Korea; a service with over 1M monthly users needs a licence from Tencent.' },
  'ace-step-1.5-turbo': { name: 'ACE-Step 1.5 turbo', licence: 'MIT', source: 'Comfy-Org/ACE-Step-1.5', where: 'D:\\Models\\comfyui\\README.md' },
  'ace-step-1.5-text-encoders': { name: 'ACE-Step 1.5 Qwen text encoders (0.6B, 1.7B)', licence: 'see model card (not recorded at install)', source: 'Comfy-Org/ACE-Step-1.5', where: 'D:\\Models\\comfyui\\README.md', check: true },
  'u2net': { name: 'U²-Net salient object (rembg)', licence: 'Apache-2.0', source: 'danielgatis/rembg', where: 'D:\\Models\\fraymus\\rembg' },
  'depth-anything-v2-small': { name: 'Depth Anything V2 Small', licence: 'Apache-2.0', source: 'onnx-community/depth-anything-v2-small', hashRecorded: 'afb6a5c2…f10c', where: 'D:\\Models\\depth-anything\\2026-11-14-v2-small\\README.md' },
  'faster-whisper-small.en': { name: 'faster-whisper small.en', licence: 'MIT', source: 'Systran/faster-whisper-small.en', where: 'worker cache on fraymus-home' },
  'unirig': { name: 'UniRig (skeleton + skin)', licence: 'MIT', source: 'VAST-AI-Research/UniRig @ 6793c66', where: 'D:\\Models\\unirig\\2026-12-05-v1' },
  'voicestudio': { name: 'VoiceStudio local TTS / voice clone', licence: 'unknown (local service; model not identified)', source: 'VoiceStudio v0.5.7', where: '127.0.0.1:3900', check: true },
  'edge-tts': { name: 'Microsoft Edge neural TTS (online)', licence: 'Microsoft service terms', source: 'edge-tts', where: 'online service', check: true },
  'fraymus-video-studio': { name: 'fraymus-video-studio renderer (code, no model)', licence: 'own code (OhGee / Vaughn)', source: 'E:\\Projects\\fraymus-video-studio', where: 'local' },
};

/** LLM licences by Ollama name prefix. */
const LLM_LICENCES = [
  [/^fraynix-dna/i, 'Llama 3.1 Community License (built on Llama-3.1 8B)'],
  [/^(qwen3|qwen2\.5|qwen3-vl|qwen2\.5-coder)/i, 'Apache-2.0'],
  [/^llama3\.2/i, 'Llama 3.2 Community License'],
  [/^llama3\.1/i, 'Llama 3.1 Community License'],
  [/^llama3/i, 'Llama 3 Community License'],
  [/^nomic-embed-text/i, 'Apache-2.0'],
  [/^gpt-oss/i, 'Apache-2.0'],
];
const llmEntry = model => {
  const hit = LLM_LICENCES.find(([re]) => re.test(model));
  return { id: `llm:${model}`, name: `${model} (language model, Ollama)`, licence: hit ? hit[1] : 'unknown', source: 'Ollama', ...(hit ? {} : { check: true }) };
};

const isStockVoice = n => /Neural$/.test(n) || /^(sapi|stock|default)$/i.test(n);

/** The model ids one card_ledger row stands for. */
export function modelsForLedgerRow(r) {
  let detail = {}; try { detail = r.detail ? JSON.parse(r.detail) : {}; } catch (_) { /* keep {} */ }
  const text = `${r.label || ''} ${r.detail || ''}`;
  switch (r.kind) {
    case 'paint': case 'inpaint': case 'lease': return /animagine/i.test(text) ? ['animagine-xl-4.0', 'sdxl-vae-fp16-fix'] : ['sdxl-base-1.0', 'sdxl-vae-fp16-fix'];
    case 'motion': return [/control|from-take|take film/i.test(text) ? 'wan2.2-fun-control-5b' : 'wan2.2-ti2v-5b', 'umt5-xxl-fp8', 'wan2.2-vae'];
    case 'mesh': return ['hunyuan3d-2.0'];
    case 'music': return ['ace-step-1.5-turbo', 'ace-step-1.5-text-encoders'];
    case 'matte': return ['u2net'];
    case 'depth': return ['depth-anything-v2-small'];
    case 'transcribe': return ['faster-whisper-small.en'];
    case 'rig': return ['unirig'];
    case 'render': return ['fraymus-video-studio'];
    case 'voice': { const v = voiceFromLabel(r.label); return [v && isStockVoice(v) ? 'edge-tts' : 'voicestudio']; }
    case 'model': return detail.model ? [`llm:${detail.model}`] : ['unknown:model'];
    default: return [`unknown:${r.kind}`];
  }
}
const voiceFromLabel = l => { const m = String(l || '').match(/voice:\s*([\w.-]+)/i); return m ? m[1] : null; };

function tableExists(name) { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); }
const metaRow = file => tableExists('media_meta') ? db.prepare('SELECT file, kind, op, prompt, params, source, created_at FROM media_meta WHERE file = ?').get(file) : null;
function locate(file) { for (const d of MEDIA_DIRS) { const p = join(DATA_DIR, d, file); if (existsSync(p)) return { dir: d, path: p }; } return null; }

/** Strings in a params object that name another shelf file (its inputs). */
function inputsOf(params, source) {
  const out = new Set();
  const take = v => { if (typeof v === 'string') { const b = basename(v); if (FILE_LIKE.test(b)) out.add(b); } };
  for (const k of ['from', 'file', 'source', 'image', 'picture', 'input', 'model', 'start', 'anchor', 'plate', 'subject']) { const v = params?.[k]; Array.isArray(v) ? v.forEach(take) : take(v); }
  take(source);
  return [...out];
}

function collectFilesFromOutput(obj, out, depth = 0) {
  if (depth > 6 || obj == null) return;
  if (typeof obj === 'string') { const b = basename(obj); if (FILE_LIKE.test(b) && SAFE.test(b)) out.add(b); return; }
  if (Array.isArray(obj)) { obj.slice(0, 200).forEach(x => collectFilesFromOutput(x, out, depth + 1)); return; }
  if (typeof obj === 'object') for (const v of Object.values(obj)) collectFilesFromOutput(v, out, depth + 1);
}

/** Build the dossier. files: bare shelf names (anything else is refused); jobId: a creation/looks job id. */
export function buildRightsDossier({ jobId = null, files = [], now = Date.now() } = {}) {
  const asked = [...new Set((Array.isArray(files) ? files : [files]).filter(Boolean).map(String))];
  const badName = asked.find(f => !SAFE.test(f));
  if (badName) throw Object.assign(new Error(`not a bare file name: ${badName.slice(0, 80)}`), { status: 400 });
  if (jobId != null && !/^[\w.-]{1,80}$/.test(String(jobId))) throw Object.assign(new Error('bad job id'), { status: 400 });
  if (!asked.length && !jobId) throw Object.assign(new Error('give a jobId or files'), { status: 400 });

  const issues = [];
  const deliverables = new Set(asked);
  let lineage = null;
  if (jobId && tableExists('creation_jobs')) {
    const j = db.prepare('SELECT output FROM creation_jobs WHERE id = ?').get(String(jobId));
    if (j?.output) { try { collectFilesFromOutput(JSON.parse(j.output), deliverables); } catch (e) { console.error('[rights] job output:', e.message); } }
  }
  if (jobId) { const p = join(DATA_DIR, 'creations', String(jobId), 'lineage.json'); if (existsSync(p)) { try { lineage = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { console.error('[rights] lineage:', e.message); } } }

  // files, following provenance back
  const fileEntries = new Map(), modelIds = new Map(), voices = new Map(), consent = [];
  const addModel = (id, why) => { const m = modelIds.get(id) || { why: [] }; if (!m.why.includes(why)) m.why.push(why); modelIds.set(id, m); };
  const addVoice = (name, why) => { if (!name) return; const v = voices.get(name) || { why: [] }; if (!v.why.includes(why)) v.why.push(why); voices.set(name, v); };
  const queue = [...deliverables].map(f => ({ f, role: 'deliverable', depth: 0, from: null }));
  while (queue.length) {
    const { f, role, depth, from } = queue.shift();
    if (fileEntries.has(f) || fileEntries.size >= 500) continue;
    const m = metaRow(f), loc = locate(f);
    let params = {}; try { params = m?.params ? JSON.parse(m.params) : {}; } catch (_) { /* keep {} */ }
    let sha = null, bytes = null;
    if (loc) { try { const b = readFileSync(loc.path); sha = sha256Hex(b); bytes = b.length; } catch (e) { console.error('[rights] read:', e.message); } }
    const inputs = inputsOf(params, m?.source);
    fileEntries.set(f, { file: f, role, usedBy: from, folder: loc?.dir || null, sha256: sha, bytes, op: m?.op || null, prompt: m?.prompt || null,
      seed: params.seed ?? null, recordedAt: m?.created_at ?? null, inputs, provenance: m ? 'recorded' : 'none' });
    if (!m) issues.push(`${f}: no provenance recorded`);
    if (!loc) issues.push(`${f}: file not found on this machine`);
    for (const k of ['checkpoint', 'ckpt']) if (typeof params[k] === 'string') { if (/animagine/i.test(params[k])) addModel('animagine-xl-4.0', `${f}: checkpoint ${params[k]}`); else if (/sd_xl|sdxl/i.test(params[k])) addModel('sdxl-base-1.0', `${f}: checkpoint ${params[k]}`); else addModel(`unknown:checkpoint:${basename(params[k])}`, `${f}: checkpoint`); }
    if (typeof params.voice === 'string') addVoice(params.voice, `${f}: voice`);
    if (params.realFace) consent.push({ file: f, realFace: true, given: params.consent === true, source: 'media_meta' });
    for (const c of Array.isArray(params.cast) ? params.cast : []) consent.push(castConsent(String(c), `${f}: cast`));
    if (depth < 8) for (const i of inputs) queue.push({ f: i, role: 'input', depth: depth + 1, from: f });
  }

  // models from the job's card_ledger rows (same match as card-ledger jobCardSeconds)
  let ledger = [];
  if (jobId && tableExists('card_ledger')) {
    const like = `%${String(jobId).replace(/[%_\\]/g, '\\$&')}%`;
    ledger = db.prepare(`SELECT id, at, machine, card, kind, seconds, label, ok, detail FROM card_ledger WHERE job LIKE ? ESCAPE '\\' OR via LIKE ? ESCAPE '\\' ORDER BY id ASC`).all(like, like);
  }
  for (const r of ledger) {
    for (const id of modelsForLedgerRow(r)) addModel(id, `card_ledger #${r.id} (${r.kind}${r.label ? `: ${r.label}` : ''})`);
    if (r.kind === 'voice') addVoice(voiceFromLabel(r.label) || 'narrator', `card_ledger #${r.id}`);
  }
  if (lineage) {
    const lv = lineage.voices || lineage.voice;
    const names = Array.isArray(lv) ? lv : lv && typeof lv === 'object' ? Object.values(lv) : lv ? [lv] : [];
    for (const n of names.flat()) if (typeof n === 'string') addVoice(n, 'lineage.json');
  }

  const models = [...modelIds.entries()].map(([id, m]) => {
    const base = id.startsWith('llm:') ? llmEntry(id.slice(4)) : MODEL_LICENCES[id] ? { id, ...MODEL_LICENCES[id] } : { id, name: id, licence: 'unknown', check: true };
    return { ...base, usedFor: m.why };
  }).sort((a, b) => a.id.localeCompare(b.id));
  for (const m of models) {
    if (m.licence === 'unknown' || m.id.startsWith('unknown:')) issues.push(`model ${m.id}: licence unknown — identify it before delivery`);
    else if (m.check) issues.push(`model ${m.id}: licence not confirmed (${m.licence})`);
    if (m.restrictions) issues.push(`model ${m.id}: ${m.restrictions}`);
  }

  const voiceList = [...voices.entries()].map(([name, v]) => {
    if (isStockVoice(name)) return { name, type: 'stock', consent: null, usedFor: v.why };
    const c = voiceConsent(name);
    return { name, type: 'cloned or designed', consent: c, usedFor: v.why };
  }).sort((a, b) => a.name.localeCompare(b.name));
  for (const v of voiceList) if (v.type !== 'stock' && !v.consent?.given) issues.push(`voice ${v.name}: a cloned or designed voice with no consent on record`);
  for (const c of consent) if (!c.given) issues.push(`${c.file || c.cast}: ${c.realFace ? 'a real face' : 'a real person'} with no consent on record`);

  const rows = ledger.length, covered = ledger.filter(r => modelsForLedgerRow(r).every(id => models.some(m => m.id === id))).length;
  return JSON.parse(canonical({
    spec: DOSSIER_SPEC, jobId: jobId || null, builtAt: new Date(now).toISOString(),
    files: [...fileEntries.values()], models, voices: voiceList, consent,
    coverage: { ledgerRows: rows, rowsCovered: covered, share: rows ? +(covered / rows).toFixed(4) : 1 },
    issues: [...new Set(issues)],
    note: 'Licences as recorded at install; a record for a person to check, not legal advice.',
  }));
}

function castRow(id) { return tableExists('series_cast') ? db.prepare('SELECT id, name, voice, real_person, consent FROM series_cast WHERE id = ?').get(id) : null; }
function parseConsent(s) { try { return s ? JSON.parse(s) : null; } catch (_) { return null; } }
function castConsent(id, why) {
  const r = castRow(id);
  if (!r) return { cast: id, given: false, realPerson: null, why, note: 'cast entry not found' };
  const c = parseConsent(r.consent);
  return { cast: id, name: r.name, realPerson: !!r.real_person, given: r.real_person ? !!c?.given : true, who: c?.who || null, why };
}
function voiceConsent(name) {
  if (!tableExists('series_cast')) return null;
  const r = db.prepare('SELECT id, name, real_person, consent FROM series_cast WHERE voice = ? ORDER BY updated_at DESC LIMIT 1').get(name);
  if (!r) return null;
  const c = parseConsent(r.consent);
  return c ? { given: !!c.given, who: c.who || null, cast: r.id } : null;
}

export function dossierEntries(d) {
  return [
    ...d.files.map(f => ({ kind: 'file', data: { file: f.file, sha256: f.sha256, entry: shaOf(f) } })),
    ...d.models.map(m => ({ kind: 'model', data: { id: m.id, entry: shaOf(m) } })),
    ...d.voices.map(v => ({ kind: 'voice', data: { name: v.name, entry: shaOf(v) } })),
    ...d.consent.map(c => ({ kind: 'consent', data: { entry: shaOf(c) } })),
    { kind: 'summary', data: { coverage: shaOf(d.coverage), issues: shaOf(d.issues) } },
  ];
}

/** Sign a dossier with Chandra's receipt key → { dossier, receipt, deliverable }. */
export function signRightsDossier(dossier) {
  const id = `${dossier.jobId || 'files'}-${sha256Hex(canonical(dossier)).slice(0, 12)}`;
  const s = signDocument({ spec: DOSSIER_SPEC, id, body: dossier, entries: dossierEntries(dossier), signedAt: dossier.builtAt });
  return { dossier, receipt: s.receipt, deliverable: s.deliverable, publicKey: s.publicKey };
}
export function verifyRightsDossier({ dossier, receipt, deliverable }) {
  return verifyDocument({ spec: DOSSIER_SPEC, body: dossier, receipt, deliverable, entries: dossierEntries });
}

