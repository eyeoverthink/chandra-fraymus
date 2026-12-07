// The Cast — likeness training in Colab batches (Vaughn, 2026-12-06: option A). The longest step of a person's build is
// the likeness LoRA (47 min on fraymus-home's RTX 5070); with CAST_LIKENESS=colab the builder makes a person's checked
// reference pictures and moves on, and the people waiting are exported here as one bundle, trained by
// scripts/colab/chandra-cast-lora.ipynb exactly as the worker trains (kohya sd-scripts, SDXL base 1.0, UNet only,
// rank 16, 1600 steps, the same captions), and imported back. Every file is checked by SHA-256 both ways; a LoRA that
// does not match its hash is refused. The bundle holds only synthetic pictures of fictional people and their captions.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { spawn } from 'node:child_process';
import { DATA_DIR } from '../config.js';
import { listEntities, getEntity, getComponent, setComponent, logEntity } from './store.js';
import { getCast, setCastLora } from '../media/series.js';
import { tokenFor, loraCaption, startCastLoraCheck, lookJob } from '../media/looks/index.js';
import { mediaMetaFor } from '../media/media-meta.js';
import { ZipWriter } from '../library/export.js';
import { waitingLikeness, restartBuild } from './build.js';

const MEDIA_DIR = join(DATA_DIR, 'media');
export const COLAB_DIR = process.env.CAST_COLAB_DIR || 'F:/Claude-Work/cast/colab';
export const TRAIN = { steps: 1600, rank: 16, alpha: 8, lr: 1e-4, resolution: 1024, repeats: 10, seed: 42 };   // = the worker's clean_lora defaults
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const SAFE_TOKEN = /^[a-z][a-z0-9_]{2,39}$/;

/** People whose build waits for a likeness: views made, no likeness yet. */
export function waitingForLikeness({ list = listEntities } = {}) {
  return list({ status: 'building' }).filter(p => p.components?.look?.views && !p.components?.look?.likeness && waitingLikeness(p.id));
}

/**
 * One bundle of the people waiting (≤ max): <batch>/<token>/img_NN.png + .txt, manifest.json (every file's SHA-256 and
 * the training settings) and the same as one .zip to upload. → {dir, zip, people, files}
 */
export async function exportBatch({ max = 20, dir = COLAB_DIR, now = new Date() } = {}) {
  const people = waitingForLikeness().slice(0, Math.max(1, Math.min(40, Number(max) || 20)));
  if (!people.length) return { dir: null, zip: null, people: [], files: 0, note: 'nobody is waiting for a likeness' };
  const batch = `cast-lora-${now.toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
  const root = join(dir, batch); mkdirSync(root, { recursive: true });
  const manifest = { batch, created: now.toISOString(), train: TRAIN, people: [] };
  for (const p of people) {
    const c = getCast(p.components.look.cast);
    if (!c) continue;
    const views = (c.views || []).filter(v => existsSync(join(MEDIA_DIR, v))).slice(0, 40);
    if (views.length < 6) { logEntity(p.id, { component: 'look', action: 'colab_skipped', detail: { why: `${views.length} checked views; 6 needed` } }); continue; }
    const token = c.lora?.token && SAFE_TOKEN.test(c.lora.token) ? c.lora.token : tokenFor(c);
    const meta = new Map([...mediaMetaFor(views)].map(([f, m]) => [f, m.params || {}]));
    const pdir = join(root, token); mkdirSync(pdir, { recursive: true });
    const images = views.map((v, i) => {
      const m = meta.get(v) || {}, view = { role: m.role || 'body', facing: m.facing || 'other' };
      const n = String(i + 1).padStart(2, '0'), buf = readFileSync(join(MEDIA_DIR, v)), caption = loraCaption(token, c, view);
      writeFileSync(join(pdir, `img_${n}.png`), buf); writeFileSync(join(pdir, `img_${n}.txt`), caption);
      return { file: `${token}/img_${n}.png`, sha256: sha256(buf), caption, from: v };
    });
    manifest.people.push({ entityId: p.id, cast: c.id, name: c.name, token, images });
    logEntity(p.id, { component: 'look', action: 'colab_exported', detail: { batch, token, pictures: images.length } });
  }
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 1));
  const zip = join(dir, `${batch}.zip`);
  const out = createWriteStream(zip), z = new ZipWriter(out);
  await z.addDir(batch, root); await z.finish();
  await new Promise((resolve, reject) => { out.end(resolve); out.on('error', reject); });
  const files = manifest.people.reduce((n, p) => n + p.images.length * 2, 1);
  return { dir: root, zip, batch, people: manifest.people.map(p => ({ id: p.entityId, name: p.name, token: p.token, pictures: p.images.length })), files, zipSha256: sha256(readFileSync(zip)) };
}

/** Copy a file to the worker machine's LoRA folder over SSH and check its hash there. Never throws: → {ok, why} */
export function sendToWorkerLoras(file, name, { target = process.env.CAST_LORA_SSH || 'eyeov@100.99.98.101', dir = process.env.CAST_LORA_REMOTE_DIR || 'D:/Models/comfyui/loras', run = runCmd } = {}) {
  // name and dir end up inside a remote PowerShell '...' literal: plain path characters only (no quotes of any kind)
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(String(name)) || !/^[A-Za-z0-9:._/\\ -]{1,260}$/.test(String(dir))) {
    return Promise.resolve({ ok: false, why: 'refused: LoRA name or remote folder has characters outside [A-Za-z0-9:._/\\ -]' });
  }
  const want = sha256(readFileSync(file));
  return run('scp', ['-o', 'BatchMode=yes', file, `${target}:${dir}/${name}`])
    .then(() => run('ssh', ['-o', 'BatchMode=yes', target, `powershell -NoProfile -Command "(Get-FileHash -Algorithm SHA256 '${dir}/${name}').Hash"`]))
    .then(out => (String(out).trim().toLowerCase() === want ? { ok: true } : { ok: false, why: `the copy on the worker has a different hash (${String(out).trim().slice(0, 16)}…)` }))
    .catch(e => ({ ok: false, why: e.message }));
}
function runCmd(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true }); let out = '', err = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.trim().slice(0, 200)}`))));
  });
}

