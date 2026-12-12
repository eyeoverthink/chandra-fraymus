/**
 * HTTP recipes: a JSON description of one media API, so a new provider (Gemini, fal, Replicate, a self-hosted model)
 * is a config file, not code.
 *
 *   { request:  { url, method = 'POST', headers, body },                  // strings may hold {{var}}
 *     response: { type: 'binary' }                                         // the answer is the file
 *             | { type: 'json', resultPath }                               // a URL or base64 inside the JSON
 *             | { type: 'poll', idPath, pollUrl, intervalMs, timeoutMs,    // start, then poll until done
 *                 doneWhen: { path, equals }, failWhen?, errorPath?, resultPath, progressPath? } }
 *
 * Vars: key, prompt, negative, seconds, seed, width, height, image_b64, mask_b64, image_mime, text, voice, id.
 * Every error leaving here is redacted (no key, no URL).
 */
import { assertProviderUrl, downloadCapped, saveMedia, sniffMime, isPrivateUrl } from './fetch-safe.js';
import { redact } from './secrets.js';

const VAR_RE = /\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi;

export function fillTemplate(value, vars) {
  if (typeof value === 'string') {
    const lone = /^\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}$/i.exec(value);
    if (lone) { const v = vars[lone[1]]; return v == null ? '' : v; }
    return value.replace(VAR_RE, (_, k) => (vars[k] == null ? '' : String(vars[k])));
  }
  if (Array.isArray(value)) return value.map(v => fillTemplate(v, vars));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, vars)]));
  return value;
}

export function getPath(obj, path) {
  if (!path) return obj;
  let cur = obj;
  for (const part of String(path).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean)) {
    if (cur == null) return undefined;
    cur = cur[part];
  }
  return cur;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('cancelled')); }, { once: true });
});

function buildInit(req, signal) {
  const headers = { ...(req.headers || {}) };
  let body;
  if (req.body !== undefined && req.body !== null && (req.method || 'POST').toUpperCase() !== 'GET') {
    if (typeof req.body === 'string') body = req.body;
    else { body = JSON.stringify(req.body); if (!Object.keys(headers).some(h => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'; }
  }
  return { method: (req.method || 'POST').toUpperCase(), headers, body, signal };
}

async function json(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw new Error(`the provider answered HTTP ${res.status} with something that is not JSON`); }
}

/** Turn a result value (URL, data URI, raw base64, {url}, [first]) into a saved file. */
export async function saveResult(value, { kind, outDir, headers, requestUrl, fetchImpl, signal }) {
  if (Array.isArray(value)) value = value[0];
  if (value && typeof value === 'object') value = value.url ?? value.uri ?? value.data ?? value.b64_json ?? value.bytesBase64Encoded;
  if (typeof value !== 'string' || !value) throw new Error('the provider\'s answer held no result');
  if (/^https?:\/\//i.test(value)) {
    const sameOrigin = (() => { try { return new URL(value).origin === new URL(requestUrl).origin; } catch { return false; } })();
    return downloadCapped(value, { kind, outDir, headers: sameOrigin ? headers : {}, fetchImpl, signal, allowPrivate: isPrivateUrl(requestUrl) });
  }
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value);
  const buf = Buffer.from(m ? m[3] : value, 'base64');
  return saveMedia(buf, { kind, outDir, declared: m?.[1] || '' });
}

export async function runRecipe(recipe, vars, { outDir, kind, onProgress = () => {}, signal, fetchImpl = fetch } = {}) {
  const secretsToHide = [vars.key].filter(Boolean);
  try {
    const req = fillTemplate(recipe.request || {}, vars);
    assertProviderUrl(req.url);
    const init = buildInit(req, signal ?? AbortSignal.timeout(300_000));
    const resType = recipe.response?.type || 'binary';
    onProgress('sending', 0.05);
    const res = await fetchImpl(req.url, init);
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`the provider answered HTTP ${res.status}: ${t.slice(0, 300)}`);
    }
    const ctx = { kind, outDir, headers: init.headers, requestUrl: req.url, fetchImpl, signal };
    if (resType === 'binary') { const f = await downloadCapped(res, ctx); return { files: [{ path: f.path, mime: f.mime }], meta: {} }; }
    const first = await json(res);
    if (resType === 'json') { const f = await saveResult(getPath(first, recipe.response.resultPath), ctx); return { files: [{ path: f.path, mime: f.mime }], meta: {} }; }
    if (resType !== 'poll') throw new Error(`unknown recipe response type ${resType}`);

    const r = recipe.response;
    const id = getPath(first, r.idPath);
    if (id == null || id === '') throw new Error('the provider did not return a job id');
    const pollUrl = fillTemplate(r.pollUrl, { ...vars, id: String(id) });
    assertProviderUrl(pollUrl);
    const deadline = Date.now() + (r.timeoutMs || 900_000);
    const pollHeaders = { ...init.headers }; delete pollHeaders['Content-Type'];
    while (Date.now() < deadline) {
      await sleep(r.intervalMs ?? 3000, signal);
      const pr = await fetchImpl(pollUrl, { method: 'GET', headers: pollHeaders, signal: AbortSignal.timeout(60_000) });
      if (!pr.ok) { if ([408, 425, 429, 500, 502, 503, 504].includes(pr.status)) continue; throw new Error(`the provider's job check answered HTTP ${pr.status}`); }
      const body = await json(pr);
      if (r.failWhen && getPath(body, r.failWhen.path) === r.failWhen.equals) {
        throw new Error(`the provider's job failed: ${String(getPath(body, r.errorPath || 'error') ?? '').slice(0, 300)}`);
      }
      const p = r.progressPath ? Number(getPath(body, r.progressPath)) : NaN;
      onProgress('generating', Number.isFinite(p) ? (p > 1 ? p / 100 : p) : null);
      if (getPath(body, r.doneWhen.path) === r.doneWhen.equals) {
        const f = await saveResult(getPath(body, r.resultPath), ctx);
        return { files: [{ path: f.path, mime: f.mime }], meta: { providerJob: String(id).slice(0, 80) } };
      }
    }
    throw new Error('the provider\'s job did not finish in time');
  } catch (e) {
    throw Object.assign(new Error(redact(e?.message || String(e), secretsToHide)), { code: e?.code });
  }
}

/** The template vars for a normalized input (files read and base64-encoded only when the recipe asks for them). */
export async function varsFor(input, key, { readFile }) {
  const v = { key: key || '', prompt: input.prompt ?? '', negative: input.negative ?? '', seconds: input.seconds ?? '', seed: input.seed ?? '',
    width: input.width ?? '', height: input.height ?? '', text: input.text ?? '', voice: input.voice ?? '', strength: input.strength ?? '' };
  if (input.image) { const b = readFile(input.image); v.image_b64 = b.toString('base64'); v.image_mime = sniffMime(b) || 'image/png'; }
  if (input.mask) v.mask_b64 = readFile(input.mask).toString('base64');
  return v;
}
