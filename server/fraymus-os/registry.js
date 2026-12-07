/**
 * Configured Ollama and voice endpoints.
 * Route class is derived from the actual host. Models are whatever /api/tags returns.
 */

import os from 'node:os';
import { BlockList, isIP } from 'node:net';
import { OLLAMA_URL } from '../config.js';
import { allowedVoices } from '../media/voices.js';

const REASONING_NAMES = ['fraynix-gpt'];
const FAST_NAMES = ['fraynix-dna'];

let cpuSample = null;

// ── Host classification ─────────────────────────────────────────────────────────────────────────────────────────
// 2026-12-07 (red-team R4): the old matcher knew only dotted IPv4 and the dotted ::ffff: form. The WHATWG URL parser
// rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1], so loopback, LAN and 169.254.169.254 were 'public' to both agent
// guards. Now every host is first normalised by the URL parser (which also turns 2130706433, 0x7f.1, 0177.0.0.1 and
// 127.1 into 127.0.0.1 and compresses IPv6), IP literals are recognised with node:net, IPv6 forms that carry an IPv4
// address (mapped, SIIT, IPv4-compatible, NAT64 64:ff9b::/96, 6to4 2002::/16) are classified by that IPv4 address,
// and both families are checked against BlockLists of every non-global range.
// Classes: 'local' (this machine), 'private' (LAN / link-local / ULA / CGNAT), 'reserved' (multicast, benchmarking,
// documentation, future use, Teredo …), 'public', 'invalid'. Guards must treat everything but 'public' as blocked.
const V4_LOCAL = new BlockList();
V4_LOCAL.addSubnet('127.0.0.0', 8, 'ipv4');
V4_LOCAL.addSubnet('0.0.0.0', 8, 'ipv4');                  // 0.0.0.0 reaches this machine
const V4_PRIVATE = new BlockList();
for (const [n, p] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10] /* CGNAT, tailnet */,
  ['169.254.0.0', 16] /* link-local, cloud metadata 169.254.169.254 */]) V4_PRIVATE.addSubnet(n, p, 'ipv4');
