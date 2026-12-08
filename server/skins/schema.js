// .skin v1 validator. Skins are data, never code: this checks structure only and never evaluates anything.
// docs/skins/skin-v1.schema.json documents the same format for outsiders.
import fs from 'node:fs';

const RUNTIMES = ['chandra', 'browser', 'colab'];
const INPUT_TYPES = ['text', 'list', 'number', 'multi'];
const GATE_KINDS = ['rule', 'model'];
const FAIL_ACTIONS = ['fork_take', 'draft'];
export const MODEL_RUBRIC_CAPABILITY = 'model.rubric';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.length > 0;

function findCodeKeys(value, where, errors, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) { value.forEach((v, i) => findCodeKeys(v, `${where}[${i}]`, errors, seen)); return; }
  for (const [k, v] of Object.entries(value)) {
    if (k === 'code') errors.push(`skins are data, not code: "code" key at ${where}`);
    findCodeKeys(v, `${where}.${k}`, errors, seen);
  }
}

export function validateSkin(obj, { capabilities } = {}) {
  const errors = [];
  if (!isObj(obj)) return { ok: false, errors: ['skin must be a JSON object'] };

  if (obj.skin !== '1') errors.push(`unsupported skin version ${JSON.stringify(obj.skin)} (expected "1")`);
  if (!isStr(obj.id)) errors.push('skin id is required');
  if (!isStr(obj.name)) errors.push('skin name is required');
  if (!isStr(obj.version)) errors.push('skin version string is required');
  findCodeKeys(obj, 'skin', errors);

  if (obj.inputs !== undefined) {
    if (!isObj(obj.inputs)) errors.push('inputs must be an object');
    else for (const [k, v] of Object.entries(obj.inputs)) {
      if (!isObj(v) || !INPUT_TYPES.includes(v.type)) errors.push(`input "${k}" has invalid type (expected ${INPUT_TYPES.join('|')})`);
    }
  }

  const trackIds = new Set();
  if (!Array.isArray(obj.tracks) || obj.tracks.length === 0) errors.push('tracks must be a non-empty array');
  else for (const t of obj.tracks) {
    if (!isObj(t) || !isStr(t.id)) { errors.push('every track needs an id'); continue; }
    if (trackIds.has(t.id)) errors.push(`duplicate track "${t.id}"`);
    trackIds.add(t.id);
    if (!RUNTIMES.includes(t.runtime)) errors.push(`track "${t.id}" has invalid runtime ${JSON.stringify(t.runtime)} (expected ${RUNTIMES.join('|')})`);
    if (t.fallback !== undefined && !RUNTIMES.includes(t.fallback)) errors.push(`track "${t.id}" has invalid fallback ${JSON.stringify(t.fallback)}`);
  }

  const used = new Set();
  let hasModelGate = false;
  const beatIds = new Set(), beatIndex = new Map();
  const beats = Array.isArray(obj.beats) ? obj.beats : null;
  if (!beats || beats.length === 0) errors.push('beats must be a non-empty array');
  else {
    beats.forEach((b, n) => { if (isObj(b) && isStr(b.id)) { beatIds.add(b.id); if (!beatIndex.has(b.id)) beatIndex.set(b.id, n); } });
    const seen = new Set();
    for (const b of beats) {
      if (!isObj(b) || !isStr(b.id)) { errors.push('every beat needs an id'); continue; }
      if (seen.has(b.id)) errors.push(`duplicate beat "${b.id}"`);
      seen.add(b.id);
      if (!trackIds.has(b.track)) errors.push(`beat "${b.id}" uses unknown track "${b.track}"`);

      const hasStep = b.step !== undefined;
      if (hasStep) {
        if (!isObj(b.step) || !isStr(b.step.use)) errors.push(`beat "${b.id}" step needs a "use" capability name`);
        else used.add(b.step.use);
      }
      if (b.gates !== undefined) {
        if (!Array.isArray(b.gates) || b.gates.length === 0) errors.push(`beat "${b.id}" gates must be a non-empty array`);
        else for (const g of b.gates) {
          if (!isObj(g) || !isStr(g.id)) { errors.push(`beat "${b.id}" has a gate without an id`); continue; }
          if (!GATE_KINDS.includes(g.kind)) { errors.push(`gate "${g.id}" has invalid kind ${JSON.stringify(g.kind)} (expected ${GATE_KINDS.join('|')})`); continue; }
          if (g.kind === 'rule') {
            if (!isStr(g.use)) errors.push(`gate "${g.id}" (rule) needs a "use" capability name`); else used.add(g.use);
          } else {
            hasModelGate = true;
            if (!isStr(g.rubric)) errors.push(`gate "${g.id}" (model) needs a "rubric"`);
          }
        }
      }
      if (!hasStep && b.gates === undefined) errors.push(`beat "${b.id}" needs a step or gates`);

      if (b.onFail !== undefined) {
        const f = b.onFail;
        if (!isObj(f) || !FAIL_ACTIONS.includes(f.action)) errors.push(`beat "${b.id}" onFail.action must be ${FAIL_ACTIONS.join('|')}`);
        else if (f.action === 'fork_take') {
          if (!beatIds.has(f.from)) errors.push(`beat "${b.id}" onFail.from names unknown beat "${f.from}"`);
          // a fork goes back (or re-runs this beat's gates), never forward: a later beat has no state to restore
          else if (beatIndex.get(f.from) > beatIndex.get(b.id)) errors.push(`beat "${b.id}" onFail.from must name this or an earlier beat`);
          if (f.maxTakes !== undefined && !(Number.isInteger(f.maxTakes) && f.maxTakes >= 1)) errors.push(`beat "${b.id}" onFail.maxTakes must be a positive integer`);
        }
      }
      const isPublish = isObj(b.step) && typeof b.step.use === 'string' && b.step.use.startsWith('publish.');
      if (b.when !== undefined) {
        if (!isStr(b.when)) errors.push(`beat "${b.id}" when must be a string`);
        else if (!isPublish) errors.push(`beat "${b.id}" has "when" but only publish beats may`);
      }
      if (b.else !== undefined && b.when === undefined) errors.push(`beat "${b.id}" has "else" without "when"`);
    }
  }

  if (capabilities) {
    const has = n => (typeof capabilities.has === 'function' ? capabilities.has(n) : false);
    for (const name of used) if (!has(name)) errors.push(`unknown capability: ${name}`);
    if (hasModelGate && !has(MODEL_RUBRIC_CAPABILITY)) errors.push(`unknown capability: ${MODEL_RUBRIC_CAPABILITY}`);
  }
  return { ok: errors.length === 0, errors };
}

export function loadSkin(path, opts) {
  const skin = JSON.parse(fs.readFileSync(path, 'utf8'));
  const { ok, errors } = validateSkin(skin, opts);
  if (!ok) throw new Error(`invalid skin ${path}: ${errors.join('; ')}`);
  return skin;
}
