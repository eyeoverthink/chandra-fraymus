/**
 * Hugging Face provider.
 *  - mode 'inference': a model endpoint (Inference API or a dedicated Inference Endpoint). POST { inputs, parameters }
 *    with the token; the answer is the file. Inpaint sends parameters.image / parameters.mask_image as base64.
 *  - mode 'space': a Gradio Space. POST {endpoint}/call/{fn} { data } -> { event_id }, then GET
 *    {endpoint}/call/{fn}/{event_id} (server-sent events); the `complete` event's first file is downloaded.
 *    `data` is a template array (default ['{{prompt}}']).
 */
import { readFileSync } from 'node:fs';
import { runRecipe, varsFor, fillTemplate, saveResult } from '../recipe.js';
import { keyFor, redact } from '../secrets.js';
import { assertProviderUrl, KIND_OF } from '../fetch-safe.js';

function inferenceRecipe(i, capability) {
  const parameters = { ...(i.parameters || {}) };
  if (capability === 'inpaint') Object.assign(parameters, { image: '{{image_b64}}', mask_image: '{{mask_b64}}', negative_prompt: '{{negative}}', strength: '{{strength}}' });
  if (capability === 'i2v') Object.assign(parameters, { image: '{{image_b64}}' });
  if (capability === 't2v' || capability === 'i2v' || capability === 'music') Object.assign(parameters, { duration: '{{seconds}}' });
  return {
    request: { url: i.endpoint, headers: { Authorization: 'Bearer {{key}}', Accept: '*/*' }, body: { inputs: capability === 'voice' ? '{{text}}' : '{{prompt}}', parameters } },
    response: { type: 'binary' },
  };
}

function dropEmpty(obj) {
  if (obj?.request?.body?.parameters) for (const [k, v] of Object.entries(obj.request.body.parameters)) if (v === '' || v == null) delete obj.request.body.parameters[k];
  return obj;
}

async function runSpace(i, capability, input, ctx) {
  const key = keyFor(i);
  const vars = await varsFor(input, key, { readFile: readFileSync });
  const headers = { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) };
  try {
    const base = String(i.endpoint).replace(/\/$/, '');
    const fn = encodeURIComponent(i.fn || 'predict');
    assertProviderUrl(base);
    ctx.onProgress?.('sending', 0.05);
    const start = await fetch(`${base}/call/${fn}`, { method: 'POST', headers, body: JSON.stringify({ data: fillTemplate(i.data || ['{{prompt}}'], vars) }), signal: AbortSignal.timeout(60_000) });
    if (!start.ok) throw new Error(`the Space answered HTTP ${start.status}`);
    const { event_id: eventId } = await start.json();
    if (!eventId) throw new Error('the Space did not return an event id');
    ctx.onProgress?.('generating', 0.2);
    const ev = await fetch(`${base}/call/${fn}/${encodeURIComponent(eventId)}`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(i.timeoutMs ?? 1_800_000)].filter(Boolean)) });
    if (!ev.ok) throw new Error(`the Space's result stream answered HTTP ${ev.status}`);
    const text = await ev.text();
    let event = null, data = null;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:') && event === 'complete') { data = line.slice(5).trim(); break; }
      else if (line.startsWith('data:') && event === 'error') throw new Error(`the Space failed: ${line.slice(5, 300)}`);
    }
    if (!data) throw new Error('the Space finished without a result');
    const parsed = JSON.parse(data);
    const f = await saveResult(parsed, { kind: KIND_OF[capability], outDir: ctx.outDir, headers: key ? { Authorization: `Bearer ${key}` } : {}, requestUrl: base, fetchImpl: fetch, signal: ctx.signal });
    return { files: [{ path: f.path, mime: f.mime }], meta: { space: true } };
  } catch (e) {
    throw new Error(redact(e?.message || String(e), [key].filter(Boolean)));
  }
}

const hf = {
  capabilities: i => i.capabilities ?? [],

  async status(i) {
    try { assertProviderUrl(i.endpoint); } catch { return { ready: false, why: 'endpoint is not an allowed url' }; }
    if (i.keyEnv && !keyFor(i)) return { ready: false, why: 'its key is not set in .env' };
    return { ready: true, why: '' };
  },

  async run(i, capability, input, ctx) {
    if (!(i.capabilities || []).includes(capability)) throw new Error(`this provider does not do ${capability}`);
    if ((i.mode || 'inference') === 'space') return runSpace(i, capability, input, ctx);
    const vars = await varsFor(input, keyFor(i), { readFile: readFileSync });
    const recipe = inferenceRecipe(i, capability);
    const filled = dropEmpty(fillTemplate(recipe, vars));
    // the recipe is already filled; run it with no further substitution
    return runRecipe(filled, { key: vars.key }, { outDir: ctx.outDir, kind: KIND_OF[capability], onProgress: ctx.onProgress, signal: ctx.signal });
  },
};

export default hf;
