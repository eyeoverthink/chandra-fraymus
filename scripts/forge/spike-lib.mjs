// Pure pieces of the serving spike (spike-serve.mjs). No I/O here, so test/forge-spike.test.js imports it freely.

export const MARKER = 'FORGE-SPIKE-OK';

// The GPU lock (D:\Models\fraymus\gpu.lock) is stale after 900 s to every other holder (GpuFileLock in
// scripts/worker/chandra_worker.py, which renews every 60 s). The spike renews every 30 s, checked on a 15 s tick.
export const LOCK_STALE_MS = 900_000;
export const LOCK_RENEW_MS = 30_000;
/** Is a renewal due? Never renewed, a period passed, or the clock went backwards: yes. */
export const renewDue = (lastRenewMs, nowMs, periodMs = LOCK_RENEW_MS) =>
  lastRenewMs == null || nowMs < lastRenewMs || nowMs - lastRenewMs >= periodMs;

// The one folder a spike run creates on fraymus-home, and so the only one it may remove.
export const REMOTE_SPIKE_ROOT = 'D:\\Models\\forge-spike';
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/;
/** D:\Models\forge-spike\<stamp>, from the constant and a well-formed run stamp only. */
export function remoteSpikeDir(stamp) {
  if (typeof stamp !== 'string' || !STAMP.test(stamp)) throw new Error(`bad run stamp ${JSON.stringify(stamp)}`);
  return `${REMOTE_SPIKE_ROOT}\\${stamp}`;
}
/** Returns the path if it is exactly this run's folder; refuses anything else (parent, another run, a variant spelling). */
export function assertOwnRemoteDir(path, stamp) {
  const own = remoteSpikeDir(stamp);
  if (path !== own) throw new Error(`refusing to remove ${JSON.stringify(path)}: only ${own} belongs to this run`);
  return own;
}

/**
 * A Modelfile that is the stock one (`ollama show gpt-oss:20b --modelfile`) with only FROM / ADAPTER changed.
 * Directives keep their order and text; a triple-quoted block (TEMPLATE, SYSTEM, LICENSE…) is copied whole, so a line
 * inside it that starts with '#' or 'FROM ' is never touched. Outside blocks, comment lines and the stock FROM / ADAPTER
 * lines are dropped; the new FROM (and ADAPTER, when given) go first.
 */
