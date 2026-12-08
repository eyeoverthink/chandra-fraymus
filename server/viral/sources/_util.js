// Shared helpers for radar sources. Every outbound request goes through publicFetch (injected as `fetch`).
export const UA = 'ChandraRadar/1.0 (+local)';

export function rateLimited(source, res) {
  const e = new Error(`${source} rate limited`);
  e.rateLimited = true;
  e.source = source;
  const ra = Number(res?.headers?.['retry-after']);
  if (Number.isFinite(ra)) e.retryAfterMs = ra * 1000;
  return e;
}

// GET and return the response, throwing { rateLimited: true } on 429 and a plain error on other failures.
export async function get(fetch, source, url, opts = {}) {
  const res = await fetch(url, { method: 'GET', headers: { 'user-agent': UA, ...(opts.headers || {}) }, timeoutMs: 15_000, maxBytes: 2_000_000 });
  if (res.status === 429) throw rateLimited(source, res);
  if (!res.ok) throw new Error(`${source} HTTP ${res.status}`);
  return res;
}

export async function getJson(fetch, source, url, opts) {
  const res = await get(fetch, source, url, opts);
  try { return JSON.parse(res.text); } catch { throw new Error(`${source} returned invalid JSON`); }
}

// Triggers may be plain strings or { type|kind, value|text|query|sub|url }.
export function triggerValues(triggers, kinds) {
  const out = [];
  for (const t of triggers || []) {
    if (typeof t === 'string') { if (kinds.includes('keyword')) out.push(t.trim()); continue; }
    if (!t || typeof t !== 'object') continue;
    const kind = String(t.type || t.kind || 'keyword').toLowerCase();
    if (!kinds.includes(kind)) continue;
    const v = t.value ?? t.text ?? t.query ?? t.sub ?? t.url;
    if (v != null && String(v).trim()) out.push(String(v).trim());
  }
  return [...new Set(out)];
}

export function unescapeXml(s) {
  return String(s ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&').trim();
}