const V4_RESERVED = new BlockList();
for (const [n, p] of [['192.0.0.0', 24] /* IETF, NAT64 discovery */, ['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['198.18.0.0', 15] /* benchmarking */, ['192.88.99.0', 24] /* 6to4 relay */, ['224.0.0.0', 4] /* multicast */,
  ['240.0.0.0', 4] /* future use + broadcast */]) V4_RESERVED.addSubnet(n, p, 'ipv4');
const V6_PRIVATE = new BlockList();
for (const [n, p] of [['fc00::', 7] /* ULA */, ['fe80::', 10] /* link-local */, ['fec0::', 10] /* site-local */,
  ['64:ff9b:1::', 48] /* local-use NAT64 */]) V6_PRIVATE.addSubnet(n, p, 'ipv6');
const V6_RESERVED = new BlockList();
for (const [n, p] of [['ff00::', 8] /* multicast */, ['100::', 64] /* discard */, ['2001::', 32] /* Teredo */,
  ['2001:db8::', 32] /* documentation */, ['2001:10::', 28], ['2001:20::', 28] /* ORCHID */, ['3fff::', 20] /* documentation */,
  ['5f00::', 16] /* SRv6 SIDs */]) V6_RESERVED.addSubnet(n, p, 'ipv6');

/** An IPv6 literal as eight 16-bit numbers, or null. Accepts '::' compression and a trailing dotted IPv4. */
function v6Words(ip) {
  let s = ip.split('%')[0];
  const tail = s.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const o = tail[1].split('.').map(Number);
    s = s.slice(0, -tail[1].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, rest] = s.split('::');
  const a = head ? head.split(':') : [], b = rest != null && rest !== '' ? rest.split(':') : [];
  const fill = s.includes('::') ? 8 - a.length - b.length : 0;
  const words = [...a, ...Array(Math.max(0, fill)).fill('0'), ...b].map(w => parseInt(w || '0', 16));
  return words.length === 8 && words.every(w => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}
const v4From = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function classifyV4(ip) {
  if (V4_LOCAL.check(ip, 'ipv4')) return 'local';
  if (V4_PRIVATE.check(ip, 'ipv4')) return 'private';
  if (V4_RESERVED.check(ip, 'ipv4')) return 'reserved';
  return 'public';
}

function classifyV6(ip) {
  const w = v6Words(ip);
  if (!w) return 'invalid';
  const zero = (from, to) => w.slice(from, to).every(x => x === 0);
  if (zero(0, 8)) return 'local';                                         // :: (unspecified) reaches this machine
  if (zero(0, 7) && w[7] === 1) return 'local';                           // ::1
  if (zero(0, 5) && w[5] === 0xffff) return classifyV4(v4From(w[6], w[7]));             // ::ffff:a.b.c.d (mapped)
  if (zero(0, 4) && w[4] === 0xffff && w[5] === 0) return classifyV4(v4From(w[6], w[7])); // ::ffff:0:a.b.c.d (SIIT)
  if (zero(0, 6)) return classifyV4(v4From(w[6], w[7]));                  // ::a.b.c.d (IPv4-compatible, deprecated)
  if (w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6)) return classifyV4(v4From(w[6], w[7]));   // NAT64 64:ff9b::/96
  if (w[0] === 0x2002) return classifyV4(v4From(w[1], w[2]));            // 6to4 2002:AABB:CCDD::/48
  const norm = w.map(x => x.toString(16)).join(':');
  if (V6_PRIVATE.check(norm, 'ipv6')) return 'private';
  if (V6_RESERVED.check(norm, 'ipv6')) return 'reserved';
  if (zero(0, 1)) return 'reserved';                                      // rest of ::/16 (reserved by IETF)
  return 'public';
}

/** Normalise a hostname the way a URL (and so Chromium and fetch) will: numeric IPv4 forms, IPv6 compression, case. */
function normaliseHost(hostname) {
  let host = String(hostname ?? '').trim();
  if (!host || /[\s/\\?#@]/.test(host)) return null;
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare) === 6 || (bare.includes(':') && !host.startsWith('['))) host = `[${bare.split('%')[0]}]`;
  try { host = new URL(`http://${host}/`).hostname; } catch { return null; }
  return host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

export function classifyHost(hostname) {
  const host = normaliseHost(hostname);
  if (!host) return 'invalid';
  const fam = isIP(host);
  if (fam === 4) return classifyV4(host);
  if (fam === 6) return classifyV6(host);
  if (host === 'localhost' || host.endsWith('.localhost')) return 'local';
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa') || host.endsWith('.lan')) return 'private';
  if (!host.includes('.')) return 'private';                              // single-label names resolve on the LAN
  return 'public';
}

export function classifyUrl(value) {
  if (!value) return { url: null, host: null, routeClass: 'unconfigured' };
  try {
    const url = new URL(value);
    return { url: url.origin, host: url.hostname, routeClass: classifyHost(url.hostname) };
  } catch {
    return { url: null, host: null, routeClass: 'invalid' };
  }
}

export function nameMatches(installed, bases) {
  for (const base of bases) {
    const hit = installed.find(name => name === base || name.startsWith(`${base}:`) || name.split(':')[0] === base);
    if (hit) return hit;
  }
  return null;
}

export function selectInstalledModel(models, task = 'reasoning') {
  const names = (models || []).map(model => (typeof model === 'string' ? model : model.name)).filter(Boolean);
  const reasoning = nameMatches(names, REASONING_NAMES);
  const fast = nameMatches(names, FAST_NAMES);
  if (task === 'fast') return fast || reasoning || names[0] || null;
  return reasoning || fast || names[0] || null;
}

export function sampleHost() {
  const cpus = os.cpus();
  const totals = cpus.map(cpu => {
    const times = cpu.times;
    const total = times.user + times.nice + times.sys + times.idle + times.irq;
    return { idle: times.idle, total };
  });
  let cpuPercent = null;
  if (cpuSample && cpuSample.length === totals.length) {
    let idle = 0;
    let total = 0;
    for (let i = 0; i < totals.length; i += 1) {
      idle += totals[i].idle - cpuSample[i].idle;
      total += totals[i].total - cpuSample[i].total;
    }
    if (total > 0) cpuPercent = Math.round((1 - idle / total) * 1000) / 10;
  }
  cpuSample = totals;
  const memoryTotalBytes = os.totalmem();
  const memoryFreeBytes = os.freemem();
  return {
    cpuPercent,
    cpuCount: cpus.length,
    cpuNote: cpuPercent == null
      ? 'CPU percent needs a second sample of os.cpus(); load average is shown in the meantime.'
      : 'CPU percent is the delta of os.cpus() since the previous sample.',
    loadAvg: os.loadavg(),
    memoryUsedBytes: memoryTotalBytes - memoryFreeBytes,
    memoryTotalBytes,
    memoryFreeBytes,
    heapUsedBytes: process.memoryUsage().heapUsed,
    measuredAt: Date.now(),
  };
}

function numberOrNull(value) {
  return Number.isFinite(value) ? value : null;
}

function combineSignals(signals) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

export function createRegistry(options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const ollamaUrl = options.ollamaUrl || process.env.OLLAMA_BASE_URL || OLLAMA_URL;
  const voiceStudioUrl = options.voiceStudioUrl ?? process.env.FRAYMUS_VOICESTUDIO_URL ?? '';
  const voiceId = options.voiceId || process.env.FRAYMUS_VOICE_ID || 'vaughn-one';
  const allowPublicCloud = options.allowPublicCloud ?? process.env.FRAYMUS_OS_ALLOW_PUBLIC === '1';
  const telemetry = options.telemetry;
  const ollama = classifyUrl(ollamaUrl);
  const voice = classifyUrl(voiceStudioUrl);

  async function measured(kind, target, path, init = {}, { model = null, timeoutMs = 15_000 } = {}) {
    const endpoint = target.url ? `${target.url}${path}` : null;
    if (!endpoint) {
      const error = new Error(`${kind} endpoint is not configured`);
      error.code = 'unconfigured';
      throw error;
    }
    if (target.routeClass === 'public' && !allowPublicCloud) {
      telemetry?.record({
        kind, endpoint, routeClass: 'public', model, bytesSent: 0, bytesReceived: 0,
        durationMs: 0, ok: 0, error: 'public_cloud_disabled',
      });
      const error = new Error('Public cloud calls are disabled. No data was sent.');
      error.code = 'public_cloud_disabled';
      error.status = 403;
      throw error;
    }
    const body = init.body ? String(init.body) : '';
    const bytesSent = Buffer.byteLength(body);
    const started = Date.now();
    const signal = init.signal;
    const timeout = AbortSignal.timeout(timeoutMs);
    const composite = signal ? combineSignals([signal, timeout]) : timeout;
    try {
      const response = await fetchImpl(endpoint, { ...init, signal: composite });
      const buffer = Buffer.from(await response.arrayBuffer());
      let tokensIn = null;
      let tokensOut = null;
      let evalDurationNs = null;
      const contentType = response.headers.get('content-type') || '';
      if (contentType.includes('json') || contentType.includes('text')) {
        try {
          const parsed = JSON.parse(buffer.toString('utf8'));
          tokensIn = numberOrNull(parsed.prompt_eval_count);
          tokensOut = numberOrNull(parsed.eval_count);
          evalDurationNs = numberOrNull(parsed.eval_duration);
        } catch { /* audio or non-JSON */ }
      }
      telemetry?.record({
        kind,
        endpoint,
        routeClass: target.routeClass,
        model,
        bytesSent,
        bytesReceived: buffer.length,
        tokensIn,
        tokensOut,
        evalDurationNs,
        durationMs: Date.now() - started,
        ok: response.ok ? 1 : 0,
        error: response.ok ? null : `HTTP ${response.status}`,
      });
      return { response, buffer, tokensIn, tokensOut, evalDurationNs, durationMs: Date.now() - started };
    } catch (error) {
      telemetry?.record({
        kind,
        endpoint,
        routeClass: target.routeClass,
        model,
        bytesSent,
        bytesReceived: null,
        durationMs: Date.now() - started,
        ok: 0,
        error: signal?.aborted ? 'cancelled' : (error.name === 'TimeoutError' ? 'timeout' : error.message),
      });
      throw error;
    }
  }

  async function listModels() {
    if (typeof options.listModels === 'function') {
      const models = await options.listModels();
      return { ...ollama, models, error: null };
    }
    if (!ollama.url) return { ...ollama, models: [], error: 'Ollama endpoint is not configured' };
    try {
      const { response, buffer } = await measured('ollama_tags', ollama, '/api/tags', { method: 'GET' }, { timeoutMs: 5_000 });
      if (!response.ok) {
        return { ...ollama, models: [], error: `Ollama tags returned HTTP ${response.status}` };
      }
      const data = JSON.parse(buffer.toString('utf8'));
      const models = (data.models || [])
        .map(model => ({ name: model.name || model.model, size: Number.isFinite(model.size) ? model.size : null }))
        .filter(model => model.name);
      return { ...ollama, models, error: null };
    } catch (error) {
      return { ...ollama, models: [], error: error.code === 'public_cloud_disabled' ? error.message : `Ollama is not reachable: ${error.message}` };
    }
  }

  async function chat({ model, messages, signal }) {
    if (typeof options.chat === 'function') {
      const started = Date.now();
      try {
        const result = await options.chat({ model, messages, signal, endpoint: ollama.url, routeClass: ollama.routeClass });
        const text = result?.text ?? '';
        telemetry?.record({
          kind: 'ollama_chat',
          endpoint: ollama.url,
          routeClass: ollama.routeClass,
          model,
          bytesSent: Number.isFinite(result?.bytesSent) ? result.bytesSent : Buffer.byteLength(JSON.stringify(messages || [])),
          bytesReceived: Number.isFinite(result?.bytesReceived) ? result.bytesReceived : Buffer.byteLength(String(text)),
          tokensIn: numberOrNull(result?.tokensIn),
          tokensOut: numberOrNull(result?.tokensOut),
          evalDurationNs: numberOrNull(result?.evalDurationNs),
          durationMs: Number.isFinite(result?.durationMs) ? result.durationMs : Date.now() - started,
          ok: 1,
          error: null,
        });
        return {
          text,
          model,
          endpoint: ollama.url,
          routeClass: ollama.routeClass,
          tokensIn: numberOrNull(result?.tokensIn),
          tokensOut: numberOrNull(result?.tokensOut),
          evalDurationNs: numberOrNull(result?.evalDurationNs),
        };
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        telemetry?.record({
          kind: 'ollama_chat', endpoint: ollama.url, routeClass: ollama.routeClass, model,
          bytesSent: 0, durationMs: Date.now() - started, ok: 0, error: error.message,
        });
        throw error;
      }
    }
    const payload = JSON.stringify({ model, messages, stream: false });
    const { response, buffer, tokensIn, tokensOut, evalDurationNs } = await measured(
      'ollama_chat',
      ollama,
      '/api/chat',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, signal },
      { model, timeoutMs: 180_000 },
    );
    if (!response.ok) {
      throw Object.assign(new Error(`Ollama returned HTTP ${response.status}`), { status: 502 });
    }
    const data = JSON.parse(buffer.toString('utf8'));
    const { sanitizeOllamaContent } = await import('../fraymus/intelligence/ollama-sanitize.js');
    return {
      text: sanitizeOllamaContent(data.message?.content || ''),
      model,
      endpoint: ollama.url,
      routeClass: ollama.routeClass,
      tokensIn,
      tokensOut,
      evalDurationNs,
    };
  }

  async function snapshot() {
    const models = await listModels();
    const installed = models.models || [];
    return {
      ollama: {
        ...models,
        preference: { reasoning: 'fraynix-gpt', fast: 'fraynix-dna:8b' },
        selectedReasoning: selectInstalledModel(installed, 'reasoning'),
        selectedFast: selectInstalledModel(installed, 'fast'),
        reasoningInstalled: !!nameMatches(installed.map(model => model.name), REASONING_NAMES),
        fastInstalled: !!nameMatches(installed.map(model => model.name), FAST_NAMES),
      },
      voice: {
        voiceId: allowedVoices().has(voiceId) ? voiceId : null,
        voiceStudio: voice.url ? { ...voice, configured: true } : { configured: false, url: null, host: null, routeClass: 'unconfigured' },
      },
      host: sampleHost(),
      policy: { allowPublicCloud, label: allowPublicCloud ? 'public cloud allowed by env' : 'public cloud disabled' },
    };
  }

  return {
    ollama,
    voice,
    voiceId,
    allowPublicCloud,
    listModels,
    chat,
    snapshot,
    measured,
    selectInstalledModel,
  };
}