export function buildModelfile(stock, { from, adapter } = {}) {
  if (!from || !String(from).trim()) throw new Error('buildModelfile needs a from');
  const kept = [];
  let open = false, sawTemplate = false;
  for (const line of String(stock).split(/\r?\n/)) {
    if (open) {
      kept.push(line);
      if ((line.match(/"""/g) || []).length % 2 === 1) open = false;
      continue;
    }
    if (/^\s*#/.test(line) || /^\s*$/.test(line)) continue;
    if (/^(FROM|ADAPTER)\s/i.test(line)) continue;
    if (/^TEMPLATE\s/i.test(line)) sawTemplate = true;
    kept.push(line);
    if ((line.match(/"""/g) || []).length % 2 === 1) open = true;
  }
  if (open) throw new Error('stock Modelfile has an unclosed """ block');
  if (!sawTemplate) throw new Error('stock Modelfile has no TEMPLATE: refusing to build one without the Harmony template');
  return [`FROM ${from}`, ...(adapter ? [`ADAPTER ${adapter}`] : []), ...kept].join('\n') + '\n';
}

/** The stock FROM (outside any """ block): for gpt-oss:20b, the path of the base GGUF blob in Ollama's store. */
export function stockFrom(stock) {
  let open = false;
  for (const line of String(stock).split(/\r?\n/)) {
    const odd = (line.match(/"""/g) || []).length % 2 === 1;
    if (!open) { const m = line.match(/^FROM\s+(.+?)\s*$/i); if (m) return m[1]; }
    if (odd) open = !open;
  }
  return null;
}

/** Content / thinking / finish reason from an Ollama /api/chat reply or an OpenAI-shaped (llama-server) one. */
function parts(reply) {
  if (!reply || typeof reply !== 'object') return { error: 'no reply' };
  if (reply.error) return { error: typeof reply.error === 'string' ? reply.error : JSON.stringify(reply.error) };
  if (Array.isArray(reply.choices)) {
    const c = reply.choices[0] || {};
    return { content: c.message?.content ?? '', thinking: c.message?.reasoning_content ?? '', finish: c.finish_reason ?? null };
  }
  return { content: reply.message?.content ?? '', thinking: reply.message?.thinking ?? '', finish: reply.done_reason ?? null };
}

const HARMONY_TOKENS = /<\|(channel|start|message|end|return|call|constrain)\|>/;

/**
 * Did this reply answer in the final channel? Ollama puts gpt-oss's analysis channel in message.thinking and the final
 * channel in message.content; llama-server uses reasoning_content / content. A pass needs non-empty content with no
 * Harmony markup in it, and not the "analysis…assistantfinal…" text left when the markup is stripped but the channels
 * were not split.
 */
export function finalChannel(reply) {
  const p = parts(reply);
  if (p.error) return { ok: false, text: '', reason: `error: ${p.error}` };
  const text = String(p.content ?? '').trim();
  if (!text) {
    const why = ['empty final channel'];
    if (String(p.thinking ?? '').trim()) why.push('the reply is all analysis (thinking)');
    if (p.finish === 'length') why.push('it hit the token limit');
    return { ok: false, text, reason: why.join('; ') };
  }
  if (HARMONY_TOKENS.test(text)) return { ok: false, text, reason: 'Harmony markup leaked into the final channel' };
  if (/^(analysis|commentary)/.test(text) || /assistantfinal/.test(text)) return { ok: false, text, reason: 'analysis text leaked into the final channel (markup stripped, channels not split)' };
  return { ok: true, text, reason: null };
}

/** The marker counts only in the final channel. */
export const hasMarker = reply => String(parts(reply).content ?? '').includes(MARKER);

/**
 * Generation speed over a set of replies: sum(eval_count) / sum(eval_duration ns) for Ollama, or
 * sum(predicted_n) / sum(predicted_ms) for llama-server's `timings`. null when nothing was measured.
 */
export function tokensPerSecond(replies = []) {
  let tokens = 0, seconds = 0;
  for (const r of replies) {
    if (!r || typeof r !== 'object') continue;
    if (Number.isFinite(r.eval_count) && Number.isFinite(r.eval_duration)) { tokens += r.eval_count; seconds += r.eval_duration / 1e9; }
    else if (r.timings && Number.isFinite(r.timings.predicted_n) && Number.isFinite(r.timings.predicted_ms)) { tokens += r.timings.predicted_n; seconds += r.timings.predicted_ms / 1000; }
  }
  return tokens > 0 && seconds > 0 ? tokens / seconds : null;
}

/** Tokens in / out over a set of replies (Ollama prompt_eval_count / eval_count, or llama-server usage). */
export function tokenCounts(replies = []) {
  let tokensIn = 0, tokensOut = 0;
  for (const r of replies) {
    if (!r || typeof r !== 'object') continue;
    tokensIn += Number(r.prompt_eval_count ?? r.usage?.prompt_tokens ?? 0) || 0;
    tokensOut += Number(r.eval_count ?? r.usage?.completion_tokens ?? 0) || 0;
  }
  return { tokensIn, tokensOut };
}

/** `nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits` → MiB used, summed over cards; null if none read. */
export function parseVramMiB(text) {
  const nums = String(text ?? '').split(/\r?\n/).map(l => l.match(/^\s*(\d+)(\s*MiB)?\s*$/)).filter(Boolean).map(m => Number(m[1]));
  return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
}

/** The notebook's output files, by the names forge-spike.ipynb gives them (paths relative to --dir, '/' separated). */
export function findOutputs(names) {
  const pick = re => names.find(n => re.test(n.replace(/\\/g, '/'))) ?? null;
  return {
    merged: pick(/(^|\/)forge-spike-merged-mxfp4\.gguf$/),
    lora: pick(/(^|\/)forge-spike-lora\.gguf$/),
    peft: pick(/(^|\/)peft\/adapter_model\.safetensors$/),
    manifest: pick(/(^|\/)manifest\.json$/),
  };
}

/**
 * The forge host slug for a Colab GPU: lowercase, every run of non-alphanumerics -> '-', trimmed of '-', cut to 24
 * (store.js accepts colab-[a-z0-9-]{1,24}). null when nothing is left.
 */
export function colabSlug(text) {
  const s = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '');
  return s || null;
}

/** The GPU's name from the notebook's versions.gpu (nvidia-smi "name, memory.total" per card): first card, name field only. */
export function gpuName(versionsGpu) {
  const first = String(versionsGpu ?? '').split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return first.split(',')[0].trim() || null;
}

export const PEFT_ADAPTER = 'peft/adapter_model.safetensors';

/**
 * The Colab training receipt body from forge-spike.ipynb's manifest.json, or { skip: reason } when the manifest lacks what a
 * receipt needs (train.wallSeconds, the PEFT adapter's sha256, or a GPU name that gives a host slug).
 */
export function colabTrainReceipt(manifest) {
  if (!manifest || typeof manifest !== 'object') return { skip: 'no manifest.json' };
  const wallSeconds = manifest.train?.wallSeconds;
  if (typeof wallSeconds !== 'number' || !Number.isFinite(wallSeconds) || wallSeconds < 0) return { skip: 'manifest.train.wallSeconds is missing' };
  const sha = manifest.files?.[PEFT_ADAPTER]?.sha256;
  if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/i.test(sha)) return { skip: `manifest.files["${PEFT_ADAPTER}"].sha256 is missing` };
  const name = gpuName(manifest.versions?.gpu);
  const slug = colabSlug(name);
  if (!slug) return { skip: 'manifest.versions.gpu names no GPU' };
  return { body: { step: 'spike', subject: 'train', artifactSha256: sha.toLowerCase(),
    timing: { host: `colab-${slug}`, hardware: name.slice(0, 100), wallSeconds, tokensIn: null, tokensOut: null },
    detail: { stamp: manifest.stamp ?? null, records: manifest.train.records ?? null, steps: manifest.train.steps ?? null,
      loss: manifest.train.loss ?? null, gpu: String(manifest.versions.gpu).slice(0, 200) } } };
}