/**
 * Bring a trained batch back. `dir` holds results.json ({batch, people:[{token, file, sha256, trainSeconds, steps,
 * finalLoss}]}) and the .safetensors it names. For each person: the hash is checked, the LoRA kept in data/loras and
 * copied to the worker's LoRA folder (hash checked there too), recorded on the cast entry, compared against the
 * description alone (the usual check, painted on the worker), and the build carries on. → {imported:[…], refused:[…]}
 */
export async function importBatch(dir, { send = sendToWorkerLoras, check = startCastLoraCheck, job = lookJob, restart = restartBuild, waitMs = 45 * 60_000 } = {}) {
  const resultsPath = join(dir, 'results.json');
  if (!existsSync(resultsPath)) throw Object.assign(new Error(`no results.json in ${dir}`), { status: 400 });
  const results = JSON.parse(readFileSync(resultsPath, 'utf8'));
  const manifest = existsSync(join(dir, 'manifest.json')) ? JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) : null;
  const byToken = new Map((manifest?.people || []).map(p => [p.token, p]));
  const imported = [], refused = [];
  for (const r of results.people || []) {
    const token = String(r.token || '');
    if (!SAFE_TOKEN.test(token)) { refused.push({ token, why: 'not a valid token' }); continue; }
    const person = byToken.get(token) || listEntities({ status: 'building' }).map(p => ({ entityId: p.id, cast: p.components?.look?.cast })).find(p => getCast(p.cast)?.lora?.token === token);
    if (!person) { refused.push({ token, why: 'no person in this batch has that token' }); continue; }
    const file = join(dir, basename(String(r.file || `${token}.safetensors`)));
    if (!existsSync(file)) { refused.push({ token, why: `${basename(file)} is missing` }); continue; }
    const got = sha256(readFileSync(file));
    if (got !== String(r.sha256 || '').toLowerCase()) { refused.push({ token, why: `hash mismatch: ${got.slice(0, 12)} ≠ ${String(r.sha256 || '').slice(0, 12)}` }); continue; }
    mkdirSync(join(DATA_DIR, 'loras'), { recursive: true });
    copyFileSync(file, join(DATA_DIR, 'loras', `${token}.safetensors`));
    const name = `chandra-cast-${token}.safetensors`;
    const sent = await send(file, name);
    if (!sent.ok) { refused.push({ token, why: `not copied to the worker: ${sent.why}` }); continue; }
    const lora = { name, token, strength: 0.75, steps: r.steps ?? TRAIN.steps, rank: TRAIN.rank, pictures: r.pictures ?? null, trainSeconds: r.trainSeconds ?? null,
      finalLoss: r.finalLoss ?? null, trainedOn: 'colab', batch: results.batch || null, sha256: got, trainedAt: r.trainedAt || new Date().toISOString() };
    setCastLora(person.cast, lora);
    logEntity(person.entityId, { component: 'look', action: 'colab_imported', detail: { token, sha256: got.slice(0, 16), trainSeconds: lora.trainSeconds } });
    imported.push({ id: person.entityId, token, lora: name });
  }
  // the usual comparison, one person at a time (it paints on the worker); then each build goes on
  for (const it of imported) {
    const entity = getEntity(it.id), castId = entity?.components?.look?.cast;
    let used = true, note = null, checkJob = null;
    try {
      const started = check({ cast: castId, source: 'cast' });
      checkJob = started.id;
      const until = Date.now() + waitMs;
      for (;;) {
        const j = job(started.id);
        if (j?.status === 'done') { used = !!j.result?.used; note = j.result?.note || null; break; }
        if (j?.status === 'error') { note = `comparison failed: ${j.error}`; break; }
        if (Date.now() > until) { note = 'comparison did not finish in time'; break; }
        await new Promise(r => setTimeout(r, 5000));
      }
    } catch (e) { note = `comparison not run: ${e.message}`; }
    const look = getComponent(it.id, 'look') || {};
    setComponent(it.id, 'look', { ...look, likeness: { lora: used ? it.lora : null, used, token: it.token, note, job: checkJob, trainedOn: 'colab' } });
    logEntity(it.id, { component: 'look', action: 'step_done', detail: { step: 'likeness', job: checkJob, trainedOn: 'colab' } });
    it.used = used; it.note = note;
    try { restart(it.id, { by: 'colab' }); } catch (e) { it.restart = e.message; }
  }
  return { imported, refused };
}

/** Newest batch folders (for the panel / tool). */
export function listBatches({ dir = COLAB_DIR } = {}) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory() && d.name.startsWith('cast-lora-'))
    .map(d => { const p = join(dir, d.name); return { batch: d.name, dir: p, at: statSync(p).mtimeMs, results: existsSync(join(p, 'results.json')) }; })
    .sort((a, b) => b.at - a.at);
}
